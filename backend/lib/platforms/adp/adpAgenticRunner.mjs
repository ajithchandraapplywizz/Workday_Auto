import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { fetchAdpClientProfile, fetchResumeBuffer } from './adpMockProfile.mjs';
import { pollAdpZohoOtp } from './adpOtpPoller.mjs';
import {
  resolveAdpFieldDeterministic,
  resolveAdpRadioDeterministic,
  resolveAdpQuestionWithLlm,
} from './adpAnswerResolver.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const URLS_PATH = path.join(__dirname, 'adp_urls.json');
const REPORT_PATH = path.join(__dirname, 'adp_flow_report.json');

/**
 * Capture deep DOM snapshot across document + open Shadow DOMs + same-origin iframes.
 */
async function captureStepDom(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const roots = [];
    const walk = (root) => {
      roots.push(root);
      const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const n of nodes) {
        if (n.shadowRoot) walk(n.shadowRoot);
      }
    };
    walk(document);

    const headings = [];
    const buttons = [];
    const fields = [];

    for (const root of roots) {
      for (const el of root.querySelectorAll('h1, h2, h3, h4, [role="heading"]')) {
        if (!isVisible(el)) continue;
        const t = norm(el.textContent);
        if (t && !headings.includes(t)) headings.push(t);
      }
      for (const el of root.querySelectorAll('button, sdf-button, a[role="button"], input[type="submit"], input[type="button"]')) {
        if (!isVisible(el)) continue;
        const t = norm(el.textContent || el.value || el.getAttribute('aria-label'));
        if (!t || t.length > 90) continue;
        buttons.push({ tag: el.tagName.toLowerCase(), text: t, id: el.id || '', disabled: Boolean(el.disabled) });
      }
      for (const el of root.querySelectorAll('input, select, textarea, sdf-input, sdf-select, sdf-textarea, sdf-checkbox, sdf-radio, [role="combobox"], [role="radiogroup"]')) {
        const type = el.getAttribute('type') || el.getAttribute('role') || '';
        if (type === 'hidden') continue;
        if (type !== 'file' && !isVisible(el)) continue;
        let label = el.getAttribute('label') || '';
        if (!label && el.id) {
          const lbl = (root.querySelector && root.querySelector(`label[for="${CSS.escape(el.id)}"]`))
            || document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) label = norm(lbl.textContent);
        }
        if (!label) {
          const p = el.closest?.('label');
          if (p) label = norm(p.textContent);
        }
        if (!label && type === 'radiogroup') {
          const grp = el.closest('[class*="question" i], [class*="field" i], fieldset, div') || el.parentElement;
          const lblId = el.getAttribute('aria-labelledby');
          if (lblId) {
            const ref = (root.getElementById && root.getElementById(lblId)) || document.getElementById(lblId);
            if (ref) label = norm(ref.textContent);
          }
          if (!label && grp) label = norm(grp.textContent).slice(0, 180);
        }
        const radioOptions = type === 'radiogroup'
          ? Array.from(el.querySelectorAll('input[type="radio"], [role="radio"], sdf-radio, label')).map((o) => norm(o.textContent || o.getAttribute('aria-label'))).filter(Boolean).slice(0, 10)
          : [];
        fields.push({
          tag: el.tagName.toLowerCase(),
          type,
          id: el.id || '',
          name: el.getAttribute('name') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          placeholder: el.getAttribute('placeholder') || '',
          label,
          required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
          value: el.value !== undefined ? String(el.value).slice(0, 80) : '',
          radioOptions,
        });
      }
    }

    const hasCaptchaChallenge = Boolean(
      document.querySelector('iframe[src*="recaptcha" i][title*="challenge" i], iframe[src*="bframe" i]')
    );
    const errors = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll('[aria-invalid="true"], [role="alert"], .error, [class*="error" i], [class*="invalid" i], [validation-message]')) {
        const msg = norm(el.getAttribute('validation-message') || el.innerText || el.textContent);
        if (msg && msg.length <= 200 && !errors.includes(msg)) errors.push(msg);
      }
    }

    return {
      url: location.href,
      title: document.title,
      shadowRoots: roots.length - 1,
      hasCaptchaChallenge,
      headings: headings.slice(0, 15),
      buttons: buttons.slice(0, 30),
      fields: fields.slice(0, 60),
      errors: errors.slice(0, 20),
      bodySnippet: norm(document.body?.innerText || '').slice(0, 1500),
    };
  });
}

async function fillAdpDropdown(page, locator, value, label) {
  if (!(await locator.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  await locator.click({ force: true }).catch(() => {});
  await page.waitForTimeout(500);

  const candidates = [String(value)];
  if (/^united states$/i.test(String(value).trim())) candidates.push('United States of America');
  if (/^florida$/i.test(String(value).trim())) candidates.push('FL');

  for (const cand of candidates) {
    const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactOpt = page.locator('[role="option"], sdf-option, [role="listbox"] li, ul[role="menu"] li, .sdf-list-item')
      .filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, 'i') })
      .first();
    if (await exactOpt.isVisible({ timeout: 1000 }).catch(() => false)) {
      await exactOpt.click({ force: true }).catch(() => {});
      console.log(`    🔽 ${label}: "${cand}"`);
      return true;
    }
    const partialOpt = page.locator('[role="option"], sdf-option, [role="listbox"] li, .sdf-list-item')
      .filter({ hasText: new RegExp(escaped, 'i') })
      .first();
    if (await partialOpt.isVisible({ timeout: 800 }).catch(() => false)) {
      await partialOpt.click({ force: true }).catch(() => {});
      console.log(`    🔽 ${label}: "${cand}"`);
      return true;
    }
  }
  await page.keyboard.press('Escape').catch(() => {});
  console.log(`    ⚠️ ${label}: option "${value}" not found in dropdown`);
  return false;
}

async function fillAndVerifyInput(page, locator, value, label) {
  if (!(await locator.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  const tagName = await locator.evaluate((el) => el.tagName.toUpperCase()).catch(() => '');
  if (tagName === 'WFN-DROPDOWN-LIST' || tagName === 'SDF-SELECT' || tagName === 'SDF-DROPDOWN') {
    return await fillAdpDropdown(page, locator, value, label);
  }
  let target = locator;
  if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) {
    const inner = locator.locator('input:not([type="hidden"]), textarea').first();
    if (await inner.count().catch(() => 0)) target = inner;
    else return await fillAdpDropdown(page, locator, value, label);
  }
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.click({ force: true }).catch(() => {});
  await target.fill(String(value));
  await target.press('Tab').catch(() => {});
  const actual = await target.inputValue().catch(() => '');
  console.log(`    ✏️ ${label}: "${actual}"`);
  return actual.length > 0;
}

/**
 * Fill visible fields on an ADP wizard step using strictly the ADP-only mock profile.
 */
async function fillAdpStepFields(page, profile, resumePayload) {
  const snapshot = await captureStepDom(page);

  // Resume file input if present (streamed from in-memory Buffer)
  const fileInput = page.locator('input[type="file"]').first();
  if (resumePayload && (await fileInput.count().catch(() => 0)) > 0) {
    console.log(`    📎 Uploading ADP resume in-memory: ${resumePayload.name}`);
    await fileInput.setInputFiles(resumePayload).catch((e) => console.log(`    ⚠️ Resume upload note: ${e.message}`));
    await page.waitForTimeout(2500);
  }

  // Handle <wfn-dropdown-list> custom portals (e.g. Country, State)
  const wfnDrops = page.locator('wfn-dropdown-list');
  const wfnCount = await wfnDrops.count().catch(() => 0);
  for (let i = 0; i < wfnCount; i++) {
    const dd = wfnDrops.nth(i);
    if (!(await dd.isVisible({ timeout: 500 }).catch(() => false))) continue;
    const meta = await dd.evaluate((el) => ({
      id: el.id || '',
      label: el.getAttribute('label-text') || el.getAttribute('aria-label') || '',
      val: el.getAttribute('value') || '',
    })).catch(() => ({ id: '', label: '', val: '' }));
    if (meta.val) continue;
    const answer = resolveAdpFieldDeterministic({ id: meta.id, label: meta.label }, profile);
    if (answer) {
      await fillAdpDropdown(page, dd, answer, meta.label || meta.id);
      await page.waitForTimeout(400);
    }
  }

  // Handle radiogroup questions using deterministic AWL-43949 rules + Claude fallback
  const radioGroups = page.locator('[role="radiogroup"]');
  const rgCount = await radioGroups.count().catch(() => 0);
  for (let i = 0; i < rgCount; i++) {
    const rg = radioGroups.nth(i);
    if (!(await rg.isVisible({ timeout: 500 }).catch(() => false))) continue;

    const info = await rg.evaluate((el) => {
      const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const collect = (root, out = []) => {
        out.push(root);
        for (const n of root.querySelectorAll ? root.querySelectorAll('*') : []) {
          if (n.shadowRoot) collect(n.shadowRoot, out);
        }
        return out;
      };
      const roots = collect(el);
      let checked = false;
      const opts = [];
      for (const r of roots) {
        if (r.querySelector?.('input[type="radio"]:checked, [role="radio"][aria-checked="true"], sdf-radio[checked]')) {
          checked = true;
        }
        for (const o of r.querySelectorAll?.('label, [role="radio"], sdf-radio, wfn-radio') || []) {
          const t = norm(o.innerText || o.textContent || o.getAttribute('aria-label') || o.getAttribute('label'));
          if (t && !opts.includes(t)) opts.push(t);
        }
      }
      let qText = '';
      const lblId = el.getAttribute('aria-labelledby');
      if (lblId) {
        const ref = document.getElementById(lblId);
        if (ref) qText = norm(ref.innerText);
      }
      if (!qText) {
        const box = el.closest('fieldset, [class*="question" i], [class*="form" i]') || el.parentElement;
        qText = norm(box?.innerText || el.getAttribute('aria-label') || '');
      }
      return { qText, opts, checked };
    }).catch(() => ({ qText: '', opts: [], checked: false }));

    if (info.checked) continue;
    let want = resolveAdpRadioDeterministic(info.qText, info.opts, profile);
    if (!want && info.qText) {
      want = await resolveAdpQuestionWithLlm(info.qText, info.opts, profile);
    }
    if (!want && info.opts.length > 0 && !/gender|race|ethnic|veteran|disability|hispanic/i.test(info.qText)) {
      want = info.opts[0];
    }
    if (!want) continue;

    const escaped = String(want).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const opt = rg.locator('label, [role="radio"], sdf-radio, wfn-radio').filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, 'i') }).first();
    const fallbackOpt = rg.locator('label, [role="radio"], sdf-radio, wfn-radio').filter({ hasText: new RegExp(escaped, 'i') }).first();
    const targetOpt = (await opt.isVisible({ timeout: 400 }).catch(() => false)) ? opt : fallbackOpt;
    if (await targetOpt.isVisible({ timeout: 600 }).catch(() => false)) {
      await targetOpt.click({ force: true }).catch(() => {});
      console.log(`    🔘 Radio "${info.qText.slice(0, 65)}..." -> "${want}" (opts=${JSON.stringify(info.opts)})`);
    } else {
      console.log(`    ⚠️ Radio "${info.qText.slice(0, 50)}" wanted "${want}" from opts=${JSON.stringify(info.opts)} — option not clickable`);
    }
  }

  const cssAttr = (v) => String(v || '').replace(/["\\]/g, '\\$&');
  for (const f of snapshot.fields) {
    if (f.type === 'file' || f.type === 'radiogroup' || f.value) continue;
    if (/PersonalAddress_(country|state)/i.test(f.id || '')) continue;
    const isCoreBasic = /PersonalAddress_(address_line1|city|postalCode)|desiredSalaryId/i.test(f.id || '');
    if (!f.required && !isCoreBasic) continue;
    const sel = f.id ? `[id="${cssAttr(f.id)}"]` : (f.name ? `[name="${cssAttr(f.name)}"]` : null);
    if (!sel) continue;
    const loc = page.locator(sel).first();

    let answer = resolveAdpFieldDeterministic(f, profile);
    if (!answer && f.required && (f.label || f.ariaLabel || f.placeholder)) {
      answer = await resolveAdpQuestionWithLlm(f.label || f.ariaLabel || f.placeholder, [], profile);
    }
    if (answer) {
      await fillAndVerifyInput(page, loc, answer, f.label || f.ariaLabel || f.id || f.name);
    }
  }
}

async function waitForAdpHydration(page, timeoutMs = 25000) {
  await page.waitForFunction(
    () => {
      if (document.querySelector('#recruitment_jobDescription_complete, #recruitment_jobDescription_apply, #recruitment_jobDescription_candidateApply, input:not([type="hidden"]), sdf-input, sdf-select, textarea, h1, h2')) {
        return true;
      }
      const btns = Array.from(document.querySelectorAll('button, sdf-button'));
      return btns.some((b) => {
        if (b.id === 'recruitment_header_joinTalentCommunity' || /onetrust|ot-sdk/i.test(b.id || '')) return false;
        if (b.closest('#onetrust-banner-sdk, #onetrust-consent-sdk')) return false;
        const txt = (b.innerText || '').trim();
        return txt.length > 2 && !/^(close|close menu|to manage your preferences, click here|accept all cookies)$/i.test(txt) && b.offsetParent !== null;
      });
    },
    null,
    { timeout: timeoutMs }
  ).catch(() => {});
  await page.waitForTimeout(2000);
}

async function runSingleAdpLink(context, profile, resumePayload, url, usedOtpCodes = []) {
  const page = await context.newPage();
  const trace = { profileScope: profile.scope, url, steps: [] };
  console.log(`\n============================================================`);
  console.log(`🔗 Target: ${url}`);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await waitForAdpHydration(page, 20000);

    // Dismiss OneTrust cookie banner if visible
    const cookieBtn = page.locator('#onetrust-accept-btn-handler').first();
    if (await cookieBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
      await cookieBtn.click().catch(() => {});
      await page.waitForTimeout(500);
    }

    trace.steps.push({ step: '0_landing', ...(await captureStepDom(page)) });

    // Step 1: Click Apply (or Complete Your Application if already started)
    const applyBtn = page.locator('#recruitment_jobDescription_apply, #recruitment_jobDescription_candidateApply, #recruitment_jobDescription_complete').first();
    if (!(await applyBtn.isVisible({ timeout: 10000 }).catch(() => false))) {
      console.log(`⚠️ No Apply button visible (job may be closed/expired) — skipping.`);
      return { page, trace, status: 'no_apply_button' };
    }
    await applyBtn.scrollIntoViewIfNeeded();
    await applyBtn.click();
    await page.waitForTimeout(3000);

    // Step 1b: Privacy Consent modal
    const consentBtn = page.locator('sdf-button, button').filter({ hasText: /consent\s*&\s*continue|accept\s*&\s*continue/i }).first();
    if (await consentBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      console.log(`🖱️ Clicking Privacy "Consent & Continue"...`);
      await consentBtn.click();
      await page.waitForTimeout(3500);
    }

    // Step 2: Guest / Login Gate
    const guestSnap = await captureStepDom(page);
    trace.steps.push({ step: '1_guest_gate', ...guestSnap });

    await fillAndVerifyInput(page, page.locator('#guestFirstName').first(), profile.firstName, 'guestFirstName');
    await fillAndVerifyInput(page, page.locator('#guestLastName').first(), profile.lastName, 'guestLastName');
    await fillAndVerifyInput(page, page.locator('#guestEmail').first(), profile.email, 'guestEmail');
    await fillAndVerifyInput(page, page.locator('#login_view_phone').first(), profile.phone, 'login_view_phone');

    const otpTriggerTime = Date.now();
    const continueBtn = page.locator('#recruitment_login_recaptcha, sdf-button:has-text("Continue"), button:has-text("Continue")').first();
    if (await continueBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      console.log(`🖱️ Clicking "Continue" (#recruitment_login_recaptcha)...`);
      await continueBtn.click();
      await page.waitForTimeout(5000);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    // Check if Guest Gate / Verification Code modal is up
    const idDialog = page.locator('#login_view_identifier_dialog');
    if (await idDialog.isVisible({ timeout: 3000 }).catch(() => false)) {
      console.log(`📧 [OTP Step 1] "Get your verification code" dialog is open.`);
      const sendBtn = idDialog.locator('sdf-button, button').filter({ hasText: /email|send|continue|next/i }).first();
      if (await sendBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        const txt = (await sendBtn.innerText().catch(() => 'Send')).trim();
        console.log(`🖱️ Clicking "${txt}" inside #login_view_identifier_dialog...`);
        await sendBtn.click();
        await page.waitForTimeout(3000);
      }
    }

    const otpDialog = page.locator('#login_view_show_opt_dialog');
    if (await otpDialog.isVisible({ timeout: 4000 }).catch(() => false)) {
      console.log(`🔐 [OTP Step 2] "Enter the Verification Code" dialog is open!`);
      const otpSnap = await captureStepDom(page);
      trace.steps.push({ step: '1c_otp_dialog', ...otpSnap });

      const cliOtp = process.argv.find((a) => a.startsWith('--otp='))?.split('=')[1];
      let resolvedOtp = cliOtp || '';
      if (!resolvedOtp) {
        const zohoOtp = await pollAdpZohoOtp({ email: profile.email, triggerTime: otpTriggerTime, timeoutMs: 60000, excludeCodes: usedOtpCodes });
        if (zohoOtp.found) {
          resolvedOtp = zohoOtp.code;
          usedOtpCodes.push(resolvedOtp);
        }
      }

      if (resolvedOtp) {
        const otpInput = otpDialog.locator('input#oneTimePassWord, input').first();
        await fillAndVerifyInput(page, otpInput, resolvedOtp, 'OTP Code');
        const verifyBtn = otpDialog.locator('sdf-button, button').filter({ hasText: /verify|continue|submit/i }).first();
        if (await verifyBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await verifyBtn.click();
          await otpDialog.waitFor({ state: 'hidden', timeout: 20000 }).catch(() => {});
        }
      } else {
        console.log(`⏸️ [Human Action Needed] Please enter the OTP sent to ${profile.email} in the headed browser (waiting up to 90s)...`);
        await otpDialog.waitFor({ state: 'hidden', timeout: 90000 }).catch(() => {});
      }
      await page.waitForTimeout(2500);
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    }

    // Step 3+: Walk wizard steps up to Review / Submit and STOP before Submit
    let lastHeadingSig = '';
    let sameStepCount = 0;
    for (let stepIdx = 2; stepIdx <= 8; stepIdx++) {
      await waitForAdpHydration(page, 25000);
      const snap = await captureStepDom(page);
      trace.steps.push({ step: `wizard_${stepIdx}`, ...snap });
      console.log(`\n📋 [Wizard Step ${stepIdx}] Headings=${JSON.stringify(snap.headings)} Fields=${snap.fields.length}`);
      if (snap.errors?.length) console.log(`   🚨 Errors/Highlighted: ${JSON.stringify(snap.errors)}`);
      for (const f of snap.fields) {
        console.log(`   - [${f.tag}:${f.type}] label="${f.label || f.ariaLabel || f.placeholder}" id="${f.id}" req=${f.required} val="${f.value}"`);
      }

      const sig = JSON.stringify(snap.headings.filter((h) => !/correct the information/i.test(h)));
      sameStepCount = sig === lastHeadingSig ? sameStepCount + 1 : 0;
      lastHeadingSig = sig;
      if (sameStepCount >= 2) {
        console.log(`⚠️ Stuck on same step ("${sig}") after 2 attempts — stopping cleanly for inspection.`);
        break;
      }

      if (await otpDialog.isVisible({ timeout: 500 }).catch(() => false)) {
        console.log(`ℹ️ OTP dialog still open — stopping wizard walk cleanly.`);
        break;
      }

      const submitBtn = page.locator('sdf-button, button').filter({ hasText: /^\s*(submit|submit application)\s*$/i }).first();
      if (await submitBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await fillAdpStepFields(page, profile, resumePayload);
        const reviewScreenshotBuf = await page.screenshot().catch(() => null);
        console.log(`📸 Captured in-memory review screenshot (${reviewScreenshotBuf ? reviewScreenshotBuf.length : 0} bytes, zero local disk write).`);
        console.log(`🛑 Reached final Submit screen ("${(await submitBtn.innerText().catch(() => 'Submit')).trim()}") — STOPPING per dry-run rule!`);
        break;
      }

      await fillAdpStepFields(page, profile, resumePayload);

      const nextBtn = page.locator('#recruitment_jobDescription_complete, sdf-button:not(#recruitment_login_recaptcha), button:not(#recruitment_login_recaptcha)').filter({
        hasText: /^\s*(complete your application|start your application|next|continue|save\s*&\s*continue|save\s+and\s+continue|review)\s*$/i,
      }).first();
      if (!(await nextBtn.isVisible({ timeout: 2000 }).catch(() => false))) {
        console.log(`ℹ️ No Next/Continue button visible on Wizard Step ${stepIdx} — stopping capture.`);
        break;
      }
      const nextText = (await nextBtn.innerText().catch(() => 'Next')).trim();
      console.log(`➡️ Clicking "${nextText}"...`);
      await nextBtn.click();
      await page.waitForTimeout(4000);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    return { page, trace, status: 'completed_dry_run' };
  } catch (err) {
    console.error(`❌ Error on ${url}: ${err.message}`);
    return { page, trace, status: 'error', error: err.message };
  }
}

async function main() {
  const awlId = process.argv.find((a) => a.startsWith('--awl-id='))?.split('=')[1] || 'AWL-43949';
  const profile = await fetchAdpClientProfile(awlId);
  if (profile.scope !== 'adp_only') throw new Error('Safety abort: profile must be adp_only');
  const resumePayload = await fetchResumeBuffer(profile.resumeUrl, profile.resumePath);

  const urlsData = JSON.parse(fs.readFileSync(URLS_PATH, 'utf8'));
  const startIdx = Number(process.argv.find((a) => a.startsWith('--start='))?.split('=')[1] ?? process.argv.find((a) => a.startsWith('--wf-idx='))?.split('=')[1] ?? 1);
  const count = Number(process.argv.find((a) => a.startsWith('--count='))?.split('=')[1] ?? 2);
  const targetUrls = urlsData.byHost.workforcenow.slice(startIdx, startIdx + count);

  console.log(`🚀 [ADP Multi-Link Run] (${profile.applywizzId}) ${profile.firstName} ${profile.lastName} <${profile.email}> | parsed phone: ${profile.phone}`);
  console.log(`📄 Resume: ${resumePayload ? resumePayload.name : 'none'} | Links: ${targetUrls.length} (start=${startIdx})`);

  const browser = await chromium.launch({ headless: false, args: ['--start-maximized'] });
  const reports = [];
  let lastPage = null;

  const usedOtpCodes = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    for (let i = 0; i < targetUrls.length; i++) {
      const res = await runSingleAdpLink(context, profile, resumePayload, targetUrls[i], usedOtpCodes);
      reports.push({ index: startIdx + i, status: res.status, error: res.error, ...res.trace });
      if (lastPage && !lastPage.isClosed()) await lastPage.close().catch(() => {});
      lastPage = res.page;
    }

    fs.writeFileSync(REPORT_PATH, JSON.stringify(reports, null, 2), 'utf8');
    console.log(`\n✅ Full ADP multi-link report written to ${REPORT_PATH}`);

    if (!process.argv.includes('--auto-close') && lastPage) {
      console.log(`👀 Keeping headed browser open for inspection (close the browser window or press Ctrl+C to exit)...`);
      await new Promise((resolve) => {
        browser.once('disconnected', resolve);
        lastPage.once('close', resolve);
      });
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

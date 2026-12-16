import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const URLS_PATH = path.join(__dirname, 'adp_urls.json');
const REPORT_PATH = path.join(__dirname, 'adp_flow_report.json');

/**
 * Recursively collect elements across document + open ShadowRoots + same-origin iframes.
 */
async function captureDeepDomSnapshot(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

    const collectRoots = (root, out = []) => {
      out.push(root);
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) collectRoots(el.shadowRoot, out);
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) collectRoots(el.contentDocument, out);
          } catch {}
        }
      }
      return out;
    };

    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const roots = collectRoots(document);
    const headings = [];
    const buttons = [];
    const fields = [];
    const dialogs = [];
    let shadowRootCount = 0;

    for (const root of roots) {
      if (root !== document) shadowRootCount++;

      for (const el of root.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, [class*="modal" i], [class*="dialog" i]')) {
        if (isVisible(el)) dialogs.push(norm(el.innerText || el.textContent).slice(0, 250));
      }

      for (const el of root.querySelectorAll('h1, h2, h3, h4, [role="heading"]')) {
        if (!isVisible(el)) continue;
        const txt = norm(el.textContent);
        if (txt && !headings.includes(txt)) headings.push(txt);
      }

      for (const el of root.querySelectorAll('button, a[role="button"], input[type="submit"], input[type="button"], [role="button"]')) {
        if (!isVisible(el)) continue;
        const txt = norm(el.textContent || el.value || el.getAttribute('aria-label'));
        if (!txt || txt.length > 100) continue;
        buttons.push({
          tag: el.tagName.toLowerCase(),
          text: txt,
          id: el.id || '',
          automationId: el.getAttribute('data-automation-id') || '',
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        });
      }

      for (const el of root.querySelectorAll('input:not([type="hidden"]), select, textarea, sdf-input, sdf-select, sdf-textarea, sdf-checkbox, sdf-radio, sdf-dropdown, [role="combobox"], [role="listbox"], [role="radiogroup"], [role="checkbox"]')) {
        if (!isVisible(el)) continue;
        let labelText = el.getAttribute('label') || '';
        if (!labelText && el.id && root.querySelector) {
          const lbl = root.querySelector(`label[for="${CSS.escape(el.id)}"]`) || document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) labelText = norm(lbl.textContent);
        }
        if (!labelText) {
          const parentLbl = el.closest?.('label');
          if (parentLbl) labelText = norm(parentLbl.textContent);
        }
        const options = el.tagName === 'SELECT'
          ? Array.from(el.options || []).map((o) => norm(o.textContent)).slice(0, 15)
          : [];
        fields.push({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || el.getAttribute('role') || '',
          id: el.id || '',
          name: el.getAttribute('name') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          placeholder: el.getAttribute('placeholder') || '',
          labelText,
          required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
          value: el.value !== undefined ? String(el.value).slice(0, 60) : '',
          options,
        });
      }
    }

    return {
      url: location.href,
      title: document.title,
      shadowRootCount,
      dialogs: dialogs.slice(0, 5),
      headings: headings.slice(0, 15),
      buttons: buttons.slice(0, 30),
      fields: fields.slice(0, 50),
      bodySnippet: norm(document.body?.innerText || '').slice(0, 700),
    };
  });
}

async function dismissCookieBanner(page) {
  const selectors = [
    '#onetrust-accept-btn-handler',
    '#onetrust-reject-all-handler',
    'button:has-text("Accept All")',
    'button:has-text("Accept Cookies")',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible({ timeout: 800 }).catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(500);
      return sel;
    }
  }
  return null;
}

async function runWorkforcenowFlow(context, url) {
  const page = await context.newPage();
  const xhrHits = [];
  page.on('response', (res) => {
    const u = res.url();
    if (/mascsr|recruitment|candidate|apply|questionnaire/i.test(u) && !/\.(js|css|png|svg|woff2?)(\?|$)/i.test(u)) {
      xhrHits.push({ status: res.status(), method: res.request().method(), url: u.slice(0, 140) });
    }
  });

  const steps = [];
  try {
    console.log(`\n🚀 [ADP Flow Capture] Navigating: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForSelector('#recruitment_jobDescription_apply, #recruitment_jobDescription_candidateApply, h1', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const cookieDismissed = await dismissCookieBanner(page);
    if (cookieDismissed) console.log(`🍪 Dismissed cookie banner (${cookieDismissed})`);

    const step0 = await captureDeepDomSnapshot(page);
    steps.push({ step: '0_landing', ...step0 });
    console.log(`📄 Step 0 (Landing): headings=${JSON.stringify(step0.headings)} buttons=${step0.buttons.map((b) => `${b.text}#${b.id}`).join(', ')}`);

    // Click primary Apply button (#recruitment_jobDescription_apply or candidateApply)
    const applyBtn = page.locator('#recruitment_jobDescription_apply, #recruitment_jobDescription_candidateApply').first();
    if (!(await applyBtn.isVisible({ timeout: 3000 }).catch(() => false))) {
      console.log(`⚠️ Apply button not visible on landing.`);
      return { url, steps, xhrHits: xhrHits.slice(0, 30) };
    }

    await applyBtn.scrollIntoViewIfNeeded();
    console.log(`🖱️ Clicking #recruitment_jobDescription_apply...`);
    await applyBtn.click();
    await page.waitForTimeout(4500);
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    const step1 = await captureDeepDomSnapshot(page);
    steps.push({ step: '1_after_apply_click', ...step1 });
    console.log(`📋 Step 1 (After Apply): url=${step1.url} headings=${JSON.stringify(step1.headings)}`);

    // Step 1b: Handle ADP Privacy Policy modal ("Consent & Continue") if shown
    const consentBtn = page.locator('sdf-button, button').filter({ hasText: /consent\s*&\s*continue|accept\s*&\s*continue/i }).first();
    if (await consentBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      console.log(`🖱️ Clicking Privacy Consent: "Consent & Continue"...`);
      await consentBtn.click();
      await page.waitForTimeout(4500);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      const step1b = await captureDeepDomSnapshot(page);
      steps.push({ step: '1b_after_consent', ...step1b });
      console.log(`📋 Step 1b (After Consent): url=${step1b.url}`);
      console.log(`   Headings: ${JSON.stringify(step1b.headings)}`);
      console.log(`   Buttons:  ${step1b.buttons.map((b) => `"${b.text}"#${b.id}`).join(', ')}`);
      console.log(`   Fields (${step1b.fields.length}):`);
      for (const f of step1b.fields) {
        console.log(`     - [${f.tag}:${f.type}] label="${f.labelText || f.ariaLabel || f.placeholder}" id="${f.id}" name="${f.name}" req=${f.required}`);
      }
      if (step1b.fields.length === 0) {
        console.log(`   Body snippet: ${step1b.bodySnippet.slice(0, 400)}`);
      }
    }

    // If there's a "Guest" / "Continue" / "Start" / "Next" button, click it to capture Step 2!
    const nextBtn = page.locator('sdf-button, button, a[role="button"]').filter({
      hasText: /apply as guest|continue without|guest|start application|continue|next|get started/i,
    }).first();
    if (await nextBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      const nextText = (await nextBtn.innerText().catch(() => '')).trim();
      console.log(`🖱️ Advancing Step 1 -> Step 2 via "${nextText}"...`);
      await nextBtn.click();
      await page.waitForTimeout(4500);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      const step2 = await captureDeepDomSnapshot(page);
      steps.push({ step: '2_after_continue', ...step2 });
      console.log(`📋 Step 2: headings=${JSON.stringify(step2.headings)} fields=${step2.fields.length}`);
      for (const f of step2.fields) {
        console.log(`     - [${f.tag}:${f.type}] label="${f.labelText || f.ariaLabel || f.placeholder}" id="${f.id}" name="${f.name}" req=${f.required}`);
      }
    }

    return { url, steps, xhrHits: xhrHits.slice(0, 40) };
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  const data = JSON.parse(fs.readFileSync(URLS_PATH, 'utf8'));
  const wfIdx = Number(process.argv.find((a) => a.startsWith('--wf-idx='))?.split('=')[1] ?? 0);
  const url = data.byHost.workforcenow[wfIdx];

  const browser = await chromium.launch({
    headless: false,
    args: ['--start-maximized'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const report = await runWorkforcenowFlow(context, url);
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n✅ Flow report saved to ${REPORT_PATH}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

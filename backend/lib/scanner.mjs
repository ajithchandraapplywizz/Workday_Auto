/**
 * scanner.mjs — Form field scanner
 *
 * Navigates to a job URL, discovers the application form,
 * extracts all fields (inputs, selects, textareas, custom dropdowns),
 * and writes a scan JSON.
 *
 * Discovery priority:
 * 1. data-automation-id
 * 2. label text
 * 3. id / name
 * 4. role
 * 5. css path fallback
 */

import { chromium } from './stealthBrowser.mjs';
import { writeFile, mkdir } from 'fs/promises';
import { resolve } from 'path';
import { discoverApplicationForm, detectATS, isWorkdayWizardVisible, isWorkdayJobPageMissing, isWorkdayAlreadyApplied } from './discovery.mjs';
import { handleWorkday } from './workday.mjs';
import { normalizeLabel } from './qaStore.mjs';
import { registerActiveBrowser, unregisterActiveBrowser, LEAN_CHROMIUM_ARGS } from './browserLifecycle.mjs';
import { normalizeWorkdayLocaleUrl } from './applicationHistory.mjs';

// ─── Submit button patterns ────────────────────────────────────────────────
const SUBMIT_PATTERNS = [
  /submit\s*application/i,
  /submit/i,
  /send\s*application/i,
  /apply\s*now/i,
  /complete\s*application/i,
];

export function isSubmitButton(text) {
  return SUBMIT_PATTERNS.some(p => p.test((text || '').trim()));
}

// ─── Slug helper ────────────────────────────────────────────────────────────
export function slugify(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const host = u.hostname.replace(/^(boards|job-boards|jobs|careers)\./, '').replace(/\..+$/, '');

    // Skip generic path segments that don't identify the job
    const skipParts = new Set(['jobs', 'embed', 'job_app', 'us', 'en', 'apply', 'job', 'careers', 'career', 'position', 'posting']);
    const isJobId = (p) => /^\d+$/.test(p) || /^[A-Z]\d{4,}/.test(p) || /^[0-9a-f]{8}(-[0-9a-f]{4}){0,3}/.test(p);
    const jobId = parts.find(p => isJobId(p)) || parts[parts.length - 1] || u.searchParams.get('token') || '';
    const company = parts.find(p => !skipParts.has(p.toLowerCase()) && !isJobId(p)) || host;

    const slug = `${company}-${jobId}`.replace(/[^a-z0-9-]/gi, '-').replace(/-+/g, '-').toLowerCase();
    return slug === '-' ? host : slug;
  } catch {
    return 'unknown-form';
  }
}

// ─── In-browser DOM Scanner ────────────────────────────────────────────────
export function discoverFieldsInDOM(container = document) {
  const root = container || document;
  const nodes = root.querySelectorAll(
    'input, select, textarea, [role="combobox"], [role="radiogroup"], [role="radio"], [role="checkbox"], [contenteditable="true"], [data-automation-id="select-widget"], [data-automation-id="selectWidget"], [data-automation-id="selectOne"], [data-automation-id*="select" i], button[aria-haspopup="listbox"], button[aria-haspopup="true"]'
  );

  function isVisible(el) {
    if (!el) return false;
    if (el.type === 'hidden') return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
  }

  function indexAmongSiblingsWithRole(el, role) {
    const siblings = Array.from(document.querySelectorAll(`[role="${role}"]`));
    return siblings.indexOf(el);
  }

  function cssPathOf(el) {
    if (!el || el.nodeType !== 1) return '';
    const path = [];
    let curr = el;
    while (curr && curr.nodeType === 1 && curr.tagName.toLowerCase() !== 'html') {
      let selector = curr.tagName.toLowerCase();
      if (curr.id) {
        selector += '#' + CSS.escape(curr.id);
        path.unshift(selector);
        break;
      }
      const autoId = curr.getAttribute('data-automation-id');
      if (autoId) {
        selector += `[data-automation-id="${CSS.escape(autoId)}"]`;
        path.unshift(selector);
        break;
      }
      let sib = curr;
      let nth = 1;
      while ((sib = sib.previousElementSibling)) {
        if (sib.tagName === curr.tagName) nth++;
      }
      if (nth !== 1) selector += `:nth-of-type(${nth})`;
      path.unshift(selector);
      curr = curr.parentElement;
    }
    return path.join(' > ');
  }

  function getLabelText(el) {
    // Priority: aria-labelledby > explicit <label for> > wrapping <label> > legend > preceding sibling text > aria-label > placeholder
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/)
        .map(id => document.getElementById(id)?.textContent?.trim())
        .filter(Boolean).join(' ');
      if (text) return text;
    }

    if (el.id) {
      const forLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (forLabel) return forLabel.textContent.trim();
    }

    const wrapping = el.closest('label');
    if (wrapping) return wrapping.textContent.trim();

    const legend = el.closest('fieldset')?.querySelector('legend');
    if (legend) return legend.textContent.trim();

    const prev = el.previousElementSibling;
    if (prev && (prev.tagName === 'LABEL' || prev.tagName === 'SPAN' || prev.tagName === 'DIV')) {
      const txt = prev.textContent.trim();
      if (txt && txt.length < 120) return txt;
    }

    const parent = el.parentElement;
    if (parent) {
      const textNode = Array.from(parent.childNodes).find(n => n.nodeType === 3 && n.textContent.trim());
      if (textNode) return textNode.textContent.trim();
      const parentLabel = parent.querySelector('label, [class*="label"], [data-automation-id*="label"]');
      if (parentLabel && parentLabel !== el) {
        const txt = parentLabel.textContent.trim();
        if (txt && txt.length < 120) return txt;
      }
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel.trim();

    if (el.placeholder) return el.placeholder.trim();

    const autoId = el.getAttribute('data-automation-id') || '';
    const idOrName = el.id || el.name || autoId;
    if (idOrName) {
      const clean = idOrName
        .replace(/^(name--|address--|phoneNumber--|legalName--)/, '')
        .replace(/--/g, ' ')
        .replace(/([A-Z])/g, ' $1')
        .replace(/_/g, ' ')
        .trim();
      if (clean) return clean.charAt(0).toUpperCase() + clean.slice(1);
    }

    return null;
  }

  function normalizeText(label) {
    return (label || '')
      .toLowerCase()
      .replace(/[^\w\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function resolveStableKey(el) {
    // Priority: automation-id > label text > id/name > role
    const automationId = el.getAttribute('data-automation-id')
      || el.closest('[data-automation-id]')?.getAttribute('data-automation-id');
    if (automationId) return `aid:${automationId}`;

    const label = getLabelText(el);
    if (label) return `label:${normalizeText(label)}`;

    if (el.id) return `id:${el.id}`;
    if (el.name) return `name:${el.name}`;

    const role = el.getAttribute('role');
    if (role) return `role:${role}:${indexAmongSiblingsWithRole(el, role)}`;

    return `fallback:${cssPathOf(el)}`;
  }

  function isRequired(el) {
    if (el.required || el.getAttribute('aria-required') === 'true') return true;
    if (Boolean(el.getAttribute('data-automation-id')?.toLowerCase().includes('required'))) return true;
    const container = el.closest('[data-automation-id*="formField"], [data-automation-id*="FormField"], fieldset, .field, div[class*="field"]');
    if (container) {
      if (container.getAttribute('aria-required') === 'true') return true;
      if (Boolean(container.querySelector('.required, .asterisk, [aria-required="true"], abbr[title*="required" i], [data-automation-id*="required" i], [class*="required" i], [class*="asterisk" i], [class*="mandatory" i]'))) return true;
      const label = container.querySelector('label, [data-automation-id*="label"]');
      if (label && /\*/.test(label.textContent || '')) return true;
    }
    return false;
  }

  function getCurrentValue(el) {
    if (el.type === 'checkbox' || el.getAttribute('role') === 'checkbox') {
      return el.checked || el.getAttribute('aria-checked') === 'true';
    }
    if (el.type === 'radio' || el.getAttribute('role') === 'radio') {
      return el.checked || el.getAttribute('aria-checked') === 'true';
    }
    const selected = el.querySelector?.('[data-automation-id="selectedItem"], [data-automation-id="promptOption"]')
      || el.closest('[data-automation-id]')?.querySelector('[data-automation-id="selectedItem"]');
    if (selected && (selected.textContent || '').trim()) return selected.textContent.trim();
    const role = el.getAttribute('role');
    if (role === 'combobox' || el.getAttribute('aria-haspopup') || el.getAttribute('data-automation-id') === 'select-widget') {
      return (el.innerText || el.textContent || el.value || '').trim();
    }
    return el.value ?? el.textContent?.trim() ?? '';
  }

  function detectControlTypeInDOM(el) {
    if (!el) return 'free-text';
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute?.('role') || '').toLowerCase();
    const autoId = (el.getAttribute?.('data-automation-id') || '').toLowerCase();
    const ariaHasPopup = (el.getAttribute?.('aria-haspopup') || '').toLowerCase();
    const placeholder = (el.getAttribute?.('placeholder') || el.placeholder || '').toLowerCase();
    const type = (el.type || '').toLowerCase();

    // 1. native-select
    if (tag === 'select') return 'native-select';

    // 2. custom-dropdown (combobox / listbox / select widget)
    if (
      role === 'combobox' ||
      ariaHasPopup === 'listbox' ||
      ariaHasPopup === 'true' ||
      autoId === 'select-widget' ||
      autoId === 'selectwidget' ||
      autoId === 'selectone' ||
      autoId === 'select-one' ||
      Boolean(el.closest?.('[data-automation-id="select-widget"], [data-automation-id="selectWidget"], [data-automation-id="selectOne"]'))
    ) {
      return 'custom-dropdown';
    }

    // 3. checkbox-group
    if (role === 'checkbox' || type === 'checkbox') {
      return 'checkbox-group';
    }

    // 4. radio-group
    if (role === 'radio' || role === 'radiogroup' || type === 'radio') {
      return 'radio-group';
    }

    // 5. date-picker
    const isDatePlaceholder = /(mm\/dd\/yyyy|dd\/mm\/yyyy|yyyy\/mm\/dd|mm\/yyyy|dd-mm-yyyy|mm-dd-yyyy|\bmm\b.*\byyyy\b)/i.test(placeholder);
    const hasCalendarAdjacent = Boolean(
      el.parentElement?.querySelector?.('button[aria-label*="calendar" i], button[data-automation-id*="date" i], svg[data-icon="calendar"], [data-automation-id*="dateSection"]')
    );
    const isDateAutoId = autoId.includes('date') || autoId.includes('datesection');
    if (type === 'date' || isDatePlaceholder || hasCalendarAdjacent || isDateAutoId) {
      return 'date-picker';
    }

    // 6. free-text
    return 'free-text';
  }

  function classifyFieldType(el) {
    const role = el.getAttribute('role');
    if (role === 'combobox') return 'select';
    if (role === 'checkbox') return 'checkbox';
    if (role === 'radiogroup' || role === 'radio') return 'radio';
    const autoId = (el.getAttribute('data-automation-id') || '').toLowerCase();
    if (autoId === 'select-widget' || autoId === 'selectwidget' || autoId === 'selectone' || autoId === 'select-one') return 'select';
    if (el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-haspopup') === 'true') return 'select';
    if (el.tagName.toLowerCase() === 'select') return 'select';
    if (el.tagName.toLowerCase() === 'textarea') return 'textarea';
    if (el.type) return el.type === 'select-one' ? 'select' : el.type;
    if (el.getAttribute('contenteditable') === 'true') return 'contenteditable';
    return 'text';
  }

  const fields = [];
  for (const el of nodes) {
    const automationId = el.getAttribute('data-automation-id')
      || el.closest('[data-automation-id]')?.getAttribute('data-automation-id')
      || '';
    if (automationId === 'beecatcher' || el.name === 'website') continue;
    const type = classifyFieldType(el);
    const isCustomSelect = /select-?widget|select-?one/i.test(automationId) || el.getAttribute('aria-haspopup') === 'listbox';
    if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type) && !isCustomSelect) continue;
    if (!isVisible(el)) continue;
    const key = resolveStableKey(el);
    const label = getLabelText(el) || '';
    const id = el.id || '';
    const name = el.name || '';
    const controlType = detectControlTypeInDOM(el);

    let selector = '';
    if (el.id) selector = `#${CSS.escape(el.id)}`;
    else if (automationId) selector = `[data-automation-id="${CSS.escape(automationId)}"]`;
    else if (el.name) selector = `${el.tagName.toLowerCase()}[name="${CSS.escape(el.name)}"]`;
    else selector = cssPathOf(el);

    const field = {
      key,
      id: id || automationId || name || key,
      name,
      automationId,
      selector,
      label,
      required: isRequired(el),
      value: getCurrentValue(el),
      type,
      controlType,
      disabled: Boolean(el.disabled || el.readOnly),
    };

    if (type === 'select' || controlType === 'custom-dropdown') {
      if (el.tagName.toLowerCase() === 'select') {
        field.options = Array.from(el.options || []).map(o => ({
          value: o.value,
          text: o.textContent.trim(),
        })).filter(o => o.value !== '');
      } else {
        const container = el.closest('[data-automation-id*="formField"], [role="group"], fieldset') || el.parentElement;
        const liveOpts = container ? container.querySelectorAll('[role="option"], [data-automation-id="promptOption"]') : [];
        if (liveOpts.length > 0) {
          field.options = Array.from(liveOpts).map(o => ({
            value: o.getAttribute('data-value') || o.textContent.trim(),
            text: o.textContent.trim()
          })).filter(o => o.text);
        } else {
          // Standard Workday option enums based on field label
          const norm = (label || '').toLowerCase();
          let stdOpts = [];
          if (/how did you hear|source/i.test(norm) && !/phone|device|code/i.test(norm)) {
            stdOpts = ['LinkedIn', 'Indeed', 'Glassdoor', 'Other'];
          } else if (/phone\s*(device)?\s*type|device\s*type/i.test(norm)) {
            stdOpts = ['Mobile', 'Landline', 'Home', 'Work'];
          } else if (/^country/i.test(norm.replace(/\*+/g, '').trim())) {
            stdOpts = ['United States of America', 'Canada', 'United Kingdom', 'India', 'Australia'];
          } else if (/country.*phone.*code|phone.*country.*code/i.test(norm)) {
            stdOpts = ['United States of America (+1)', 'Canada (+1)', 'United Kingdom (+44)', 'India (+91)'];
          } else if (/gender|sex/i.test(norm)) {
            stdOpts = ['Male', 'Female', 'Decline to self-identify'];
          } else if (/hispanic|latino/i.test(norm)) {
            stdOpts = ['Yes', 'No', 'Decline to self-identify'];
          } else if (/veteran/i.test(norm)) {
            stdOpts = ['I am not a protected veteran', 'I identify as one or more of the classifications of protected veteran', 'I do not wish to self-identify'];
          } else if (/disability/i.test(norm)) {
            stdOpts = ['Yes, I have a disability, or have a history/record of having a disability', 'No, I do not have a disability, or have a history/record of having a disability', 'I do not wish to answer'];
          } else if (/authorized|authorization|sponsorship|visa|over\s*18|age|previously|former|prior|non-compete|convicted|felony|agree|consent|certify/i.test(norm) || /^(are you|have you|will you|do you|is your|were you|did you|can you)\b/i.test(norm)) {
            stdOpts = ['Yes', 'No'];
          }
          if (stdOpts.length > 0) {
            field.options = stdOpts.map(t => ({ value: t, text: t }));
          }
        }
      }
    }

    if (controlType === 'checkbox-group') {
      const group = el.closest('fieldset, [role="group"], [data-automation-id*="formField"], [data-automation-id*="question"]') || el.parentElement;
      if (group) {
        const cbs = group.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
        if (cbs.length > 0) {
          field.options = Array.from(cbs).map(cb => {
            const lbl = cb.id ? document.querySelector(`label[for="${CSS.escape(cb.id)}"]`) : cb.closest('label');
            return {
              value: cb.value || '',
              text: (lbl ? lbl.textContent.trim() : cb.getAttribute('aria-label') || cb.value || '').replace(/\s+/g, ' ').trim(),
              checked: Boolean(cb.checked || cb.getAttribute('aria-checked') === 'true')
            };
          }).filter(o => o.text);
        }
      }
    }

    if (type === 'radio' && el.name) {
      const radios = document.querySelectorAll(`input[name="${CSS.escape(el.name)}"]`);
      field.options = Array.from(radios).map(r => {
        const lbl = document.querySelector(`label[for="${CSS.escape(r.id)}"]`);
        return { value: r.value, text: lbl ? lbl.textContent.trim() : r.value };
      });
    }

    if (type === 'file') {
      field.accept = el.getAttribute('accept') || '';
    }

    fields.push(field);
  }

  // Dedupe by stable key
  const seen = new Set();
  const deduped = [];
  for (const f of fields) {
    if (!f.key || seen.has(f.key)) continue;
    seen.add(f.key);
    deduped.push(f);
  }
  return deduped;
}

// ─── Public discoverFields (Works with Playwright Page or DOM container) ───
export async function discoverFields(pageOrContainer = (typeof document !== 'undefined' ? document : null), selector = '[data-automation-id="formContent"], form, body') {
  if (pageOrContainer && typeof pageOrContainer.evaluate === 'function') {
    return await pageOrContainer.evaluate(({ fnString, sel }) => {
      const evalFn = new Function('container', `return (${fnString})(container);`);
      let container = document;
      if (sel && typeof sel === 'string') {
        container = document.querySelector(sel) || document;
      }
      return evalFn(container);
    }, { fnString: discoverFieldsInDOM.toString(), sel: selector });
  }

  if (typeof document !== 'undefined') {
    return discoverFieldsInDOM(pageOrContainer || document);
  }

  return [];
}

// ─── Scan a form ────────────────────────────────────────────────────────────
export async function scanForm(url, { formsDir, browser: existingBrowser, context: existingContext, page: existingPage, keepOpen = false, workdayEmail, workdayPassword, mode = 'signin', profile = null, headless = true } = {}) {
  console.log(`🔍 Scanning: ${url}`);
  const outDir = formsDir || resolve(process.cwd(), 'forms');
  await mkdir(outDir, { recursive: true });

  const ownBrowser = !existingBrowser;
  const browser = existingBrowser || await chromium.launch({
    headless: Boolean(headless),
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || 'chromium',
    args: LEAN_CHROMIUM_ARGS,
  });
  if (ownBrowser) {
    registerActiveBrowser(browser, { role: 'scan' });
  }
  const context = existingContext || (existingBrowser ? await browser.newContext() : await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'America/New_York',
  }));
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  }).catch(() => {});
  const page = existingPage || await context.newPage();

  try {
    // Sanitize foreign Workday locale prefixes (/es/, /fr/, /de/, etc.) to /en-US/ before navigation
    const sanitizedUrl = typeof url === 'string' ? normalizeWorkdayLocaleUrl(url) : url;
    const currentUrl = page.url();
    if (!currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('data:')) {
      await page.goto(sanitizedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // Patiently wait for loading spinner / progress bar / skeleton to detach
      try {
        await page.waitForSelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i], div[data-automation-id*="skeleton" i]', { state: 'detached', timeout: 15000 });
      } catch {}
      try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch { /* partial load OK */ }
      // Ensure page text has actually hydrated and appeared before checking if missing
      await page.waitForFunction(() => {
        const t = (document.body?.innerText || '').trim();
        const hasApply = Boolean(
          document.querySelector('a[data-automation-id*="apply" i], button[data-automation-id*="apply" i], a[data-automation-id="adventureButton"], a[data-automation-id="continueApplication"], button[data-automation-id="continueApplication"], [data-automation-id="jobPostingApplyButton"]') ||
          Array.from(document.querySelectorAll('a, button')).some(el => /^\s*(apply|apply now|apply for this job|continue application)\s*$/i.test((el.textContent || '').trim()))
        );
        const hasWizard = Boolean(
          document.querySelector('button[data-automation-id="pageFooterNextButton"], input[data-automation-id="legalNameSection_firstName"]') || Array.from(document.querySelectorAll('button')).some(b => /save\s*(?:and|&)\s*continue/i.test(b.textContent || ''))
        );
        const hasExpired = /(?:doesn'?t|does not) exist|expired|not found|\b(?:error\s*)?404\b|closed|filled|no longer available/i.test(t);
        return hasApply || hasWizard || hasExpired || t.length > 150;
      }, { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1000).catch(() => {});
    }

    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
      console.log(`   ❌ [Scanner] Page closed during initial navigation (dead/expired target): ${url}`);
      return {
        url,
        original_url: url,
        jobMissing: true,
        jobExpired: true,
        reason: 'job_expired_or_not_found',
        field_count: 0,
        fields: [],
        submit_buttons: [],
      };
    }

    if (await isWorkdayAlreadyApplied(page)) {
      console.log(`   ℹ️ [Scanner] Candidate has ALREADY APPLIED to this job — skipping scan: ${url}`);
      return {
        url: page.url(),
        original_url: url,
        jobMissing: false,
        jobExpired: false,
        alreadyApplied: true,
        reason: 'already_applied',
        title: await page.title().catch(() => ''),
        scanned_at: new Date().toISOString(),
        field_count: 0,
        fields: [],
        submit_buttons: [],
      };
    }

    if (await isWorkdayJobPageMissing(page)) {
      console.log(`   ❌ [Scanner] Job page does not exist (dead/expired URL) — skipping: ${url}`);
      return {
        url: page.url(),
        original_url: url,
        jobMissing: true,
        reason: 'job_expired_or_not_found',
        field_count: 0,
        fields: [],
        submit_buttons: [],
      };
    }

    const ats = detectATS(url);
    let formUrl = url;

    // Step 1: Discover application form (clicks Apply -> Use My Last Application / Apply Manually on Workday)
    const isScanRun = profile?._isSubmitter !== true && profile?._isSubmission !== true;
    if (isScanRun && profile && typeof profile === 'object') {
      profile._isScanning = true;
    }
    console.log(`   Discovering application form for ${ats}...`);
    const foundForm = await discoverApplicationForm(page, url, { mode, profile, isScan: isScanRun });
    if (foundForm && typeof foundForm === 'object' && foundForm.ok === false) {
      if (foundForm.reason === 'already_applied') {
        console.log(`   ℹ️ [Scanner] Candidate has ALREADY APPLIED to this job: ${url}`);
        return {
          url: page.url(),
          original_url: url,
          jobMissing: false,
          jobExpired: false,
          alreadyApplied: true,
          reason: 'already_applied',
          title: await page.title().catch(() => ''),
          scanned_at: new Date().toISOString(),
          field_count: 0,
          fields: [],
          submit_buttons: [],
        };
      }
      console.log(`   ❌ Job unapplyable / expired: ${foundForm.reason} (${foundForm.message})`);
      return {
        url: page.url(),
        original_url: url,
        jobMissing: true,
        jobExpired: true,
        reason: foundForm.reason || 'job_expired',
        title: await page.title().catch(() => ''),
        scanned_at: new Date().toISOString(),
        field_count: 0,
        fields: [],
        submit_buttons: [],
      };
    }
    if (foundForm) formUrl = typeof foundForm === 'string' ? foundForm : page.url();

    // Stage 1 (Scan Mode) strictly uses Apply Manually / Use My Last Application, never Autofill with Resume.
    // Only invoke Autofill with Resume upload handler when NOT in scan mode.
    const isScanOnlyMode = Boolean(
      isScanRun || mode === 'scan' || mode === 'scanner' || mode === 'interactive'
      || profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint || profile?._scanMode
    );
    if (!isScanOnlyMode) {
      try {
        const { handleAutofillWithResumeUpload } = await import('./engine.mjs');
        await handleAutofillWithResumeUpload(page, profile || {});
      } catch {}
    }

    // Step 2: Authenticate if Workday
    if (ats === 'workday') {
      if (await isWorkdayWizardVisible(page)) {
        console.log('   Already on Workday application form wizard — skipping authentication.');
        try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
        await page.waitForTimeout(600).catch(() => {});
        try {
          await page.waitForSelector('input:not([type="hidden"]), select, textarea, [data-automation-id*="formField"]', { timeout: 15000 });
        } catch {}
      } else {
        console.log(`   Authenticating on Workday (${mode} mode) before scanning form fields...`);
        const authOk = await handleWorkday(page, {
          email: workdayEmail,
          password: workdayPassword,
          mode,
          profile,
        });

        if (authOk === 'already_applied' || await isWorkdayAlreadyApplied(page)) {
          console.log(`   ℹ️ [Scanner] Candidate has ALREADY APPLIED to this job after auth: ${url}`);
          return {
            url: page.url(),
            original_url: url,
            jobMissing: false,
            jobExpired: false,
            alreadyApplied: true,
            reason: 'already_applied',
            title: await page.title().catch(() => ''),
            scanned_at: new Date().toISOString(),
            field_count: 0,
            fields: [],
            submit_buttons: [],
          };
        }

        const isAuthFailed = !authOk ||
          authOk === 'auth_failed' ||
          authOk === 'mailbox_not_connected' ||
          authOk === false ||
          (typeof authOk === 'object' && (authOk.isZohoNotConnected || authOk.status === 'zoho_not_connected' || authOk.status === 'auth_failed' || authOk.reason === 'zoho mail not connected' || authOk.reason === 'mailbox_not_connected' || authOk.success === false));

        if (isAuthFailed) {
          const isZohoIssue = authOk === 'mailbox_not_connected' || Boolean(authOk?.isZohoNotConnected || authOk?.status === 'zoho_not_connected' || authOk?.reason === 'zoho mail not connected' || authOk?.reason === 'mailbox_not_connected');
          const reasonLabel = isZohoIssue ? 'zoho mail not connected' : 'auth_failed';
          console.log(`   ⚠️  Workday authentication was not completed (${reasonLabel}) — skipping premature gateway scan.`);
          return {
            url: page.url(),
            original_url: url,
            title: await page.title().catch(() => ''),
            scanned_at: new Date().toISOString(),
            field_count: 0,
            fields: [],
            submit_buttons: [],
            authFailed: true,
            authReason: reasonLabel,
            isZohoNotConnected: isZohoIssue,
          };
        }

        try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
        await page.waitForTimeout(600).catch(() => {});
        try {
          await page.waitForSelector('input:not([type="hidden"]), select, textarea, [data-automation-id*="form"], [data-automation-id*="page"], [data-automation-id*="Section"], button[data-automation-id="pageFooterNextButton"]', { timeout: 15000 });
        } catch {}
      }
      formUrl = page.url();
    }

    const pageTitle = await page.title();

    // Extract all form fields via updated discovery priority
    let fields = await discoverFields(page);
    if (fields.length === 0) {
      await page.waitForTimeout(2500).catch(() => {});
      fields = await discoverFields(page);
    }

    // Detect submit buttons
    const submitButtons = await page.evaluate(() => {
      const buttons = [];
      document.querySelectorAll('button, input[type="submit"], a.btn, [role="button"]').forEach(el => {
        const text = el.textContent.trim() || el.value || '';
        if (text && text.length < 50) {
          buttons.push({ text, type: el.tagName.toLowerCase(), selector: el.id ? `#${el.id}` : '' });
        }
      });
      return buttons;
    });

    // Detect Yes/No button questions (Ashby pattern)
    const buttonQuestions = await page.evaluate(() => {
      const questions = [];
      const labels = document.querySelectorAll('label');
      labels.forEach(label => {
        const container = label.closest('[class*="field"], [class*="question"], [class*="Field"]') || label.parentElement;
        if (!container) return;
        const buttons = container.querySelectorAll('button');
        const btnTexts = Array.from(buttons).map(b => b.textContent.trim());
        if (btnTexts.includes('Yes') && btnTexts.includes('No')) {
          questions.push({
            id: label.htmlFor || `btn_q_${questions.length}`,
            label: label.textContent.trim(),
            type: 'yes-no-button',
            options: ['Yes', 'No'],
          });
        }
      });
      return questions;
    });

    const scan = {
      url: formUrl,
      original_url: url,
      title: pageTitle,
      scanned_at: new Date().toISOString(),
      field_count: fields.length + buttonQuestions.length,
      fields: [...fields, ...buttonQuestions],
      submit_buttons: submitButtons.map(b => ({
        ...b,
        blocked: isSubmitButton(b.text),
      })),
    };

    const slug = slugify(url);
    const outPath = resolve(outDir, `${slug}-scan.json`);
    await writeFile(outPath, JSON.stringify(scan, null, 2));
    console.log(`✅ Scan complete: ${scan.field_count} fields detected`);
    console.log(`📄 Written to: ${outPath}`);
    console.log(`\nField summary:`);
    scan.fields.forEach((f, i) => {
      const req = f.required ? ' *' : '';
      console.log(`  ${i + 1}. [${f.type}] ${f.label || f.id}${req}`);
    });

    if (!keepOpen) {
      await context.close().catch(() => {});
      if (ownBrowser) {
        unregisterActiveBrowser(browser);
        await browser.close().catch(() => {});
      }
    }
    return scan;

  } catch (err) {
    console.error(`❌ Scan failed: ${err.message}`);
    if (!keepOpen) {
      await context.close().catch(() => {});
      if (ownBrowser) {
        unregisterActiveBrowser(browser);
        await browser.close().catch(() => {});
      }
    }

    if (err?.message?.includes('Target page, context or browser has been closed') || page?.isClosed?.()) {
      console.warn(`   ⚠️ [Scanner] Target page/browser closed during scan — treating as dead/expired URL: ${url}`);
      return {
        url,
        original_url: url,
        jobMissing: true,
        jobExpired: true,
        reason: 'job_expired_or_not_found',
        field_count: 0,
        fields: [],
        submit_buttons: [],
      };
    }
    throw err;
  }
}

/**
 * Detect explicit control type for an element or scanned field object.
 * Returns: 'native-select' | 'custom-dropdown' | 'checkbox-group' | 'radio-group' | 'date-picker' | 'free-text'
 */
export function detectControlType(elOrField = {}) {
  if (!elOrField) return 'free-text';

  // If already tagged, respect it
  if (elOrField.controlType) return elOrField.controlType;

  const tag = String(elOrField.tagName || elOrField.tag || '').toLowerCase();
  const role = String(elOrField.role || (typeof elOrField.getAttribute === 'function' ? elOrField.getAttribute('role') : '') || '').toLowerCase();
  const autoId = String(
    elOrField.automationId ||
    elOrField.dataAutomationId ||
    (typeof elOrField.getAttribute === 'function' ? elOrField.getAttribute('data-automation-id') : '') ||
    ''
  ).toLowerCase();
  const ariaHasPopup = String(
    (typeof elOrField.getAttribute === 'function' ? elOrField.getAttribute('aria-haspopup') : elOrField.ariaHasPopup) || ''
  ).toLowerCase();
  const placeholder = String(
    elOrField.placeholder ||
    (typeof elOrField.getAttribute === 'function' ? elOrField.getAttribute('placeholder') : '') ||
    ''
  ).toLowerCase();
  const type = String(
    elOrField.type ||
    elOrField.inputType ||
    (typeof elOrField.getAttribute === 'function' ? elOrField.getAttribute('type') : '') ||
    ''
  ).toLowerCase();

  if (tag === 'select' || type === 'select-one') return 'native-select';

  if (
    role === 'combobox' ||
    role === 'listbox' ||
    ariaHasPopup === 'listbox' ||
    ariaHasPopup === 'true' ||
    autoId.includes('select-widget') ||
    autoId.includes('selectwidget') ||
    autoId.includes('selectone') ||
    autoId.includes('select-one') ||
    autoId.includes('prompt') ||
    (typeof elOrField.closest === 'function' && Boolean(elOrField.closest('[data-automation-id="select-widget"], [data-automation-id="selectWidget"], [data-automation-id="selectOne"]')))
  ) {
    return 'custom-dropdown';
  }

  if (role === 'checkbox' || type === 'checkbox' || type === 'checkbox-group') {
    return 'checkbox-group';
  }

  if (role === 'radio' || role === 'radiogroup' || type === 'radio' || type === 'radio-group') {
    return 'radio-group';
  }

  const isDatePlaceholder = /(mm\/dd\/yyyy|dd\/mm\/yyyy|yyyy\/mm\/dd|mm\/yyyy|dd-mm-yyyy|mm-dd-yyyy|\bmm\b.*\byyyy\b)/i.test(placeholder);
  const isDateAutoId = autoId.includes('date') || autoId.includes('datesection');
  if (type === 'date' || isDatePlaceholder || isDateAutoId) {
    return 'date-picker';
  }

  return 'free-text';
}


/**
 * discovery.mjs — Workday-only link intake and form discovery
 *
 * Validates Workday career URLs, reads targets.txt, and navigates
 * from JD page to the application wizard.
 */

import { readFile } from 'fs/promises';

const WORKDAY_HOST_RE = /(^|\.)myworkdayjobs\.com$/i;

// ─── Workday URL validation ─────────────────────────────────────────────────
export function isWorkdayUrl(url) {
  try {
    const u = new URL(url);
    return WORKDAY_HOST_RE.test(u.hostname) || /workday/i.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Parse any Workday career host: {tenant}.{wdN}.myworkdayjobs.com
 * Supports wd1, wd3, wd5, wd12, wd108, and future wd* platforms.
 * @returns {{ tenant: string, platform: string, hostname: string }|null}
 */
export function detectWorkdayTenant(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    const match = hostname.match(/^([^.]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
    if (match) {
      return {
        tenant: match[1].toLowerCase(),
        platform: match[2].toLowerCase(),
        hostname,
      };
    }
    if (/(^|\.)myworkdayjobs\.com$/i.test(hostname)) {
      return {
        tenant: hostname.split('.')[0],
        platform: '',
        hostname,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Tenant slug only (visa, synechron, td). Same YAML for every wd* platform. */
export function getWorkdayTenant(url) {
  return detectWorkdayTenant(url)?.tenant || 'unknown';
}

export function getWorkdayPlatform(url) {
  return detectWorkdayTenant(url)?.platform || '';
}

/**
 * Extract company name from Workday career URL.
 * Rule: Starting word before the first '.' in the hostname (e.g., motorolasolutions.wd5... -> motorolasolutions).
 * Everything after '.' is discarded.
 * @param {string} url
 * @returns {string}
 */
export function extractWorkdayCompanyName(url) {
  if (!url) return '';
  try {
    const raw = String(url).trim();
    const hostname = raw.includes('://')
      ? new URL(raw).hostname
      : raw.split('/')[0];
    const firstPart = (hostname.split('.')[0] || '').toLowerCase().trim();
    return firstPart;
  } catch {
    return '';
  }
}

/**
 * @param {string} line
 * @returns {{ url: string, company?: string }|null}
 */
export function parseTargetLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx > 0) {
    return {
      url: trimmed.slice(0, pipeIdx).trim(),
      company: trimmed.slice(pipeIdx + 1).trim() || undefined,
    };
  }
  return { url: trimmed };
}

/**
 * @param {string} url
 * @returns {{ valid: boolean, reason?: string }}
 */
export function validateWorkdayUrl(url) {
  if (!url) return { valid: false, reason: 'missing URL' };
  try {
    new URL(url);
  } catch {
    return { valid: false, reason: 'invalid URL syntax' };
  }
  if (!isWorkdayUrl(url)) {
    return { valid: false, reason: 'not a Workday career URL (myworkdayjobs.com required)' };
  }
  return { valid: true };
}

/**
 * @param {string} filePath
 * @returns {Promise<Array<{ url: string, company?: string }>>}
 */
export async function readTargetsFile(filePath) {
  return readJobLinksFile(filePath);
}

/**
 * Load today's job dump (CSV or txt). Pulls every Workday URL from the file.
 * Accepts: one URL per line, url|company, or any CSV row that contains a myworkdayjobs.com link.
 * @returns {Promise<Array<{ url: string, company?: string }>>}
 */
export async function readJobLinksFile(filePath) {
  const content = await readFile(filePath, 'utf-8');
  const results = [];
  const seen = new Set();
  const urlRe = /https?:\/\/[^\s,"']+\.myworkdayjobs\.com[^\s,"']*/gi;

  const add = (url, company) => {
    const clean = String(url || '').replace(/[)\].,;]+$/g, '').trim();
    const check = validateWorkdayUrl(clean);
    if (!check.valid) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ url: clean, company: company || undefined });
  };

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const found = trimmed.match(urlRe) || [];
    if (found.length) {
      let company = '';
      const parts = trimmed.split(',').map((p) => p.replace(/^"|"$/g, '').trim());
      if (parts.length >= 2 && !/myworkdayjobs\.com/i.test(parts[1] || '')) {
        company = parts[1];
      }
      for (const raw of found) add(raw, company);
      continue;
    }

    const parsed = parseTargetLine(trimmed);
    if (parsed) add(parsed.url, parsed.company);
  }

  return results;
}

// ─── ATS Detection (Workday-only) ──────────────────────────────────────────
export function detectATS(url) {
  return isWorkdayUrl(url) ? 'workday' : 'unsupported';
}

/**
 * Genuine Workday authentication error banner check (e.g. "Invalid user name or password").
 * @param {import('playwright').Page} page
 * @returns {Promise<string|null>}
 */
export async function getWorkdayAuthErrorMessage(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return null;
  return await page.evaluate(() => {
    const errorEls = Array.from(document.querySelectorAll(
      '[data-automation-id="errorMessage"], [role="alert"], .error-message, [data-automation-id*="error" i], div[class*="error" i]'
    ));
    for (const el of errorEls) {
      if (el.offsetParent === null && el.getClientRects().length === 0) continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      if (
        lower.includes('invalid user name or password') ||
        lower.includes('invalid username or password') ||
        lower.includes('incorrect password') ||
        lower.includes('wrong password') ||
        lower.includes('account has been locked') ||
        lower.includes('account is locked') ||
        lower.includes('temporarily locked') ||
        lower.includes('too many failed attempts') ||
        lower.includes('user already exists') ||
        lower.includes('already registered')
      ) {
        return text;
      }
    }
    return null;
  }).catch(() => null);
}

/**
 * Workday 404 / expired job posting — strictly verified via DOM.
 * NEVER returns true if an Apply button exists or page is actively loading.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function isWorkdayJobPageMissing(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return true;
  return await page.evaluate(() => {
    // 1. If an Apply or Continue Application button is visible in the DOM, it is 100% NOT missing/expired
    const hasApply = Boolean(
      document.querySelector('a[data-automation-id*="apply" i], button[data-automation-id*="apply" i], a[data-automation-id="adventureButton"], a[data-automation-id="continueApplication"], button[data-automation-id="continueApplication"], [data-automation-id="jobPostingApplyButton"]') ||
      Array.from(document.querySelectorAll('a, button')).some(el => /^\s*(apply|apply now|apply for this job|continue application)\s*$/i.test((el.textContent || '').trim()))
    );
    if (hasApply) return false;

    // 2. If page is actively loading or spinning, do not declare missing
    const hasSpinner = Boolean(
      document.querySelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i], div[data-automation-id*="skeleton" i]')
    );
    if (hasSpinner) return false;

    // 3. If multi-step wizard is active, not missing
    const hasWizard = Boolean(
      document.querySelector('button[data-automation-id="pageFooterNextButton"], input[data-automation-id="legalNameSection_firstName"]') || Array.from(document.querySelectorAll('button')).some(b => /save\s*(?:and|&)\s*continue/i.test(b.textContent || ''))
    );
    if (hasWizard) return false;

    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 20) return false; // Still empty / loading, do not jump to conclusion

    const hasNotExist = /the page you are looking (?:for )?(?:doesn'?t|does not) exist/i.test(text)
      || /page (?:you are looking (?:for )?)?(?:doesn'?t|does not) exist/i.test(text)
      || /(?:doesn'?t|does not) exist/i.test(text)
      || /we couldn'?t find the page/i.test(text)
      || /page not found/i.test(text)
      || /\b(?:error\s*)?404\b/i.test(text);
    const hasFilledOrExpired = /this job (?:posting )?(?:has (?:been )?)?(?:filled|closed|expired|removed|inactive)/i.test(text)
      || /(?:job|position|requisition) (?:you(?:'re| are) looking for )?(?:is )?no longer (?:available|open)/i.test(text)
      || /position (?:has been )?filled/i.test(text)
      || /no longer accepting applications/i.test(text)
      || /posting has expired/i.test(text)
      || /job has expired/i.test(text)
      || /job (?:is no longer|has expired|not found|does not exist)/i.test(text);

    return hasNotExist || hasFilledOrExpired;
  }).catch(() => false);
}

/**
 * Workday "Already Applied" check — strictly verified via DOM.
 * Detects whether this candidate has previously applied to this job.
 * CRITICAL RULE: If the page is currently on an active wizard form (e.g. Save and Continue,
 * progress bar, form inputs, resume drop zone), it is IMPOSSIBLE to be "Already Applied".
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function isWorkdayAlreadyApplied(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return false;
  return await page.evaluate(() => {
    // 0. ABSOLUTE HARD GUARD: Candidate Home (/userHome) is a general candidate portal,
    // NOT a job posting or application confirmation for this specific job!
    const pageUrl = (typeof window !== 'undefined' && window.location?.href) ? window.location.href : '';
    if (/\/userHome\b/i.test(pageUrl)) {
      return false;
    }

    // 0a. ABSOLUTE HARD GUARD: If on an active application wizard step, the candidate
    // is actively applying! Workday NEVER renders the wizard form (Save and Continue,
    // progress steps, form questions, resume uploaders) if already applied.
    const allButtons = Array.from(document.querySelectorAll('button, a[role="button"]'));
    // Note: Do NOT match generic 'back' button as wizard navigation! Only forward wizard steps:
    const hasWizardNavBtn = allButtons.some(b => {
      const txt = (b.textContent || '').trim().toLowerCase();
      return (
        txt === 'save and continue' ||
        txt === 'save & continue' ||
        txt === 'save and next' ||
        txt === 'review and submit'
      );
    });

    const hasWizardDomElement = Boolean(
      document.querySelector(
        'button[data-automation-id="bottom-navigation-next-button"], ' +
        'button[data-automation-id="pageFooterNextButton"], ' +
        'button[data-automation-id="saveAndContinue"], ' +
        'button[data-automation-id="next-button"], ' +
        'div[data-automation-id="file-upload-drop-zone"], ' +
        '[data-automation-id="progressBarActiveStep"], ' +
        '[data-automation-id="myInformationPage"], ' +
        '[data-automation-id="myExperiencePage"], ' +
        '[data-automation-id="applicationQuestionsPage"], ' +
        '[data-automation-id="voluntaryDisclosuresPage"], ' +
        '[data-automation-id="reviewPage"]'
      )
    );

    // 0a. Check for explicit "Already Applied" text across the entire page body FIRST
    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
    const hasExplicitAlreadyAppliedText = (
      /you(?:'ve|\s+have)?\s+already\s+applied\b/i.test(bodyText) ||
      /already\s+applied\s+(?:for|to|on)\s+this\s+(?:job|position|role)\b/i.test(bodyText) ||
      /you(?:'ve|\s+have)?\s+already\s+submitted\s+(?:an?|your)\s+application\b/i.test(bodyText) ||
      /application\s+(?:has\s+already\s+been|is\s+already)\s+submitted\b/i.test(bodyText) ||
      /we\s+have\s+already\s+received\s+your\s+application\b/i.test(bodyText) ||
      /duplicate\s+application\s+detected\b/i.test(bodyText) ||
      /already\s+submitted\s+an\s+application\b/i.test(bodyText)
    );

    // If explicit already-applied text is present, return true regardless of background elements
    if (hasExplicitAlreadyAppliedText) {
      return true;
    }

    // If an active wizard is present without any already applied message, candidate is NOT already applied
    if (hasWizardNavBtn || hasWizardDomElement) {
      return false;
    }

    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest?.('[hidden], [aria-hidden="true"], [style*="display: none" i], [style*="display:none" i]')) return false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        } catch {}
      }
      return true;
    };

    // 1. Data-automation-id tags specifically signaling already applied
    const appliedDataEl = document.querySelector(
      '[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"], [data-automation-id="applicationAlreadySubmitted"], [data-automation-id="duplicateApplication"]'
    );
    if (appliedDataEl && isVisible(appliedDataEl)) {
      return true;
    }

    // 2. Buttons or badges where the text is explicitly "Applied", "Already Applied", or "Previously Applied"
    // Must be a dedicated button/badge where the Apply button normally sits
    const actionElements = Array.from(document.querySelectorAll('button, div[role="button"], div[role="status"], [class*="badge" i], [class*="status" i]'));
    const hasAppliedAction = actionElements.some(el => {
      if (!isVisible(el)) return false;
      const txt = (el.textContent || '').trim();
      return /^\s*(applied|already applied|previously applied)\s*$/i.test(txt);
    });
    if (hasAppliedAction) return true;

    // 3. Document alert / banner / heading checks — strictly inspect alert or header containers
    // NEVER match instructional/conditional warnings like:
    // "Once your application has been submitted, you will not be able to update your resume..."
    const alertContainers = Array.from(document.querySelectorAll(
      '[role="alert"], [data-automation-id*="alert" i], [data-automation-id*="banner" i], [data-automation-id="errorMessage"], h1, h2, h3, [data-automation-id="pageHeader"], [data-automation-id="compositeHeader"]'
    ));

    for (const container of alertContainers) {
      if (!isVisible(container)) continue;
      const text = (container.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;

      // Disregard any conditional/advisory text
      if (
        /once (?:your|the) application/i.test(text) ||
        /after (?:your|the) application/i.test(text) ||
        /when (?:your|the) application/i.test(text) ||
        /before (?:submitting|your)/i.test(text) ||
        /will not be able to update/i.test(text) ||
        /ensure you have provided/i.test(text)
      ) {
        continue;
      }

      if (
        /you(?:'ve|\s+have)?\s+already\s+applied\b/i.test(text) ||
        /already\s+applied\s+(?:for|to)\s+this\s+(?:job|position)\b/i.test(text) ||
        /you(?:'ve|\s+have)?\s+already\s+submitted\s+(?:an?|your)\s+application\b/i.test(text) ||
        /application\s+has\s+already\s+been\s+submitted\b/i.test(text) ||
        /we\s+have\s+already\s+received\s+your\s+application\b/i.test(text) ||
        /duplicate\s+application\s+detected\b/i.test(text)
      ) {
        return true;
      }
    }

    return false;
  }).catch(() => false);
}

const WORKDAY_WIZARD_SELECTORS = [
  'button[data-automation-id="pageFooterNextButton"]',
  'button[data-automation-id="bottom-navigation-next-button"]',
  'button[data-automation-id="next-button"]',
  'button[data-automation-id="saveAndContinue"]',
  'button:has-text("Save and Continue")',
  'button:has-text("Save & Continue")',
  'button:has-text("Save and Next")',
  'input[data-automation-id="legalNameSection_firstName"]',
  'input[id*="legalName--firstName"]',
  'input[name*="legalName--firstName"]',
  'input[data-automation-id="legalNameSection_lastName"]',
  'input[id*="legalName--lastName"]',
  'input[name*="legalName--lastName"]',
  'input[data-automation-id="phone-number"]',
  'input[data-automation-id="addressSection_addressLine1"]',
  'input[data-automation-id*="addressLine" i]',
  'input[data-automation-id*="postalAddress" i]',
  'input[data-automation-id*="postalCode" i]',
  'div[data-automation-id="file-upload-drop-zone"]',
  'div[data-automation-id*="resume" i]',
  '[data-automation-id="contactInformationSection"]',
  '[data-automation-id="myInformationPage"]',
  '[data-automation-id="myExperiencePage"]',
  '[data-automation-id="applicationQuestionsPage"]',
  '[data-automation-id="voluntaryDisclosuresPage"]',
  '[data-automation-id="reviewPage"]',
].join(', ');

const CONTINUE_APPLICATION_SELECTORS = [
  'a[data-automation-id="continueApplication"]',
  'button[data-automation-id="continueApplication"]',
  'a[data-automation-id="continueApplicationButton"]',
  'button[data-automation-id="continueApplicationButton"]',
  'a[data-automation-id="continueButton"]',
  'button[data-automation-id="continueButton"]',
  'a:has-text("Continue Application")',
  'button:has-text("Continue Application")',
  '[role="menuitem"]:has-text("Continue Application")',
  'a:has-text("Continue application")',
  'button:has-text("Continue application")',
];

/** True when the multi-step application wizard is visible (not JD / login / Create Account). */
export async function isWorkdayWizardVisible(page) {
  if (!page || typeof page.$ !== 'function') return false;
  const url = typeof page.url === 'function' ? page.url() : '';
  if (/\/login(?:\?|$)/i.test(url)) return false;

  // 1. Always check for login, registration, or Social SSO screen FIRST.
  // Workday renders Create Account / Sign In at /apply/applyManually and /apply/useMyLastApplication!
  const isAuth = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest?.('[hidden], [aria-hidden="true"], [style*="display: none" i], [style*="display:none" i]')) return false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        } catch {}
      }
      return el.offsetParent !== null;
    };

    const authSelectors = [
      'input[data-automation-id="emailAddress"]',
      'input[data-automation-id="email"]',
      'input[data-automation-id="password"]',
      'input[data-automation-id="verifyPassword"]',
      'input[type="password"]',
      'button[data-automation-id="SignInWithEmailButton"]',
      'button[data-automation-id="SignUpWithEmailButton"]',
      'button[data-automation-id="signInSubmitButton"]',
      'button[data-automation-id="createAccountSubmitButton"]',
      'button[data-automation-id="createAccountLink"]',
      'button[data-automation-id="signInLink"]',
      '[data-automation-id="createAccountTab"]',
      '[data-automation-id="signInTab"]',
      'button[data-automation-id="createAccountButton"]',
      'button[data-automation-id="signInButton"]',
    ];

    for (const sel of authSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        if (isVisible(el)) return true;
      }
    }

    const buttons = Array.from(document.querySelectorAll('button, a[role="button"]'));
    for (const b of buttons) {
      if (!isVisible(b)) continue;
      const t = (b.textContent || '').trim().toLowerCase();
      const inNav = !!b.closest('nav, header, [role="navigation"], [role="banner"]');
      if (!inNav && (
        t === 'sign in with email' ||
        t === 'sign up with email' ||
        t === 'sign in with mail' ||
        t === 'sign up with mail' ||
        t === 'continue with email' ||
        t === 'continue with mail' ||
        t === 'create account' ||
        t === 'sign in'
      )) {
        return true;
      }
    }

    const activeStep = document.querySelector('[data-automation-id="progressBarActiveStep"], [data-automation-id*="wizardStep"][aria-current="step"], [data-automation-id*="currentStep"], li.active, [aria-selected="true"]');
    if (activeStep && /create\s*account|sign\s*in|log\s*in/i.test(activeStep.textContent || '')) {
      return true;
    }

    const headings = Array.from(document.querySelectorAll('h1, h2, h3, [data-automation-id="pageHeader"], [data-automation-id="step-title"]'));
    if (headings.some((h) => isVisible(h) && /^(create\s*account|sign\s*in|create\s*account\s*[\/\-]\s*sign\s*in|sign\s*in\s*to\s*your\s*account)$/i.test((h.textContent || '').trim()))) {
      return true;
    }

    if (/^(create\s*account|sign\s*in)$/i.test((document.title || '').trim())) {
      return true;
    }

    return false;
  }).catch(() => false);

  if (isAuth) return false;

  // 2. Check if active progress step is explicitly one of the authenticated form steps
  const hasAuthenticatedActiveStep = await page.evaluate(() => {
    const activeStep = document.querySelector(
      '[data-automation-id="progressBarActiveStep"], [data-automation-id*="wizardStep"][aria-current="step"], ' +
      '[data-automation-id*="currentStep"], nav[aria-label*="progress" i] [aria-current="step"], ol li.active, ul li.active, [aria-current="step"], [aria-current="page"]'
    );
    if (!activeStep) return false;
    const t = (activeStep.textContent || '').trim();
    return /\b(autofill\s*with\s*resume|use\s*my\s*last\s*application|my\s*information|my\s*experience|application\s*questions|voluntary\s*disclosures|self\s*identify|review)\b/i.test(t);
  }).catch(() => false);

  if (Boolean(hasAuthenticatedActiveStep)) return true;

  // 3. Check for genuine application wizard controls (Save and Continue, legalName, etc.)
  const el = await page.$(WORKDAY_WIZARD_SELECTORS).catch(() => null);
  if (el && await el.isVisible().catch(() => false)) return true;

  // 4. Direct Apply / No-Auth detection (e.g., guest apply with no auth inputs):
  // Must verify genuine wizard elements (Save and Continue or legalName), never bare inputs
  const isApplyPath = /\/apply|\/job-apply|\/application/i.test(url);
  if (isApplyPath && !isAuth) {
    const hasWizardInput = await page.$('input[data-automation-id="legalNameSection_firstName"], button[data-automation-id="pageFooterNextButton"], button[data-automation-id="bottom-navigation-next-button"], div[data-automation-id="file-upload-drop-zone"]').catch(() => null);
    if (hasWizardInput && await hasWizardInput.isVisible().catch(() => false)) return true;
  }

  return false;
}

/**
 * Click "Continue Application" when a draft exists (JD page or Manage menu).
 * @returns {Promise<boolean>} true if a continue control was clicked
 */
export async function clickContinueApplicationIfPresent(page) {
  if (await isWorkdayWizardVisible(page)) return false;

  for (const sel of CONTINUE_APPLICATION_SELECTORS) {
    try {
      const els = await page.$$(sel);
      for (const el of els) {
        if (!await el.isVisible().catch(() => false)) continue;
        if (await isInNavOrHeader(el)) continue;
        const text = (await el.textContent().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (!/continue\s*application/i.test(text) && !/continueApplication/i.test(sel)) continue;
        console.log(`   Found draft resume control: "${text || 'Continue Application'}" — clicking...`);
        await el.click({ force: true }).catch(() => el.evaluate((node) => node.click()));
        await page.waitForTimeout(2000).catch(() => {});
        try { await page.waitForLoadState('domcontentloaded', { timeout: 15000 }); } catch {}
        return true;
      }
    } catch {}
  }

  const viaDom = await page.evaluate(() => {
    const isVisible = (el) => {
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && (el.offsetParent !== null || el.getClientRects().length > 0);
    };
    const inNav = (el) => !!el.closest('nav, header, [role="navigation"], [role="banner"]');
    const nodes = Array.from(document.querySelectorAll('a, button, [role="button"], [role="menuitem"]'));
    const target = nodes.find((el) => {
      if (!isVisible(el) || inNav(el)) return false;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const autoId = el.getAttribute('data-automation-id') || '';
      return /^continue\s*application$/i.test(t)
        || autoId === 'continueApplication'
        || autoId === 'continueApplicationButton';
    });
    if (!target) return null;
    target.click();
    return (target.textContent || '').replace(/\s+/g, ' ').trim() || 'Continue Application';
  }).catch(() => null);

  if (viaDom) {
    console.log(`   Found draft resume control via DOM: "${viaDom}" — clicked`);
    await page.waitForTimeout(2000).catch(() => {});
    try { await page.waitForLoadState('domcontentloaded', { timeout: 15000 }); } catch {}
    return true;
  }

  const manageBtn = page.locator('button, [role="button"]').filter({ hasText: /^manage$/i }).first();
  if (await manageBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
    if (!(await isInNavOrHeader(manageBtn).catch(() => false))) {
      await manageBtn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(800).catch(() => {});
      const menuItem = page.locator('[role="menuitem"], li, a, button').filter({ hasText: /^Continue Application$/i }).first();
      if (await menuItem.isVisible({ timeout: 2000 }).catch(() => false)) {
        console.log('   Opening Manage menu → Continue Application...');
        await menuItem.click({ force: true }).catch(() => {});
        await page.waitForTimeout(2000).catch(() => {});
        try { await page.waitForLoadState('domcontentloaded', { timeout: 15000 }); } catch {}
        return true;
      }
    }
  }

  return false;
}

/**
 * Enter the application wizard from JD / draft / apply URL (DOM-only).
 * @returns {Promise<{ entered: boolean, method: string }>}
 */
export async function ensureWorkdayApplicationWizard(page, { mode = 'signin', profile = null, applywizzId = null } = {}) {
  if (await isWorkdayWizardVisible(page)) {
    return { entered: true, method: 'already-on-wizard' };
  }

  const continued = await clickContinueApplicationIfPresent(page);
  if (continued) {
    try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
    await page.waitForTimeout(1000).catch(() => {});
    if (await isWorkdayWizardVisible(page)) {
      return { entered: true, method: 'continue-application' };
    }
  }

  await discoverApplicationForm(page, page.url(), { mode, profile, applywizzId });
  try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
  await page.waitForTimeout(1000).catch(() => {});

  if (await isWorkdayWizardVisible(page)) {
    return { entered: true, method: continued ? 'continue-then-apply' : 'apply-button' };
  }

  const retried = await clickContinueApplicationIfPresent(page);
  if (retried && await isWorkdayWizardVisible(page)) {
    return { entered: true, method: 'continue-application-retry' };
  }

  // Mandatory Refresh Fallback: If fields/wizard not displaying post-navigation/login, reload page once to trigger Workday client hydration
  if (!await isWorkdayWizardVisible(page)) {
    await dismissAuthPopupIfInPageExists(page).catch(() => false);
    const hasInPageAuth = await page.$([
      'input[data-automation-id="email"]:visible',
      'input[data-automation-id="password"]:visible',
      'input[type="password"]:visible',
      'button[data-automation-id="signInSubmitButton"]:visible',
      'button[data-automation-id="createAccountLink"]:visible',
      'button[data-automation-id="signInLink"]:visible',
      'button[data-automation-id="SignInWithEmailButton"]:visible',
      'button[data-automation-id="SignUpWithEmailButton"]:visible',
    ].join(', ')).catch(() => null);

    if (hasInPageAuth) {
      return { entered: false, requiresAuth: true, method: 'in-page-auth' };
    }

    if (!hasInPageAuth) {
      const utilityBtn = await page.$('button[data-automation-id="utilityButtonSignIn"], a[data-automation-id="utilityButtonSignIn"]').catch(() => null);
      if (utilityBtn && await utilityBtn.isVisible().catch(() => false)) {
        const isApplyOrLoginPath = /\/apply|\/login|autofill|applyManually/i.test(page.url());
        if (!isApplyOrLoginPath) {
          console.log('   🔓 [ensureWorkdayApplicationWizard] Header "Sign In" button present — opening authentication modal...');
          await humanAuthClick(page, utilityBtn, { postDelayMin: 1200, postDelayMax: 1800 });
          if (await page.$('input[data-automation-id="password"], input[type="password"]')) {
            return { entered: false, requiresAuth: true, method: 'utility-signin' };
          }
        }
      }
    }

    console.log('   🔄 [ensureWorkdayApplicationWizard] Wizard fields not displaying — refreshing page to trigger Workday client hydration...');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(3000).catch(() => {});
    if (await isWorkdayWizardVisible(page)) {
      return { entered: true, method: 'post-refresh-wizard' };
    }
    const postRefreshContinued = await clickContinueApplicationIfPresent(page);
    if (postRefreshContinued && await isWorkdayWizardVisible(page)) {
      return { entered: true, method: 'post-refresh-continue' };
    }
  }

  return { entered: false, method: 'none' };
}

// ─── Check if an element is inside a nav or header ─────────────────────────
export async function isInNavOrHeader(el) {
  if (!el || typeof el.evaluate !== 'function') return false;
  return await el.evaluate(node => {
    const selfAutoId = (node.getAttribute?.('data-automation-id') || '').toLowerCase();
    const selfText = (node.textContent || '').trim().toLowerCase();
    if (selfAutoId.includes('apply') || selfAutoId.includes('adventure') || /^apply(\\s+now)?$/i.test(selfText)) return false;
    let cur = node;
    while (cur && cur !== document.body) {
      const tag = cur.tagName?.toLowerCase();
      const role = cur.getAttribute?.('role')?.toLowerCase();
      const autoId = cur.getAttribute?.('data-automation-id')?.toLowerCase() || '';
      if (
        tag === 'nav' || tag === 'header' ||
        role === 'navigation' || role === 'banner' ||
        autoId === 'header' || autoId === 'navbar' || autoId === 'pageheader' || autoId === 'top-nav'
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    const rect = node.getBoundingClientRect();
    if (rect.top < 70 && rect.bottom < 85) {
      const inMainOrDialog = node.closest('main, [role="main"], [role="dialog"], .modal, form, [data-automation-id*="page"]');
      if (!inMainOrDialog) return true;
    }
    return false;
  }).catch(() => false);
}

// ─── Pre-scan page & modal elements to detect gateway state ────────────────
export async function prescanGatewayElements(page) {
  return await page.evaluate(() => {
    const isVisibleEl = (el) => {
      if (!el) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest?.('[hidden], [aria-hidden="true"], [style*="display: none" i], [style*="display:none" i]')) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      return el.offsetParent !== null;
    };
    const modalSel = '[role="dialog"], .modal, [data-automation-id*="modal" i], [data-automation-id*="dialog" i]';
    const authControlSel = 'input[type="email"], input[type="password"], input[data-automation-id*="email" i], input[data-automation-id*="password" i], button[data-automation-id*="signIn" i], button[data-automation-id*="createAccount" i], button[data-automation-id*="SignIn" i], button[data-automation-id*="SignUp" i]';
    const visibleModals = Array.from(document.querySelectorAll(modalSel)).filter(isVisibleEl);
    const modal = visibleModals.find((m) => Array.from(m.querySelectorAll(authControlSel)).some(isVisibleEl)) || null;
    const root = modal || document;

    const inputs = Array.from(root.querySelectorAll('input:not([type="hidden"]), textarea'));
    const buttons = Array.from(root.querySelectorAll('button, a, [role="button"]'));

    const hasEmailInput = inputs.some(i => {
      const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
      const nameOrId = (i.name || i.id || '').toLowerCase();
      const type = (i.type || '').toLowerCase();
      return (type === 'email' || autoId.includes('email') || autoId.includes('username') || nameOrId.includes('email') || nameOrId.includes('username')) && i.offsetParent !== null;
    });

    const hasPasswordInput = inputs.some(i => {
      const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
      const nameOrId = (i.name || i.id || '').toLowerCase();
      const isVerify = autoId.includes('verify') || nameOrId.includes('verify') || (i.placeholder || '').toLowerCase().includes('verify');
      return (i.type === 'password' || autoId.includes('password')) && !isVerify && i.offsetParent !== null;
    });

    const hasVerifyPassword = inputs.some(i => {
      const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
      const nameOrId = (i.name || i.id || '').toLowerCase();
      const isVerify = autoId.includes('verify') || nameOrId.includes('verify') || (i.placeholder || '').toLowerCase().includes('verify');
      return isVerify && i.offsetParent !== null;
    });

    const ssoWithEmailBtn = buttons.some(b => {
      const t = (b.textContent || '').trim().toLowerCase();
      const autoId = (b.getAttribute('data-automation-id') || '').toLowerCase();
      const isSocialProvider = /\b(google|apple|linkedin|facebook|microsoft|github)\b/i.test(t);
      if (isSocialProvider) return false;
      return (
        autoId === 'signinwithemailbutton' ||
        autoId === 'signupwithemailbutton' ||
        t === 'sign in with email' ||
        t === 'sign up with email' ||
        t === 'sign in with mail' ||
        t === 'sign up with mail' ||
        t === 'continue with email' ||
        t === 'continue with mail' ||
        t === 'log in with email' ||
        t.includes('sign in with email') ||
        t.includes('sign up with email') ||
        t.includes('sign in with mail') ||
        t.includes('sign up with mail')
      ) && b.offsetParent !== null;
    });

    const hasSocialSSO = buttons.some(b => {
      const t = (b.textContent || '').trim().toLowerCase();
      return (t.includes('google') || t.includes('apple') || t.includes('linkedin')) && b.offsetParent !== null;
    });

    const hasUtilitySignIn = buttons.some(b => {
      const autoId = b.getAttribute('data-automation-id') || '';
      return (autoId === 'utilityButtonSignIn' || (b.textContent || '').trim().toLowerCase() === 'sign in') && b.offsetParent !== null;
    });

    const hasCreateAccountBtn = buttons.some(b => {
      const t = (b.textContent || '').trim().toLowerCase();
      const autoId = b.getAttribute('data-automation-id') || '';
      return (t === 'create account' || autoId === 'createAccountLink' || autoId === 'createAccountSubmitButton' || autoId === 'createAccountTab') && b.offsetParent !== null;
    });

    const hasSignInUnderCreateAccount = buttons.some(b => {
      const t = (b.textContent || '').trim().toLowerCase();
      const autoId = b.getAttribute('data-automation-id') || '';
      const inNav = !!b.closest('nav, header, [role="navigation"], [role="banner"]');
      const isSubmit = autoId === 'signInSubmitButton' || b.getAttribute('type') === 'submit';
      return (t === 'sign in' || autoId === 'signInLink' || autoId === 'signInTab') && !inNav && !isSubmit && b.offsetParent !== null;
    });

    const stepperActiveAuth = Boolean(
      document.querySelector('[aria-current="step"], .active, [data-automation-id="progressBarActiveStep"]') &&
      /create\s*account|sign\s*in/i.test(document.querySelector('[aria-current="step"], .active, [data-automation-id="progressBarActiveStep"]')?.textContent || '')
    ) || (
      /create\s*account\s*[\/\-]\s*sign\s*in/i.test(document.body?.innerText || '') &&
      /my\s*information/i.test(document.body?.innerText || '') &&
      !document.querySelector('button[data-automation-id="pageFooterNextButton"], input[data-automation-id="legalNameSection_firstName"]')
    );

    const isAuthGateway = hasPasswordInput || hasVerifyPassword || ssoWithEmailBtn || hasCreateAccountBtn || hasSignInUnderCreateAccount || stepperActiveAuth;
    const hasWizardFields = !isAuthGateway && !!(
      document.querySelector([
        'button[data-automation-id="pageFooterNextButton"]',
        'button[data-automation-id="bottom-navigation-next-button"]',
        'input[data-automation-id="legalNameSection_firstName"]',
        'input[id*="legalName--firstName"]',
        'input[name*="legalName--firstName"]',
        'input[data-automation-id="phone-number"]',
      ].join(', '))
    );

    const hasApplyBtn = buttons.some(b => {
      const autoId = b.getAttribute('data-automation-id') || '';
      const t = (b.textContent || '').trim().toLowerCase();
      const inNav = !!b.closest('nav, header, [role="navigation"], [role="banner"]');
      return !inNav && (autoId === 'adventureButton' || autoId === 'applyButton' || autoId === 'jobPostingApplyButton' || t === 'apply' || t === 'apply now' || t === 'apply for this job') && b.offsetParent !== null;
    });

    const hasContinueApplicationBtn = buttons.some(b => {
      const autoId = b.getAttribute('data-automation-id') || '';
      const t = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const inNav = !!b.closest('nav, header, [role="navigation"], [role="banner"]');
      return !inNav && (autoId === 'continueApplication' || autoId === 'continueApplicationButton' || t === 'continue application') && b.offsetParent !== null;
    });

    const hasForgotPasswordBtn = buttons.some(b => {
      const autoId = b.getAttribute('data-automation-id') || '';
      const t = (b.textContent || '').trim().toLowerCase();
      return (t.includes('forgot') || autoId === 'forgotPasswordLink') && b.offsetParent !== null;
    });

    const hasResetPasswordBtn = buttons.some(b => {
      const autoId = b.getAttribute('data-automation-id') || '';
      const t = (b.textContent || '').trim().toLowerCase();
      return (t.includes('reset password') || autoId === 'resetPasswordButton') && b.offsetParent !== null;
    });

    return {
      hasActiveModal: !!modal,
      hasWizardFields,
      hasApplyBtn,
      hasContinueApplicationBtn,
      hasEmailInput,
      hasPasswordInput,
      hasVerifyPassword,
      hasSocialSSO,
      hasUtilitySignIn,
      hasSignInWithEmailBtn: ssoWithEmailBtn,
      hasCreateAccountBtn,
      hasSignInUnderCreateAccount,
      hasForgotPasswordBtn,
      hasResetPasswordBtn,
      hasStepperAuth: stepperActiveAuth,
    };
  }).catch(() => ({}));
}

// ─── Adaptive Gateway Handler post-Apply ───────────────────────────────────
function gatewayLog(...args) {
  if (process.env.VERBOSE_LOGS === 'true') {
    console.log(...args);
  }
}

// ─── Human-like pacing, clicking & typing (strictly for login/auth stage) ───
export async function humanAuthPause(page, minMs = 300, maxMs = 700) {
  if (!page || typeof page.waitForTimeout !== 'function') return;
  const delay = Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
  await page.waitForTimeout(delay).catch(() => {});
}

export async function humanAuthClick(page, el, { postDelayMin = 650, postDelayMax = 1150 } = {}) {
  if (!el) return false;
  if (typeof el.scrollIntoViewIfNeeded === 'function') {
    await el.scrollIntoViewIfNeeded().catch(() => {});
  }
  await humanAuthPause(page, 250, 450);

  let clicked = false;
  if (page?.mouse && typeof el.boundingBox === 'function') {
    try {
      const box = await el.boundingBox();
      if (box && box.width > 0 && box.height > 0) {
        const x = box.x + box.width * (0.35 + Math.random() * 0.3);
        const y = box.y + box.height * (0.35 + Math.random() * 0.3);
        const steps = 10 + Math.floor(Math.random() * 7);
        await page.mouse.move(x, y, { steps });
        await humanAuthPause(page, 150, 300);
        await page.mouse.down();
        await humanAuthPause(page, 60, 130);
        await page.mouse.up();
        clicked = true;
      }
    } catch {}
  }

  if (!clicked) {
    try {
      if (typeof el.click === 'function') {
        await el.click({ delay: 65, timeout: 3000 });
        clicked = true;
      }
    } catch {
      try {
        await el.click({ force: true });
        clicked = true;
      } catch {
        if (typeof el.evaluate === 'function') {
          await el.evaluate((e) => e.click()).catch(() => {});
          clicked = true;
        }
      }
    }
  }

  await humanAuthPause(page, postDelayMin, postDelayMax);
  return clicked;
}

export async function humanAuthType(page, inp, value) {
  if (!inp) return false;
  const str = String(value ?? '');
  await humanAuthClick(page, inp, { postDelayMin: 150, postDelayMax: 300 });

  const existing = typeof inp.inputValue === 'function'
    ? await inp.inputValue().catch(() => '')
    : '';
  if (existing) {
    if (page?.keyboard && typeof page.keyboard.press === 'function') {
      await page.keyboard.press('Control+a').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
    } else if (typeof inp.fill === 'function') {
      await inp.fill('').catch(() => {});
    }
    await humanAuthPause(page, 100, 220);
  }

  const charDelay = 70 + Math.floor(Math.random() * 60);
  if (typeof inp.pressSequentially === 'function') {
    await inp.pressSequentially(str, { delay: charDelay }).catch(async () => {
      if (typeof inp.fill === 'function') await inp.fill(str).catch(() => {});
    });
  } else if (page?.keyboard && typeof page.keyboard.type === 'function' && typeof inp.fill !== 'function') {
    await page.keyboard.type(str, { delay: charDelay }).catch(() => {});
  } else if (typeof inp.fill === 'function') {
    await inp.fill(str).catch(() => {});
  }

  const currentVal = typeof inp.inputValue === 'function'
    ? await inp.inputValue().catch(() => str)
    : str;
  if (currentVal !== str) {
    if (typeof inp.fill === 'function') await inp.fill(str).catch(() => {});
    if (typeof inp.evaluate === 'function') {
      await inp.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }).catch(() => {});
    }
  }

  if (typeof inp.evaluate === 'function') {
    await inp.evaluate((el) => {
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    }).catch(() => {});
  }
  await humanAuthPause(page, 350, 650);
  return true;
}

export async function handleAdaptiveGateway(page, mode = 'signin') {
  gatewayLog(`   Scanning page & gateway elements post-apply (mode: "${mode}")...`);

  // Wait dynamically for gateway or form elements to hydrate before scanning
  try {
    const { waitForWorkdayFormRender } = await import('./stateDetector.mjs');
    await waitForWorkdayFormRender(page, { timeoutMs: 30000 });
  } catch {}
  await page.waitForTimeout(400).catch(() => {});

  let scan = await prescanGatewayElements(page);
  gatewayLog('   Pre-scan elements:', JSON.stringify(scan));

  if (scan.hasActiveModal) {
    gatewayLog('   ℹ️  Modal dialog detected — scanning and filling fields inside modal without closing it.');
  }

  // 0. Modern Workday Header "Sign In" Button (utilityButtonSignIn)
  // NEVER click top-bar utilityButtonSignIn when on /apply or /login or when any in-page auth gateway is present —
  // Workday is hydrating the in-page auth form, and clicking the header button spawns a duplicate popup login modal on top of it.
  if (!scan.hasEmailInput && !scan.hasPasswordInput && !scan.hasActiveModal && !scan.isAuthGateway && !scan.hasSignInWithEmailBtn && !scan.hasCreateAccountBtn && !scan.hasSignInUnderCreateAccount) {
    const isApplyOrLoginPath = /\/apply|\/login|autofill|applyManually/i.test(page.url());
    if (isApplyOrLoginPath) {
      try {
        await page.waitForSelector(
          'input[data-automation-id="email"]:visible, input[type="password"]:visible, button[data-automation-id="SignInWithEmailButton"]:visible, button[data-automation-id="SignUpWithEmailButton"]:visible, button[data-automation-id="createAccountLink"]:visible',
          { timeout: 6000 }
        );
      } catch {}
      scan = await prescanGatewayElements(page);
    }
    if (!isApplyOrLoginPath && !scan.hasEmailInput && !scan.hasPasswordInput && !scan.hasActiveModal && !scan.isAuthGateway && !scan.hasSignInWithEmailBtn && !scan.hasCreateAccountBtn && !scan.hasSignInUnderCreateAccount) {
      const utilityBtn = await page.$('button[data-automation-id="utilityButtonSignIn"], a[data-automation-id="utilityButtonSignIn"]').catch(() => null);
      if (utilityBtn && await utilityBtn.isVisible().catch(() => false)) {
        gatewayLog('   🔓 Pre-scan: Clicking Workday header "Sign In" button (utilityButtonSignIn) to open auth modal...');
        await humanAuthPause(page, 400, 800);
        await humanAuthClick(page, utilityBtn, { postDelayMin: 1000, postDelayMax: 1600 });
        // Re-scan after opening auth modal so newly rendered Social SSO buttons are detected
        scan = await prescanGatewayElements(page);
      }
    }
  }

  // 1. Social SSO Screen with "Sign in with email" / "Sign up with email" (STRICTLY NEVER click Google/Apple/LinkedIn)
  if (scan.hasSignInWithEmailBtn) {
    gatewayLog('   🔗 Pre-scan: Detected Social SSO gateway — clicking ONLY Email/Mail option (blocking Google/Apple/LinkedIn)...');
    const baseSsoSelectors = [
      'button[data-automation-id="SignUpWithEmailButton"]',
      'button[data-automation-id="SignInWithEmailButton"]',
      'button:has-text("Sign up with email")',
      'a:has-text("Sign up with email")',
      'button:has-text("Sign up with mail")',
      'a:has-text("Sign up with mail")',
      'button:has-text("Sign in with email")',
      'a:has-text("Sign in with email")',
      'button:has-text("Sign in with mail")',
      'a:has-text("Sign in with mail")',
      'button:has-text("Continue with email")',
      'a:has-text("Continue with email")',
      'button:has-text("Continue with mail")',
      'a:has-text("Continue with mail")',
    ];
    const modalScope = '[role="dialog"], .modal, [data-automation-id*="modal" i], [data-automation-id*="dialog" i]';
    const scopedSelectors = scan.hasActiveModal
      ? baseSsoSelectors.map((s) => `${modalScope} ${s}`)
      : baseSsoSelectors;
    let ssoBtns = await page.$$(scopedSelectors.join(', '));
    if (!ssoBtns.length && scan.hasActiveModal) {
      ssoBtns = await page.$$(baseSsoSelectors.join(', '));
    }
    for (const btn of ssoBtns) {
      if (await btn.isVisible().catch(() => false)) {
        if (await isInNavOrHeader(btn)) continue;
        const btnLabel = await btn.evaluate((el) => `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-automation-id') || ''}`).catch(() => '');
        if (/\b(google|apple|linkedin|facebook|microsoft|github)\b/i.test(btnLabel)) continue;
        await humanAuthPause(page, 350, 700);
        await humanAuthClick(page, btn, { postDelayMin: 800, postDelayMax: 1400 });
        await page.waitForSelector(
          'input[data-automation-id="email"]:visible, input[data-automation-id="emailAddress"]:visible, input[data-automation-id="password"]:visible, input[type="password"]:visible',
          { timeout: 8000 }
        ).catch(() => page.waitForTimeout(1500).catch(() => {}));
        break;
      }
    }
  }

  // 2. Post-SSO state check
  const postScan = await prescanGatewayElements(page);

  if (mode === 'signin') {
    // If on reset password form, do NOT treat it as signin form
    if (postScan.hasResetPasswordBtn && (postScan.hasVerifyPassword || !postScan.hasEmailInput)) {
      gatewayLog('   🔑 Pre-scan: Detected active Password Reset form — ready for password reset submission.');
      return;
    }
    // If verifyPassword, createAccountBtn, or link under create account is present, click "Sign In" link (except on Reset Password form)
    if (!postScan.hasResetPasswordBtn && (postScan.hasVerifyPassword || postScan.hasCreateAccountBtn || postScan.hasSignInUnderCreateAccount)) {
      gatewayLog('   🔗 Pre-scan: Detected Create Account gateway — clicking "Sign In" link below Create Account button...');
      await clickGatewaySignIn(page);
    }
    // Wait for password input to appear
    try {
      await page.waitForSelector('input[data-automation-id="password"]:visible, input[type="password"]:visible', { timeout: 8000 });
      gatewayLog('   ✅ Sign-in form ready (password input visible).');
    } catch {
      gatewayLog('   ⚠️  Waiting for sign-in form inputs...');
    }
  } else if (mode === 'signup') {
    if (postScan.hasPasswordInput && !postScan.hasVerifyPassword && postScan.hasCreateAccountBtn) {
      gatewayLog('   🔗 Pre-scan: On Sign In screen in signup mode — clicking "Create Account"...');
      await clickGatewayCreateAccount(page);
    }
    try {
      await page.waitForSelector('input[data-automation-id="verifyPassword"]:visible, input[data-automation-id="email"]:visible', { timeout: 8000 });
      gatewayLog('   ✅ Create Account form ready.');
    } catch {}
  }
}

// ─── Check if Workday sign-in form inputs are already visible ──────────────
export async function isSignInFormVisible(page) {
  const pwd = await page.$('input[data-automation-id="password"]:visible, input[type="password"]:visible').catch(() => null);
  const verifyPwd = await page.$('input[data-automation-id="verifyPassword"]:visible').catch(() => null);
  // Must have password AND NOT verifyPassword
  return !!(pwd && !verifyPwd);
}

// ─── Guard: NEVER click LinkedIn / Google / Apple / Social SSO buttons ─────
export async function isForbiddenSocialSsoElement(el) {
  if (!el) return false;
  try {
    const meta = await el.evaluate((node) => [
      node.textContent || '',
      node.getAttribute('aria-label') || '',
      node.getAttribute('data-automation-id') || '',
      node.getAttribute('id') || '',
      node.getAttribute('name') || '',
    ].join(' ')).catch(() => '');
    const lower = meta.toLowerCase();
    if (/\bwith\s+e?mail\b/i.test(lower)) return false;
    return /\b(google|apple|linkedin|facebook|microsoft|github|yahoo|indeed|oauth|social)\b/i.test(lower);
  } catch {
    return false;
  }
}

// ─── Dismiss popup login modal when an in-page login form also exists ─────────
export async function dismissAuthPopupIfInPageExists(page) {
  if (!page || typeof page.evaluate !== 'function') return false;
  const bothExist = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest?.('[hidden], [aria-hidden="true"], [style*="display: none" i], [style*="display:none" i]')) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      return el.offsetParent !== null;
    };
    const modalScope = '[role="dialog"], .modal, [data-automation-id*="modal" i], [data-automation-id*="dialog" i]';
    const authSel = 'input[type="password"], input[data-automation-id="password"], input[data-automation-id="verifyPassword"], input[data-automation-id="email"], input[data-automation-id="emailAddress"], button[data-automation-id="signInSubmitButton"], button[data-automation-id="createAccountSubmitButton"], button[data-automation-id="SignInWithEmailButton"], button[data-automation-id="SignUpWithEmailButton"], button[data-automation-id="createAccountLink"], button[data-automation-id="signInLink"]';
    const modals = Array.from(document.querySelectorAll(modalScope)).filter(isVisible);
    const hasPopupAuth = modals.some((m) => Array.from(m.querySelectorAll(authSel)).some(isVisible));
    if (!hasPopupAuth) return false;
    const allAuth = Array.from(document.querySelectorAll(authSel)).filter(isVisible);
    const hasInPageAuth = allAuth.some((el) => !el.closest(modalScope));
    return hasInPageAuth;
  }).catch(() => false);

  if (!bothExist) return false;

  gatewayLog('   🚫 Two login forms detected (popup + in-page) — closing popup modal to continue with in-page flow...');
  const closeSelectors = [
    '[role="dialog"] button[aria-label*="close" i]',
    '[role="dialog"] button[data-automation-id*="close" i]',
    '[role="dialog"] [data-automation-id="closeButton"]',
    '[role="dialog"] button:has-text("Cancel")',
    '[role="dialog"] button:has-text("Close")',
    '.modal button[aria-label*="close" i]',
    '.modal button:has-text("Cancel")',
    '[data-automation-id*="modal" i] button[aria-label*="close" i]',
    '[data-automation-id*="modal" i] button:has-text("Cancel")',
    '[data-automation-id*="dialog" i] button[aria-label*="close" i]',
  ];

  for (const sel of closeSelectors) {
    const btns = await page.$$(sel).catch(() => []);
    for (const btn of btns) {
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => btn.evaluate((e) => e.click()));
        await page.waitForTimeout(500).catch(() => {});
        return true;
      }
    }
  }

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(500).catch(() => {});
  return true;
}

// ─── Click the gateway "Sign In" link (below Create Account, not nav bar) ───
export async function clickGatewaySignIn(page) {
  await dismissAuthPopupIfInPageExists(page).catch(() => false);
  // If currently on Social SSO, click ONLY "Sign in with email" / "Sign up with email" first
  const ssoEmailBtns = await page.$$([
    'button[data-automation-id="SignInWithEmailButton"]:visible',
    'button[data-automation-id="SignUpWithEmailButton"]:visible',
    'button:has-text("Sign in with email"):visible',
    'a:has-text("Sign in with email"):visible',
    'button:has-text("Sign in with mail"):visible',
    'a:has-text("Sign in with mail"):visible',
    'button:has-text("Sign up with email"):visible',
    'a:has-text("Sign up with email"):visible',
    'button:has-text("Sign up with mail"):visible',
    'a:has-text("Sign up with mail"):visible',
  ].join(', ')).catch(() => []);
  for (const ssoBtn of ssoEmailBtns) {
    if (await isForbiddenSocialSsoElement(ssoBtn)) continue;
    gatewayLog('   Clicking "Sign in/up with email" (blocking LinkedIn/Google)...');
    await humanAuthPause(page, 350, 700);
    await humanAuthClick(page, ssoBtn, { postDelayMin: 800, postDelayMax: 1400 });
    return true;
  }

  // Try candidates inside modal dialog first, then main document
  const candidates = await page.$$([
    '[role="dialog"] [data-automation-id="signInLink"]',
    '[role="dialog"] [data-automation-id="signInTab"]',
    '[role="dialog"] button:has-text("Sign In")',
    '[role="dialog"] a:has-text("Sign In")',
    '[data-automation-id="signInLink"]',
    '[data-automation-id="signInTab"]',
    'button:has-text("Sign In")',
    'a:has-text("Sign In")',
  ].join(', '));

  for (const el of candidates) {
    if (!await el.isVisible().catch(() => false)) continue;
    if (await isForbiddenSocialSsoElement(el)) continue;
    const autoId = await el.getAttribute('data-automation-id').catch(() => '');
    const type = await el.getAttribute('type').catch(() => '');

    // Skip submit buttons
    if (autoId === 'signInSubmitButton' || type === 'submit') continue;

    // Skip elements inside top nav/header
    if (await isInNavOrHeader(el)) continue;

    gatewayLog('   Clicking gateway "Sign In" link (below Create Account, not nav bar)...');
    await humanAuthPause(page, 350, 700);
    await humanAuthClick(page, el, { postDelayMin: 800, postDelayMax: 1400 });
    return true;
  }

  return false;
}

// ─── Click the gateway "Create Account" button/tab (not nav bar) ───────────
export async function clickGatewayCreateAccount(page) {
  await dismissAuthPopupIfInPageExists(page).catch(() => false);
  const verifySelector = [
    'input[data-automation-id="verifyPassword"]:visible',
    'input[data-automation-id="confirmPassword"]:visible',
    'input[name="verifyPassword"]:visible',
    'input[name="confirmPassword"]:visible',
    'input[placeholder*="verify" i]:visible',
  ].join(', ');
  const verifyPwd = await page.$(verifySelector).catch(() => null);
  if (verifyPwd) {
    gatewayLog('   Create Account form is already visible.');
    return true;
  }

  // If currently on Social SSO, click ONLY "Sign up with email" / "Sign in with email" (never Google/Apple/LinkedIn)
  const ssoEmailBtns = await page.$$([
    'button[data-automation-id="SignUpWithEmailButton"]:visible',
    'button[data-automation-id="SignInWithEmailButton"]:visible',
    'button:has-text("Sign up with email"):visible',
    'a:has-text("Sign up with email"):visible',
    'button:has-text("Sign up with mail"):visible',
    'a:has-text("Sign up with mail"):visible',
    'button:has-text("Sign in with email"):visible',
    'a:has-text("Sign in with email"):visible',
    'button:has-text("Sign in with mail"):visible',
    'a:has-text("Sign in with mail"):visible',
  ].join(', ')).catch(() => []);
  for (const ssoBtn of ssoEmailBtns) {
    const lbl = await ssoBtn.evaluate((el) => `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-automation-id') || ''}`).catch(() => '');
    if (/\b(google|apple|linkedin|facebook|microsoft|github)\b/i.test(lbl)) continue;
    gatewayLog('   Clicking "Sign up/in with email" before switching to Create Account...');
    await humanAuthPause(page, 350, 700);
    await humanAuthClick(page, ssoBtn, { postDelayMin: 800, postDelayMax: 1400 });
    break;
  }

  // Query selector groups in strict priority order (avoid DOM-order mismatch on generic text selectors)
  const selectorGroups = [
    [
      '[role="dialog"] [data-automation-id="createAccountLink"]',
      '[role="dialog"] [data-automation-id="createAccountTab"]',
      '[role="dialog"] button:has-text("Create Account")',
      '[role="dialog"] a:has-text("Create Account")',
    ],
    [
      '[data-automation-id="createAccountLink"]',
      '[data-automation-id="createAccountTab"]',
    ],
    [
      'button:has-text("Create Account")',
      'a:has-text("Create Account")',
      '[role="button"]:has-text("Create Account")',
      'a[href*="createAccount" i]',
      'button[aria-label*="Create Account" i]',
    ],
  ];

  const isCreateAccountOpened = async () => {
    try {
      await page.waitForSelector(verifySelector, { timeout: 2500 });
      return true;
    } catch {
      return Boolean(await page.$(verifySelector).catch(() => null));
    }
  };

  for (const group of selectorGroups) {
    const buttons = await page.$$(group.join(', ')).catch(() => []);
    for (const btn of buttons) {
      if (!await btn.isVisible().catch(() => false)) continue;
      const autoId = await btn.getAttribute('data-automation-id').catch(() => '');
      const type = await btn.getAttribute('type').catch(() => '');

      if (autoId === 'createAccountSubmitButton' || type === 'submit') continue;
      if (await isInNavOrHeader(btn)) continue;

      gatewayLog('   Clicking gateway "Create Account" button (not nav bar)...');
      await humanAuthPause(page, 400, 800);
      await humanAuthClick(page, btn, { postDelayMin: 900, postDelayMax: 1500 });
      if (await isCreateAccountOpened()) {
        return true;
      }

      // Fallback: DOM click if pointer click was intercepted by Workday click_filter
      if (typeof btn.evaluate === 'function') {
        await btn.evaluate((e) => e.click()).catch(() => {});
        await humanAuthPause(page, 900, 1400);
        if (await isCreateAccountOpened()) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Extract job role/title from Workday job page DOM or URL fallback.
 * @param {import('playwright').Page} page
 * @param {string} [fallbackUrl]
 * @returns {Promise<string>}
 */
export async function extractJobRoleFromDom(page, fallbackUrl = '') {
  let role = '';
  try {
    if (page && typeof page.evaluate === 'function') {
      role = await page.evaluate(() => {
        const selectors = [
          'h1[data-automation-id="jobPostingHeader"]',
          '[data-automation-id="jobPostingHeader"]',
          '[data-automation-id="jobTitle"]',
          'h1[data-automation-id*="job" i]',
          '[data-automation-id="jobPostingPage"] h1',
          'main h1',
          'article h1',
          'h1',
          '[role="heading"][aria-level="1"]',
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) {
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt && txt.length > 2 && txt.length < 200 && !/^(sign in|create account|apply|my information|my experience|application questions|review)/i.test(txt)) {
              return txt;
            }
          }
        }
        return '';
      }).catch(() => '');
    }
  } catch {}

  if (role) return role;

  const targetUrl = fallbackUrl || (page && typeof page.url === 'function' ? page.url() : '');
  if (targetUrl) {
    try {
      const pathname = new URL(targetUrl).pathname;
      const parts = pathname.split('/').filter(Boolean);
      const slug = parts[parts.length - 1] || '';
      if (slug) {
        const cleaned = slug
          .replace(/_[A-Za-z0-9-]+$/, '')
          .replace(/[-_]+/g, ' ')
          .trim();
        if (cleaned) return cleaned;
      }
    } catch {}
  }
  return '';
}

// ─── Workday form discovery (JD → Apply → auth gateway) ─────────────────────
export async function discoverApplicationForm(page, originalUrl, { mode = 'signin', profile = null, applywizzId = null, isScan = false } = {}) {
  const currentUrl = page.url();

  if (!isWorkdayUrl(currentUrl) && !isWorkdayUrl(originalUrl)) {
    console.log('⚠ Non-Workday URL — this build supports Workday career sites only.');
    return null;
  }

  console.log('📋 Workday detected — navigating to application form...');

    // 0. Patient 30-second wait for Workday SPA to load its content, Apply button, or wizard
    console.log('   ⏳ Waiting up to 30s for Workday page content & Apply button to render...');
    try {
      await page.waitForSelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i]', { state: 'detached', timeout: 15000 });
    } catch {}

    await page.waitForFunction(() => {
      const text = (document.body?.innerText || '').trim();
      const hasApply = Boolean(
        document.querySelector('a[data-automation-id*="apply" i], button[data-automation-id*="apply" i], a[data-automation-id="adventureButton"], a[data-automation-id="continueApplication"], button[data-automation-id="continueApplication"], [data-automation-id="jobPostingApplyButton"]') ||
        Array.from(document.querySelectorAll('a, button')).some(el => /^\s*(apply|apply now|apply for this job|continue application)\s*$/i.test((el.textContent || '').trim()))
      );
      const hasWizard = Boolean(
        document.querySelector('button[data-automation-id="pageFooterNextButton"], button[data-automation-id="bottom-navigation-next-button"], button[data-automation-id="saveAndContinue"], div[data-automation-id="file-upload-drop-zone"], input[data-automation-id="legalNameSection_firstName"], [data-automation-id="progressBarActiveStep"]') ||
        Array.from(document.querySelectorAll('button')).some(b => /^\s*(save and continue|save & continue|save and next|review and submit)\s*$/i.test((b.textContent || '').trim()))
      );
      const hasJobContent = Boolean(
        (document.querySelector('[data-automation-id="jobPostingPage"], [data-automation-id="jobPostingHeader"], main, h1, h2') || text.length > 80) &&
        !/loading\.\.\./i.test(text)
      );
      const isAlreadyApplied = !hasWizard && Boolean(
        document.querySelector('[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"]') ||
        Array.from(document.querySelectorAll('button, div[role="button"], [class*="badge" i]')).some(el => /^\s*(applied|already applied|previously applied)\s*$/i.test((el.textContent || '').trim())) ||
        /you(?:'ve|\s+have)?\s+already\s+applied\b|already\s+applied\s+(?:for|to)\s+this|already\s+submitted\s+(?:your|an)\s+application|duplicate\s+application\s+detected/i.test(text)
      );
      const isExpired = /this job is no longer available|this position has been filled|job posting has expired|job posting has been closed|the job you are looking for is no longer open|this job has expired|no longer accepting applications|job is inactive|page not found|404\b/i.test(text);

      return hasApply || hasWizard || hasJobContent || isExpired || isAlreadyApplied;
    }, { timeout: 30000 }).catch(() => null);

    // Settle time for React / Workday hydration
    await page.waitForTimeout(1500).catch(() => {});

    // Check if page is already applied or truly expired AFTER waiting up to 30s
    const pageCheck = await page.evaluate(() => {
      // 1. If an Apply button is present, it is definitively active and NOT expired
      const hasApply = Boolean(
        document.querySelector('a[data-automation-id*="apply" i], button[data-automation-id*="apply" i], a[data-automation-id="adventureButton"], a[data-automation-id="continueApplication"], button[data-automation-id="continueApplication"], [data-automation-id="jobPostingApplyButton"]') ||
        Array.from(document.querySelectorAll('a, button')).some(el => /^\s*(apply|apply now|apply for this job|continue application)\s*$/i.test((el.textContent || '').trim()))
      );
      if (hasApply) return { expired: false, alreadyApplied: false };

      // 2. If wizard is active (Save and Continue, progress bar, form inputs), definitively NOT expired and NOT already applied
      const hasWizard = Boolean(
        document.querySelector(
          'button[data-automation-id="pageFooterNextButton"], ' +
          'button[data-automation-id="bottom-navigation-next-button"], ' +
          'button[data-automation-id="saveAndContinue"], ' +
          'div[data-automation-id="file-upload-drop-zone"], ' +
          'input[data-automation-id="legalNameSection_firstName"], ' +
          '[data-automation-id="progressBar"], ' +
          '[data-automation-id="progressBarActiveStep"]'
        ) ||
        Array.from(document.querySelectorAll('button')).some(b => /^\s*(save and continue|save & continue|save and next|review and submit)\s*$/i.test((b.textContent || '').trim()))
      );
      if (hasWizard) return { expired: false, alreadyApplied: false };

      const text = (document.body?.innerText || '').trim();
      const lower = text.toLowerCase();

      // 3. Check for candidate "Already Applied" state — strictly verify DOM elements (never advisory warnings)
      const isAlreadyApplied = Boolean(
        document.querySelector('[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"]') ||
        Array.from(document.querySelectorAll('button, div[role="button"], div[role="status"], [class*="badge" i], [class*="status" i]')).some(el => {
          if (el.offsetParent === null) return false;
          return /^\s*(applied|already applied|previously applied)\s*$/i.test((el.textContent || '').trim());
        })
      );
      if (isAlreadyApplied) return { expired: false, alreadyApplied: true, reason: 'already_applied' };

      // Explicit alert/header checks
      const alertElements = Array.from(document.querySelectorAll('[role="alert"], [data-automation-id*="alert" i], [data-automation-id*="banner" i], h1, h2, h3'));
      for (const el of alertElements) {
        if (el.offsetParent === null) continue;
        const alertTxt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (/once (?:your|the) application|will not be able to update/i.test(alertTxt)) continue;
        if (
          /you(?:'ve|\s+have)?\s+already\s+applied\b/i.test(alertTxt) ||
          /already\s+applied\s+(?:for|to)\s+this\s+(?:job|position)\b/i.test(alertTxt) ||
          /you(?:'ve|\s+have)?\s+already\s+submitted\s+(?:an?|your)\s+application\b/i.test(alertTxt) ||
          /we\s+have\s+already\s+received\s+your\s+application\b/i.test(alertTxt) ||
          /duplicate\s+application\s+detected\b/i.test(alertTxt)
        ) {
          return { expired: false, alreadyApplied: true, reason: 'already_applied' };
        }
      }

      // 4. Check for dead / expired link
      const isExpired = /this job is no longer available|this position has been filled|job posting has expired|job posting has been closed|the job you are looking for is no longer open|this job has expired|no longer accepting applications|job is inactive|the page you are looking (?:for )?(?:doesn'?t|does not) exist|page (?:you are looking (?:for )?)?(?:doesn'?t|does not) exist|(?:doesn'?t|does not) exist|page not found|\b(?:error\s*)?404\b/i.test(lower);
      if (isExpired) return { expired: true, alreadyApplied: false, reason: 'job_expired' };
      return { expired: false, alreadyApplied: false };
    }).catch(() => ({ expired: false, alreadyApplied: false }));

    if (pageCheck.alreadyApplied) {
      console.log('   ℹ️ Workday: Candidate has ALREADY APPLIED to this position.');
      return { ok: false, reason: 'already_applied', message: 'Candidate has already applied to this position' };
    }

    if (pageCheck.expired) {
      console.log('   ❌ Workday Job Inactive/Dead: Job expired or no longer accepting applications');
      return { ok: false, reason: pageCheck.reason || 'job_expired', message: 'Job expired or no longer accepting applications' };
    }

    // Accept cookie notice if present
    try {
      const cookieBtn = await page.$('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Accept Cookies"), button:has-text("Accept all"), button:has-text("Accept")');
      if (cookieBtn && await cookieBtn.isVisible().catch(() => false)) {
        console.log('   Dismissing cookie banner...');
        await cookieBtn.click().catch(() => {});
        await page.waitForTimeout(500).catch(() => {});
      }
    } catch {}

    // 1. Check if already on wizard form (Step 1..5)
    if (await isWorkdayWizardVisible(page)) {
      console.log('   Already on Workday application wizard.');
      return page.url();
    }

    // 2. Draft in progress — "Continue Application" on JD (replaces Apply)
    const continued = await clickContinueApplicationIfPresent(page);
    if (continued) {
      try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
      await page.waitForTimeout(1000).catch(() => {});
      if (await isWorkdayWizardVisible(page)) {
        console.log('   Resumed draft application via Continue Application.');
        return page.url();
      }
      await handleAdaptiveGateway(page, mode);
      if (await isWorkdayWizardVisible(page)) {
        console.log('   Resumed draft application after gateway.');
        return page.url();
      }
    }

    // 3. Target initial Apply button on JD page (excluding nav/header links)
    const workdayApplySelectors = [
      ...CONTINUE_APPLICATION_SELECTORS,
      'a[data-automation-id="adventureButton"]',
      'a[data-automation-id="applyButton"]',
      'button[data-automation-id="applyButton"]',
      '[data-automation-id="jobPostingApplyButton"]',
      'a[data-automation-id*="apply" i]',
      'button[data-automation-id*="apply" i]',
      'a[data-uxi-element-id*="apply"]',
      'button[data-uxi-element-id*="apply"]',
      'a:has-text("Apply for this job")',
      'button:has-text("Apply for this job")',
      'a:has-text("Apply Now")',
      'button:has-text("Apply Now")',
      'a:has-text("Apply")',
      'button:has-text("Apply")',
    ];

    let applyBtn = null;
    // Patiently wait up to 15 attempts (15s) for Workday SPA React hydration & Apply button
    for (let attempt = 1; attempt <= 15; attempt++) {
      // If loading spinner/progress bar is active, wait for it to detach
      const hasSpinner = await page.evaluate(() => {
        const s = document.querySelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i]');
        return s && s.offsetParent !== null;
      }).catch(() => false);
      if (hasSpinner) {
        await page.waitForTimeout(800).catch(() => {});
        continue;
      }

      // Check if page already entered wizard directly
      if (await isWorkdayWizardVisible(page)) {
        console.log('   ✅ Workday application wizard active — skipping Apply button search.');
        return page.url();
      }

      for (const sel of workdayApplySelectors) {
        try {
          const btns = await page.$$(sel);
          for (const btn of btns) {
            if (await btn.isVisible().catch(() => false)) {
              if (await isInNavOrHeader(btn)) continue;
              applyBtn = btn;
              break;
            }
          }
        } catch {}
        if (applyBtn) break;
      }
      if (applyBtn) break;

      // Fallback: check for any visible element with text "Apply"
      try {
        const directApply = await page.$('button:has-text("Apply"), a:has-text("Apply")');
        if (directApply && await directApply.isVisible().catch(() => false)) {
          if (!await isInNavOrHeader(directApply)) {
            applyBtn = directApply;
            break;
          }
        }
      } catch {}

      await page.waitForTimeout(1000).catch(() => {});
    }

    if (applyBtn) {
      const text = (await applyBtn.textContent().catch(() => '')).trim();
      console.log(`   Found initial Workday Apply button: "${text || 'Apply'}" — clicking...`);

      // Determine company & job role
      const effectiveUrl = originalUrl || page.url();
      const company = extractWorkdayCompanyName(effectiveUrl);
      const role = await extractJobRoleFromDom(page, effectiveUrl);
      if (profile) {
        if (company && !profile._company) profile._company = company;
        if (role && !profile._jobTitle) profile._jobTitle = role;
        if (role && !profile._roleTitle) profile._roleTitle = role;
      }

      let hasPriorApp = false;
      const clientAwlId = String(
        applywizzId
        || profile?._applyWizzId
        || profile?.applywizz_id
        || profile?.client_id
        || process.env.APPLYWIZZ_ID
        || '',
      ).trim();

      if (clientAwlId && company) {
        try {
          const { hasPriorApplicationForCompany } = await import('./applicationHistory.mjs');
          hasPriorApp = await hasPriorApplicationForCompany(clientAwlId, company, profile, effectiveUrl);
        } catch {
          hasPriorApp = false;
        }
      }

      await humanAuthClick(page, applyBtn, { postDelayMin: 1200, postDelayMax: 1800 });

      const isScanMode = Boolean(
        isScan === true
        || mode === 'scan'
        || mode === 'scanner'
        || mode === 'interactive'
        || profile?._isScanOnly
        || profile?._isScanning
        || profile?._isClusterBlueprint
        || profile?._scanMode
      );

      const useLastApplicationSelectors = [
        '[data-automation-id="useMyLastApplication"]',
        'a[data-automation-id="useMyLastApplication"]',
        'button[data-automation-id="useMyLastApplication"]',
        'button[data-automation-id*="lastApplication" i]',
        'a[href*="useMyLastApplication"]',
        'a:has-text("Use My Last Application")',
        'button:has-text("Use My Last Application")',
        'span:has-text("Use My Last Application")',
        'div:has-text("Use My Last Application")',
      ];

      const applyManuallySelectors = [
        '[data-automation-id="applyManually"]',
        'a[data-automation-id="applyManually"]',
        'button[data-automation-id="applyManually"]',
        'a[href*="applyManually"]',
        'a:has-text("Apply Manually")',
        'button:has-text("Apply Manually")',
        'span:has-text("Apply Manually")',
        'div:has-text("Apply Manually")',
      ];

      const autofillApplySelectors = [
        '[data-automation-id="autofillWithResume"]',
        '[data-automation-id="applyWithResume"]',
        'a[data-automation-id="autofillWithResume"]',
        'button[data-automation-id="autofillWithResume"]',
        'button[data-automation-id*="autofill" i]',
        'a:has-text("Autofill with Resume")',
        'button:has-text("Autofill with Resume")',
        'a:has-text("Apply with Resume")',
        'button:has-text("Apply with Resume")',
        'a[href*="autofillWithResume"]',
        'a[href*="applyWithResume"]',
        'span:has-text("Autofill with Resume")',
        'div:has-text("Autofill with Resume")',
        'span:has-text("Apply with Resume")',
        'div:has-text("Apply with Resume")',
      ];

      let optionClicked = false;

      const clickVisibleApplyOption = async (selectors, labelFallback) => {
        for (const sel of selectors) {
          try {
            const opt = await page.$(sel);
            if (opt && await opt.isVisible().catch(() => false)) {
              const optText = (await opt.textContent().catch(() => '')).trim();
              console.log(`   Selecting Workday apply option: "${optText || labelFallback}"...`);
              await opt.scrollIntoViewIfNeeded().catch(() => {});
              await humanAuthClick(page, opt, { postDelayMin: 600, postDelayMax: 1000 });
              // Effortless confirmation: if popup option stayed visible, force-click its interactive anchor/button
              await page.waitForTimeout(350).catch(() => {});
              if (await opt.isVisible().catch(() => false)) {
                await opt.click({ force: true, timeout: 3000 }).catch(async () => {
                  await opt.evaluate((el) => (el.closest('a, button, [role="button"]') || el).click()).catch(() => {});
                });
              }
              return true;
            }
          } catch {}
        }
        return false;
      };

      const hasVisibleApplyOption = async (selectors) => {
        for (const sel of selectors) {
          try {
            const opt = await page.$(sel);
            if (opt && await opt.isVisible().catch(() => false)) return true;
          } catch {}
        }
        return false;
      };

      // 2a. If candidate (AWL-ID + email) has already applied to this company, try "Use My Last Application" first
      if (hasPriorApp) {
        console.log(`   Prior application detected for "${clientAwlId || 'candidate'}" at "${company}" — checking for "Use My Last Application"...`);
        for (let attempt = 0; attempt < 5; attempt++) {
          if (await clickVisibleApplyOption(useLastApplicationSelectors, 'Use My Last Application')) {
            optionClicked = true;
            break;
          }
          const curUrl = page.url();
          if (curUrl.includes('/login') || /useMyLastApplication|applyManually|autofillWithResume|applyWithResume/i.test(curUrl) || await isWorkdayWizardVisible(page)) {
            optionClicked = true;
            break;
          }
          await page.waitForTimeout(400).catch(() => {});
        }
      }

      // 2b. Stage 1 (Scanner): strictly "Apply Manually".
      //     Stage 3 (Submitter): prefer "Autofill with Resume", else fall back cleanly to "Apply Manually".
      if (!optionClicked) {
        if (isScanMode) {
          console.log(`   Selecting "Apply Manually (Stage 1 Scanner strict)" for client "${clientAwlId || 'candidate'}"...`);
          for (let attempt = 0; attempt < 12; attempt++) {
            if (await clickVisibleApplyOption(applyManuallySelectors, 'Apply Manually')) {
              optionClicked = true;
              break;
            }
            const curUrl = page.url();
            if (curUrl.includes('/login') || /applyManually|autofillWithResume|applyWithResume|useMyLastApplication/i.test(curUrl) || await isWorkdayWizardVisible(page)) {
              optionClicked = true;
              break;
            }
            await page.waitForTimeout(500).catch(() => {});
          }
        } else {
          console.log(`   Selecting "Autofill with Resume" (with fallback to "Apply Manually") for client "${clientAwlId || 'candidate'}"...`);
          for (let attempt = 0; attempt < 10; attempt++) {
            if (await clickVisibleApplyOption(autofillApplySelectors, 'Autofill with Resume')) {
              optionClicked = true;
              break;
            }
            // If the popup is already rendered with "Apply Manually" but no "Autofill with Resume" after a brief hydration check, fall back immediately
            if (attempt >= 1 && await hasVisibleApplyOption(applyManuallySelectors)) {
              console.log('   ℹ️ "Autofill with Resume" not offered on this Workday popup — falling back to "Apply Manually"...');
              if (await clickVisibleApplyOption(applyManuallySelectors, 'Apply Manually')) {
                optionClicked = true;
                break;
              }
            }
            const curUrl = page.url();
            if (curUrl.includes('/login') || /applyManually|autofillWithResume|applyWithResume|useMyLastApplication/i.test(curUrl) || await isWorkdayWizardVisible(page)) {
              optionClicked = true;
              break;
            }
            await page.waitForTimeout(500).catch(() => {});
          }
          // Final else fallback if neither clicked yet
          if (!optionClicked) {
            if (await clickVisibleApplyOption(applyManuallySelectors, 'Apply Manually')) {
              console.log('   ✅ Fallback clicked "Apply Manually" cleanly.');
              optionClicked = true;
            }
          }
        }
      }

      // 3. Post-Apply Gateway Handling with dynamic form hydration wait
      await page.waitForTimeout(1000).catch(() => {});
      try { await page.waitForLoadState('domcontentloaded', { timeout: 10000 }); } catch {}
      try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch {}

      // Patiently wait dynamically up to 30s for the page content, inputs, or wizard to hydrate
      try {
        const { waitForWorkdayFormRender } = await import('./stateDetector.mjs');
        await waitForWorkdayFormRender(page, { timeoutMs: 30000 });
      } catch {}

      if (await isWorkdayWizardVisible(page)) {
        console.log('   ✅ Application wizard active post-apply — waiting for field hydration...');
        try {
          await page.waitForSelector('input:not([type="hidden"]), select, textarea, button[data-automation-id="pageFooterNextButton"]', { timeout: 15000 });
        } catch {}
        return page.url();
      }

      await handleAdaptiveGateway(page, mode);
      await page.waitForTimeout(1000).catch(() => {});
      return page.url();
    }

    if (!applyBtn) {
      if (await isWorkdayAlreadyApplied(page)) {
        console.log('   ℹ️ Workday: Candidate has ALREADY APPLIED to this position (no active Apply button).');
        return { ok: false, reason: 'already_applied', message: 'Candidate has already applied to this position' };
      }
      if (await isWorkdayJobPageMissing(page)) {
        console.log('   ❌ Workday Job Inactive/Dead: Job expired or no longer accepting applications');
        return { ok: false, reason: 'job_expired', message: 'Job expired or no longer accepting applications' };
      }
    }

    return page.url();
}

// ─── Extract JD text from page (for resume matching) ────────────────────────
export async function extractJDText(page) {
  return page.evaluate(() => {
    const selectors = [
      '.job-post-content', '.job-description', '.posting-description',
      '#job-description', '.description', '[class*="jobDescription"]',
      '[class*="job-details"]', 'article', 'main',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.trim().length > 100) return el.textContent.trim();
    }
    return document.body?.innerText?.substring(0, 5000) || '';
  });
}


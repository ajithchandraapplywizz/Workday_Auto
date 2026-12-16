/**
 * genericAtsRunner.mjs — Multi-platform dry-run runner (Oracle Cloud, ADP, iCIMS,
 * SmartRecruiters, Workable, Taleo, SuccessFactors, Paylocity, Paycom, etc.).
 * Strictly NEVER clicks final Submit. Implements error -> recover -> reattempt -> learn.
 */

import { detectPlatformFromPage, isExcludedUrl } from './platformClassifier.mjs';
import {
  classifyStepError,
  getLearnedCandidates,
  recordLearnedPattern,
} from './recoveryLearner.mjs';

const COOKIE_BUTTON_SELECTORS = [
  'button:has-text("Accept All")',
  'button:has-text("Accept Cookies")',
  'button:has-text("Accept")',
  'button:has-text("I Agree")',
  'button:has-text("Got it")',
  '#onetrust-accept-btn-handler',
  '[data-testid="cookie-accept"]',
];

const APPLY_BUTTON_RE = /\b(apply now|apply for this job|apply manually|start application|apply|continue to apply|easy apply)\b/i;
const NEXT_BUTTON_RE = /\b(next|continue|save and continue|save & continue|proceed|review)\b/i;
const FINAL_SUBMIT_RE = /\b(submit application|submit my application|send application|complete application|^submit$)\b/i;
const EXPIRED_RE = /(no longer available|job has expired|position has been filled|job not found|this job is closed|page not found)/i;
const BOT_BLOCK_RE = /(verify you are human|i am not a robot|cloudflare|access denied|attention required)/i;

function pickProfileValue(label = '', profile = {}) {
  const low = String(label || '').toLowerCase();
  const p = profile.personal || {};
  if (/first\s*name|given\s*name/.test(low)) return p.firstName || 'Vicky';
  if (/last\s*name|family\s*name|surname/.test(low)) return p.lastName || 'Vicky';
  if (/full\s*name|\bname\b/.test(low)) return `${p.firstName || 'Vicky'} ${p.lastName || 'Vicky'}`.trim();
  if (/email/.test(low)) return p.email || profile.email || 'applicant@applywizard.ai';
  if (/phone|mobile|telephone/.test(low)) return p.phone || '5555550199';
  if (/city/.test(low)) return p.city || 'Dallas';
  if (/state|province/.test(low)) return p.state || 'TX';
  if (/zip|postal/.test(low)) return p.postalCode || '75201';
  if (/country/.test(low)) return p.country || 'United States';
  if (/address/.test(low)) return p.addressLine1 || '100 Main St';
  if (/linkedin/.test(low)) return p.linkedin || 'https://www.linkedin.com';
  return '';
}

async function dismissOverlays(page, learnedStore, platform, host) {
  const learned = getLearnedCandidates(learnedStore, { platform, host, key: 'cookie_selector' });
  for (const sel of [...learned, ...COOKIE_BUTTON_SELECTORS]) {
    try {
      const loc = page.locator(sel).first;
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        await loc.click({ timeout: 2000 });
        recordLearnedPattern(learnedStore, { platform, host, key: 'cookie_selector', value: sel });
        await page.waitForTimeout(400);
        return sel;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

async function findAndClickApply(page, learnedStore, platform, host) {
  const learned = getLearnedCandidates(learnedStore, { platform, host, key: 'apply_selector' });
  const frames = [page, ...page.frames().filter((f) => f !== page.mainFrame())];

  for (const frame of frames) {
    for (const sel of learned) {
      try {
        const loc = frame.locator(sel).first;
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          await loc.click({ timeout: 4000 });
          return { clicked: sel, frameUrl: frame.url() };
        }
      } catch {
        // try next
      }
    }

    try {
      const btns = frame.locator('button, a, [role="button"], input[type="submit"], input[type="button"], oj-button');
      const count = Math.min(await btns.count(), 50);
      for (let i = 0; i < count; i++) {
        const b = btns.nth(i);
        if (!(await b.isVisible())) continue;
        const txt = (
          (await b.innerText().catch(() => '')) ||
          (await b.getAttribute('aria-label').catch(() => '')) ||
          (await b.getAttribute('title').catch(() => '')) ||
          (await b.getAttribute('value').catch(() => '')) ||
          ''
        ).trim();
        if (APPLY_BUTTON_RE.test(txt) && !/linkedin|indeed|glassdoor/i.test(txt)) {
          await b.click({ timeout: 4000 });
          const learnedSel = `text=${txt.slice(0, 40)}`;
          recordLearnedPattern(learnedStore, { platform, host, key: 'apply_selector', value: learnedSel });
          return { clicked: txt, frameUrl: frame.url() };
        }
      }
    } catch {
      // ignore frame errors
    }
  }
  return null;
}

async function fillVisibleFormFields(page, profile) {
  let filledCount = 0;
  const frames = [page, ...page.frames().filter((f) => f !== page.mainFrame())];
  for (const frame of frames) {
    try {
      const inputs = frame.locator('input:visible, textarea:visible');
      const count = Math.min(await inputs.count(), 30);
      for (let i = 0; i < count; i++) {
        const inp = inputs.nth(i);
        const type = ((await inp.getAttribute('type')) || 'text').toLowerCase();
        if (['hidden', 'submit', 'button', 'file', 'checkbox', 'radio'].includes(type)) continue;
        const curVal = (await inp.inputValue().catch(() => '')).trim();
        if (curVal) continue;
        const hint = [
          await inp.getAttribute('aria-label').catch(() => ''),
          await inp.getAttribute('placeholder').catch(() => ''),
          await inp.getAttribute('name').catch(() => ''),
          await inp.getAttribute('id').catch(() => ''),
        ].filter(Boolean).join(' ');
        const val = pickProfileValue(hint, profile);
        if (val) {
          await inp.fill(val, { timeout: 2000 }).catch(() => {});
          filledCount += 1;
        }
      }
    } catch {
      // ignore frame errors
    }
  }
  return filledCount;
}

async function detectPageSignals(page) {
  const frames = [page, ...page.frames().filter((f) => f !== page.mainFrame())];
  let hasSubmit = false;
  let hasNext = false;
  let nextLocator = null;
  let bodyText = '';

  try {
    bodyText = (await page.locator('body').innerText({ timeout: 3000 })).slice(0, 8000);
  } catch {
    bodyText = '';
  }

  for (const frame of frames) {
    try {
      const btns = frame.locator('button:visible, a:visible, [role="button"]:visible, input[type="submit"]:visible');
      const count = Math.min(await btns.count(), 40);
      for (let i = 0; i < count; i++) {
        const b = btns.nth(i);
        const txt = ((await b.innerText().catch(() => '')) || (await b.getAttribute('value').catch(() => '')) || '').trim();
        if (!txt) continue;
        if (FINAL_SUBMIT_RE.test(txt)) hasSubmit = true;
        if (!nextLocator && NEXT_BUTTON_RE.test(txt) && !FINAL_SUBMIT_RE.test(txt)) {
          hasNext = true;
          nextLocator = b;
        }
      }
    } catch {
      // ignore
    }
  }

  return { hasSubmit, hasNext, nextLocator, bodyText };
}

export async function runGenericAtsDryRun(page, url, profile, learnedStore, { maxSteps = 6 } = {}) {
  const host = (() => {
    try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
  })();
  const learnedActions = [];

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  // Wait up to 6s for SPA / iframe content (Oracle Cloud, iCIMS, UltiPro, Paycom)
  for (let w = 0; w < 6; w++) {
    await page.waitForTimeout(1000);
    const sig = await detectPageSignals(page);
    if (sig.hasSubmit || sig.hasNext || APPLY_BUTTON_RE.test(sig.bodyText) || EXPIRED_RE.test(sig.bodyText)) {
      break;
    }
  }

  if (isExcludedUrl(page.url())) {
    return { platform: 'excluded_ats', status: 'excluded_redirect', reachedLastStep: false, stepsCompleted: 0, learnedActions };
  }

  const platform = await detectPlatformFromPage(page, url);
  if (platform === 'excluded_ats') {
    return { platform, status: 'excluded_redirect', reachedLastStep: false, stepsCompleted: 0, learnedActions };
  }

  const dismissed = await dismissOverlays(page, learnedStore, platform, host);
  if (dismissed) learnedActions.push(`dismissed:${dismissed}`);

  const initialSignals = await detectPageSignals(page);
  if (BOT_BLOCK_RE.test(initialSignals.bodyText)) {
    recordLearnedPattern(learnedStore, { platform, host, errorType: 'bot_blocked' });
    return { platform, status: 'bot_blocked', reachedLastStep: false, stepsCompleted: 0, learnedActions };
  }
  if (EXPIRED_RE.test(initialSignals.bodyText)) {
    recordLearnedPattern(learnedStore, { platform, host, errorType: 'expired_posting' });
    return { platform, status: 'expired', reachedLastStep: false, stepsCompleted: 0, learnedActions };
  }

  let stepsCompleted = 0;
  if (!initialSignals.hasSubmit && !initialSignals.hasNext) {
    const applied = await findAndClickApply(page, learnedStore, platform, host);
    if (!applied) {
      recordLearnedPattern(learnedStore, { platform, host, errorType: 'apply_not_found' });
      throw new Error('apply_not_found');
    }
    learnedActions.push(`apply:${applied.clicked}`);
    stepsCompleted += 1;
    await page.waitForTimeout(2000);
    if (isExcludedUrl(page.url())) {
      return { platform: 'excluded_ats', status: 'excluded_redirect', reachedLastStep: false, stepsCompleted, learnedActions };
    }
  }

  for (let step = 0; step < maxSteps; step++) {
    const signals = await detectPageSignals(page);
    if (BOT_BLOCK_RE.test(signals.bodyText)) {
      recordLearnedPattern(learnedStore, { platform, host, errorType: 'bot_blocked' });
      return { platform, status: 'bot_blocked', reachedLastStep: false, stepsCompleted, learnedActions };
    }

    const filled = await fillVisibleFormFields(page, profile);
    if (filled > 0) learnedActions.push(`filled:${filled}`);

    const postFill = await detectPageSignals(page);
    if (postFill.hasSubmit) {
      // Strictly STOP before clicking final Submit in dry-run mode
      return { platform, status: 'reached_last_step', reachedLastStep: true, stepsCompleted: stepsCompleted + 1, learnedActions };
    }

    if (postFill.hasNext && postFill.nextLocator) {
      await postFill.nextLocator.click({ timeout: 4000 }).catch(() => {});
      stepsCompleted += 1;
      await page.waitForTimeout(1800);
      continue;
    }

    if (/sign in|create account|password/i.test(postFill.bodyText)) {
      recordLearnedPattern(learnedStore, { platform, host, errorType: 'auth_gate' });
      return { platform, status: 'auth_gate', reachedLastStep: false, stepsCompleted, learnedActions };
    }

    break;
  }

  return {
    platform,
    status: stepsCompleted > 0 ? 'partial_progress' : 'stalled',
    reachedLastStep: false,
    stepsCompleted,
    learnedActions,
  };
}

export { classifyStepError };

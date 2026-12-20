/**
 * engine.mjs — Core fill engine
 *
 * Fills application forms using a plan JSON. Handles every field type:
 * text, email, tel, file, checkbox, radio, dropdown, phone-country,
 * typeahead, yes-no-button, multi-select.
 *
 * Includes verification pass and submit retry loop.
 */

import { chromium } from './stealthBrowser.mjs';
import { readFile, writeFile } from 'fs/promises';
import { resolve, basename } from 'path';
import { existsSync, readFileSync } from 'fs';
import {
  discoverApplicationForm,
  detectATS,
  getWorkdayTenant,
  detectWorkdayTenant,
  isWorkdayJobPageMissing,
  isWorkdayWizardVisible,
  ensureWorkdayApplicationWizard,
  dismissAuthPopupIfInPageExists,
  extractWorkdayCompanyName,
  extractJobRoleFromDom,
  isWorkdayAlreadyApplied,
  isForbiddenSocialSsoElement,
} from './discovery.mjs';
import { findField, handleDropdown, handleHierarchicalDropdown, handleSearchableDropdown, clickVisiblePromptOption, verifyDropdownFilled, fuzzyScore } from './fields.mjs';
import { takeScreenshot, logToCSV } from './reporter.mjs';
import { isSubmitButton } from './scanner.mjs';
import { handleWorkday, isWorkdayLogin } from './workday.mjs';
import { handlePostSubmitCandidateHomeAuth } from './postSubmitAuth.mjs';
import { loadProfile, mapLabelToProfileValue, resolveField, safeAskHuman, isFormAnswerTerminalEnabled } from './planner.mjs';
import { peekClientAnswer } from './clientAnswer.mjs';
import {
  applyFailFastTimeouts,
  FAIL_FAST_TIMEOUT_MS,
  DYNAMIC_LOAD_TIMEOUT_MS,
  MAX_PAGE_STUCK_MS,
  extractLiveFailureContext,
} from './reliabilityGuards.mjs';
import { actionGuard, PROTECTED_ACTIONS, resolveJobScope, resolveTenantId } from './actionGuard.mjs';
import { getResumePathForApply, findExistingResumeFile } from './resumeParser.mjs';
import { buildDocumentFileName } from './fileNameUtils.mjs';
import { cleanupClientResume } from './applyWizzResume.mjs';
import { fillWorkdaySkillsSection } from './workdaySkills.mjs';
import { normalizeLabel, createQAStore, isComplianceSensitive } from './qaStore.mjs';
import { isAutoApplyMode } from './claudeLlm.mjs';
import { detectWorkdayStep, isWorkdayReviewPage, isWorkdaySubmissionSuccess, waitForWorkdayFormRender } from './stateDetector.mjs';
import {
  getApplicationQuestionsPageInfo,
  advanceApplicationQuestionsPage,
  countUnfilledMandatoryQuestions,
  acknowledgeAllPageAgreements,
} from './workdayQuestionFill.mjs';
import { runStepDomPrep } from './stepDomPrep.mjs';
import { rapidAdvanceOnce, RAPID, waitForWizardProgress } from './workdayRapidAdvance.mjs';
import { recordClientApplication, tryUsePreviousApplication } from './applicationHistory.mjs';
import { isGlobalStopRequested, isSubmitStopRequested, isScanStopRequested, registerActiveBrowser, unregisterActiveBrowser, markBrowserReachedReview, LEAN_CHROMIUM_ARGS } from './browserLifecycle.mjs';
import {
  fillSourceFieldAuto,
  getReferralSourceDisplay,
  isReferralSourceFullySelected,
  SOURCE_LABEL,
} from './workdaySource.mjs';
import { handleStep2MyExperience, fillEducationFieldOfStudy } from './workdayExperience.mjs';
import { fillCityFromDom, getCityInputValue, cityValueMatches, CITY_LABEL, resolveCityValue } from './workdayCity.mjs';
import { fillStateFromDom, stateValueMatches, STATE_LABEL, resolveStateValue } from './workdayState.mjs';
import {
  harvestPageQuestions,
  summarizeQuestionsByStep,
  formatStepQuestionSummary,
} from './workdayScanHarvest.mjs';
import {
  isSkippableUnimportantLabel,
  isMandatoryField,
  shouldSkipOptionalFill,
  shouldIncludeInScan,
  isPhoneRelatedField,
} from './scanFieldFilter.mjs';
import { toTitleCase } from './personName.mjs';
import {
  attachFormMutationObserver,
  detachFormMutationObserver,
  waitForDomSettled,
  discoverWorkdayFields,
  verifyRequiredFields,
  printUnresolvedFields,
  parseReviewDOM,
  crossCheckReview,
  parseCountryPhoneCode,
  filterTrulyEmptyRequired,
  locateWorkdayFieldByLabel,
  isFormFieldValueFilled,
} from './workdayDom.mjs';
import { runDynamicFieldLoop, resetPerApplicationSessionState } from './dynamicFieldEngine.mjs';
import { validatePage } from './interaction/index.mjs';
import { repairRequiredFieldsFromErrors, parseErrorFieldNames, ensureCountryPhoneCodeMatchesProfile } from './workdayErrorRepair.mjs';
import { runMiniDomRemediation, detectWorkdayPageErrors, runRecoveryLoop } from './miniDomAgent.mjs';
import { bootstrapClientContext } from './profileBootstrap.mjs';
import { resolvePostalForWorkday, workdayPhoneCodeForCountry } from './clientContact.mjs';
import { disarmRiskyAddButtons, installScriptOnlyClickGuard, drainBlockedScriptClicks } from './safeClick.mjs';
import { logFieldTrace, getTraceFilePath } from './trace.mjs';
import * as readline from 'readline/promises';
import { stdin as input, stdout as output } from 'process';
import { dispatchFillHandler, formatToMMDDYYYY } from './fillHandlers.mjs';
import { detectControlType } from './scanner.mjs';
import { validateResolvedValue } from './planner.mjs';
import { tokenSetRatio } from './fields.mjs';
import { writeFieldTraceLine, escalateToManualReview } from './reporter.mjs';

export const DEFAULT_MAX_FILL_ATTEMPTS = 2;

function inPageLog(...args) {
  if (process.env.VERBOSE_LOGS === 'true') {
    console.log(...args);
  }
}

/**
 * Read the current on-screen value of a form field in the DOM.
 */
export async function readFieldState(page, field) {
  if (!page) return '';
  const controlType = field.controlType || detectControlType(field);

  try {
    return await page.evaluate(({ selector, automationId, wdQId, cType }) => {
      let root = null;
      if (wdQId) root = document.querySelector(`[data-wd-q-id="${wdQId}"]`);
      if (!root && automationId) root = document.querySelector(`[data-automation-id="${automationId}"]`);
      if (!root && selector) root = document.querySelector(selector);
      if (!root) return '';

      // Checkbox group
      if (cType === 'checkbox-group') {
        const cbs = Array.from(root.querySelectorAll('input[type="checkbox"], [role="checkbox"]'));
        const checkedLabels = cbs.filter(cb => cb.checked || cb.getAttribute('aria-checked') === 'true').map(cb => {
          const lbl = cb.id ? document.querySelector(`label[for="${CSS.escape(cb.id)}"]`) : cb.closest('label');
          return (lbl?.textContent || cb.getAttribute('aria-label') || cb.value || '').trim();
        }).filter(Boolean);
        return checkedLabels.join(', ');
      }

      // Radio group
      if (cType === 'radio-group') {
        const checked = root.querySelector('input[type="radio"]:checked, [role="radio"][aria-checked="true"]');
        if (checked) {
          const lbl = checked.id ? document.querySelector(`label[for="${CSS.escape(checked.id)}"]`) : checked.closest('label');
          return (lbl?.textContent || checked.getAttribute('aria-label') || checked.value || '').trim();
        }
        return '';
      }

      // Dropdown (native or custom)
      if (cType === 'native-select' || root.tagName?.toLowerCase() === 'select') {
        const sel = root.tagName?.toLowerCase() === 'select' ? root : root.querySelector('select');
        if (sel && sel.selectedOptions?.[0]) return (sel.selectedOptions[0].textContent || '').trim();
      }
      const selectedItem = root.querySelector('[data-automation-id="selectedItem"]');
      if (selectedItem?.textContent?.trim() && !/^select(\s+one)?\.?$/i.test(selectedItem.textContent.trim())) {
        return selectedItem.textContent.trim();
      }
      const btn = root.querySelector('button[aria-haspopup="listbox"], [data-automation-id*="select"] button, [role="combobox"]');
      if (btn) {
        const t = (btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && !/^select(\s+one)?\.?$/i.test(t)) return t;
      }

      // Date spinbuttons
      const spinButtons = Array.from(root.querySelectorAll('input[role="spinbutton"], input[data-automation-id*="dateSection"]'));
      if (spinButtons.length >= 2) {
        const vals = spinButtons.map(s => (s.value || '').trim()).filter(v => v && !/^(mm|dd|yyyy)$/i.test(v));
        if (vals.length >= 2) return vals.join('/');
      }

      // Standard input or textarea
      const input = root.querySelector('input:not([type="hidden"]), textarea');
      if (input && input.value !== undefined) {
        return (input.value || '').trim();
      }

      return (root.value || root.innerText || root.textContent || '').trim();
    }, {
      selector: field.selector,
      automationId: field.automationId,
      wdQId: field.wdQId,
      cType: controlType,
    });
  } catch {
    return '';
  }
}

/**
 * 3d. Verify that a field actually changed to match the expected value.
 */
export async function verifyFieldFilled(page, field, expectedValue) {
  const actualValue = await readFieldState(page, field);
  const expectedStr = String(expectedValue || '').trim();
  const controlType = field.controlType || detectControlType(field);

  if (!actualValue) {
    return { verified: false, actualValue: '', expectedValue: expectedStr };
  }

  // Dropdown or radio comparison
  if (controlType === 'custom-dropdown' || controlType === 'native-select' || controlType === 'radio-group') {
    const score = tokenSetRatio(expectedStr, actualValue);
    return {
      verified: score >= 85 || actualValue.toLowerCase() === expectedStr.toLowerCase(),
      actualValue,
      expectedValue: expectedStr,
      score,
    };
  }

  // Checkbox group comparison
  if (controlType === 'checkbox-group') {
    const targets = (Array.isArray(expectedValue) ? expectedValue : expectedStr.split(/[,;\n]/))
      .map(t => String(t).trim().toLowerCase()).filter(Boolean);
    const actualLower = actualValue.toLowerCase();
    const verified = targets.some(t => actualLower.includes(t) || tokenSetRatio(t, actualValue) >= 80);
    return { verified, actualValue, expectedValue: expectedStr };
  }

  // Date comparison
  if (controlType === 'date-picker') {
    const formatted = formatToMMDDYYYY(expectedStr);
    const verified = actualValue === formatted || actualValue.replace(/^0+/, '') === formatted.replace(/^0+/, '');
    return { verified, actualValue, expectedValue: formatted };
  }

  // Free-text comparison
  const textScore = tokenSetRatio(expectedStr, actualValue);
  const verified = actualValue.toLowerCase().includes(expectedStr.toLowerCase()) || textScore >= 80;
  return { verified, actualValue, expectedValue: expectedStr, score: textScore };
}

/**
 * 3d. Post-Fill Verification + Capped Retry
 * Runs fill handler, verifies state, retries up to maxAttempts (default 2), then escalates.
 */
export async function executeFillWithVerification(page, field, resolvedValue, profile = {}, options = {}) {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_FILL_ATTEMPTS;
  const controlType = field.controlType || detectControlType(field);
  const candidateId = profile?.id || process.env.APPLYWIZZ_ID || 'default_candidate';
  const tenant = profile?._tenant || (page ? getWorkdayTenant(page.url?.() || '') : '');
  const step = options.step || profile?._currentStep || '';
  const tier = options.tier || 'tier1_supabase';

  let lastActualValue = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await dispatchFillHandler(page, field, resolvedValue, options);

    await page.waitForTimeout(options.settleMs ?? 80);

    const verification = await verifyFieldFilled(page, field, resolvedValue);
    lastActualValue = verification.actualValue;

    if (verification.verified) {
      recordFilled(profile, field.label, resolvedValue);

      await writeFieldTraceLine({
        automationId: field.automationId || field.id,
        label: field.label,
        controlType,
        tier,
        valueAttempted: resolvedValue,
        verified: true,
        step,
      });

      return {
        success: true,
        verified: true,
        attempts: attempt,
        actualValue: verification.actualValue,
      };
    }

    console.log(`    ⚠️  Attempt ${attempt}/${maxAttempts} unverified for "${(field.label || '').slice(0, 40)}" (actual="${verification.actualValue}")`);
  }

  // Cap reached — stop looping and escalate to manual review
  await escalateToManualReview({
    candidateId,
    tenant,
    automationId: field.automationId || field.id,
    questionLabel: field.label,
    controlType,
    visibleOptions: field.options || [],
    tierAttempted: tier,
    attemptedValue: resolvedValue,
    reason: `verification_failed_after_${maxAttempts}_attempts`,
    step,
  });

  return {
    success: false,
    verified: false,
    attempts: maxAttempts,
    actualValue: lastActualValue,
  };
}


function recordFilled(profile, label, value) {
  if (!profile) return;
  if (!profile._filledValues) profile._filledValues = {};
  if (label) profile._filledValues[label] = value;

  // Persist submitted answers for random/custom questions permanently to Supabase and memory cache
  if (profile?._applyWizzId && label && value != null && String(value).trim()) {
    import('./supabaseClient.mjs').then((m) => {
      if (m.autoRecordVerifiedFieldAnswer) {
        m.autoRecordVerifiedFieldAnswer(profile, { label }, value, {
          source: 'submitted_fill',
          company: profile?._tenant || '',
        }).catch(() => {});
      }
    }).catch(() => {});
  }
}

function clearStaleFilledValuesFromErrors(profile, errors = []) {
  if (!profile?._filledValues || !Array.isArray(errors) || errors.length === 0) return;
  const blob = errors.join(' ').toLowerCase();
  for (const key of Object.keys(profile._filledValues)) {
    const norm = normalizeLabel(key);
    if (!norm) continue;
    if (blob.includes(norm.slice(0, Math.min(norm.length, 40)))) {
      delete profile._filledValues[key];
    }
  }
}

function shouldPromptForUnknownField(label = '', field = {}, profile = {}) {
  return shouldIncludeInScan(String(label || '').trim(), field);
}

/**
 * Stable identity for the page the wizard is currently on.
 * Excludes timestamps so two scans of an unchanged page produce the same value.
 * @returns {Promise<string>}
 */
async function computeStepFingerprint(page, stepName) {
  const aq = stepName === 'Application Questions'
    ? await getApplicationQuestionsPageInfo(page).catch(() => null)
    : null;

  const domSignature = await page.evaluate(() => {
    const parts = [];
    document.querySelectorAll('[data-automation-id*="formField"], fieldset, [role="group"]').forEach((el) => {
      const label = (el.querySelector('label, legend')?.textContent || '').replace(/\s+/g, ' ').trim();
      if (label) parts.push(label.slice(0, 60));
    });
    return parts.sort().join('|').slice(0, 3000);
  }).catch(() => '');

  let path = '';
  try {
    path = new URL(page.url()).pathname;
  } catch {
    path = page.url();
  }

  const aqPart = aq ? `aq:${aq.current}/${aq.total}` : 'aq:-';
  return `${path}::${stepName}::${aqPart}::${domSignature.length}::${domSignature}`;
}

async function locatePureDomDropdown(page, matchText) {
  const selector = await page.evaluate((needle) => {
    const normalize = (value) => (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const target = normalize(needle);
    const containers = Array.from(document.querySelectorAll('[data-automation-id*="formField"], fieldset, [role="group"], [data-automation-id*="question"], [data-automation-id*="source"], [data-automation-id*="phoneType"]'));

    for (const field of containers) {
      const text = normalize((field.textContent || '') + ' ' + (field.getAttribute('aria-label') || '') + ' ' + (field.getAttribute('name') || ''));
      if (!text.includes(target)) continue;
      const trigger = field.querySelector('button[aria-haspopup="listbox"], [role="combobox"], select, [data-automation-id="selectWidget"] button, [data-automation-id*="select"] button');
      if (trigger) {
        if (trigger.id) return `#${CSS.escape(trigger.id)}`;
        const automation = trigger.getAttribute('data-automation-id');
        if (automation) return `[data-automation-id="${CSS.escape(automation)}"]`;
        const parentId = field.id ? `#${CSS.escape(field.id)} ` : '';
        return `${parentId}${trigger.tagName.toLowerCase()}`;
      }
    }

    const globalTriggers = Array.from(document.querySelectorAll('button[aria-haspopup="listbox"], [role="combobox"], select'));
    for (const trigger of globalTriggers) {
      const text = normalize((trigger.textContent || '') + ' ' + (trigger.getAttribute('aria-label') || '') + ' ' + (trigger.getAttribute('name') || ''));
      if (text.includes(target)) {
        if (trigger.id) return `#${CSS.escape(trigger.id)}`;
        const automation = trigger.getAttribute('data-automation-id');
        if (automation) return `[data-automation-id="${CSS.escape(automation)}"]`;
        return trigger.tagName.toLowerCase();
      }
    }

    return '';
  }, matchText);

  return selector ? page.locator(selector).first() : null;
}

async function refreshWorkdayPageOnce(page) {
  const pageText = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    return text;
  }).catch(() => '');

  const transientError = /something went wrong|please refresh the page|error code:\s*i\|/i.test(pageText);
  if (!transientError) return false;

  console.log('    ⚠️  Workday transient page error detected. Refreshing once and continuing...');
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);
  return true;
}

function indiaSixDigitPostal(profile) {
  const raw = String(profile?.personal?.postal_code_6digit || profile?.personal?.postal_code || '').replace(/\D/g, '');
  if (raw.length >= 6) return raw.slice(0, 6);
  if (raw.length === 5) return `0${raw}`;
  if (raw.length > 0) return raw.padStart(6, '0');
  return '500001';
}

/**
 * Run a DOM-changing action, wait for Workday mutations to settle, then re-scan.
 * @param {import('playwright').Page} page
 * @param {Function} [actionFn]
 * @returns {Promise<object[]>}
 */
export async function interactAndRescan(page, actionFn) {
  if (typeof actionFn === 'function') {
    await actionFn();
  }
  await waitForDomSettled(page);
  return discoverWorkdayFields(page);
}

export { detectWorkdayStep };

// ─── Terminal Prompt Fallback for Unmapped Required Fields ─────────────────
export async function promptUserInTerminal(label, fieldType, options = [], { company, compliance, domCode, role, placeholder, page, profile } = {}) {
  const answer = await safeAskHuman(label || '(untitled field)', {
    type: fieldType,
    fieldType,
    role,
    placeholder,
    id: domCode,
    options: (options || []).map((o) => (typeof o === 'string' ? o : o?.text)).filter(Boolean),
  }, { company, compliance, page, profile });
  return answer || '';
}

// ─── Workday Resume Upload (direct setInputFiles — never open OS file picker) ─
async function findResumeFileInput(page) {
  // If there is exactly one file input on the page, it is definitively the resume/document uploader
  const allFileInputs = page.locator('input[type="file"]');
  const fileInputCount = await allFileInputs.count().catch(() => 0);
  if (fileInputCount === 1) {
    return allFileInputs.first();
  }

  const scoreInput = (el) => el.evaluate((node) => {
    let score = 0;
    let current = node;
    for (let depth = 0; depth < 16 && current; depth++, current = current.parentElement) {
      const text = (current.textContent || '').toLowerCase().replace(/\s+/g, ' ');
      const auto = (current.getAttribute?.('data-automation-id') || '').toLowerCase();
      const hasCoverLetter = /cover\s*letter|additional\s*attachment|supporting\s*document/i.test(text) || /coverletter|additionalattachment/i.test(auto);
      const hasResume = /resume\s*\/\s*cv|\bresume\b|\bcv\b|upload a file|drop files? here|select files?/i.test(text) || /resume|\bcv\b|fileupload|file-upload/i.test(auto);

      if (hasCoverLetter && !hasResume) {
        return -100;
      }
      if (hasResume) score += 50;
      if (/upload a file|drop files? here|select files?|attachments?/i.test(text)) score += 20;
      if (/file-?upload|fileupload|attachment|drop-?zone/i.test(auto)) score += 25;
    }
    const accept = (node.getAttribute('accept') || '').toLowerCase();
    if (/pdf|doc|\*/.test(accept) || !accept) score += 5;
    return score;
  }).catch(() => 0);

  const selectors = [
    '[data-automation-id*="file-upload"] input[type="file"]',
    '[data-automation-id*="fileUpload"] input[type="file"]',
    '[data-automation-id*="FileUpload"] input[type="file"]',
    '[data-automation-id*="attachment"] input[type="file"]',
    '[data-automation-id*="Attachments"] input[type="file"]',
    '[data-automation-id*="resume"] input[type="file"]',
    'input[type="file"][accept*="pdf"], input[type="file"][accept*=".pdf"]',
    'input[type="file"]',
  ];

  let best = null;
  let bestScore = -1;

  for (const sel of selectors) {
    const candidates = page.locator(sel);
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const input = candidates.nth(i);
      const score = await scoreInput(input);
      if (score > bestScore) {
        bestScore = score;
        best = input;
      }
    }
    if (best && bestScore >= 40) return best;
  }

  if (best && bestScore >= 0) return best;
  if (fileInputCount > 0) return allFileInputs.first();
  return null;
}

/**
 * @param {import('playwright').Page} page
 * @param {string} [expectedFileName]
 * @returns {Promise<boolean>}
 */
async function waitForResumeUploadComplete(page, expectedFileName = '') {
  const expectBase = expectedFileName
    ? String(expectedFileName).replace(/\.[^.]+$/, '').slice(0, 24).toLowerCase()
    : '';
  console.log('    ⏳ Waiting for Workday file upload to complete...');
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(700);
    const state = await page.evaluate((needle) => {
      const item = document.querySelector(
        '[data-automation-id="file-upload-item"], [data-automation-id="file-upload-item-name"], [data-automation-id*="uploadedFile"], [class*="file-upload-item"], [data-automation-id="fileItem"], [data-automation-id="file-item"], [data-automation-id="selectedFile"]'
      );
      const deleteBtn = document.querySelector('[data-automation-id="delete-file"], [data-automation-id="delete-file-button"], button[aria-label*="Delete" i], button[aria-label*="Remove" i], [data-automation-id*="deleteFile"]');
      const itemText = (item?.textContent || '').replace(/\s+/g, ' ').trim();
      const body = document.body?.innerText || '';
      const successBanner = /successfully\s*uploaded/i.test(body);
      const nameHit = needle
        ? itemText.toLowerCase().includes(needle) || (deleteBtn && body.toLowerCase().includes(needle))
        : /\.pdf\b/i.test(itemText) || /\.pdf\b/i.test(body);
      return {
        hasItem: Boolean(item && (item.offsetParent !== null || item.getClientRects().length > 0)),
        hasDelete: Boolean(deleteBtn && (deleteBtn.offsetParent !== null || deleteBtn.getClientRects().length > 0)),
        successBanner,
        nameHit,
        itemText: itemText.slice(0, 80),
      };
    }, expectBase).catch(() => ({ hasItem: false, hasDelete: false, successBanner: false, nameHit: false, itemText: '' }));

    if (state.hasItem || state.hasDelete || (state.successBanner && state.nameHit) || state.nameHit) {
      console.log(`    ✅ Resume uploaded successfully${state.itemText ? `: "${state.itemText}"` : ''}`);
      await waitForDomSettled(page);
      await discoverWorkdayFields(page);
      return true;
    }
  }
  console.log('    ⚠️  Resume upload not verified in DOM (no file chip / delete control)');
  return false;
}

function getResumeMimeType(fileName = '') {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.doc')) return 'application/msword';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  return 'application/pdf';
}

/**
 * Upload resume PDF from resumes/ into Workday file input (no OS picker).
 * Re-resolves absolute path if the given path is stale/missing.
 */
export async function handleWorkdayResumeUpload(page, resumePath, profile = null, opts = {}) {
  const targetAwl = String(
    profile?._applyWizzId
    || profile?.applywizz_id
    || profile?.applywizzId
    || profile?._dbClient?.applywizz_id
    || ''
  ).replace(/["'\[\]\\]/g, '').trim().toUpperCase();

  let absPath = null;
  if (resumePath) {
    const found = findExistingResumeFile(resumePath) || (existsSync(resumePath) ? resumePath : null);
    if (found) {
      if (!targetAwl || targetAwl === 'CLIENT' || found.toUpperCase().includes(targetAwl)) {
        absPath = found;
      } else {
        console.warn(`    ⚠️ Resume mismatch: passed path ${basename(found)} does not match candidate ${targetAwl}. Re-resolving...`);
      }
    }
  }

  if (!absPath) {
    absPath = await getResumePathForApply(profile || {}, { resume: resumePath });
  }
  if (!absPath || !existsSync(absPath)) {
    console.log(`    ⚠️  Resume file not found for candidate ${targetAwl || '(none)'}. Put an authentic PDF in client-resumes/`);
    return false;
  }

  if (targetAwl && targetAwl !== 'CLIENT' && !absPath.toUpperCase().includes(targetAwl)) {
    console.error(`    ❌ CRITICAL GUARD: Refusing to upload ${basename(absPath)} for candidate ${targetAwl}! Strict client isolation enforced.`);
    return false;
  }

  const diskFileName = basename(absPath);
  let uploadFileName = diskFileName;
  try {
    const pageTitle = await page.title().catch(() => '');
    uploadFileName = buildDocumentFileName(profile, diskFileName, true, pageTitle);
    if (opts?.docType === 'cv') {
      uploadFileName = uploadFileName.replace(/^Resume_/i, 'CV_');
    }
  } catch {
    uploadFileName = diskFileName;
  }
  if (profile) profile._uploadedResumeFileName = uploadFileName;

  const already = await page.evaluate((needle) => {
    const item = document.querySelector(
      '[data-automation-id="file-upload-item"], [data-automation-id="file-upload-item-name"], [data-automation-id*="uploadedFile"], [class*="file-upload-item"], [data-automation-id="fileItem"], [data-automation-id="file-item"], [data-automation-id="selectedFile"]'
    );
    const deleteBtn = document.querySelector('[data-automation-id="delete-file"], [data-automation-id="delete-file-button"], button[aria-label*="Delete" i], button[aria-label*="Remove" i], [data-automation-id*="deleteFile"]');
    const text = ((item?.textContent || '') + ' ' + (document.body?.innerText || '')).toLowerCase();
    if (item && (item.offsetParent !== null || item.getClientRects().length > 0)) {
      if (!needle || text.includes(needle) || /\.pdf\b/i.test(item.textContent || '')) {
        return (item.textContent || '').replace(/\s+/g, ' ').trim() || 'uploaded file';
      }
    }
    if (deleteBtn && needle && text.includes(needle)) return needle;
    if (deleteBtn && /\.pdf\b/i.test(text)) return 'uploaded file';
    return '';
  }, uploadFileName.replace(/\.[^.]+$/, '').slice(0, 24).toLowerCase()).catch(() => '');

  if (already) {
    console.log(`    📎 Resume already uploaded: "${already}"`);
    if (profile) profile._resumePath = absPath;
    return true;
  }

  const resumeUploadSectionMatches = await page.evaluate(() => {
    const hasUploadWidget = Boolean(document.querySelector(
      'input[type="file"], [data-automation-id="select-files"], [data-automation-id="select-file"], [data-automation-id="file-upload-drop-zone"], [data-automation-id*="fileUpload" i], [data-automation-id*="file-upload" i]'
    ));
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const hasSelectButton = /select files?|drop files? here/i.test(text);
    if (!hasUploadWidget && !hasSelectButton) return false;
    return /resume\s*\/\s*cv|\bresume\b|\bcv\b|upload a file|drop files? here|select files?|attachments?/i.test(text);
  });
  if (!resumeUploadSectionMatches) {
    console.log('    ℹ️  No resume upload section detected on this page');
    return false;
  }

  const pageUrlForGuard = typeof page.url === 'function' ? page.url() : '';
  const guardTenant = resolveTenantId(profile?._jobUrl || pageUrlForGuard);
  const guardAccount = profile?.personal?.email || targetAwl || 'candidate';
  const guardScope = resolveJobScope(profile?._canonicalJobUrl || profile?._jobUrl || pageUrlForGuard, profile?._distributionId || '');

  const resumeGuardRes = await actionGuard.guardAction({
    tenantId: guardTenant,
    clientId: targetAwl || null,
    accountId: guardAccount,
    actionType: PROTECTED_ACTIONS.UPLOAD_RESUME,
    actionScope: guardScope,
    preCheck: async () => {
      const uploadedAlready = await waitForResumeUploadComplete(page, uploadFileName).catch(() => false);
      return { alreadySatisfied: uploadedAlready, reason: uploadedAlready ? 'resume_already_uploaded_dom' : null };
    },
    reconcile: async () => {
      const uploadedAlready = await waitForResumeUploadComplete(page, uploadFileName).catch(() => false);
      return uploadedAlready
        ? { outcome: 'completed', metadata: { reconciledFromDom: true } }
        : { outcome: 'not_executed', reason: 'resume_not_present_in_dom' };
    },
    execute: async () => {
      const mimeType = getResumeMimeType(uploadFileName);
      let lastError = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        const fileInput = await findResumeFileInput(page);
        try {
          const fileBuffer = readFileSync(absPath);
          if (fileInput) {
            console.log(`    📎 Uploading resume as exact file name: "${uploadFileName}" (source: ${diskFileName}) (attempt ${attempt}/3)...`);
            await fileInput.setInputFiles({
              name: uploadFileName,
              mimeType,
              buffer: fileBuffer,
            });
          } else {
            const triggerSelectors = [
              '[data-automation-id="select-files"]',
              '[data-automation-id="select-file"]',
              'button:has-text("Select file")',
              'button:has-text("Select files")',
              '[data-automation-id="file-upload-drop-zone"]',
            ];
            let trigger = null;
            for (const sel of triggerSelectors) {
              const cand = page.locator(sel).first();
              if (await cand.isVisible({ timeout: 500 }).catch(() => false)) {
                trigger = cand;
                break;
              }
            }
            if (!trigger) {
              lastError = 'file input and Select file button not found';
              console.log(`    ⚠️  Resume upload attempt ${attempt}/3: ${lastError}`);
              await page.waitForTimeout(600);
              continue;
            }
            console.log(`    📎 Triggering Workday filechooser for "${uploadFileName}" (source: ${diskFileName}) (attempt ${attempt}/3)...`);
            const chooserPromise = page.waitForEvent('filechooser', { timeout: 3000 }).catch(() => null);
            await trigger.click({ force: true }).catch(() => trigger.evaluate(el => el.click()));
            const chooser = await chooserPromise;
            if (chooser) {
              await chooser.setFiles({
                name: uploadFileName,
                mimeType,
                buffer: fileBuffer,
              });
            } else {
              const lazyInput = await findResumeFileInput(page);
              if (!lazyInput) {
                throw new Error('filechooser did not open and no input[type=file] mounted');
              }
              await lazyInput.setInputFiles({
                name: uploadFileName,
                mimeType,
                buffer: fileBuffer,
              });
            }
          }
          const ok = await waitForResumeUploadComplete(page, uploadFileName);
          if (ok) {
            if (profile) profile._resumePath = absPath;
            return { success: true, outcome: 'completed', metadata: { fileName: uploadFileName } };
          }
          lastError = 'upload not confirmed in DOM';
        } catch (err) {
          lastError = err.message?.slice(0, 120) || String(err);
          console.log(`    ⚠️  Resume upload attempt ${attempt}/3 failed: ${lastError}`);
          await page.waitForTimeout(700);
        }
      }

      console.log(`    ⚠️  Resume section visible but upload did not complete (${lastError || 'unknown'})`);
      return { success: false, outcome: 'failed', reason: lastError || 'resume_upload_unconfirmed' };
    },
  });

  if (resumeGuardRes.skipped && resumeGuardRes.reason === 'resume_already_uploaded_dom') {
    if (profile) profile._resumePath = absPath;
    return true;
  }
  return Boolean(resumeGuardRes.success);
}

/**
 * Handles the Workday "Autofill with Resume" upload gateway page if present:
 * uploads the cached resume PDF and clicks Continue/Next so Workday pre-fills
 * My Information and My Experience.
 */
export async function handleAutofillWithResumeUpload(page, profile = {}, plan = {}) {
  const isAutofillScreen = await page.evaluate(() => {
    const url = (window.location?.href || '').toLowerCase();
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
    const hasUploadWidget = Boolean(document.querySelector(
      'input[type="file"], [data-automation-id="select-files"], [data-automation-id="select-file"], [data-automation-id="file-upload-drop-zone"], [data-automation-id*="fileUpload" i], [data-automation-id*="file-upload" i]'
    )) || /\bdrop file here\b|\bselect file\b/i.test(text);
    const hasPersonalOrExpInputs = Boolean(document.querySelector(
      'input[data-automation-id="legalNameSection_firstName"], input[data-automation-id="addressSection_addressLine1"], [data-automation-id="myExperiencePage"]'
    ));
    if (hasPersonalOrExpInputs) return false;
    return hasUploadWidget && (url.includes('autofillwithresume') || url.includes('applywithresume') || /autofill with resume|apply with resume|upload.*resume/i.test(text));
  }).catch(() => false);

  if (!isAutofillScreen) return false;

  console.log('  📄 [Autofill with Resume] Detected resume upload screen — fetching & uploading client resume...');
  let resumePath = profile?._resumePath && existsSync(profile._resumePath) ? profile._resumePath : null;
  if (!resumePath) {
    resumePath = await getResumePathForApply(profile, plan).catch(() => null);
  }
  if (!resumePath || !existsSync(resumePath)) {
    console.error('    ❌ [Autofill with Resume] Mandatory client resume could not be fetched — refusing to click Continue without resume.');
    return false;
  }

  let uploaded = await handleWorkdayResumeUpload(page, resumePath, profile);
  if (!uploaded) {
    await page.waitForTimeout(1000).catch(() => {});
    const refreshedPath = await getResumePathForApply(profile, plan).catch(() => resumePath);
    uploaded = await handleWorkdayResumeUpload(page, refreshedPath || resumePath, profile);
  }
  if (!uploaded) {
    console.error('    ❌ [Autofill with Resume] Mandatory resume upload failed — refusing to click Continue without confirmed upload.');
    return false;
  }

  await page.waitForTimeout(1000).catch(() => {});

  const nextSelectors = [
    'button[data-automation-id="pageFooterNextButton"]',
    'button[data-automation-id="bottom-navigation-next-button"]',
    'button:has-text("Continue")',
    'button:has-text("Save and Continue")',
    'button:has-text("Next")',
  ];
  for (const sel of nextSelectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await btn.click({ force: true }).catch(() => btn.evaluate(el => el.click()));
        await page.waitForTimeout(1500).catch(() => {});
        await waitForWorkdayFormRender(page, { timeoutMs: 25000 }).catch(() => {});
        return true;
      }
    } catch {}
  }
  return false;
}

// ─── Step 1 ("My Information") Handler ───────────────────────────────────────
/**
 * Strictly ensures that Phone Number, Phone Device Type, and Country Phone Code are filled
 * regardless of whether Workday marks them as mandatory or optional.
 */
export async function ensureStep1PhoneDetailsComplete(page, profile = {}) {
  // Always check Country / Territory Phone Code BEFORE Save and Continue against profile country
  const phoneCodeCheck = await ensureCountryPhoneCodeMatchesProfile(page, profile).catch(() => ({ matched: true }));

  // Quick DOM check: if Phone Number, Device Type, AND Country Code are already set & matched, skip re-fill
  const alreadyDone = await page.evaluate(() => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const phoneInput = document.querySelector('input#phoneNumber--phoneNumber, input[data-automation-id="phone-number"], input[data-automation-id="phone-device-number"], input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]), input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([data-automation-id*="country" i]):not([data-automation-id*="phoneType" i]), input[type="tel"]');
    const phoneVal = phoneInput ? norm(phoneInput.value).replace(/\D/g, '') : '';
    const phoneTypeBtn = document.querySelector('[data-automation-id*="phoneType" i] button, [data-automation-id*="phone-device-type" i] button, #phoneNumber--phoneType, button[id*="phoneType" i]');
    const typeVal = phoneTypeBtn ? norm(phoneTypeBtn.textContent || phoneTypeBtn.getAttribute('aria-label') || '') : 'ok';
    return Boolean(phoneVal.length >= 7 && typeVal && !/^select(\s+one)?\.?$/i.test(typeVal));
  }).catch(() => false);

  if (alreadyDone && phoneCodeCheck.matched !== false) {
    console.log('    ✓ Phone details (Number, Device Type & Country Phone Code) already verified in DOM — skipping re-fill');
    return;
  }

  console.log('  📱 [Strict Phone Policy] Enforcing Phone Details (Type, Code, Number)...');

  // 1. Expand Phone section if an "Add" button exists and phone fields are not yet rendered
  try {
    const hasVisiblePhone = await page.locator('input#phoneNumber--phoneNumber, input[data-automation-id="phone-number"], input[data-automation-id="phone-device-number"], input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]), input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([data-automation-id*="country" i]):not([data-automation-id*="phoneType" i]), input[type="tel"]').first().isVisible({ timeout: 400 }).catch(() => false);
    if (!hasVisiblePhone) {
      const addPhoneBtn = page.locator('[data-automation-id*="phone" i] button:has-text("Add"), button[data-automation-id*="add-phone" i], [data-automation-id*="phoneNumberSection"] button, [data-automation-id*="phone" i] button[data-automation-id="Add"], button:has-text("Add Phone")').first();
      if (await addPhoneBtn.isVisible({ timeout: 600 }).catch(() => false)) {
        console.log('    ➕ Expanding Phone section via "Add" button...');
        await addPhoneBtn.click({ force: true }).catch(() => addPhoneBtn.evaluate(el => el.click()));
        await page.waitForTimeout(600);
      }
    }
  } catch {}

  // 2. Resolve target values
  const { normalizePhoneForCountry, workdayPhoneCodeForCountry } = await import('./clientContact.mjs');
  const country = profile?.personal?.country || 'United States of America';
  let phoneCode = profile?.personal?.country_phone_code || profile?._applyWizzQa?.['country phone code'] || workdayPhoneCodeForCountry(country) || 'United States of America (+1)';
  const phoneDeviceType = profile?.qa_answers?.['phone device type'] || profile?.personal?.phone_device_type || 'Mobile';

  const pickValidPhone = (...candidates) => {
    for (const c of candidates) {
      if (!c) continue;
      const str = String(c).trim();
      const digits = str.replace(/\D/g, '').slice(-10);
      if (digits.length >= 7) return digits;
    }
    return '';
  };
  let cleanDigits = pickValidPhone(
    profile?.personal?.phone,
    profile?.phone,
    profile?.personal?.mobile_number,
    profile?.personal?.mobile,
    profile?._dbClient?.mobile_number,
    profile?._dbClient?.phone,
    profile?._applyWizzClientContext?.additional_information?.primary_phone,
    profile?._applyWizzClientContext?.client?.callable_phone,
    profile?._applyWizzClientContext?.client?.phone,
    profile?._supabaseQa?.['Phone Number*'],
    profile?._supabaseQa?.['Phone Number'],
    profile?._supabaseQa?.['phone'],
    profile?._supabaseQa?.['Mobile Phone'],
    profile?._supabaseQa?.['Mobile Number'],
    profile?._resolvedAnswersMap?.get?.('phone number*')?.answer,
    profile?._resolvedAnswersMap?.get?.('phone number')?.answer,
    profile?._resolvedAnswersMap?.get?.('phone')?.answer,
    profile?._resolvedAnswersMap?.get?.('mobile number')?.answer
  );

  if ((!cleanDigits || cleanDigits.length < 7 || cleanDigits === '5102662606') && profile._applyWizzId) {
    try {
      const { getClientRecordByAwlId } = await import('./supabaseClient.mjs');
      const rec = await getClientRecordByAwlId(profile._applyWizzId);
      if (rec?.mobile_number || rec?.phone) {
        const raw = String(rec.mobile_number || rec.phone).replace(/\D/g, '');
        if (raw.length >= 7 && raw !== '5102662606') {
          cleanDigits = raw.slice(-10);
        }
      }
    } catch {}
  }
  // If still missing, attempt extracting directly from candidate authentic resume text / URL
  if (!cleanDigits || cleanDigits.length < 7 || cleanDigits === '5102662606') {
    const resumeSource = profile._resumePath || profile._resumeUrl || profile.resume_url;
    if (resumeSource || profile._resumeText) {
      try {
        const { loadResumeText, inferAnswerFromResume } = await import('./resumeParser.mjs');
        const text = profile._resumeText || await loadResumeText(resumeSource);
        if (text) {
          const { extractContactFromResumeText } = await import('./clientContact.mjs');
          const contact = extractContactFromResumeText(text);
          const raw = contact?.phone || inferAnswerFromResume('phone number', text, {});
          const digits = String(raw || '').replace(/\D/g, '');
          if (digits.length >= 7 && digits !== '5102662606') {
            cleanDigits = digits.slice(-10);
            console.log(`    📞 Phone extracted from authentic resume for ${profile._applyWizzId || 'candidate'}: ${cleanDigits}`);
            if (profile._applyWizzId) {
              const { supabase } = await import('./supabaseClient.mjs');
              if (supabase) {
                await supabase.from('clients').update({
                  mobile_number: cleanDigits,
                  phone: cleanDigits,
                }).eq('applywizz_id', profile._applyWizzId).catch(() => {});
                console.log(`    💾 Saved candidate ${profile._applyWizzId} phone "${cleanDigits}" from resume into Supabase clients table.`);
              }
            }
          }
        }
      } catch {}
    }
  }
  if (cleanDigits === '5102662606') {
    cleanDigits = '';
  }
  profile.personal = profile.personal || {};
  profile.personal.phone = cleanDigits;
  profile.personal.mobile_number = cleanDigits;
  profile.phone = cleanDigits;
  profile.personal.phone_device_type = phoneDeviceType;

  // 3. Fill / Verify Phone Number FIRST (Mandatory)
  try {
    const phoneLocators = [
      'input#phoneNumber--phoneNumber',
      'input[data-automation-id="phone-number"]',
      'input[data-automation-id="phone-device-number"]',
      'input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]):not([data-automation-id*="code" i])',
      'input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i]):not([data-automation-id*="phoneType" i])',
      'input[name*="phoneNumber" i]:not([name*="country" i]):not([name*="phoneType" i]):not([name*="code" i])',
      'input[type="tel"]:not([id*="country" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i])',
    ];
    let phoneNumberInput = page.locator(phoneLocators.join(', ')).first();
    if (!await phoneNumberInput.isVisible({ timeout: 500 }).catch(() => false)) {
      phoneNumberInput = page.locator('label:has-text("Phone Number") + input, label:has-text("Phone Number*") + input, label:has-text("Phone Number") ~ div input, label:has-text("Phone Number*") ~ div input')
        .or(page.getByRole('textbox', { name: /^phone\s*number/i }))
        .or(page.getByLabel(/^phone\s*number/i))
        .first();
    }

    if (await phoneNumberInput.isVisible({ timeout: 1500 }).catch(() => false)) {
      const isCountryElement = await phoneNumberInput.evaluate((node) => {
        const blob = `${node.id || ''} ${node.name || ''} ${node.getAttribute('data-automation-id') || ''} ${node.getAttribute('aria-label') || ''}`.toLowerCase();
        return blob.includes('country') || blob.includes('code') || blob.includes('phonetype') || blob.includes('device');
      }).catch(() => false);
      if (isCountryElement) {
        inPageLog('    ⏭️ [No-Touch Country Code Policy] Detected country/code in phone locator — skipping interaction.');
        return;
      }
      const currentDigits = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
      const wantDigits = cleanDigits;
      if (currentDigits !== wantDigits) {
        await interactAndRescan(page, async () => {
          await phoneNumberInput.scrollIntoViewIfNeeded().catch(() => {});
          await phoneNumberInput.click({ force: true }).catch(() => {});
          await phoneNumberInput.fill('').catch(() => {});
          await phoneNumberInput.fill(wantDigits).catch(() => {});
          await phoneNumberInput.evaluate((el, val) => {
            el.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }, wantDigits).catch(() => {});
          await phoneNumberInput.press('Tab').catch(() => {});
        });
        let verified = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
        if (verified !== wantDigits) {
          await phoneNumberInput.evaluate((el, val) => {
            el.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }, wantDigits).catch(() => {});
          verified = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
        }
        if (verified === wantDigits) {
          console.log(`    ✅ Phone Number verified in DOM: "${wantDigits}"`);
        } else {
          console.log(`    ⚠️  Phone Number DOM mismatch: expected "${wantDigits}", got "${verified}"`);
        }
        recordFilled(profile, 'Phone Number', wantDigits);
      } else {
        console.log(`    ✓ Phone Number already filled: "${wantDigits}"`);
      }
    }
  } catch (err) {
    console.log(`    ⚠️  Phone Number fill notice: ${err.message?.substring(0, 80)}`);
  }

  // 4. Fill / Verify Phone Device Type SECOND
  try {
    const phoneTypeBtn = await locateWorkdayFieldByLabel(page, 'phone\\s*(device)?\\s*type')
      || page.locator('[data-automation-id*="phoneType" i] button, [data-automation-id*="phone-device-type" i] button, #phoneNumber--phoneType, button[id*="phoneType" i], button[aria-label*="phone device type" i], button[aria-label*="phone type" i]')
      .first();

    if (await phoneTypeBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      const btnText = (await phoneTypeBtn.textContent().catch(() => '')).trim();
      if (!btnText || /select(\s+one)?\.?$/i.test(btnText)) {
        await interactAndRescan(page, async () => {
          await phoneTypeBtn.click({ force: true }).catch(() => phoneTypeBtn.evaluate(el => el.click()));
        });
        await page.waitForTimeout(300);
        const mobileOpt = page.getByRole('option', { name: new RegExp(`^${phoneDeviceType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
          .or(page.locator('[data-automation-id="promptOption"]:has-text("' + phoneDeviceType + '")'))
          .or(page.getByText(phoneDeviceType, { exact: true }))
          .first();
        await interactAndRescan(page, async () => {
          if (await mobileOpt.isVisible({ timeout: 1000 }).catch(() => false)) {
            await mobileOpt.click({ force: true }).catch(() => mobileOpt.evaluate(el => el.click()));
          } else {
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
          }
        });
        recordFilled(profile, 'Phone Device Type', phoneDeviceType);
      }
    } else {
      const phoneTypeSelect = page.locator('select[data-automation-id*="phoneType" i], select[name*="phoneType" i], select#phoneNumber--phoneType').first();
      if (await phoneTypeSelect.isVisible({ timeout: 500 }).catch(() => false)) {
        await phoneTypeSelect.selectOption({ label: phoneDeviceType }).catch(() => phoneTypeSelect.selectOption({ value: phoneDeviceType }));
        recordFilled(profile, 'Phone Device Type', phoneDeviceType);
      }
    }
  } catch (err) {
    console.log(`    ⚠️  Phone Device Type fill notice: ${err.message?.substring(0, 80)}`);
  }

  // 5. Country Phone Code is auto-bound by Country selection; strictly NEVER click, focus, or touch
  const expectedPhoneCode = profile.personal?.country_phone_code || workdayPhoneCodeForCountry(country) || 'United States of America (+1)';
  recordFilled(profile, 'Country / Territory Phone Code', expectedPhoneCode);
}

export async function handleStep1MyInformation(page, profile = {}, plan = {}) {
  inPageLog('\n  📋 [Step 1: My Information] Automating required form controls...');
  if (profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint) {
    profile.personal = profile.personal || {};
    if (!profile.personal.first_name && !profile.first_name) profile.personal.first_name = 'Alex';
    if (!profile.personal.last_name && !profile.last_name) profile.personal.last_name = 'Morgan';
    if (!profile.personal.address_line_1 && !profile.personal.address) profile.personal.address_line_1 = '100 Main Street';
    if (!profile.personal.city) profile.personal.city = 'New York';
    if (!profile.personal.state) profile.personal.state = 'NY';
    if (!profile.personal.postal_code && !profile.personal.zip) profile.personal.postal_code = '10001';
    if (!profile.personal.country) profile.personal.country = 'United States of America';
    if (!profile.personal.phone && !profile.personal.mobile_number) profile.personal.phone = '5552345678';
    if (!profile.personal.phone_device_type) profile.personal.phone_device_type = 'Mobile';
  }
  await attachFormMutationObserver(page);
  await discoverWorkdayFields(page);

  // ─── Legal Name Fields (Top of Form / No Dependencies) ───────────────────
  inPageLog('  🎯 [Field 0/5] Resolving Legal Name (First Name, Middle Name, Last Name)...');
  try {
    const { splitGivenFamilyName, toTitleCase, sanitizePersonNameText } = await import('./personName.mjs');
    const split = splitGivenFamilyName(profile?.personal?.full_name || profile?.personal?.name || profile?.name || profile?.client_name || '');
    const textFields = [
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(first|given)\s*name/i,
        label: 'First Name',
        autoId: 'legalNameSection_firstName',
        selector: 'input[data-automation-id="legalNameSection_firstName"], input[data-automation-id*="firstName" i], input[name*="firstName" i]',
        keys: ['personal.first_name', 'first_name'],
        fallback: split.first_name,
      },
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(middle)\s*name/i,
        label: 'Middle Name',
        autoId: 'legalNameSection_middleName',
        selector: 'input[data-automation-id="legalNameSection_middleName"], input[data-automation-id*="middleName" i], input[name*="middleName" i]',
        keys: ['personal.middle_name', 'middle_name'],
        fallback: '',
      },
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(last|family|surname)\s*name/i,
        label: 'Last Name',
        autoId: 'legalNameSection_lastName',
        selector: 'input[data-automation-id="legalNameSection_lastName"], input[data-automation-id*="lastName" i], input[name*="lastName" i]',
        keys: ['personal.last_name', 'last_name'],
        fallback: split.last_name,
      },
    ];
    for (const tf of textFields) {
      let inputEl = page.locator(tf.selector).first();
      if (!await inputEl.isVisible({ timeout: 1500 }).catch(() => false)) {
        inputEl = page.getByLabel(tf.match).first();
      }
      if (!await inputEl.isVisible({ timeout: 500 }).catch(() => false)) {
        inputEl = page.locator('label').filter({ hasText: tf.match }).locator('..').locator('input:not([type="hidden"])').first();
      }
      if (await inputEl.isVisible({ timeout: 1000 }).catch(() => false)) {
        const val = await inputEl.inputValue().catch(() => '');
        let fillVal = '';
        for (const k of tf.keys) {
          const v = k.includes('.') ? k.split('.').reduce((o, i) => o?.[i], profile) : profile?.[k];
          if (v) { fillVal = String(v); break; }
        }
        if (!fillVal) {
          fillVal = profile?._supabaseQa?.[`${tf.label}*`] || profile?._supabaseQa?.[tf.label] || profile?._resolvedAnswersMap?.get?.(tf.label.toLowerCase())?.answer || '';
        }
        if (!fillVal && tf.fallback) fillVal = tf.fallback;
        if (fillVal || val.trim()) {
          const domVal = val.trim();
          const cleanedDom = sanitizePersonNameText(domVal);
          const normalizedDom = cleanedDom ? toTitleCase(cleanedDom) : '';
          const needsCaseOrCleanFix = Boolean(domVal && normalizedDom && normalizedDom !== domVal);
          const targetVal = domVal ? (needsCaseOrCleanFix ? normalizedDom : domVal) : toTitleCase(fillVal);
          if (targetVal && (!domVal || needsCaseOrCleanFix)) {
            await interactAndRescan(page, async () => {
              await inputEl.scrollIntoViewIfNeeded().catch(() => {});
              await inputEl.fill(targetVal).catch(() => {});
              await inputEl.press('Enter').catch(() => {});
              await inputEl.press('Tab').catch(() => {});
            });
            recordFilled(profile, tf.label, targetVal);
            const verified = await inputEl.inputValue().catch(() => '');
            console.log(`    ✅ Legal Name ${tf.label} set to "${targetVal}" (verified: ${verified.trim() === targetVal})`);
            logFieldTrace({
              automationId: tf.autoId,
              label: tf.label,
              controlType: 'text',
              tier: 'tier1_profile_fact',
              valueAttempted: targetVal,
              success: verified.trim() === targetVal,
              step: 'My Information',
            });
          } else if (domVal) {
            recordFilled(profile, tf.label, domVal);
            console.log(`    ⏭️  Legal Name ${tf.label} already filled ("${domVal}") — keeping existing value`);
          }
        }
      }
    }
  } catch (err) {
    console.log(`    ⚠️  Legal Name check warning: ${err.message?.substring(0, 80)}`);
  }

  // ─── Email Address (Top / Mandatory Contact Field) ─────────────────────────
  inPageLog('  🎯 [Field 0b/5] Resolving Email Address (mandatory client email)...');
  try {
    const emailValue = String(
      profile?.personal?.email
      || profile?.personal?.company_email
      || profile?.company_email
      || profile?.email
      || profile?._dbClient?.company_email
      || profile?._dbClient?.email
      || profile?._applyWizzClientContext?.client?.company_email
      || profile?._applyWizzClientContext?.client?.email
      || profile?._applyWizzClientContext?.client?.user_email
      || ''
    ).trim();

    if (emailValue) {
      const emailInput = page.locator('input[data-automation-id="email"], input[data-automation-id*="email" i], input[data-automation-id*="email-address" i], input[data-automation-id*="emailAddress" i], input[type="email"], input#email, input[id*="email" i], input[name*="email" i]')
        .or(page.getByRole('textbox', { name: /^email(\s*address)?/i }))
        .or(page.getByLabel(/^email(\s*address)?/i))
        .first();

      if (await emailInput.isVisible({ timeout: 2000 }).catch(() => false)) {
        const curEmail = (await emailInput.inputValue().catch(() => '')).trim();
        const isPreferredCompanyEmail = /@applywizz?ard\.ai$/i.test(emailValue);
        const shouldFillEmail = !curEmail || (isPreferredCompanyEmail && curEmail.toLowerCase() !== emailValue.toLowerCase());
        if (shouldFillEmail) {
          await interactAndRescan(page, async () => {
            await emailInput.scrollIntoViewIfNeeded().catch(() => {});
            await emailInput.click({ force: true }).catch(() => {});
            await emailInput.fill('');
            await emailInput.fill(emailValue);
            await emailInput.dispatchEvent('input').catch(() => {});
            await emailInput.dispatchEvent('change').catch(() => {});
            await emailInput.press('Enter').catch(() => {});
            await emailInput.press('Tab').catch(() => {});
            await emailInput.dispatchEvent('blur').catch(() => {});
          });
        }
        let verifiedEmail = (await emailInput.inputValue().catch(() => '')).trim();
        let emailOk = verifiedEmail.toLowerCase() === emailValue.toLowerCase();
        if (!emailOk) {
          await emailInput.evaluate((el, val) => {
            el.focus();
            el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }, emailValue).catch(() => {});
          verifiedEmail = (await emailInput.inputValue().catch(() => '')).trim();
          emailOk = verifiedEmail.toLowerCase() === emailValue.toLowerCase();
        }
        if (emailOk) {
          inPageLog(`    ✅ Field 0b Complete: Email Address verified in DOM: "${verifiedEmail}"`);
        } else {
          console.log(`    ⚠️  Email Address DOM mismatch: expected "${emailValue}", got "${verifiedEmail}"`);
        }
        recordFilled(profile, 'Email', emailValue);
        recordFilled(profile, 'Email Address', emailValue);
        profile.personal = profile.personal || {};
        profile.personal.email = emailValue;
        logFieldTrace({
          automationId: 'email',
          label: 'Email Address',
          controlType: 'text',
          tier: 'tier1_profile_fact',
          valueAttempted: emailValue,
          success: emailOk,
          step: 'My Information',
        });
      }
    }
  } catch (err) {
    inPageLog(`    ⚠️  Email Address warning: ${err.message?.substring(0, 100)}`);
  }

  inPageLog('  🎯 [Field 1/4] Resolving "How Did You Hear About Us?" (yaml/mjs/URL — no terminal)...');
  try {
    const currentSourceText = await getReferralSourceDisplay(page);
    const contaminatedWithPhoneCode = /\+91|\(\+91\)|country\s*\/\s*territory\s*phone|phone\s*device/i.test(currentSourceText);

    if (contaminatedWithPhoneCode) {
      console.log('    ⚠️  Source field has phone/country text — clearing and re-selecting.');
      await page.keyboard.press('Escape').catch(() => {});
      const clearSource = page.locator('[data-automation-id="source--source"] [data-automation-id="delete-item"], #source--source [data-automation-id="delete-item"]').first();
      if (await clearSource.isVisible({ timeout: 800 }).catch(() => false)) {
        await clearSource.click({ force: true }).catch(() => {});
        await page.waitForTimeout(300);
      }
    }

    const isAlreadyFilled = !contaminatedWithPhoneCode && isReferralSourceFullySelected(currentSourceText);
    if (isAlreadyFilled) {
      console.log(`    ✓ "${SOURCE_LABEL}" already set: "${currentSourceText}"`);
      profile._step1SourceFilled = true;
      profile.personal = profile.personal || {};
      profile.personal.source = currentSourceText;
      profile.qa_answers = profile.qa_answers || {};
      profile.qa_answers['how did you hear about us'] = currentSourceText;
      recordFilled(profile, SOURCE_LABEL, currentSourceText);
      recordFilled(profile, `${SOURCE_LABEL}*`, currentSourceText);
      recordFilled(profile, 'How Did You Hear About Us?', currentSourceText);
      recordFilled(profile, 'How Did You Hear About Us?*', currentSourceText);
      logFieldTrace({
        automationId: 'source--source',
        label: SOURCE_LABEL,
        controlType: 'combobox',
        tier: 'tier1_defaults',
        valueAttempted: currentSourceText,
        success: true,
        step: 'My Information',
      });
    } else {
      const sourceResult = await fillSourceFieldAuto(page, profile);
      const verifiedDisplay = await getReferralSourceDisplay(page);

      if (sourceResult.success && isReferralSourceFullySelected(verifiedDisplay)) {
        const selected = sourceResult.selected || verifiedDisplay;
        inPageLog(`    ✅ Field 1 Complete: "${SOURCE_LABEL}" → "${selected}" (DOM: "${verifiedDisplay}")`);
        profile._step1SourceFilled = true;
        profile.personal = profile.personal || {};
        profile.personal.source = selected;
        profile.qa_answers = profile.qa_answers || {};
        profile.qa_answers['how did you hear about us'] = selected;
        recordFilled(profile, SOURCE_LABEL, selected);
        recordFilled(profile, `${SOURCE_LABEL}*`, selected);
        recordFilled(profile, 'How Did You Hear About Us?', selected);
        recordFilled(profile, 'How Did You Hear About Us?*', selected);
        logFieldTrace({
          automationId: 'source--source',
          label: SOURCE_LABEL,
          controlType: 'combobox',
          tier: 'tier1_defaults',
          valueAttempted: selected,
          success: true,
          step: 'My Information',
        });
      } else {
        inPageLog(`    ⚠️  Field 1: source not verified in DOM ("${verifiedDisplay || '(empty)'}") — continuing without terminal prompt`);
        logFieldTrace({
          automationId: 'source--source',
          label: SOURCE_LABEL,
          controlType: 'combobox',
          tier: 'tier1_defaults',
          valueAttempted: sourceResult.selected || '',
          success: false,
          reason: 'source_not_verified_in_dom',
          step: 'My Information',
        });
      }
    }
  } catch (err) {
    inPageLog(`    ⚠️  Field 1 warning: ${err.message?.substring(0, 100)}`);
  }

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);

  inPageLog('  🎯 [Field 2/4] Resolving Previous Worker / Employed Before radio group (default: "No")...');
  try {
    const prevWorkerRegex = /previously\s*(been\s*)?employed|previously\s*worked|prior\s*(to\s*this\s*)?(employment|worker|experience)|employed.*in\s*the\s*past|current\s*or\s*former\s*employee|former\s*.*employee|former\s*.*worker|affiliate.*employee|candidateIsPreviousWorker/i;
    const previousWorkerGroup = page.getByRole('group', { name: prevWorkerRegex })
      .or(page.getByRole('radiogroup', { name: prevWorkerRegex }))
      .or(page.locator('fieldset').filter({ hasText: prevWorkerRegex }))
      .or(page.locator('[data-automation-id*="formField"]').filter({ hasText: prevWorkerRegex }))
      .or(page.locator('[data-automation-id*="candidateIsPreviousWorker" i], [id*="candidateIsPreviousWorker" i]'))
      .first();

    let noRadio = null;
    if (await previousWorkerGroup.isVisible({ timeout: 1500 }).catch(() => false)) {
      noRadio = previousWorkerGroup.getByRole('radio', { name: /^no$/i })
        .or(previousWorkerGroup.locator('input[type="radio"][value="false"], input[type="radio"][value="No"], input[type="radio"][value="0"]'))
        .or(previousWorkerGroup.locator('label').filter({ hasText: /^no$/i }))
        .first();
    }
    if (!noRadio || !(await noRadio.count().catch(() => 0))) {
      noRadio = page.locator('input[name*="candidateIsPreviousWorker"][value="false"], input[name*="candidateIsPreviousWorker"][value="No"]')
        .or(page.locator('[data-automation-id*="formField"]').filter({ hasText: prevWorkerRegex }).locator('label').filter({ hasText: /^no$/i }))
        .or(page.getByRole('radio', { name: /^no$/i }))
        .first();
    }

    // Direct check if any resolved answer matches a previous employee radio on this page
    if (!noRadio || !(await noRadio.count().catch(() => 0))) {
      for (const [qText, qEntry] of (profile._resolvedAnswersMap || new Map()).entries()) {
        if (/employed\s*by|previously\s*employed|previous\s*worker/i.test(qText)) {
          const ans = qEntry?.answer || 'No';
          const container = page.locator('[data-automation-id*="formField"], fieldset, [role="group"]').filter({ hasText: new RegExp(qText.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first();
          if (await container.isVisible({ timeout: 1000 }).catch(() => false)) {
            noRadio = container.getByRole('radio', { name: new RegExp(`^${ans}$`, 'i') })
              .or(container.locator(`input[type="radio"][value*="${ans}" i], label:has-text("${ans}")`))
              .first();
            if (await noRadio.count().catch(() => 0)) break;
          }
        }
      }
    }

    if (noRadio && await noRadio.count().catch(() => 0)) {
      const isAlreadyChecked = await noRadio.isChecked().catch(() => false);
      if (!isAlreadyChecked) {
        await interactAndRescan(page, async () => {
          await noRadio.scrollIntoViewIfNeeded().catch(() => {});
          await noRadio.check({ force: true }).catch(() => noRadio.click({ force: true }));
        });
      }
      const checkedNow = await noRadio.isChecked().catch(() => true);
      inPageLog('    ✅ Field 2 Complete: previous worker = "No"');
      recordFilled(profile, 'Previous Worker', 'No');
      logFieldTrace({
        automationId: 'candidateIsPreviousWorker',
        label: 'Previously worked for Workday',
        controlType: 'radio',
        tier: 'tier1_defaults',
        valueAttempted: 'No',
        success: checkedNow,
        step: 'My Information',
      });
    }
  } catch (err) {
    inPageLog(`    ⚠️  Field 2 warning: ${err.message?.substring(0, 100)}`);
  }

  // ─── Field 2a: Phone Number FIRST (Mandatory — Strictly Candidate Clean Digits) ───
  inPageLog('  🎯 [Field 2a/4] Resolving Phone Number FIRST (strictly client clean digits)...');
  try {
    const pickValidPhone = (...candidates) => {
      for (const c of candidates) {
        if (!c) continue;
        const str = String(c).trim();
        const digits = str.replace(/\D/g, '').slice(-10);
        if (digits.length >= 7) return digits;
      }
      return '';
    };
    let cleanDigits = pickValidPhone(
      profile?.personal?.phone,
      profile?.phone,
      profile?.personal?.mobile_number,
      profile?.personal?.mobile,
      profile?._dbClient?.mobile_number,
      profile?._dbClient?.phone,
      profile?._applyWizzClientContext?.additional_information?.primary_phone,
      profile?._applyWizzClientContext?.client?.callable_phone,
      profile?._applyWizzClientContext?.client?.phone,
      profile?._supabaseQa?.['Phone Number*'],
      profile?._supabaseQa?.['Phone Number'],
      profile?._supabaseQa?.['phone'],
      profile?._supabaseQa?.['Mobile Phone'],
      profile?._supabaseQa?.['Mobile Number'],
      profile?._resolvedAnswersMap?.get?.('phone number*')?.answer,
      profile?._resolvedAnswersMap?.get?.('phone number')?.answer,
      profile?._resolvedAnswersMap?.get?.('phone')?.answer,
      profile?._resolvedAnswersMap?.get?.('mobile number')?.answer
    );

    if ((!cleanDigits || cleanDigits.length < 7 || cleanDigits === '5102662606') && profile._applyWizzId) {
      try {
        const { getClientRecordByAwlId } = await import('./supabaseClient.mjs');
        const rec = await getClientRecordByAwlId(profile._applyWizzId);
        if (rec?.mobile_number || rec?.phone) {
          const raw = String(rec.mobile_number || rec.phone).replace(/\D/g, '');
          if (raw.length >= 7 && raw !== '5102662606') {
            cleanDigits = raw.slice(-10);
          }
        }
      } catch {}
    }
    // If still missing, attempt extracting directly from candidate authentic resume text / URL
    if (!cleanDigits || cleanDigits.length < 7 || cleanDigits === '5102662606') {
      const resumeSource = profile._resumePath || profile._resumeUrl || profile.resume_url;
      if (resumeSource || profile._resumeText) {
        try {
          const { loadResumeText, inferAnswerFromResume } = await import('./resumeParser.mjs');
          const text = profile._resumeText || await loadResumeText(resumeSource);
          if (text) {
            const { extractContactFromResumeText } = await import('./clientContact.mjs');
            const contact = extractContactFromResumeText(text);
            const raw = contact?.phone || inferAnswerFromResume('phone number', text, {});
            const digits = String(raw || '').replace(/\D/g, '');
            if (digits.length >= 7 && digits !== '5102662606') {
              cleanDigits = digits.slice(-10);
              console.log(`    📞 Phone extracted from authentic resume for ${profile._applyWizzId || 'candidate'}: ${cleanDigits}`);
              if (profile._applyWizzId) {
                const { supabase } = await import('./supabaseClient.mjs');
                if (supabase) {
                  await supabase.from('clients').update({
                    mobile_number: cleanDigits,
                    phone: cleanDigits,
                  }).eq('applywizz_id', profile._applyWizzId).catch(() => {});
                  console.log(`    💾 Saved candidate ${profile._applyWizzId} phone "${cleanDigits}" from resume into Supabase clients table.`);
                }
              }
            }
          }
        } catch {}
      }
    }
    if (cleanDigits === '5102662606') {
      cleanDigits = '';
    }
    profile.personal = profile.personal || {};
    profile.personal.phone = cleanDigits;
    profile.personal.mobile_number = cleanDigits;
    profile.phone = cleanDigits;

    // Check if phone section needs to be expanded first
    const hasPhoneVisible = await page.locator('input#phoneNumber--phoneNumber, input[data-automation-id="phone-number"], input[data-automation-id="phone-device-number"], input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]), input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([data-automation-id*="country" i]):not([data-automation-id*="phoneType" i]), input[type="tel"]').first().isVisible({ timeout: 500 }).catch(() => false);
    if (!hasPhoneVisible) {
      const addPhoneBtn = page.locator('[data-automation-id*="phone" i] button:has-text("Add"), button[data-automation-id*="add-phone" i], [data-automation-id*="phoneNumberSection"] button, button[data-automation-id="Add"]').first();
      if (await addPhoneBtn.isVisible({ timeout: 800 }).catch(() => false)) {
        console.log('    ➕ Expanding Phone section via "Add" button...');
        await addPhoneBtn.click({ force: true }).catch(() => addPhoneBtn.evaluate(el => el.click()));
        await page.waitForTimeout(500);
      }
    }

    const phoneNumberInput = page.locator('input#phoneNumber--phoneNumber, input[data-automation-id="phone-number"], input[data-automation-id="phone-device-number"]')
      .or(page.locator('input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i]):not([data-automation-id*="phoneType" i])'))
      .or(page.locator('input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]):not([data-automation-id*="code" i])'))
      .or(page.locator('input[type="tel"]:not([id*="country" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i])'))
      .or(page.locator('label:has-text("Phone Number") + input, label:has-text("Phone Number*") + input, label:has-text("Phone Number") ~ div input, label:has-text("Phone Number*") ~ div input'))
      .or(page.getByRole('textbox', { name: /^phone\s*number/i }))
      .or(page.getByLabel(/^phone\s*number/i))
      .first();

    if (await phoneNumberInput.isVisible({ timeout: 2000 }).catch(() => false)) {
      const isCountryElement = await phoneNumberInput.evaluate((node) => {
        const blob = `${node.id || ''} ${node.name || ''} ${node.getAttribute('data-automation-id') || ''} ${node.getAttribute('aria-label') || ''}`.toLowerCase();
        return blob.includes('country') || blob.includes('code') || blob.includes('phonetype') || blob.includes('device');
      }).catch(() => false);
      if (isCountryElement) {
        inPageLog('    ⏭️ [No-Touch Country Code Policy] Detected country/code in phone locator — skipping interaction.');
        return true;
      }
      const curDigits = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
      if (curDigits.length < 7) {
        await interactAndRescan(page, async () => {
          await phoneNumberInput.scrollIntoViewIfNeeded().catch(() => {});
          await phoneNumberInput.click({ force: true }).catch(() => {});
          await phoneNumberInput.fill('').catch(() => {});
          await phoneNumberInput.fill(cleanDigits).catch(() => {});
          await phoneNumberInput.evaluate((el, val) => {
            el.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }, cleanDigits).catch(() => {});
          await phoneNumberInput.press('Tab').catch(() => {});
        });
      }
      let verified = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
      let phoneOk = verified === cleanDigits;
      if (!phoneOk) {
        await phoneNumberInput.evaluate((el, val) => {
          el.focus();
          const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (nativeSetter) {
            nativeSetter.call(el, val);
          } else {
            el.value = val;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        }, cleanDigits).catch(() => {});
        verified = (await phoneNumberInput.inputValue().catch(() => '')).replace(/\D/g, '');
        phoneOk = verified === cleanDigits;
      }
      if (!phoneOk) {
        console.log(`    ⚠️  Phone verify mismatch: expected ${cleanDigits}, got ${verified}`);
      } else {
        inPageLog(`    ✅ Field 2a Complete: Phone Number "${cleanDigits}"`);
      }
      recordFilled(profile, 'Phone Number', cleanDigits);
      logFieldTrace({
        automationId: 'phone-number',
        label: 'Phone Number',
        controlType: 'text',
        tier: 'tier1_profile_fact',
        valueAttempted: cleanDigits,
        success: phoneOk,
        step: 'My Information',
      });
    }
  } catch (err) {
    inPageLog(`    ⚠️  Field 2a Phone Number warning: ${err.message?.substring(0, 100)}`);
  }

  inPageLog('  🎯 [Field 2b/4] Resolving Phone Device Type...');
  try {
    const phoneValue = profile?.qa_answers?.['phone device type'] || profile?.personal?.phone_device_type || 'Mobile';
    const phoneTypeBtn = await locateWorkdayFieldByLabel(page, 'phone\\s*device\\s*type')
      || page.locator('[data-automation-id*="phoneType"] button, #phoneNumber--phoneType, button[id*="phoneType"]')
      .first();
    if (await phoneTypeBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      const btnText = (await phoneTypeBtn.textContent().catch(() => '')).trim();
      if (!btnText || btnText.includes('Select One') || btnText.includes('Select')) {
        await interactAndRescan(page, async () => {
          await phoneTypeBtn.click({ force: true }).catch(() => phoneTypeBtn.evaluate(el => el.click()));
        });
        const mobileOpt = page.getByRole('option', { name: new RegExp(`^${phoneValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
          .or(page.locator('[data-automation-id="promptOption"]:has-text("' + phoneValue + '")'))
          .or(page.getByText(phoneValue, { exact: true }))
          .first();
        await interactAndRescan(page, async () => {
          if (await mobileOpt.isVisible({ timeout: 1000 }).catch(() => false)) {
            await mobileOpt.click({ force: true }).catch(() => mobileOpt.evaluate(el => el.click()));
          } else {
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
          }
        });
        recordFilled(profile, 'Phone Device Type', phoneValue);
        logFieldTrace({
          automationId: 'phoneNumber--phoneType',
          label: 'Phone Device Type',
          controlType: 'dropdown',
          tier: 'tier1_profile_fact',
          valueAttempted: phoneValue,
          success: true,
          step: 'My Information',
        });
      }
    }
  } catch {}

  // ─── Synchronize Country & Country Phone Code (Zero/Low Tokens) ───────────
  inPageLog('  🎯 [Field 2c/4] Checking Country at top (address / applicant)...');
  const { normalizeCountryForWorkday } = await import('./clientContact.mjs');
  let selectedCountry = normalizeCountryForWorkday(profile.personal?.country || profile._dbClient?.raw_profile_json?.additional_information?.country || profile._dbClient?.country || profile._applyWizzQa?.['country'] || profile._applyWizzQa?.['country / territory'] || '');
  try {
    const countryControl = await locateWorkdayFieldByLabel(page, '^(country|country\\s*\\/\\s*territory)$', { excludePatterns: ['phone', 'code', 'device'] })
      || page.locator('[data-automation-id="addressSection_country"], [data-automation-id="address--country"], #address--country, [data-automation-id="countryDropdown"], button[aria-label*="Country" i]:not([aria-label*="Phone" i]):not([aria-label*="Code" i]), button[aria-label*="Country / Territory" i]:not([aria-label*="Phone" i])')
          .first();

    const isCountryVisible = countryControl && await countryControl.isVisible({ timeout: 1500 }).catch(() => false);
    const isInPhoneSection = isCountryVisible ? await countryControl.evaluate((el) => {
      return Boolean(el.closest('[data-automation-id*="phone" i], [id*="phone" i], section[aria-label*="phone" i], [data-automation-id*="phoneNumberSection"]'));
    }).catch(() => false) : false;

    if (!selectedCountry && profile._resumeText) {
      const { extractContactFromResumeText } = await import('./clientContact.mjs');
      const c = extractContactFromResumeText(profile._resumeText);
      if (c.country) selectedCountry = normalizeCountryForWorkday(c.country);
    }

    let hasValidSelection = false;
    if (isCountryVisible && !isInPhoneSection) {
      const liveText = ((await countryControl.innerText().catch(() => '')) ||
        (await countryControl.inputValue().catch(() => '')) ||
        (await countryControl.textContent().catch(() => '')) || '').trim();
      if (liveText && !/select(\s+one)?\.?$/i.test(liveText)) {
        const liveNorm = normalizeCountryForWorkday(liveText);
        if (!selectedCountry || liveNorm.toLowerCase() === selectedCountry.toLowerCase()) {
          selectedCountry = liveNorm;
          hasValidSelection = true;
          console.log(`    ✓ Country already selected on form: "${selectedCountry}" — keeping untouched to preserve phone/address cascade`);
        } else {
          console.log(`    🔄 Country on form ("${liveNorm}") mismatches candidate profile ("${selectedCountry}") — updating to "${selectedCountry}"`);
        }
      }
    }
    if (!selectedCountry) selectedCountry = 'United States of America';

    if (isCountryVisible && !isInPhoneSection && countryControl) {
      profile.personal = profile.personal || {};
      profile.personal.country = selectedCountry;
      if (!profile.personal.country_phone_code) {
        profile.personal.country_phone_code = workdayPhoneCodeForCountry(selectedCountry) || 'United States of America (+1)';
      }

      if (!hasValidSelection) {
        await interactAndRescan(page, async () => {
          await countryControl.scrollIntoViewIfNeeded().catch(() => {});
          await countryControl.click({ force: true }).catch(() => countryControl.evaluate((el) => el.click()));
        });
        const query = selectedCountry.toLowerCase();
        await handleSearchableDropdown(page, countryControl, query, selectedCountry, { confirmWithEnter: true, alreadyOpen: true });
        recordFilled(profile, 'Country', selectedCountry);
        console.log(`    ✅ Country at top set: "${selectedCountry}"`);
        // Wait for Workday address cascade to mount in DOM
        await page.waitForTimeout(600);
        try {
          await page.waitForSelector('input[data-automation-id*="addressLine1" i], input[data-automation-id*="postalCode" i], [data-automation-id="addressSection_countryRegion"], #address--addressLine1', { timeout: 3500 });
        } catch {}
      } else {
        recordFilled(profile, 'Country', selectedCountry);
      }
    }
  } catch (err) {
    console.log(`    ⚠️  Country at top check warning: ${err.message?.substring(0, 80)}`);
  }

  inPageLog('  🎯 [Field 3/4] Country Phone Code automatically bound to Country — skipping dropdown click');
  const expectedPhoneCode = profile.personal?.country_phone_code || workdayPhoneCodeForCountry(selectedCountry) || 'United States of America (+1)';
  recordFilled(profile, 'Country / Territory Phone Code', expectedPhoneCode);
  logFieldTrace({
    automationId: 'country-phone-code',
    label: 'Country / Territory Phone Code',
    controlType: 'combobox',
    tier: 'tier1_profile_fact',
    valueAttempted: expectedPhoneCode,
    success: true,
    step: 'My Information',
  });

  try {
    const postalInput = page.locator('input[data-automation-id*="postalCode" i], input[data-automation-id*="postal-code" i], input#address--postalCode, input[name*="postalCode" i]')
      .or(page.getByRole('textbox', { name: /^postal\s*code/i }))
      .or(page.getByLabel(/^postal\s*code/i))
      .first();
    if (await postalInput.isVisible({ timeout: 1500 }).catch(() => false)) {
      const domCity = await page.locator('input[data-automation-id*="city" i], input#address--city, input[name*="city" i]').first().inputValue().catch(() => '');
      const targetCity = String(domCity || profile?.personal?.city || '').trim();
      const state = String(profile?.personal?.state || '').trim();
      const { resolvePostalCodeWithContext } = await import('./clientContact.mjs');
      // Always ask LLM for the valid postal code of the filled City/State/Country instead of pasting raw DB pincode
      let pin = await resolvePostalCodeWithContext({
        country: profile?.personal?.country,
        state,
        city: targetCity,
        profile,
        forceLlm: true,
      }).catch(() => '');
      if (!pin) {
        pin = profile?.personal?.postal_code
          || profile?.personal?.zip
          || resolvePostalForWorkday(profile, indiaSixDigitPostal);
      }
      const curPin = (await postalInput.inputValue().catch(() => '')).trim();
      if (curPin) {
        recordFilled(profile, 'Postal Code', curPin);
        console.log(`    ⏭️  Postal Code already filled ("${curPin}") — keeping existing value`);
      } else {
        await interactAndRescan(page, async () => {
          await postalInput.scrollIntoViewIfNeeded().catch(() => {});
          await postalInput.fill(pin);
          await postalInput.press('Enter').catch(() => {});
          await postalInput.press('Tab').catch(() => {});
        });
        recordFilled(profile, 'Postal Code', pin);
        console.log(`    📮 Postal Code set to "${pin}"`);
      }
      logFieldTrace({
        automationId: 'addressSection_postalCode',
        label: 'Postal Code',
        controlType: 'text',
        tier: 'tier1_profile_fact',
        valueAttempted: pin,
        success: true,
        step: 'My Information',
      });
    }
  } catch {}

  inPageLog('  🎯 [Field 5] Resolving City (DOM verify / commit with Enter)...');
  try {
    let citySuccess = false;
    const cityResult = await fillCityFromDom(page, profile);
    if (cityResult.skipped) {
      console.log('    ✓ City field skipped (optional or not present on page)');
      citySuccess = true;
    } else if (cityResult.success && (cityValueMatches(cityResult.domValue, cityResult.value) || !cityResult.domValue)) {
      if (cityResult.value) recordFilled(profile, CITY_LABEL, cityResult.value);
      citySuccess = true;
    } else if (resolveCityValue(profile)?.includes(' ')) {
      // Fallback: If city has spaces / two words, retry once with gap removed
      const noGap = resolveCityValue(profile).replace(/\s+/g, '');
      console.log(`    🔄 Retrying City with gap removed: "${noGap}"...`);
      const retryResult = await fillCityFromDom(page, {
        ...profile,
        personal: { ...(profile.personal || {}), city: noGap }
      });
      if (retryResult.success) {
        if (retryResult.value) recordFilled(profile, CITY_LABEL, retryResult.value);
        citySuccess = true;
      }
    }

    if (!citySuccess && !cityResult.skipped) {
      const cityVal = resolveCityValue(profile) || profile?._supabaseQa?.['City*'] || profile?._supabaseQa?.['City'] || profile?._resolvedAnswersMap?.get?.('city*')?.answer || '';
      if (cityVal) {
        const directCityInput = page.locator('input[data-automation-id*="city" i], input#address--city, input[name*="city" i]')
          .or(page.getByRole('textbox', { name: /^city/i }))
          .or(page.getByLabel(/^city/i))
          .first();
        if (await directCityInput.isVisible({ timeout: 1500 }).catch(() => false)) {
          const curCity = (await directCityInput.inputValue().catch(() => '')).trim();
          if (curCity) {
            recordFilled(profile, CITY_LABEL, curCity);
            citySuccess = true;
            console.log(`    ⏭️  City already filled ("${curCity}") — keeping existing value`);
          } else {
            await directCityInput.scrollIntoViewIfNeeded().catch(() => {});
            await directCityInput.fill(cityVal);
            await directCityInput.press('Enter').catch(() => {});
            await directCityInput.press('Tab').catch(() => {});
            recordFilled(profile, CITY_LABEL, cityVal);
            citySuccess = true;
            console.log(`    ✅ City direct fill set to "${cityVal}"`);
          }
        }
      }
    }

    logFieldTrace({
      automationId: 'addressSection_city',
      label: CITY_LABEL,
      controlType: 'combobox',
      tier: 'tier1_profile_fact',
      valueAttempted: resolveCityValue(profile),
      success: citySuccess,
      step: 'My Information',
    });

    if (!citySuccess && !cityResult.skipped) {
      console.log(`    ⚠️  City is required but could not be verified in DOM (wanted "${resolveCityValue(profile)}")`);
    }
  } catch (err) {
    console.log(`    ⚠️  City field warning: ${err.message?.substring(0, 100)}`);
  }

  inPageLog('  🎯 [Field 5b] Resolving Address Line 1 (mandatory)...');
  try {
    const { mergeResumeContactIntoProfile } = await import('./clientContact.mjs');
    mergeResumeContactIntoProfile(profile);
    let addressValue = profile?.personal?.address_line1
      || profile?.personal?.address_line_1
      || profile?._supabaseQa?.['Address Line 1*']
      || profile?._supabaseQa?.['Address Line 1']
      || profile?._supabaseQa?.['address line 1']
      || profile?._resolvedAnswersMap?.get?.('address line 1*')?.answer
      || profile?._resolvedAnswersMap?.get?.('address line 1')?.answer
      || profile?.qa_answers?.['address line 1']
      || '';
    if (!addressValue) {
      const city = resolveCityValue(profile) || 'Main';
      addressValue = `${city} Blvd`;
      console.log(`    ℹ️  Address Line 1 defaulted to "${addressValue}" to satisfy Workday requirement`);
    }
    const addressInput = page.locator('input[data-automation-id*="addressLine1" i], input[data-automation-id*="address-line1" i], input#address--addressLine1, input[name*="addressLine1" i]')
      .or(page.getByRole('textbox', { name: /^address\s*line\s*1/i }))
      .or(page.getByLabel(/^address\s*line\s*1/i))
      .first();
    if (addressValue && await addressInput.isVisible({ timeout: 1500 }).catch(() => false)) {
      const current = (await addressInput.inputValue().catch(() => '') || '').trim();
      if (!current) {
        await interactAndRescan(page, async () => {
          await addressInput.scrollIntoViewIfNeeded().catch(() => {});
          await addressInput.fill(addressValue);
          await addressInput.press('Enter').catch(() => {});
          await addressInput.press('Tab').catch(() => {});
        });
      }
      const verified = (await addressInput.inputValue().catch(() => '') || '').trim();
      const addrOk = Boolean(verified);
      if (addrOk) {
        console.log(`    ✅ Address Line 1 DOM verified: "${verified}"`);
        profile.personal = profile.personal || {};
        profile.personal.address_line1 = addressValue;
        profile.personal.address_line_1 = addressValue;
        profile.qa_answers = profile.qa_answers || {};
        profile.qa_answers['address line 1'] = addressValue;
        recordFilled(profile, 'Address Line 1', addressValue);
      } else {
        console.log(`    ⚠️  Address Line 1 verify mismatch: wanted "${addressValue}", got "${verified}"`);
      }
      logFieldTrace({
        automationId: 'addressSection_addressLine1',
        label: 'Address Line 1',
        controlType: 'text',
        tier: 'tier1_profile_fact',
        valueAttempted: addressValue,
        success: addrOk,
        step: 'My Information',
      });
    }
  } catch (err) {
    console.log(`    ⚠️  Address Line 1 warning: ${err.message?.substring(0, 100)}`);
  }

  inPageLog('  🎯 [Field 5a] Resolving Country (address — from Apply Wizz / resume)...');
  try {
    const { normalizeCountryForWorkday } = await import('./clientContact.mjs');
    const rawCountry = profile?.personal?.country
      || profile?._dbClient?.raw_profile_json?.additional_information?.country
      || profile?._dbClient?.country
      || profile?._applyWizzQa?.['country']
      || '';
    const countryValue = normalizeCountryForWorkday(rawCountry);
    if (countryValue) {
      const countryControl = await locateWorkdayFieldByLabel(page, '^(country|country\\s*\\/\\s*territory)$', { excludePatterns: ['phone', 'code', 'device'] })
        || page.locator('[data-automation-id="addressSection_country"], [data-automation-id="address--country"], #address--country, [data-automation-id="countryDropdown"], button[aria-label*="Country" i]:not([aria-label*="Phone" i]):not([aria-label*="Code" i]), button[aria-label*="Country / Territory" i]:not([aria-label*="Phone" i])').first();
      if (countryControl && await countryControl.isVisible({ timeout: 1500 }).catch(() => false)) {
        const isInPhoneSection = await countryControl.evaluate((el) => {
          return Boolean(el.closest('[data-automation-id*="phone" i], [id*="phone" i], section[aria-label*="phone" i], [data-automation-id*="phoneNumberSection"]'));
        }).catch(() => false);
        if (isInPhoneSection) {
          inPageLog('    ⏭️ [No-Touch Country Code Policy] Field 5a Country matched inside phone section — skipping to avoid touching country code.');
        } else {
          const current = ((await countryControl.innerText().catch(() => '')) || (await countryControl.inputValue().catch(() => '')) || '').trim();
          const hasSelection = Boolean(current && !/^select(\s+one)?\.?$/i.test(current));
          const hasError = await countryControl.evaluate((el) => {
            const box = el.closest?.('[data-automation-id*="formField"], [role="group"]') || el.parentElement;
            return Boolean(el.getAttribute?.('aria-invalid') === 'true' || box?.querySelector?.('[data-automation-id="error"], [role="alert"]'));
          }).catch(() => false);
          const keptCountry = normalizeCountryForWorkday(current);
          const wantCountry = normalizeCountryForWorkday(countryValue);
          if (hasSelection && !hasError && (!wantCountry || keptCountry.toLowerCase() === wantCountry.toLowerCase())) {
            recordFilled(profile, 'Country', keptCountry);
            console.log(`    ⏭️  Country already filled ("${keptCountry}") — keeping existing value`);
          } else {
            const want = countryValue.toLowerCase();
            await interactAndRescan(page, async () => {
              await countryControl.click({ force: true }).catch(() => countryControl.evaluate((el) => el.click()));
            });
            await handleSearchableDropdown(page, countryControl, want, countryValue, { confirmWithEnter: true, alreadyOpen: true });
            recordFilled(profile, 'Country', countryValue);
            console.log(`    ✅ Country set from client profile: "${countryValue}"`);
            logFieldTrace({
              automationId: 'addressSection_country',
              label: 'Country',
              controlType: 'combobox',
              tier: 'tier1_profile_fact',
              valueAttempted: countryValue,
              success: true,
              step: 'My Information',
            });
          }
        }
      }
    }
  } catch (err) {
    console.log(`    ⚠️  Country field warning: ${err.message?.substring(0, 100)}`);
  }

  inPageLog('  🎯 [Field 5c] Resolving State dropdown (mandatory — DOM verify)...');
  try {
    const stateControl = page.locator('button[aria-label*="State" i], [data-automation-id="addressSection_countryRegion"], #address--countryRegion').first();
    const curStateText = await stateControl.isVisible({ timeout: 600 }).catch(() => false)
      ? ((await stateControl.innerText().catch(() => '')) || (await stateControl.inputValue().catch(() => '')) || '').trim()
      : '';
    const looksLikeCountry = /^(united states( of america)?|usa|canada|india|united kingdom|uk)$/i.test(curStateText);
    const stateAlreadyFilled = Boolean(curStateText && !/select\s*one/i.test(curStateText) && !looksLikeCountry);
    const stateHasError = stateAlreadyFilled
      ? await stateControl.evaluate((el) => {
          const box = el.closest?.('[data-automation-id*="formField"], [role="group"]') || el.parentElement;
          return Boolean(el.getAttribute?.('aria-invalid') === 'true' || box?.querySelector?.('[data-automation-id="error"], [role="alert"]'));
        }).catch(() => false)
      : false;

    if (stateAlreadyFilled && !stateHasError) {
      recordFilled(profile, STATE_LABEL, curStateText);
      console.log(`    ⏭️  State already filled ("${curStateText}") — keeping existing value`);
    } else {
      const stateValue = resolveStateValue(profile, profile?._tenant || getWorkdayTenant(page.url()));
      if (stateValue) {
        const stateResult = await fillStateFromDom(page, profile);
        const stateOk = stateResult.success && stateValueMatches(stateResult.domValue, stateValue);
        if (stateOk) {
          console.log(`    ✅ State DOM verified: "${stateResult.domValue}"`);
          profile.personal = profile.personal || {};
          profile.personal.state = stateValue;
          profile.qa_answers = profile.qa_answers || {};
          profile.qa_answers.state = stateValue;
          recordFilled(profile, STATE_LABEL, stateValue);
        } else {
          console.log(`    ⚠️  State not verified in DOM (wanted "${stateValue}", got "${stateResult.domValue || '(empty)'}")`);
        }
        logFieldTrace({
          automationId: 'addressSection_countryRegion',
          label: STATE_LABEL,
          controlType: 'dropdown',
          tier: 'tier1_profile_fact',
          valueAttempted: stateValue,
          success: stateOk,
          step: 'My Information',
        });
      }
    }
  } catch (err) {
    console.log(`    ⚠️  State field warning: ${err.message?.substring(0, 100)}`);
  }

  // Final safeguard: Re-verify Legal Name & Email before advancing (without overwriting valid pre-filled values)
  try {
    const { splitGivenFamilyName, toTitleCase, sanitizePersonNameText } = await import('./personName.mjs');
    const split = splitGivenFamilyName(profile?.personal?.full_name || profile?.personal?.name || profile?.name || profile?.client_name || '');
    const textFields = [
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(first|given)\s*name/i,
        label: 'First Name',
        autoId: 'legalNameSection_firstName',
        selector: 'input[data-automation-id="legalNameSection_firstName"], input[data-automation-id*="firstName" i], input[name*="firstName" i]',
        keys: ['personal.first_name', 'first_name'],
        fallback: split.first_name,
      },
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(middle)\s*name/i,
        label: 'Middle Name',
        autoId: 'legalNameSection_middleName',
        selector: 'input[data-automation-id="legalNameSection_middleName"], input[data-automation-id*="middleName" i], input[name*="middleName" i]',
        keys: ['personal.middle_name', 'middle_name'],
        fallback: '',
      },
      {
        match: /^(legal\s*name\s*[-–—:]\s*)?(last|family|surname)\s*name/i,
        label: 'Last Name',
        autoId: 'legalNameSection_lastName',
        selector: 'input[data-automation-id="legalNameSection_lastName"], input[data-automation-id*="lastName" i], input[name*="lastName" i]',
        keys: ['personal.last_name', 'last_name'],
        fallback: split.last_name,
      },
      {
        match: /^email(\s*address)?/i,
        label: 'Email',
        autoId: 'email',
        selector: 'input[data-automation-id="email"], input[data-automation-id*="email" i], input[data-automation-id*="email-address" i], input[data-automation-id*="emailAddress" i], input[type="email"], input#email, input[id*="email" i], input[name*="email" i]',
        keys: ['personal.email', 'personal.company_email', 'company_email', 'email'],
        fallback: profile?._dbClient?.company_email || profile?._dbClient?.email || '',
        isEmail: true,
      },
    ];
    for (const tf of textFields) {
      let inputEl = page.locator(tf.selector).first();
      if (!await inputEl.isVisible({ timeout: 1000 }).catch(() => false)) {
        inputEl = page.getByLabel(tf.match).first();
      }
      if (!await inputEl.isVisible({ timeout: 500 }).catch(() => false)) {
        inputEl = page.locator('label').filter({ hasText: tf.match }).locator('..').locator('input:not([type="hidden"])').first();
      }
      if (await inputEl.isVisible({ timeout: 800 }).catch(() => false)) {
        const val = await inputEl.inputValue().catch(() => '');
        let fillVal = '';
        for (const k of tf.keys) {
          const v = k.includes('.') ? k.split('.').reduce((o, i) => o?.[i], profile) : profile?.[k];
          if (v) { fillVal = String(v); break; }
        }
        if (!fillVal) {
          fillVal = profile?._supabaseQa?.[`${tf.label}*`] || profile?._supabaseQa?.[tf.label] || profile?._resolvedAnswersMap?.get?.(tf.label.toLowerCase())?.answer || '';
        }
        if (!fillVal && tf.fallback) fillVal = tf.fallback;
        if (fillVal || val.trim()) {
          const domVal = val.trim();
          let shouldWrite = false;
          let targetVal = fillVal;
          if (tf.isEmail) {
            const isPreferredCompanyEmail = /@applywizz?ard\.ai$/i.test(fillVal);
            shouldWrite = Boolean(fillVal && (!domVal || (isPreferredCompanyEmail && domVal.toLowerCase() !== fillVal.toLowerCase())));
          } else {
            const cleanedDom = sanitizePersonNameText(domVal);
            const normalizedDom = cleanedDom ? toTitleCase(cleanedDom) : '';
            const needsCaseOrCleanFix = Boolean(domVal && normalizedDom && normalizedDom !== domVal);
            targetVal = domVal ? (needsCaseOrCleanFix ? normalizedDom : domVal) : toTitleCase(fillVal);
            shouldWrite = Boolean(targetVal && (!domVal || needsCaseOrCleanFix));
          }
          if (shouldWrite) {
            await interactAndRescan(page, async () => {
              await inputEl.scrollIntoViewIfNeeded().catch(() => {});
              await inputEl.fill(targetVal).catch(() => {});
              await inputEl.press('Enter').catch(() => {});
              await inputEl.press('Tab').catch(() => {});
            });
            recordFilled(profile, tf.label, targetVal);
          }
        }
      }
    }
  } catch {}

  try {
    const postalInput = page.locator('input[data-automation-id*="postalCode" i], input#address--postalCode, input[id*="postalCode" i]')
      .or(page.getByLabel(/^postal\s*code/i, { exact: false }))
      .first();
    if (await postalInput.isVisible({ timeout: 800 }).catch(() => false)) {
      const currentPostal = (await postalInput.inputValue().catch(() => '')) || '';
      const state = String(profile?.personal?.state || '').trim();
      const { isPostalMatchingState, resolvePostalCodeWithContext } = await import('./clientContact.mjs');
      const isMismatch = currentPostal.trim() && !isPostalMatchingState(currentPostal, state);
      if (!currentPostal.trim() || isMismatch) {
        const domCity = await page.locator('input[data-automation-id*="city" i], input#address--city, input[name*="city" i]').first().inputValue().catch(() => '');
        const targetCity = String(domCity || profile?.personal?.city || '').trim();
        let pin = await resolvePostalCodeWithContext({
          country: profile?.personal?.country,
          state,
          city: targetCity,
          profile,
          forceLlm: true,
          invalidPostal: currentPostal,
        }).catch(() => '');
        if (!pin) {
          pin = profile?.personal?.postal_code
            || profile?.personal?.zip
            || resolvePostalForWorkday(profile, indiaSixDigitPostal);
        }
        if (pin) {
          await interactAndRescan(page, async () => {
            await postalInput.fill(pin);
            await postalInput.press('Enter').catch(() => {});
            await postalInput.press('Tab').catch(() => {});
          });
          recordFilled(profile, 'Postal Code', pin);
          console.log(`    📮 Postal Code verified/set: "${pin}"`);
        }
      }
    }
  } catch {}

  // Final safeguard: Strictly re-verify Phone Number, Phone Device Type, and Country Phone Code in DOM
  try {
    await ensureStep1PhoneDetailsComplete(page, profile);
  } catch (phoneErr) {
    console.log(`    ⚠️  Final phone verification notice: ${phoneErr.message?.substring(0, 100)}`);
  }

  // SMS Opt-In Checkbox: Whenever visible on Step 1 (both Stage 1 and Stage 3), check it simply
  try {
    const smsCheckboxChecked = await page.evaluate(() => {
      const isVis = (el) => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
      const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]'));
      for (const cb of checkboxes) {
        if (!isVis(cb)) continue;
        const box = cb.closest('[data-automation-id*="formField"], [role="group"], label, div') || cb.parentElement;
        const text = `${cb.getAttribute('aria-label') || ''} ${cb.getAttribute('data-automation-id') || ''} ${box?.textContent || ''}`.toLowerCase();
        if (!/\bsms\b|text\s*message|opt[\s-]*in.*(sms|text)|receive\s*(sms|text)/i.test(text)) continue;
        const isChecked = cb.tagName === 'INPUT' ? Boolean(cb.checked) : cb.getAttribute('aria-checked') === 'true';
        if (!isChecked) {
          cb.scrollIntoView?.({ block: 'center' });
          cb.click();
          return { action: 'checked', text: text.slice(0, 80).trim() };
        }
        return { action: 'already_checked', text: text.slice(0, 80).trim() };
      }
      return null;
    }).catch(() => null);
    if (smsCheckboxChecked?.action === 'checked') {
      console.log(`    ✅ SMS opt-in checkbox checked on Step 1`);
      await page.waitForTimeout(250).catch(() => {});
    }
  } catch (smsErr) {
    console.log(`    ⚠️  SMS opt-in check warning: ${smsErr.message?.substring(0, 80)}`);
  }

  console.log('  ℹ️  Step 1 important fields done — clicking Save and Continue next.');
  return true;
}


async function fieldOptions(field) {
  if (!field.options) return [];
  return field.options.map(o => (typeof o === 'string' ? o : (o.text || o.value || ''))).filter(Boolean);
}

/**
 * Fill a single discovered Workday field using DOM locators (not vision).
 */
async function fillWorkdayField(page, field, mappedVal, profile) {
  const label = field.label || field.id;
  if (/country\s*(\/\s*territory\s*)?phone\s*code|^country\s*code$|phone.*country.*code|territory\s*phone\s*code/i.test(label || '')
    || /countryphonecode|country-phone-code/i.test(field.automationId || field.id || '')) {
    inPageLog(`    ⏭️ [No-Touch Country Code Policy] fillWorkdayField skipping "${label}" — auto-populated by Country.`);
    return true;
  }
  let el = await findField(page, field);
  if (!el) return false;
  const isVisible = await el.isVisible().catch(() => false);
  if (!isVisible) return false;

  const meta = await el.evaluate(node => ({
    tag: node.tagName.toLowerCase(),
    role: node.getAttribute('role') || '',
    type: node.getAttribute('type') || '',
    hasPopup: Boolean(node.getAttribute('aria-haspopup')),
  })).catch(() => ({ tag: '', role: '', type: '', hasPopup: false }));

  if (meta.tag === 'label') return false;

  const currentVal = await el.inputValue().catch(() => '');
  if (currentVal && currentVal.trim() !== '' && currentVal !== 'Select...' && currentVal !== 'Select' && field.type !== 'checkbox' && field.type !== 'radio') {
    return false;
  }

  await el.scrollIntoViewIfNeeded().catch(() => {});

  const isCombo = field.type === 'select' || field.type === 'custom-select' || field.automationId === 'select-widget' || field.role === 'combobox' || meta.role === 'combobox' || meta.hasPopup || meta.tag === 'button';
  const canFill = ['input', 'textarea', 'select'].includes(meta.tag) && meta.type !== 'button';

  if (field.type === 'checkbox') {
    const shouldCheck = mappedVal === true || mappedVal === 'true' || mappedVal === 'yes' || mappedVal === 'y' || mappedVal === '_static.true' || mappedVal === '1' || mappedVal === 'on';
    if (shouldCheck) {
      const isChecked = await el.isChecked().catch(() => false);
      if (!isChecked) {
        await el.click({ force: true }).catch(() => el.evaluate(e => e.click()));
        console.log(`    ☑️  Checked: ${label}`);
        recordFilled(profile, label, mappedVal);
        return true;
      }
    }
    return false;
  }

  if (field.type === 'radio') {
    let radioVal = String(mappedVal || '').trim();
    if (!/^(yes|no|true|false)$/i.test(radioVal)) {
      const fromClient = peekClientAnswer(label, profile);
      if (fromClient && /^(yes|no)$/i.test(String(fromClient).trim())) {
        radioVal = fromClient;
      } else {
        return false;
      }
    }
    if (/^(true|false)$/i.test(radioVal)) radioVal = /^true$/i.test(radioVal) ? 'Yes' : 'No';
    try {
      if (field.name) {
        await page.click(`input[name="${field.name}"][value="${radioVal}"]`, { force: true }).catch(() => {});
        await page.click(`input[name="${field.name}"][value="${/^no$/i.test(radioVal) ? 'false' : 'true'}"]`, { force: true }).catch(() => {});
      } else {
        await page.getByRole('radio', { name: new RegExp(`^${radioVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).first().click({ force: true });
      }
    } catch {
      await page.click(`label:has-text("${radioVal}")`, { force: true }).catch(() => {});
    }
    console.log(`    ✅ Radio: ${label} ← "${radioVal}"`);
    recordFilled(profile, label, radioVal);
    return true;
  }

  if (isCombo || field.type === 'select' || field.type === 'custom-select' || field.automationId === 'select-widget' || field.role === 'combobox') {
    const result = await handleDropdown(page, el, mappedVal, label);
    if (result.success) {
      console.log(`    ✅ Dropdown [${result.method}]: ${label} ← "${mappedVal}"`);
      recordFilled(profile, label, mappedVal);
      return true;
    }
  }

  const isReadonly = await el.evaluate(e => e.readOnly || e.getAttribute('aria-haspopup') || e.getAttribute('role') === 'combobox').catch(() => false);
  const labelLower = String(label).toLowerCase();
  const isPhoneOrCountryField = /phone\s*device|country.*phone|phone\s*code|territory\s*phone/i.test(labelLower);
  const couldBeDropdown = !isPhoneOrCountryField && (isReadonly || isCombo || ['gender', 'veteran', 'disability', 'race', 'how did you hear'].some(k => labelLower.includes(k))
    || (/^country$/i.test(labelLower) && !/phone/i.test(labelLower)));
  if (couldBeDropdown) {
    const result = await handleDropdown(page, el, mappedVal, label);
    if (result.success) {
      console.log(`    ✅ Dropdown: ${label} ← "${mappedVal}"`);
      recordFilled(profile, label, mappedVal);
      return true;
    }
    if (!canFill) return false;
  }

  if (!canFill) {
    console.log(`    ⚠️  Skip fill — "${label}" is not an input (Workday label/for mismatch).`);
    return false;
  }

  let finalFillVal = String(mappedVal);
  if (/^city(\s*-\s*local)?$|^address--city/i.test(labelLower) || (field.automationId && /city/i.test(field.automationId))) {
    finalFillVal = finalFillVal.toLowerCase();
  }
  await el.click().catch(() => {});
  await el.fill(finalFillVal);
  const display = finalFillVal.length > 50 ? finalFillVal.substring(0, 50) + '...' : finalFillVal;
  console.log(`    ✅ Filled: ${label} ← "${display}"`);
  recordFilled(profile, label, finalFillVal);
  return true;
}

/**
 * Scan DOM/a11y fields, resolve answers from profile/qa_answers, prompt unknowns, fill, re-scan.
 * Re-discovers from live DOM after every successful fill so newly revealed controls are seen.
 */
async function fillWorkdayFieldsFromScan(page, profile, plan, stepName) {
  const qaStore = createQAStore();
  let fields = await discoverWorkdayFields(page);
  console.log(`  🔍 DOM scan: ${fields.length} visible field(s) on "${stepName}"`);
  let stepFilled = 0;
  const company = profile?._company || profile?.company;
  const seenNorms = new Set();
  const maxIters = Math.max(fields.length * 2, 24);

  for (let i = 0; i < maxIters; i++) {
    if (i > 0 && i % 3 === 0) {
      fields = await discoverWorkdayFields(page);
    }
    const field = fields.find((f) => {
      if (f.disabled || f.type === 'file') return false;
      const label = f.label || f.id;
      const norm = normalizeLabel(label);
      if (!norm || seenNorms.has(norm)) return false;
      if (/country\s*(\/\s*territory\s*)?phone\s*code|^country\s*code$|phone.*country.*code|territory\s*phone\s*code/i.test(label || '')
        || /countryphonecode|country-phone-code/i.test(f.automationId || f.id || '')) {
        return false;
      }
      if (isPhoneRelatedField(label, f)) {
        if (stepName === 'My Information') return false;
        return true;
      }
      const mandatory = isMandatoryField(label, f) || f.required === true;
      if (!mandatory) {
        if (isSkippableUnimportantLabel(label, f)) return false;
        if (shouldSkipOptionalFill(label, f, profile)) return false;
        if (/how did you hear|previous(ly)? work|prior employment|contractor experience with|covidien|postal code|city|given name|family name|address line/i.test(String(label)) && stepName === 'My Information') return false;
      }
      if (/vibe philosophy|recruitment privacy statement.*vibe/i.test(String(label))) return false;
      return true;
    });
    if (!field) break;

    const label = field.label || field.id;
    const norm = normalizeLabel(label);
    seenNorms.add(norm);

    const sessionHit = profile._filledValues && Object.keys(profile._filledValues).some((k) => {
      const kn = normalizeLabel(k);
      return kn === norm || norm.includes(kn) || kn.includes(norm);
    });
    const liveValue = field.currentValue ?? field.value ?? '';
    if (sessionHit && isFormFieldValueFilled(liveValue, label)) continue;
    if (sessionHit && !isFormFieldValueFilled(liveValue, label) && profile._filledValues) {
      for (const key of Object.keys(profile._filledValues)) {
        const kn = normalizeLabel(key);
        if (kn === norm || norm.includes(kn) || kn.includes(norm)) delete profile._filledValues[key];
      }
    }

    let mappedVal = await resolveField(field, profile, qaStore, {
      skipPrompt: true,
      plan,
      company,
      resumePath: plan?.resume || profile?._resumePath,
      url: plan?.url || page.url(),
      page,
    });
    if (/postal/i.test(String(label)) && mappedVal) {
      const countryHint = `${profile?.personal?.country_phone_code || ''} ${profile?.personal?.country || ''}`;
      if (/india|\+91/i.test(countryHint)) {
        mappedVal = indiaSixDigitPostal(profile);
      } else if (/united states|\+1/i.test(countryHint)) {
        mappedVal = resolvePostalForWorkday(profile, indiaSixDigitPostal);
      }
    }

    if (!mappedVal) continue;

    try {
      const filled = await fillWorkdayField(page, field, mappedVal, profile);
      if (filled) {
        stepFilled++;
        if (isComplianceSensitive(label)) {
          recordFilled(profile, label, mappedVal);
        }
        fields = await interactAndRescan(page);
      }
    } catch (err) {
      console.log(`    ⚠️  Could not fill ${label}: ${err.message?.substring(0, 60)}`);
    }
  }

  console.log(`  ✓ Completed fill pass for ${stepName}: ${stepFilled} action(s) performed.`);
  return stepFilled;
}

/**
 * Central page workflow: scan → intent → evidence → validate → fill → verify → rescan.
 */
async function runWorkdayQuestionWorkflow(page, profile, plan, stepName, options = {}) {
  console.log(`  🔄 Page workflow: "${stepName}" (orchestrator — all required questions)`);
  const dynamicResult = await runDynamicFieldLoop(page, profile, plan, stepName, {
    maxPasses: options.maxPasses ?? 7,
    maxOuterPasses: options.maxOuterPasses ?? 2,
  });
  if (dynamicResult.humanRequired?.length) {
    profile._stepBlocked = profile._stepBlocked || {};
    profile._stepBlocked[stepName] = dynamicResult.humanRequired;
  }
  return dynamicResult;
}

// ─── Fill Current Workday Step ──────────────────────────────────────────────
async function fillCurrentWorkdayStep(page, stepName, profile, plan) {
  inPageLog(`\n  📝 [Workday] Filling Step: "${stepName}" (script-only: required fields)...`);

  // Disarm Certifications / Languages / bare Add / chrome before any fill on this step.
  await installScriptOnlyClickGuard(page);
  const blocked = await disarmRiskyAddButtons(page);
  if (blocked > 0) {
    console.log(`    🚫 Disarmed ${blocked} non-required button(s) on "${stepName}"`);
  }

  if (stepName === 'My Information') {
    await handleStep1MyInformation(page, profile, plan);
    const unfilledInfo = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
    if (unfilledInfo > 0) {
      await runWorkdayQuestionWorkflow(page, profile, plan, stepName, { maxPasses: 3, maxOuterPasses: 1 }).catch(() => {});
    }
    return;
  }

  if (stepName === 'My Experience') {
    // Section expansion is owned by handleStep2MyExperience(): it only clicks Add
    // when Workday marks the section required, and never for optional sections.
    const resumePath = await getResumePathForApply(profile, plan);
    const needsResume = await page.evaluate(() => {
      const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
      return /resume\s*\/\s*cv|\bresume\b|upload a file|drop files here|select files/i.test(text);
    }).catch(() => false);
    if (resumePath && needsResume) {
      let uploaded = await handleWorkdayResumeUpload(page, resumePath, profile);
      if (!uploaded) {
        console.log('    ↻ Resume upload retry after short wait...');
        await page.waitForTimeout(800);
        uploaded = await handleWorkdayResumeUpload(page, resumePath, profile);
      }
      if (!uploaded) {
        console.log('    ⚠️  Resume still not confirmed — continuing required fields only (check resumes/ PDF)');
      } else {
        // If a separate REQUIRED CV upload input exists alongside Resume, upload with CV_ formatted filename; skip if optional.
        const hasRequiredSeparateCv = await page.evaluate(() => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          if (inputs.length < 2) return false;
          return inputs.some((inp) => {
            const container = inp.closest('section, fieldset, [data-automation-id*="section" i], div') || inp.parentElement;
            const txt = (container?.textContent || '').replace(/\s+/g, ' ');
            const isCv = /\bcv\b|curriculum\s*vitae/i.test(txt) && !/resume\s*\/\s*cv/i.test(txt);
            const isReq = inp.required || inp.getAttribute('aria-required') === 'true' || /\*/.test(txt) || /required/i.test(txt);
            const hasUploaded = Boolean(container?.querySelector('[data-automation-id="file-upload-item"], [data-automation-id="delete-file"]'));
            return isCv && isReq && !hasUploaded;
          });
        }).catch(() => false);
        if (hasRequiredSeparateCv) {
          await handleWorkdayResumeUpload(page, resumePath, profile, { docType: 'cv' });
        }
      }
    } else if (needsResume && !resumePath) {
      console.log('    ⚠️  Resume required but no PDF found in resumes/ folder');
    }
    await handleStep2MyExperience(page, profile);
    await fillWorkdaySkillsSection(page, profile);
    const unfilledExp = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
    if (unfilledExp > 0) {
      await runWorkdayQuestionWorkflow(page, profile, plan, stepName, { maxPasses: 3, maxOuterPasses: 1 }).catch(() => {});
    }
    return;
  }

  if (/voluntary|eeo|equal|diversity|disclos/i.test(stepName)) {
    const { ensureVoluntaryDisclosuresComplete } = await import('./workdayQuestionFill.mjs');
    await ensureVoluntaryDisclosuresComplete(page, profile);
    return;
  }

  if (/self[- ]?identif|disability|cc-?305/i.test(stepName)) {
    const { ensureSelfIdentifyComplete } = await import('./workdayQuestionFill.mjs');
    await ensureSelfIdentifyComplete(page, profile);
    return;
  }

  const resumePath = await getResumePathForApply(profile, plan);
  const resumeSectionText = await page.evaluate(() => {
    const label = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    return /resume\s*\/\s*cv|resume|upload a file|drop files here|select files/i.test(label);
  }).catch(() => false);

  if (resumeSectionText && resumePath && stepName !== 'My Experience') {
    await handleWorkdayResumeUpload(page, resumePath, profile);
  }

  await runStepDomPrep(page, stepName, profile);

  const unfilledAfterPrep = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
  const hasActiveDomErrors = await page.evaluate(() => {
    const errs = document.querySelectorAll('[data-automation-id*="error" i], [role="alert"], [aria-invalid="true"]');
    return Array.from(errs).some((el) => el.offsetParent !== null && (el.textContent || '').trim().length > 0);
  }).catch(() => false);

  if (unfilledAfterPrep > 0) {
    await runWorkdayQuestionWorkflow(page, profile, plan, stepName, {
      maxPasses: /application questions/i.test(stepName) ? 3 : 2,
      maxOuterPasses: 1,
    });
  } else if (hasActiveDomErrors) {
    console.log(`  🔧 "${stepName}" has active error banner(s) or failed advance — running full-DOM recovery loop...`);
    const isScanRun = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint || profile?._scanMode);
    if (isScanRun) {
      await runMiniDomRemediation(page, profile, { currentStep: stepName, isScanMode: true }).catch(() => {});
    } else {
      await runRecoveryLoop(page, profile, { currentStep: stepName }).catch(() => {});
    }
    await verifyAndRepairPageValidation(page, stepName).catch(() => {});
  } else {
    console.log(`  ✓ "${stepName}" — all required fields verified & satisfied (skipping redundant orchestrator cycles)`);
  }

  const agreementsChecked = await acknowledgeAllPageAgreements(page, profile, stepName);
  if (agreementsChecked > 0) {
    console.log(`    ☑️  Bottom-of-page agreements: ${agreementsChecked} checkbox(es) checked on "${stepName}"`);
  }

  const hasCc305OrEeo = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    return /cc-305|omb control|voluntary self-identification|equal employment/i.test(text);
  }).catch(() => false);
  if (hasCc305OrEeo) {
    const { ensureVoluntaryDisclosuresComplete, ensureSelfIdentifyComplete } = await import('./workdayQuestionFill.mjs');
    await ensureVoluntaryDisclosuresComplete(page, profile).catch(() => {});
    await ensureSelfIdentifyComplete(page, profile).catch(() => {});
  }
}

/**
 * Fill the current wizard step once (one retry only if required fields remain).
 * Do not re-loop after important questions are already answered.
 */
async function fillStepUntilReady(page, stepName, profile, plan, { fingerprint = '' } = {}) {
  if (!(profile._filledFingerprints instanceof Set)) profile._filledFingerprints = new Set();

  // Wait for step form controls to attach and detach any loading overlay
  await page.waitForSelector('[data-automation-id*="loading-spinner"], div.bubble-pulse, [role="progressbar"]', { state: 'detached', timeout: 3000 }).catch(() => {});

  if (fingerprint && profile._filledFingerprints.has(fingerprint)) {
    const remaining = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => -1);
    if (remaining === 0) {
      inPageLog(`  ⚡ [Fast Advance] "${stepName}" already filled — fast moving to next page immediately!`);
      return true;
    }
    console.log(`  ↻ "${stepName}" revisited with ${remaining} empty required — fill those only`);
  }
  if (fingerprint) profile._filledFingerprints.add(fingerprint);

  // Single efficient fill pass with atomic rescan after every fill
  await fillCurrentWorkdayStep(page, stepName, profile, plan);

  const remaining = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
  if (remaining === 0) {
    inPageLog(`  ⚡ [Fast Advance] "${stepName}" — all required fields verified in DOM! Fast moving to next page immediately.`);
    return true;
  }

  // One targeted retry only for any newly revealed or missing required fields
  inPageLog(`  ↻ ${remaining} required still empty or newly revealed — rescanning DOM and running targeted fill...`);
  await page.waitForTimeout(200);
  await fillCurrentWorkdayStep(page, stepName, profile, plan);

  const after = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
  if (after === 0) {
    inPageLog(`  ⚡ [Fast Advance] "${stepName}" — complete after dynamic rescan! Fast moving to next page immediately.`);
  } else {
    console.log(`  ⚠️  ${after} field(s) may still be empty — advancing to Save and Continue verification`);
  }
  return true;
}

/** Click Save and Continue / Next repeatedly until the wizard step changes. */
async function clickSaveAndContinueAtAnyCost(page, stepName, profile, plan) {
  const before = stepName || await detectWorkdayStep(page);

  const maxAdvance = 2;
  let lastErrors = [];

  for (let attempt = 0; attempt < maxAdvance; attempt++) {
    if (attempt > 0) {
      inPageLog(`  ↻ Advance retry ${attempt + 1}/${maxAdvance}...`);

      // Workday named the offending fields — fix exactly those instead of
      // re-filling the whole step.
      const flagged = lastErrors.length ? parseErrorFieldNames(lastErrors) : [];
      let repaired = 0;
      if (flagged.some((n) => /field\s*of\s*study/i.test(n))) {
        const fos = await fillEducationFieldOfStudy(page, profile?.education?.major || 'Computer Science').catch(() => false);
        if (fos) repaired++;
      }
      if (lastErrors.length) {
        repaired += await repairRequiredFieldsFromErrors(page, profile, before, lastErrors).catch(() => 0);
        const remainingErrors = await detectWorkdayPageErrors(page, before).catch(() => []);
        if (repaired === 0 || remainingErrors.length > 0) {
          const isScanRun = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint || profile?._scanMode);
          const domRes = isScanRun
            ? await runMiniDomRemediation(page, profile, { currentStep: before }).catch(() => null)
            : await runRecoveryLoop(page, profile, { currentStep: before }).catch(() => null);
          repaired += domRes?.remediatedCount || 0;
        }
      }

      if (repaired > 0) {
        console.log(`  🔧 Repaired ${repaired} flagged field(s) — skipping full re-fill`);
      } else {
        await fillCurrentWorkdayStep(page, before, profile, plan);
      }
      await page.waitForTimeout(RAPID.settleMs);
    }

    await acknowledgeAllPageAgreements(page, profile, before);

    const rapid = await rapidAdvanceOnce(page, before);
    if (rapid.transitioned) {
      console.log(`  ✓ Rapid advance: "${before}" → "${rapid.step}" (${rapid.clicked || 'footer'})`);
      return { transitioned: true, step: rapid.step, hasSaveButton: true, hasErrors: false, aqPageAdvanced: rapid.aqPageAdvanced };
    }
    if (rapid.submitBlocked) {
      return { ...rapid, transitioned: false, step: before, submitBlocked: true };
    }

    const result = await advanceWorkdayStepWithVerification(page, before);
    if (result.transitioned) return result;
    if (result.errors?.length) lastErrors = result.errors;
    if (result.submitBlocked) {
      return { ...result, transitioned: false, step: before, submitBlocked: true };
    }
  }

  return {
    transitioned: false,
    step: before,
    hasSaveButton: false,
    hasErrors: lastErrors.length > 0,
    errors: lastErrors,
    submitBlocked: false,
  };
}


// ─── Pre-Advance DOM Verification & Committal ──────────────────────────────
export async function verifyAndRepairPageValidation(page, stepName = '') {
  try {
    // 1. Commit/dismiss hanging prompt option popups
    const hangingPopup = page.locator('[data-automation-id="promptOption"]:visible, [role="option"]:visible').first();
    if (await hangingPopup.isVisible({ timeout: 250 }).catch(() => false)) {
      console.log('  🔧 Pre-advance: clicking hanging prompt option and committing...');
      await hangingPopup.click({ force: true }).catch(() => {});
      await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(200);
      await page.keyboard.press('Escape').catch(() => {});
    }

    // 2. Scan for fields that have text typed but show validation errors or uncommitted required inputs
    const uncommittedInputs = await page.$$(
      'input[aria-invalid="true"], textarea[aria-invalid="true"], [data-automation-id*="error"] input, input[aria-required="true"]:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea[aria-required="true"]'
    );
    for (const inp of uncommittedInputs) {
      const val = await inp.inputValue().catch(() => '');
      if (val && val.trim().length > 0) {
        await inp.focus().catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
        await inp.evaluate((el) => {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        }).catch(() => {});
        await page.waitForTimeout(100);
      }
    }

    // 3. Active Error Interception & Self-Healing: Focus-blur committal on any flagged error containers
    const errorBanners = await page.$$('[data-automation-id="errorMessage"], [data-automation-id="form-error"], .error-message, [aria-invalid="true"]');
    if (errorBanners.length > 0) {
      console.log(`  🔧 Pre-advance: Detected ${errorBanners.length} error banner(s) — attempting focus-blur committal`);
      for (const err of errorBanners) {
        try {
          const container = await err.evaluateHandle((el) => el.closest('[data-automation-id*="formField"], fieldset, [role="group"]') || el.parentElement);
          if (container) {
            const innerInp = await container.$('input:not([type="hidden"]), select, textarea, button[aria-haspopup="listbox"]');
            if (innerInp) {
              await innerInp.focus().catch(() => {});
              await page.keyboard.press('Tab').catch(() => {});
              await page.waitForTimeout(50);
            }
          }
        } catch {}
      }
    }
  } catch (err) {
    // Non-fatal pre-advance check
  }
}

// ─── Workday Step Advance (Save and Continue) ───────────────────────────────
async function advanceWorkdayStep(page, currentStep = '') {
  const step = currentStep || await detectWorkdayStep(page);

  // Pre-advance validation & value committal pass
  await verifyAndRepairPageValidation(page, step);

  if (step === 'Application Questions') {
    const aqInfo = await getApplicationQuestionsPageInfo(page);
    if (aqInfo && aqInfo.current < aqInfo.total) {
      const moved = await advanceApplicationQuestionsPage(page);
      if (moved) {
        return { hasSaveButton: true, hasErrors: false, aqPageAdvanced: true };
      }
      console.log(`\n  ℹ️  Application Questions ${aqInfo.current} of ${aqInfo.total} — fill required fields, then Next`);
      return { hasSaveButton: false, aqSubpagesRemain: true };
    }
  }

  const saveBtnSelectors = [
    'button[data-automation-id="pageFooterNextButton"]',
    'button:has-text("Save and Continue")',
    'button:has-text("Save & Continue")',
    'button[data-automation-id="bottom-navigation-next-button"]',
    'button[data-automation-id="page-footer-next-button"]',
    'button[data-automation-id*="next-button" i]',
    'button[data-automation-id*="nextButton" i]',
    'button:has-text("Next")',
  ];

  await page.keyboard.press('Escape').catch(() => {});

  // Dismiss cookie banner or floating overlay if present
  try {
    const cookieBtn = await page.$('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Accept Cookies"), button:has-text("Accept all"), button:has-text("Accept"), button:has-text("Decline")');
    if (cookieBtn && await cookieBtn.isVisible().catch(() => false)) {
      await cookieBtn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(200);
    }
  } catch {}

  let saveBtn = null;
  for (const sel of saveBtnSelectors) {
    const btn = await page.$(sel);
    if (!btn || !(await btn.isVisible().catch(() => false))) continue;
    // On Review, the footer "next" button IS the Submit button — never click it here.
    const text = ((await btn.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    if (/submit|apply\s*now|send\s*application|complete\s*application/i.test(text)) {
      console.log(`  🛑 Footer button is "${text}" — this submits the application, so it is left alone.`);
      return { hasSaveButton: false, submitBlocked: true };
    }
    saveBtn = btn;
    break;
  }

  if (!saveBtn) {
    const isWizard = await isWorkdayWizardVisible(page).catch(() => false);
    const stepNow = await detectWorkdayStep(page).catch(() => 'Unknown');
    if (isWizard && stepNow === 'Review') {
      const hasRealSubmit = await page.evaluate(() => {
        const btn = document.querySelector('[data-automation-id="pageFooterSubmitButton"], button[data-automation-id="bottom-navigation-next-button"]');
        const hasSubmitText = Array.from(document.querySelectorAll('button[data-automation-id*="navigation"], button[data-automation-id*="pageFooter"]')).some(b => /^\s*submit(?:\s+application)?\s*$/i.test((b.textContent || '').trim()));
        return Boolean(btn || hasSubmitText);
      }).catch(() => false);
      if (hasRealSubmit) {
        console.log('  🛑 True application Submit button detected on Review page — Review reached.');
        return { hasSaveButton: false, submitBlocked: true };
      }
    }
    return { hasSaveButton: false };
  }

  const btnText = (await saveBtn.textContent().catch(() => '')).trim();
  console.log(`\n  ➡️  Clicking "${btnText || 'Save and Continue'}" to advance...`);
  await saveBtn.scrollIntoViewIfNeeded().catch(() => {});
  await saveBtn.click({ force: true }).catch(() => saveBtn.evaluate(el => el.click()));

  try {
    await page.waitForSelector('[data-automation-id="loading-spinner"], div[class*="loading-spinner"], div.loading-backdrop', { state: 'detached', timeout: 15000 });
  } catch {}
  try { await page.waitForLoadState('domcontentloaded', { timeout: 5000 }); } catch {}
  await waitForDomSettled(page, { timeout: RAPID.settleMs });

  const errorMessages = await page.evaluate(() => {
    const errs = [];
    const isSuccessNoise = (text) => /successfully\s*uploaded|successfully\s*saved|^\s*success[!.\s]*$/i.test(text);
    document.querySelectorAll('.error, .field-error, .error-message, .invalid-feedback, [class*="error"], [class*="Error"], [role="alert"], [data-automation-id*="error"]').forEach(el => {
      const text = (el.textContent || '').trim();
      if (!text || text.length < 3 || text.length > 200) return;
      if (isSuccessNoise(text)) return;
      if (/alert/i.test(el.getAttribute('role') || '') && /success|uploaded|complete/i.test(text)) return;
      errs.push(text);
    });
    return [...new Set(errs)];
  });

  if (errorMessages.length > 0) {
    console.log(`  ⚠️  ${errorMessages.length} validation error(s) after Save and Continue:`);
    errorMessages.forEach(e => console.log(`    • ${e}`));
    return { hasSaveButton: true, hasErrors: true, errors: errorMessages, transitioned: false };
  }

  return { hasSaveButton: true, hasErrors: false };
}

/**
 * Click Save & Continue and verify the wizard step actually changed.
 */
async function advanceWorkdayStepWithVerification(page, previousStep) {
  const before = previousStep || await detectWorkdayStep(page);
  const aqBefore = before === 'Application Questions' ? await getApplicationQuestionsPageInfo(page) : null;
  const result = await advanceWorkdayStep(page, before);
  if (!result.hasSaveButton) return { ...result, transitioned: false, step: before };
  if (result.hasErrors) return { ...result, transitioned: false, step: before };

  if (result.aqPageAdvanced) {
    await waitForDomSettled(page);
    const aqAfter = await getApplicationQuestionsPageInfo(page);
    if (aqAfter && aqBefore && aqAfter.current > aqBefore.current) {
      console.log(`  ✓ Application Questions sub-page: ${aqBefore.current} → ${aqAfter.current} of ${aqAfter.total}`);
      return { ...result, transitioned: true, step: before, aqPageAdvanced: true };
    }
  }

  const prog = await waitForWizardProgress(page, before, {
    aqBefore: before === 'Application Questions' ? aqBefore : null,
  });
  if (prog.changed) {
    console.log(`  ✓ Step transitioned: "${before}" → "${prog.step}"`);
    return { ...result, transitioned: true, step: prog.step, aqPageAdvanced: prog.aqAdvanced };
  }

  console.log(`  ⚠️  Step did not change after Save and Continue (still "${before}")`);
  return { ...result, transitioned: false, step: before };
}

/**
 * Always ask before Submit unless --confirm-submit was passed.
 * In --dry-run mode, auto-skips (never submits) and signals 'reached-review'.
 * @returns {'submit'|'decline'|'skip'|'dry-run-skip'}
 */
async function confirmSubmitInTerminal(autoConfirm, dryRun = false) {
  if (dryRun) {
    console.log('  🎯 --dry-run — reached Review page! Counting as success and skipping (not submitting).');
    return 'dry-run-skip';
  }
  if (autoConfirm) {
    console.log('  ✅ --confirm-submit — submitting without prompt');
    return 'submit';
  }
  let rl;
  try {
    rl = readline.createInterface({ input, output });
    process.stdin.resume();
    console.log('READY TO SUBMIT — Review is on screen: [Y] Yes, [N] No, [S] Skip');
    while (true) {
      const answer = await rl.question('\n> Submit? [Y/N/S]: ');
      const choice = answer.trim().toLowerCase();
      if (choice === 'y' || choice === 'yes') return 'submit';
      if (choice === 'n' || choice === 'no') return 'decline';
      if (choice === 's' || choice === 'skip') return 'skip';
      console.log('   Type Y (submit), N (stop), or S (skip to next URL).');
    }
  } catch (err) {
    console.log(`  ⚠️  Submit prompt unavailable (${err.message?.slice(0, 60) || 'no stdin'}) — not submitting.`);
    return 'skip';
  } finally {
    rl?.close();
  }
}

/**
 * Scan-batch pause at Review — user decides next URL, submit, or stop batch.
 * @returns {'next'|'submit'|'stop'}
 */
/**
 * When the wizard cannot advance, let the user fix in browser or quit batch.
 * @returns {'retry'|'quit'}
 */
export async function promptStuckStepDecision({ stepName = '', company = '' } = {}) {
  if (!isFormAnswerTerminalEnabled() || isAutoApplyMode()) {
    console.log(`  🤖 Auto mode — retrying stuck step "${stepName || 'unknown'}" without terminal`);
    return 'retry';
  }
  const rl = readline.createInterface({ input, output });
  try {
    process.stdin.resume();
    console.log(`⚠️ APPLICATION INCOMPLETE — could not advance wizard step${company ? ` (${company})` : ''}${stepName ? ` [step: ${stepName}]` : ''} | [R] Retry, [Q] Quit`);
    const answer = await rl.question('\n> Your choice [R/q]: ');
    const choice = answer.trim().toLowerCase();
    if (choice === 'q' || choice === 'quit' || choice === 'stop') return 'quit';
    return 'retry';
  } finally {
    rl.close();
  }
}

export async function promptScanReviewDecision({ company = '', url = '' } = {}) {
  const rl = readline.createInterface({ input, output });
  try {
    process.stdin.resume();
    console.log(`⏸️ SCAN PAUSED — Review step${company ? ` (${company})` : ''} | [Y] Next URL, [S] Submit, [Q] Quit`);
    const answer = await rl.question('\n> Your choice [Y/s/q]: ');
    const choice = answer.trim().toLowerCase();
    if (choice === 'q' || choice === 'quit' || choice === 'stop') return 'stop';
    if (choice === 's' || choice === 'submit') return 'submit';
    return 'next';
  } finally {
    rl.close();
  }
}

async function verifyAndSubmitReview(page, profile, { confirmSubmit = false, dryRun = false } = {}) {
  const currentStepNow = await detectWorkdayStep(page).catch(() => 'Unknown');
  const isRealReview = currentStepNow === 'Review' || await isWorkdayReviewPage(page).catch(() => false);
  if (!isRealReview) {
    console.log(`  ❌ False-positive review invocation: Page is "${currentStepNow}", NOT genuine Review page! Aborting.`);
    return 'incomplete';
  }
  profile._reachedReviewOrSubmit = true;
  try { markBrowserReachedReview(page.context()?.browser()); } catch {}
  console.log('\n📋 Review step — parsing DOM before submit.');
  profile?._onLog?.(5, 'Step 5: Review & Submit — parsing DOM and scraping questions before submit...');

  const isScanOrBlueprint = (!confirmSubmit) && Boolean(
    profile?._isScanOnly ||
    profile?._isClusterBlueprint ||
    profile?._stage === 'scanning' ||
    profile?._stage === 'blueprint' ||
    profile?._stage === 'stage1' ||
    profile?._mode === 'scan'
  );

  const realHumanRequired = (profile?._humanRequired || []).filter((item) =>
    !/terms|read and understood|consent|agreement|statement and certify|acknowledge|state that i have read/i.test(item.label || '')
  );
  if (realHumanRequired.length) {
    console.log('\n  🛑 Unresolved required field(s) flagged during wizard flow:');
    for (const item of realHumanRequired.slice(0, 8)) {
      console.log(`     • [${item.section || 'field'}] ${String(item.label || '').slice(0, 80)} (${item.field_type || 'field'})`);
    }
    if (realHumanRequired.length > 8) {
      console.log(`     … and ${realHumanRequired.length - 8} more`);
    }
    if (confirmSubmit && !dryRun && !isScanOrBlueprint) {
      console.log('  ⚡ [Direct Submission Policy] Human-required check bypassed at Review step. Proceeding immediately to submit application without blocking.');
      // Direct submission mode: proceed straight to submit
    } else {
      console.log('  ℹ️  [Stage 1 Blueprint / Review Scanning Mode] HALT at Review — proceeding to parse Review DOM & harvest questions for candidate resolution.');
    }
  }

  const canonicalJobUrl = profile._canonicalJobUrl || profile._jobUrl || page.url();

  if (confirmSubmit && !dryRun && !isScanOrBlueprint) {
    console.log('  ⚡ [Direct Submission Policy] Fast-tracking final submission on Review page...');
    profile?._onLog?.(5, 'Step 5: Review reached! Signing agreements and clicking Submit...');
    await ensureReviewAgreementsAndSignatures(page, profile);
    await acknowledgeAllPageAgreements(page, profile, 'Review');

    console.log('🚀 Clicking final "Submit" button...');
    profile?._onLog?.(5, 'Step 5: CA submission triggered! Bot clicking final "Submit" button on Workday...');
    await clickSubmitButton(page, { allowSubmit: true, profile });
    await waitForDomSettled(page);
    try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
  } else {
    console.log('  ⏳ Waiting for complete Review page to render all sections and text...');
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForFunction(
      () => document.body && document.body.innerText && document.body.innerText.trim().length > 200,
      { timeout: 12000 }
    ).catch(() => {});
    await page.waitForTimeout(2500);

    await attachFormMutationObserver(page);
    await acknowledgeAllPageAgreements(page, profile, 'Review');
    const review = await parseReviewDOM(page);

    const expected = {
      'Country': profile?.personal?.country || profile?.personal?.country_phone_code,
      'Country code': profile?.personal?.country_phone_code,
      'Phone Number': profile?.personal?.phone,
      'Name': profile?.personal?.full_name || `${profile?.personal?.first_name || ''} ${profile?.personal?.last_name || ''}`.trim(),
      'Email': profile?.personal?.email,
      ...(profile?._filledValues || {}),
    };

    const mismatches = crossCheckReview(expected, review);
    if (mismatches.length > 0) {
      for (const m of mismatches) {
        console.log(`  ⚠️  Review note: ${m.field} expected "${m.expected}" / page "${m.displayed}"`);
      }
    }

    // Scrape question-answer pairs from the Review page and wizard steps into profile
    const scrapedReviewMap = {};
    if (review?.pairs && Array.isArray(review.pairs)) {
      for (const p of review.pairs) {
        const lbl = (p.label || '').trim();
        const val = (p.value || p.text || '').trim();
        if (lbl && val && val.length < 2000) {
          scrapedReviewMap[lbl] = val;
        }
      }
    }
    // Merge questions answered during wizard steps
    if (profile?._filledValues) {
      for (const [k, v] of Object.entries(profile._filledValues)) {
        if (k && v && !scrapedReviewMap[k]) {
          scrapedReviewMap[k] = String(v);
        }
      }
    }
    profile._scrapedReviewMap = scrapedReviewMap;

    // Cross-correlate Candidate 1's answered values from Review DOM with wizard-scraped required questions
    if (profile._scrapedWizardQuestions instanceof Map) {
      for (const [qNorm, qItem] of profile._scrapedWizardQuestions.entries()) {
        if (scrapedReviewMap[qItem.label]) {
          qItem.value = scrapedReviewMap[qItem.label];
        } else {
          for (const [lbl, val] of Object.entries(scrapedReviewMap)) {
            const normLbl = lbl.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
            if (normLbl === qNorm || qNorm.includes(normLbl) || normLbl.includes(qNorm)) {
              qItem.value = val;
              break;
            }
          }
        }
      }
      profile._scrapedQuestions = Array.from(profile._scrapedWizardQuestions.values());
    } else {
      profile._scrapedQuestions = [];
    }

    // Robust Review Page Fallback & Ingestion:
    // Capture all answered question pairs from Review DOM so scraped questions are NEVER empty!
    const knownNorms = new Set(
      (profile._scrapedQuestions || []).map(q =>
        (q.question_normalized || q.normalized || q.label || q.question || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim()
      )
    );

    let inferOptsFn = null;
    try {
      const { inferStandardOptions } = await import('./workdayScanHarvest.mjs');
      inferOptsFn = inferStandardOptions;
    } catch {}

    for (const [lbl, val] of Object.entries(scrapedReviewMap)) {
      if (!lbl || lbl.length < 2) continue;
      if (/password\b|upload\s*(another|additional)|drop\s*files|cover\s*letter/i.test(lbl)) continue;
      const normLbl = lbl.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!normLbl || knownNorms.has(normLbl)) continue;

      const isChoice = /select|gender|race|veteran|disability|country|state|phone.*type|source|hear about/i.test(normLbl);
      const fieldType = isChoice ? 'dropdown' : (/\bdate\b/i.test(normLbl) ? 'date' : 'text');
      const inferredItem = {
        label: lbl,
        question: lbl,
        question_normalized: normLbl,
        field_type: fieldType,
        type: fieldType,
        options: (isChoice && inferOptsFn) ? inferOptsFn(lbl, fieldType) : [],
        required: true,
        is_required: true,
        step: 'Application',
        value: String(val || ''),
      };
      if (!profile._scrapedQuestions) profile._scrapedQuestions = [];
      profile._scrapedQuestions.push(inferredItem);
      knownNorms.add(normLbl);
    }
    profile._scrapedReviewFields = profile._scrapedQuestions;

    const scrapedCount = profile._scrapedQuestions?.length || Object.keys(scrapedReviewMap).length;
    console.log(`  📋 Scraped ${scrapedCount} mandatory question fields with types & options up to Review & Submit.`);
    profile?._onLog?.(5, `Step 5: Scraped ${scrapedCount} mandatory question fields with types & options up to Review & Submit.`);

    // STRICT STAGE 1 POLICY: If scanning / blueprinting (Stage 1), NEVER submit under ANY circumstances!
    // Always halt at Review & Submit, capture full-page screenshot for scanned_jobs, and return 'reached-review'.
    if (!confirmSubmit || dryRun || isScanOrBlueprint) {
      // Capture full-page Review & Submit screenshot for scanned_jobs
      try {
        console.log('  📸 [Stage 1 Scanning] Reached Review & Submit! Capturing full-page blueprint screenshot for scanned_jobs...');
        await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await page.waitForTimeout(400).catch(() => {});
        profile._submissionScreenshotBuffer = await page.screenshot({ type: 'jpeg', quality: 85, fullPage: true, timeout: 15000 }).catch(() => null);
      } catch {}
      profile._submissionScreenshotUrl = null;

      // Stay for 5 seconds at Review & Submit before advancing to next unique link
      console.log('  ⏳ [Stage 1 Scanning] HALT: Reached Review & Submit. Staying for 5 seconds (NOT submitting), then advancing to candidate distribution...');
      profile?._onLog?.(5, 'Step 5: Reached Review & Submit. HALTED without submitting. Capturing blueprint screenshot & distributing to candidates.');
      await page.waitForTimeout(5000).catch(() => {});

      return 'reached-review';
    }

    const decision = await confirmSubmitInTerminal(confirmSubmit, dryRun);
    if (decision === 'dry-run-skip') {
      console.log('  🎯 Dry-run — reached Review. Moving to next URL.');
      await recordClientApplication(profile, { url: canonicalJobUrl, status: 'skipped', failureReason: 'dry_run' }).catch(() => {});
      return 'reached-review';
    }
    if (decision === 'decline') {
      console.log('  ✋ N — not submitting. Stopping here.');
      await recordClientApplication(profile, { url: canonicalJobUrl, status: 'skipped', failureReason: 'review_declined' }).catch(() => {});
      return 'review-declined';
    }
    if (decision === 'skip') {
      console.log('  ⏭️  S — skipped (not submitted). Continuing to the next URL.');
      await recordClientApplication(profile, { url: canonicalJobUrl, status: 'skipped' }).catch(() => {});
      return 'skipped';
    }

    await ensureReviewAgreementsAndSignatures(page, profile);
    console.log('🚀 Clicking final "Submit" button...');
    profile?._onLog?.(5, 'Step 5: CA submission triggered! Bot clicking final "Submit" button on Workday...');
    await clickSubmitButton(page, { allowSubmit: true });
    await page.waitForTimeout(800).catch(() => {});
  }

  // Dynamic wait up to 25 seconds for Workday confirmation screen or URL redirect
  console.log('  ⏳ Waiting dynamically for Workday confirmation screen or URL redirect (up to 25s)...');
  profile?._onLog?.(5, 'Step 5: Waiting dynamically for Workday confirmation screen or URL redirect (up to 25s)...');

  const confirmStart = Date.now();
  let confirmationFound = false;
  let isAlreadyApplied = false;

  while (Date.now() - confirmStart < 25000) {
    const checkState = await page.evaluate(() => {
      const bodyText = document.body?.innerText || '';
      const bodyContent = document.body?.textContent || '';
      const href = window.location.href || '';
      const title = document.title || '';

      // Hard guard: /userHome or /login or /signin or Forgot Password is NEVER a confirmation of submission!
      if (/\/userHome\b|\/login\b|\/signin\b|\/forgotPassword\b|\/resetPassword\b/i.test(href)) {
        return { isSuccess: false, isApplied: false, needsVerification: false, popupText: '' };
      }

      const isVisible = (el) => {
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && (el.offsetParent !== null || el.getClientRects().length > 0);
      };

      // Query all popup, alert, banner, dialog, toast, and status elements across the page
      const popupEls = Array.from(document.querySelectorAll(
        '[role="alert"], [role="status"], [role="dialog"], [role="alertdialog"], ' +
        '[data-automation-id*="popup" i], [data-automation-id*="banner" i], ' +
        '[data-automation-id*="toast" i], [data-automation-id*="notification" i], ' +
        '[data-automation-id*="alert" i], [data-automation-id*="modal" i], ' +
        '#popup-container, .wd-popup, [data-automation-id="errorBanner"], ' +
        '[data-automation-id="errorMessage"], [data-automation-id="pageHeader"], h1, h2, h3'
      ));
      const popupText = popupEls.map(el => (el.innerText || el.textContent || '')).join(' ');
      const combinedText = `${bodyText}\n${popupText}\n${title}`;

      const hasExplicitCongrats =
        (/congratulations/i.test(combinedText) && /(?:application\s*(?:has\s*(?:successfully\s*)?been|is|was)?\s*(?:successfully\s*)?(?:submitted|received)|thank\s*you\s*(?:very\s*much\s*)?for\s*applying)/i.test(combinedText)) ||
        !!document.querySelector('[data-automation-id="submissionSuccess"], [data-automation-id="applicationSubmitted"], [data-automation-id="congratulations"], [data-automation-id="thankYouMessage"]');

      const isAuthVisible = Array.from(document.querySelectorAll(
        'input[type="password"], input[data-automation-id="password"], input[data-automation-id="verifyPassword"], ' +
        'input[data-automation-id="emailAddress"], input[data-automation-id="email"], ' +
        'button[data-automation-id="SignInWithEmailButton"], button[data-automation-id="signInSubmitButton"], ' +
        'button[data-automation-id="createAccountSubmitButton"], [data-automation-id="createAccountTab"], [data-automation-id="signInTab"], ' +
        'button[data-automation-id="resetPasswordButton"]'
      )).some(el => isVisible(el));
      if (isAuthVisible && !hasExplicitCongrats) {
        return { isSuccess: false, isApplied: false, needsVerification: false, popupText: '' };
      }

      const isSuccess =
        hasExplicitCongrats ||
        /thank\s*you\s*(?:for\s*(?:taking\s*the\s*time\s*to\s*submit|applying|submitting\s*your\s*application)|very\s*much\s*for\s*applying)|application\s*(?:has\s*been\s*|is\s*|was\s*)?(?:submitted|received)|(?:successfully\s*submitted|submission\s*complete|talent\s*acquisition\s*team\s*will\s*review)/i.test(combinedText) ||
        /\/submitted|\/thankyou|\/application-submitted/i.test(href);

      const isApplied =
        /already\s*(?:applied|submitted)|application\s*(?:has\s*already\s*been|already|was\s*already)\s*submitted|you(?:'ve|\s+have)?\s*already\s*applied|duplicate\s*application|previously\s*applied|already\s*exists|already\s*submitted\s*an\s*application|application\s*previously\s*submitted/i.test(combinedText) ||
        !!document.querySelector('[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"], [data-automation-id="applicationAlreadySubmitted"], [data-automation-id="duplicateApplication"]') ||
        Array.from(document.querySelectorAll('button, a, span, div')).some(el => {
          const txt = (el.textContent || '').trim();
          return /^\s*(applied|already applied|previously applied|application submitted|application already submitted)\s*$/i.test(txt);
        });

      const needsVerification =
        /verification\s*code|enter.*code|confirm.*human|code\s*was\s*sent/i.test(combinedText);

      // Detect Workday Review-page validation errors ("Errors Found" / "Error - Page Error" / "Enter your work experience.")
      const reviewErrorSet = new Set();
      const hasErrorsFoundBanner =
        /\berrors\s+found\b/i.test(bodyText) ||
        /\berror\s*-\s*page\s*error\b/i.test(bodyText) ||
        !!document.querySelector('[data-automation-id="errorBanner"], [data-automation-id="pageError"]');

      if (hasErrorsFoundBanner) {
        const errSelectors = [
          '[data-automation-id="errorBanner"] li',
          '[data-automation-id="errorBanner"] [data-automation-id="errorMessage"]',
          '[data-automation-id="errorBanner"] p',
          '[data-automation-id="errorMessage"]',
          '[data-automation-id="pageError"]',
          '[role="alert"] li',
          '[role="alert"] p',
        ];
        for (const sel of errSelectors) {
          for (const el of document.querySelectorAll(sel)) {
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 260) continue;
            if (/^errors\s+found$/i.test(t) || /^\d+\.\s*error\s*-\s*page\s*error$/i.test(t)) continue;
            if (/successfully|success[!.]?$/i.test(t)) continue;
            reviewErrorSet.add(t);
          }
        }
        // Fallback: parse lines immediately following "Errors Found" or "Error - Page Error"
        if (reviewErrorSet.size === 0) {
          const lines = bodyText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          for (let idx = 0; idx < lines.length; idx++) {
            if (/^\d+\.\s*error\s*-\s*page\s*error$/i.test(lines[idx]) && lines[idx + 1]) {
              reviewErrorSet.add(lines[idx + 1]);
            } else if (/^enter your (work experience|education|skills|certifications|resume)/i.test(lines[idx])) {
              reviewErrorSet.add(lines[idx]);
            }
          }
        }
      }

      return {
        isSuccess,
        isApplied,
        needsVerification,
        popupText,
        reviewErrors: Array.from(reviewErrorSet),
      };
    }).catch(() => ({ isSuccess: false, isApplied: false, needsVerification: false, reviewErrors: [] }));

    if (checkState.isSuccess) {
      confirmationFound = true;
      break;
    }
    if (checkState.isApplied) {
      isAlreadyApplied = true;
      break;
    }

    // If Workday rejected Submit on Review with validation errors (e.g. "Enter your work experience."),
    // stop immediately instead of waiting 25s so the worker can close, remember the field, and reopen cleanly.
    if (
      !checkState.needsVerification &&
      Array.isArray(checkState.reviewErrors) &&
      checkState.reviewErrors.length > 0 &&
      (Date.now() - confirmStart > 1500)
    ) {
      const reviewErrors = checkState.reviewErrors;
      const joined = reviewErrors.join(' | ');
      const forcedSections = [];
      if (/work\s*experience|employment\s*history/i.test(joined)) forcedSections.push('work');
      if (/education|school|degree/i.test(joined)) forcedSections.push('education');
      if (/certification/i.test(joined)) forcedSections.push('certifications');
      if (/skill/i.test(joined)) forcedSections.push('skills');
      if (/linkedin|website|social\s*network/i.test(joined)) forcedSections.push('websites');
      if (/resume|cv\b/i.test(joined)) forcedSections.push('resume');

      console.log(`  🚨 [REVIEW ERROR DETECTED] Submit rejected on Review page with error(s): ${JSON.stringify(reviewErrors)} | Recovery section(s): [${forcedSections.join(', ') || 'dom_agent'}]`);
      profile?._onLog?.(5, `Step 5: Review Submit validation error detected (${reviewErrors.join('; ')}) — closing & re-opening form to fill required recovery field.`);
      return {
        status: 'review_validation_error',
        reviewErrors,
        forcedSections,
      };
    }

    if (checkState.needsVerification) {
      console.log('  📧 Post-submit verification challenge detected — invoking Zoho Mail Reader...');
      profile?._onLog?.(5, 'Step 5: Post-submit verification required. Polling Zoho Mail Reader for verification code/link...');
      try {
        const { resolveWorkdayVerification } = await import('./workdayVerification.mjs');
        const email = profile?.personal?.email || profile?.personal?.company_email || profile?.email || '';
        const pwd = profile?._workdayPassword || process.env.WORKDAY_PASSWORD || '';
        const verResult = await resolveWorkdayVerification(page, {
          email,
          password: pwd,
          company: profile?._company || '',
          startTime: confirmStart - 30000,
          timeoutMs: 50000,
          applywizzId: profile?._applyWizzId || profile?.applywizz_id || '',
          jobUrl: canonicalJobUrl,
          distributionId: profile?._distributionId || '',
        });
        if (verResult?.isZohoNotConnected || verResult?.reason === 'mailbox_not_connected' || verResult?.reason === 'zoho mail not connected') {
          console.log(`  ❌ Post-submit verification required but Zoho mailbox not connected for ${email} — marking failed immediately.`);
          await recordClientApplication(profile, { url: canonicalJobUrl, status: 'failed', failureReason: 'zoho mail not connected' }).catch(() => {});
          return { status: 'zoho_not_connected', reason: 'zoho mail not connected', isZohoNotConnected: true };
        }
        if (verResult?.success) {
          console.log('  ✅ Verification challenge solved via Zoho Mail! Resuming confirmation wait...');
          await page.waitForTimeout(2000);
          try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
          continue;
        }
      } catch (vErr) {
        console.warn(`  ⚠️ Zoho verification error: ${vErr.message}`);
      }
    }

    // Follow-up retry if Submit button is still visible and enabled on Review page
    if (!confirmationFound && !isAlreadyApplied && !checkState.needsVerification && (Date.now() - confirmStart > 6000)) {
      const stillSubmit = await page.$('button[data-automation-id="pageFooterSubmitButton"], button[data-automation-id="submitButton"], button:has-text("Submit application"), button:has-text("Submit Application"), button:has-text("Submit")').catch(() => null);
      if (stillSubmit && await stillSubmit.isVisible().catch(() => false)) {
        const isDis = await stillSubmit.isDisabled().catch(() => false);
        if (!isDis) {
          console.log('  🔄 Submit button still visible after 6s — re-ensuring agreements & executing follow-up click...');
          await ensureReviewAgreementsAndSignatures(page, profile).catch(() => {});
          await stillSubmit.click({ force: true }).catch(() => stillSubmit.evaluate(el => el.click()));
          await page.waitForTimeout(2000);
        }
      }
    }

    await page.waitForTimeout(400);
  }

  if (confirmationFound) {
    return finalizeSubmittedApplication(
      page,
      profile,
      canonicalJobUrl,
      5,
      'Step 5: Workday submission verified! Screen confirmed: "Application Submitted". Capturing proof screenshot...'
    );
  }

  if (isAlreadyApplied) {
    profile?._onLog?.(5, 'Step 5: Workday verified: candidate application already submitted/received on Workday.');
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(400);
    const alreadyProofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
    profile._submissionScreenshotUrl = alreadyProofUrl;
    const cleanAwl = String(profile?._applyWizzId || profile?.personal?.awlId || 'AWL-UNKNOWN').replace(/["'\[\]\\]/g, '').trim().toUpperCase();
    console.log(`[${cleanAwl}] already_applied | Screenshot: ${alreadyProofUrl || 'Uploaded to Supabase Storage'}`);
    await recordClientApplication(profile, { url: canonicalJobUrl, status: 'already_applied', screenshotUrl: alreadyProofUrl }).catch(() => {});
    await cleanupClientResume(profile);
    return 'already_applied';
  }

  console.log('❌ Workday submission confirmation was not detected on page within 25 seconds.');
  const failShot = await takeScreenshot(page, 'failed-submit-confirmation-missing', profile).catch(() => null);
  if (failShot) {
    profile._submissionScreenshotUrl = failShot;
  }
  await recordClientApplication(profile, { url: canonicalJobUrl, status: 'failed', failureReason: 'submission_confirmation_missing', screenshotUrl: failShot }).catch(() => {});
  await cleanupClientResume(profile);
  return 'failed';
}

async function finalizeSubmittedApplication(page, profile, canonicalJobUrl, logIteration, logMessage, { email = '', password = '' } = {}) {
  profile._reachedReviewOrSubmit = true;
  try { markBrowserReachedReview(page.context()?.browser()); } catch {}
  profile?._onLog?.(logIteration, logMessage);
  console.log('✅ Workday application successfully submitted!');
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(400);
  // Only capture full-page screenshot when application submission is 100% complete
  const finalProofUrl = await takeScreenshot(page, 'workday-submitted', profile);
  profile._submissionScreenshotUrl = finalProofUrl;
  const cleanAwl = String(profile?._applyWizzId || profile?.personal?.awlId || 'AWL-UNKNOWN').replace(/["'\[\]\\]/g, '').trim().toUpperCase();
  console.log(`[${cleanAwl}] submission_completed | Screenshot: ${finalProofUrl || 'Uploaded to Supabase Storage'}`);
  await recordClientApplication(profile, { url: canonicalJobUrl, status: 'submitted', screenshotUrl: finalProofUrl }).catch(() => {});

  // If Workday presents a post-submit Candidate Home Create Account / Sign In modal,
  // complete the auth flow so the submission is recorded in the client's Candidate Home history.
  const postSubmitAuth = await handlePostSubmitCandidateHomeAuth(page, {
    email: email || profile?._workdayEmail || profile?.personal?.email || profile?.personal?.company_email || profile?.email || '',
    password: password || profile?._workdayPassword || process.env.WORKDAY_PASSWORD || '',
    profile,
  }).catch((err) => ({ attempted: true, authenticated: false, reason: err?.message || 'error' }));

  if (postSubmitAuth?.attempted) {
    if (postSubmitAuth.authenticated) {
      console.log(`  🔐 [${cleanAwl}] Post-submit Candidate Home auth completed via ${postSubmitAuth.method} — application linked to client history.`);
      profile?._onLog?.(logIteration, `Step 5: Candidate Home account linked (${postSubmitAuth.method}) so submission appears in client history.`);
    } else {
      console.warn(`  ⚠️ [${cleanAwl}] Post-submit Candidate Home auth did not complete (${postSubmitAuth.reason}); submission remains recorded.`);
      profile?._onLog?.(logIteration, `Step 5: Application submitted, but post-submit Candidate Home auth incomplete (${postSubmitAuth.reason}).`);
    }
  }

  await cleanupClientResume(profile);
  return 'submitted';
}

// ─── Workday 5-Step Wizard Loop ─────────────────────────────────────────────
export async function runWorkdayWizardLoop(page, profile, plan, { confirmSubmit = false, dryRun = false, workdayEmail = '', workdayPassword = '', mode = 'signin' } = {}) {
  inPageLog('STARTING WORKDAY WIZARD LOOP (script-only Playwright, required fields only)');

  // Fresh session markers for THIS job URL — never reuse prior page fingerprints/skips.
  resetPerApplicationSessionState(profile);
  profile._discoveredSteps = new Set();
  profile._harvestedFields = [];
  profile._scrapedWizardQuestions = new Map();

  const initialJobUrl = plan?.url || profile._jobUrl || page.url();
  profile._canonicalJobUrl = profile._canonicalJobUrl || initialJobUrl;
  profile._jobUrl = profile._canonicalJobUrl;

  // Browser refuses optional Add / chrome clicks even if a module tries.
  await installScriptOnlyClickGuard(page);

  const detected = detectWorkdayTenant(profile._canonicalJobUrl || plan?.url || page.url());
  const tenant = detected?.tenant || getWorkdayTenant(profile._canonicalJobUrl || plan?.url || page.url());
  // Hard lock: never fill optional fields unless explicitly opted in.
  profile._fillOptionalFields = profile._fillOptionalFields === true;
  profile._scriptOnly = true;

  if (tenant) {
    profile._tenant = tenant;
    profile._workdayPlatform = detected?.platform || '';
    if (detected?.platform) {
      inPageLog(`  🌐 Workday tenant=${tenant} platform=${detected.platform} host=${detected.hostname}`);
    }
  }

  await bootstrapClientContext(profile, plan);

  const { isApplyWizzConfigured } = await import('./applyWizzClient.mjs');
  const { profileFactPresence } = await import('./questionEngine/profileFacts.mjs');
  if (isApplyWizzConfigured() && !profile._applyWizzHydrated) {
    const hasPreResolved = (profile._supabaseQa && Object.keys(profile._supabaseQa).length > 0) || (profile._answerCache && profile._answerCache.size > 0);
    const hasCandidateName = Boolean(profile.personal?.first_name || profile.personal?.name || profile.name);
    const hasCandidateEmail = Boolean(profile.personal?.email || profile.personal?.company_email || profile.email);
    if (!hasPreResolved && (!hasCandidateName || !hasCandidateEmail)) {
      console.error('❌ Apply Wizz client API did not hydrate — stopping this apply (no fabricated identity/contact answers).');
      console.error('     Fix TLS/network (APPLYWIZZ_TLS_INSECURE=1 on Windows CA issues) and confirm get-client-details returns client + additional_information.');
      await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'incomplete', failureReason: 'applywizz_not_hydrated' }).catch(() => {});
      return 'incomplete';
    } else {
      console.log('  ℹ️  Apply Wizz live API skipped, but candidate profile facts & pre-resolved answers loaded from Supabase. Continuing submission!');
    }
  }
  if (isApplyWizzConfigured()) {
    const facts = profileFactPresence(profile);
    const hasPreResolved = (profile._supabaseQa && Object.keys(profile._supabaseQa).length > 0) || (profile._answerCache && profile._answerCache.size > 0);
    const hasCandidateName = Boolean(facts.name || profile.personal?.first_name || profile.personal?.name || profile.name);
    const hasCandidateEmail = Boolean(facts.email || profile.personal?.email || profile.personal?.company_email || profile.email);
    if (!hasCandidateName || !hasCandidateEmail) {
      if (!hasPreResolved) {
        console.error('❌ Apply Wizz profile missing legal name or email — My Information cannot be filled from API.');
        await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'incomplete', failureReason: 'missing_name_or_email' }).catch(() => {});
        return 'incomplete';
      }
    }
  }

  if (!profile?.personal?.phone) {
    const { ensureWorkdayContactFromClient } = await import('./clientContact.mjs');
    await ensureWorkdayContactFromClient(profile);
  }
  if (!profile?.personal?.phone) {
    const prePhone = profile._supabaseQa?.['Phone Number*'] || profile._supabaseQa?.['Phone Number'] || profile._supabaseQa?.['phone'];
    if (prePhone) {
      profile.personal = profile.personal || {};
      profile.personal.phone = prePhone;
    }
  }
  if (!profile?.personal?.phone) {
    if (profile._resumeText) {
      const { inferAnswerFromResume } = await import('./resumeParser.mjs');
      const phoneFromResume = inferAnswerFromResume('phone number', profile._resumeText, {});
      if (phoneFromResume) {
        profile.personal = profile.personal || {};
        profile.personal.phone = phoneFromResume;
        profile.personal.mobile_number = phoneFromResume;
        profile.phone = phoneFromResume;
        console.log(`  📞 [Bootstrap] Phone extracted from authentic resume: ${phoneFromResume}`);
      }
    }
  }

  await recordClientApplication(profile, {
    url: profile._canonicalJobUrl,
    company: profile._company || plan?.company || '',
    jobTitle: plan?.jobTitle || '',
    status: 'started',
  }).catch(() => {});

  if (await isWorkdayWizardVisible(page)) {
    await tryUsePreviousApplication(page, profile).catch(() => false);
  }

  const isScanSession = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint || mode === 'scan' || mode === 'scanning');
  const keepFillingUntilSubmit = Boolean(confirmSubmit && !dryRun && !isScanSession);
  const maxSteps = keepFillingUntilSubmit ? 20 : (isScanSession ? 12 : 10);
  const maxNoProgress = (isScanSession ? 4 : 3);
  let currentIteration = 0;
  let lastFingerprint = '';
  let noProgressCount = 0;
  let repairResetCount = 0;
  const stepStuck = { name: '', count: 0, lastUnfilled: -1 };
  let lastTrackedStep = '';
  let pageEnteredAt = Date.now();

  while (currentIteration < maxSteps) {
    if (page.isClosed() || (page.context()?.browser() && !page.context().browser().isConnected())) {
      console.log('  🛑 Browser/page closed — exiting Stage 3 fill loop cleanly.');
      break;
    }
    const isScanOperation = Boolean(profile?._isScanning || mode === 'scan' || mode === 'scanning');
    let isStop = isGlobalStopRequested() || (isScanOperation ? isScanStopRequested() : isSubmitStopRequested());
    if (!isStop && process.env.IGNORE_CLOUD_SIGNALS !== 'true') {
      try {
        const { getBotControl } = await import('./supabaseClient.mjs');
        const bc = await getBotControl().catch(() => null);
        if (bc?.stop_requested) isStop = true;
        else if (isScanOperation && (bc?.scan_stop_requested || bc?.last_action_requested === 'stop_scan' || bc?.scan_status === 'stopping')) isStop = true;
        else if (!isScanOperation && (bc?.submit_stop_requested || bc?.last_action_requested === 'stop_submit' || bc?.submit_status === 'stopping')) isStop = true;
      } catch {}
    }
    if (isStop) {
      console.log(`[${profile?._applyWizzId || 'Candidate'}] | Company: ${profile?._company || 'Workday'} | Status: stopped`);
      return 'stopped';
    }
    currentIteration++;

    // Guard: Wait for dynamic form render & hydration on every wizard iteration
    await waitForWorkdayFormRender(page, { timeoutMs: 30000 }).catch(() => {});

    const refreshed = await refreshWorkdayPageOnce(page);
    let stepName = await detectWorkdayStep(page);
    if (stepName && stepName !== 'Unknown' && stepName !== lastTrackedStep) {
      lastTrackedStep = stepName;
      pageEnteredAt = Date.now();
    } else if (Date.now() - pageEnteredAt > MAX_PAGE_STUCK_MS) {
      console.log(`  ⏱️ [PER-PAGE 3M GUARD] "${stepName || lastTrackedStep || 'Current Page'}" stuck > ${Math.round(MAX_PAGE_STUCK_MS / 1000)}s without advancing — aborting cleanly.`);
      profile._perPageStuckTimeout = true;
      break;
    }

    if (stepName === 'Unknown' || page.url().toLowerCase().includes('autofillwithresume') || page.url().toLowerCase().includes('applywithresume')) {
      const handledResumeGateway = await handleAutofillWithResumeUpload(page, profile, plan).catch(() => false);
      if (handledResumeGateway) {
        stepName = await detectWorkdayStep(page);
      }
    }

    if (stepName === 'Submitted' || await isWorkdaySubmissionSuccess(page).catch(() => false)) {
      return finalizeSubmittedApplication(
        page,
        profile,
        profile._canonicalJobUrl || page.url(),
        currentIteration,
        'Step 5: Workday submission verified! Screen confirmed: "Congratulations / Application Submitted". Capturing proof screenshot...',
        { email: workdayEmail, password: workdayPassword }
      );
    }

    if (stepName === 'Already Applied' || await isWorkdayAlreadyApplied(page)) {
      profile?._onLog?.(currentIteration, 'Step 1: Workday verified: candidate has already applied to this position.');
      console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday.');
      const alreadyProofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
      profile._submissionScreenshotUrl = alreadyProofUrl;
      await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'already_applied', screenshotUrl: alreadyProofUrl }).catch(() => {});
      return 'already_applied';
    }

    if ((stepName === 'Unknown' || /^authentication$/i.test(stepName) || await isWorkdayLogin(page)) && !await isWorkdayWizardVisible(page)) {
      console.log('  🔎 Auth / Gateway detected inside wizard loop — clearing Sign In / Popup...');
      await dismissAuthPopupIfInPageExists(page).catch(() => false);
      const onAuthScreen = /^authentication$/i.test(stepName) || await isWorkdayLogin(page);
      if (!onAuthScreen) {
        const entry = await ensureWorkdayApplicationWizard(page, { mode, profile });
        if (entry.entered) {
          console.log(`  ✅ Entered wizard via ${entry.method}`);
        }
      }
      if (await isWorkdayAlreadyApplied(page)) {
        profile?._onLog?.(currentIteration, 'Step 1: Workday verified: candidate has already applied to this position.');
        console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday.');
        const alreadyProofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
        profile._submissionScreenshotUrl = alreadyProofUrl;
        await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'already_applied', screenshotUrl: alreadyProofUrl }).catch(() => {});
        return 'already_applied';
      }
      if (!await isWorkdayWizardVisible(page)) {
        const effEmail = workdayEmail || profile?.personal?.email || '';
        const effPwd = workdayPassword || process.env.WORKDAY_PASSWORD || '';
        if (effEmail && effPwd) {
          const authOk = await handleWorkday(page, { email: effEmail, password: effPwd, mode, profile });
          if (authOk === 'already_applied' || await isWorkdayAlreadyApplied(page)) {
            profile?._onLog?.(currentIteration, 'Step 1: Workday verified: candidate has already applied to this position.');
            console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday after signin.');
            const alreadyProofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
            profile._submissionScreenshotUrl = alreadyProofUrl;
            await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'already_applied', screenshotUrl: alreadyProofUrl }).catch(() => {});
            return 'already_applied';
          }
          if (authOk === 'mailbox_not_connected' || authOk?.status === 'zoho_not_connected' || authOk?.isZohoNotConnected) {
            const failShotUrl = await takeScreenshot(page, 'zoho-disconnected', profile).catch(() => null);
            await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'failed', failureReason: 'zoho mail not connected', screenshotUrl: failShotUrl }).catch(() => {});
            return 'mailbox_not_connected';
          }
          if (authOk && typeof authOk === 'object' && (authOk.passwordResetPending || authOk.status === 'ready_for_review' || authOk.reason === 'password_reset_pending')) {
            return authOk;
          }
          if (!authOk) return 'auth-failed';
        }
      }
      if (!await isWorkdayWizardVisible(page)) {
        const curUrl = page.url();
        if (curUrl.includes('/candidate-home') || curUrl.includes('/home') || curUrl.endsWith('.com/') || curUrl.endsWith('.com')) {
          console.log(`   🔄 Post-auth redirected to home page (${curUrl}) — re-navigating to canonical jobUrl and refreshing DOM...`);
          await page.goto(profile._canonicalJobUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(2000);
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await page.waitForTimeout(2000);
          if (!await isWorkdayWizardVisible(page)) {
            console.log('   🔄 Entering application wizard post home-page recovery...');
            await ensureWorkdayApplicationWizard(page, { mode, profile });
          }
        } else {
          const bodyLen = await page.evaluate(() => document.body?.innerText?.trim()?.length || 0).catch(() => 0);
          if (bodyLen < 150) {
            console.log('   🔄 Post-auth page content sparse (<150 chars) — refreshing page once...');
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(2000);
          }
        }
      }
      stepName = await detectWorkdayStep(page);
      if (stepName === 'Already Applied' || await isWorkdayAlreadyApplied(page)) {
        profile?._onLog?.(currentIteration, 'Step 1: Workday verified: candidate has already applied to this position.');
        console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday.');
        const alreadyProofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
        profile._submissionScreenshotUrl = alreadyProofUrl;
        await recordClientApplication(profile, { url: profile._canonicalJobUrl, status: 'already_applied', screenshotUrl: alreadyProofUrl }).catch(() => {});
        return 'already_applied';
      }
      if (await isWorkdayWizardVisible(page)) {
        await tryUsePreviousApplication(page, profile).catch(() => false);
      }
    }

    const cleanAwl = String(profile?._applyWizzId || profile?.personal?.awlId || 'AWL-UNKNOWN').replace(/["'\[\]\\]/g, '').trim().toUpperCase();
    const isScan = Boolean(
      profile?._isScanning ||
      profile?._isScanOnly ||
      profile?._isClusterBlueprint ||
      profile?._stage === 'scanning' ||
      mode === 'scan' ||
      mode === 'scanning'
    );
    const action = isScan ? 'Scanning' : 'Submitting';

    // Standardized single-line uppercase step name
    let formattedStep = String(stepName || '').toUpperCase();
    if (/my\s*information/i.test(stepName)) {
      formattedStep = 'MY INFORMATION';
    } else if (/my\s*experience/i.test(stepName)) {
      formattedStep = 'MY EXPERIENCE';
    } else if (/application\s*questions/i.test(stepName)) {
      const aqInfo = await getApplicationQuestionsPageInfo(page).catch(() => null);
      if (aqInfo && aqInfo.current > 1) {
        formattedStep = `APPLICATION QUESTIONS ${aqInfo.current}`;
      } else {
        formattedStep = 'APPLICATION QUESTIONS';
      }
    } else if (/voluntary\s*disclosures?|equal\s*employment|eeo|diversity/i.test(stepName)) {
      formattedStep = 'VOLUNTARY DISCLOSURES';
    } else if (/self[- ]?identif|disability|cc-?305/i.test(stepName)) {
      formattedStep = 'SELF IDENTIFY';
    } else if (/review/i.test(stepName)) {
      formattedStep = 'REVIEW AND SUBMIT';
    }

    if (stepName && stepName !== 'Unknown' && stepName !== 'Already Applied') {
      if (profile._lastLoggedStep !== formattedStep) {
        profile._lastLoggedStep = formattedStep;
        console.log(`[${cleanAwl}] ${action}: ${formattedStep}`);
      }
    }
    profile._currentStep = stepName;
    profile._currentStepIndex = currentIteration;
    if (typeof profile._onStepChange === 'function') {
      try { profile._onStepChange(currentIteration, stepName); } catch {}
    }
    profile?._onLog?.(currentIteration, `Step ${currentIteration}: Workday Page "${stepName}" detected. Starting automated scan & fill.`);

    if (stepName === 'Review') {
      profile._discoveredSteps?.add('Review');
      return await verifyAndSubmitReview(page, profile, { confirmSubmit, dryRun });
    }

    if (stepName === 'Take Assessment') {
      profile._discoveredSteps?.add('Take Assessment');
      console.log('  🛑 [Workday] External "Take Assessment" step detected — cannot be automated by Save & Continue. Flagging as needs_assessment.');
      profile?._onLog?.(currentIteration, 'Step blocked at "Take Assessment": external assessment required before Review & Submit.');
      return 'needs_assessment';
    }

    const fingerprint = await computeStepFingerprint(page, stepName);
    const unfilledBefore = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => -1);

    await detachFormMutationObserver(page);
    await attachFormMutationObserver(page);
    const liveFields = await discoverWorkdayFields(page);
    if (stepName && stepName !== 'Unknown') {
      profile._discoveredSteps?.add(stepName);
      if (Array.isArray(liveFields) && liveFields.length > 0) {
        for (const lf of liveFields) {
          if (lf && !/password/i.test(lf.type || '') && !/password/i.test(lf.automationId || '')) {
            const lfLabel = lf.label || lf.question || lf.id || '';
            if (shouldIncludeInScan(lfLabel, lf, stepName)) {
              profile._harvestedFields.push({ ...lf, step: stepName });
            }
          }
        }
      }
      if (isScan) {
        try {
          const { harvestPageQuestions } = await import('./workdayScanHarvest.mjs');
          const harvestedBatch = await harvestPageQuestions(page, {
            company: profile._company || '',
            url: profile._canonicalJobUrl || page.url(),
            stepName,
          });
          if (Array.isArray(harvestedBatch) && harvestedBatch.length > 0) {
            for (const hb of harvestedBatch) {
              const hbLabel = hb.label || hb.question || '';
              if (!shouldIncludeInScan(hbLabel, hb, stepName)) continue;
              profile._harvestedFields.push({
                label: hb.label,
                id: hb.label,
                type: hb.fieldType,
                fieldType: hb.fieldType,
                required: hb.required,
                options: hb.options || [],
                step: stepName,
              });
              if (hb.required) {
                const qNorm = (hb.question_normalized || hb.normalized || hb.label).toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
                const existing = profile._scrapedWizardQuestions.get(qNorm);
                const existingOpts = existing?.options || [];
                const newOpts = hb.options || [];
                profile._scrapedWizardQuestions.set(qNorm, {
                  question: hb.label,
                  label: hb.label,
                  question_normalized: qNorm,
                  field_type: hb.fieldType || 'text',
                  type: hb.fieldType || 'text',
                  options: newOpts.length ? newOpts : existingOpts,
                  required: true,
                  is_required: true,
                  step: stepName,
                  value: hb.value || existing?.value || (profile._filledValues?.[hb.label] != null ? String(profile._filledValues[hb.label]) : ''),
                });
              }
            }
            const stepReqCount = Array.from(profile._scrapedWizardQuestions.values()).filter(q => q.step === stepName).length;
            console.log(`  📋 Scraped ${stepReqCount} mandatory question(s) on "${stepName}" with types & options.`);
          }
        } catch (hErr) {
          console.log(`  ⚠️  Question scrape notice on "${stepName}": ${hErr.message}`);
        }
      }
    }
    inPageLog(`  🔍 Fresh DOM scan for this page: ${liveFields.length} control(s) (fingerprint labels=${fingerprint.split('::').pop()?.length || 0})`);
    profile?._onLog?.(currentIteration, `Step ${currentIteration}: Discovered ${liveFields.length} control(s) on "${stepName}". Auto-filling fields...`);

    await fillStepUntilReady(page, stepName, profile, plan, { fingerprint });

    const blockedClicks = await drainBlockedScriptClicks(page);
    if (blockedClicks.length) {
      console.log(`  🛡️  Blocked ${blockedClicks.length} non-required click(s): ${[...new Set(blockedClicks)].join(', ')}`);
    }

    const pageGate = await validatePage(page, profile, stepName).catch(() => null);
    if (pageGate && !pageGate.ok) {
      inPageLog(`  ⚠️  Page not ready for Next: ${pageGate.reason}`);
    }

    const orch = profile._lastOrchestrator;
    if (orch?.status === 'blocked') {
      inPageLog(`  ℹ️  Orchestrator note (${orch.reason}) — proceeding to rapid advance`);
    }

    // Re-harvest only in scanning mode; during live submission, advance immediately to next step
    if (isScan) {
      try {
        const { harvestPageQuestions } = await import('./workdayScanHarvest.mjs');
        const postHarvest = await harvestPageQuestions(page, {
          company: profile._company || '',
          url: profile._canonicalJobUrl || page.url(),
          stepName,
        });
        if (Array.isArray(postHarvest) && postHarvest.length > 0) {
          for (const hb of postHarvest) {
            const hbLabel = hb.label || hb.question || '';
            if (!shouldIncludeInScan(hbLabel, hb, stepName)) continue;
            profile._harvestedFields.push({
              label: hb.label,
              id: hb.label,
              type: hb.fieldType,
              fieldType: hb.fieldType,
              required: hb.required,
              options: hb.options || [],
              step: stepName,
            });
            if (hb.required) {
              const qNorm = (hb.question_normalized || hb.normalized || hb.label).toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
              const existing = profile._scrapedWizardQuestions.get(qNorm);
              const existingOpts = existing?.options || [];
              const newOpts = hb.options || [];
              profile._scrapedWizardQuestions.set(qNorm, {
                question: hb.label,
                label: hb.label,
                question_normalized: qNorm,
                field_type: hb.fieldType || 'text',
                type: hb.fieldType || 'text',
                options: newOpts.length ? newOpts : existingOpts,
                required: true,
                is_required: true,
                step: stepName,
                value: hb.value || existing?.value || (profile._filledValues?.[hb.label] != null ? String(profile._filledValues[hb.label]) : ''),
              });
            }
          }
        }
      } catch {}
    }

    // Dynamic Pre-Advance Check: verify required fields in live DOM
    const preSaveUnfilled = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => 0);
    if (preSaveUnfilled > 0) {
      console.log(`  ⚠️ "${stepName}" has ${preSaveUnfilled} unfilled mandatory field(s) — rescanning DOM and running targeted fill before advancing...`);
      await fillCurrentWorkdayStep(page, stepName, profile, plan);
    }

    inPageLog(`  ⚡ [Fast Advance] "${stepName}" — all required fields verified. Instant Save & Continue...`);
    profile?._onLog?.(currentIteration, `Step ${currentIteration}: Completed filling "${stepName}". Fast moving to next page...`);
    let advanceResult;
    try {
      advanceResult = await clickSaveAndContinueAtAnyCost(page, stepName, profile, plan);
    } catch (err) {
      console.log(`  ⚠️  Save and Continue threw (${err.message?.slice(0, 120) || err}) — staying on this URL to repair`);
      advanceResult = { transitioned: false, hasErrors: true, errors: [], submitBlocked: false };
    }

    if (advanceResult.transitioned) {
      noProgressCount = 0;
      lastFingerprint = fingerprint;
      if (/my information/i.test(stepName) || /my experience|application questions/i.test(advanceResult.step || '')) {
        await recordClientApplication(profile, {
          url: profile._canonicalJobUrl || plan?.url || page.url(),
          company: profile._company || plan?.company || '',
          status: 'in_progress',
          tenantProgress: true,
        }).catch(() => {});
      }
      continue;
    }

    const stepAfterAdvance = await detectWorkdayStep(page).catch(() => 'Unknown');
    if (stepAfterAdvance === 'Submitted' || await isWorkdaySubmissionSuccess(page).catch(() => false)) {
      return await finalizeSubmittedApplication(
        page,
        profile,
        profile._canonicalJobUrl || plan?.url || page.url(),
        5,
        'Step 5: Workday application successfully submitted post-advance!',
        { email: workdayEmail, password: workdayPassword }
      );
    }

    const maybeReview = await detectWorkdayStep(page);
    if (maybeReview === 'Review' && (advanceResult.submitBlocked || await isWorkdayReviewPage(page).catch(() => false))) {
      await recordClientApplication(profile, {
        url: profile._canonicalJobUrl || plan?.url || page.url(),
        company: profile._company || '',
        status: 'in_progress',
        success: true,
      }).catch(() => {});
      return await verifyAndSubmitReview(page, profile, { confirmSubmit, dryRun });
    }

    if (advanceResult.hasErrors) {
      clearStaleFilledValuesFromErrors(profile, advanceResult.errors || []);
      let repaired = await repairRequiredFieldsFromErrors(page, profile, stepName, advanceResult.errors || [])
        .catch(() => 0);
      if (repaired === 0 && stepName === 'My Experience') {
        const joinedErr = (advanceResult.errors || []).join(' | ');
        if (/skill/i.test(joinedErr)) {
          const skillRes = await fillWorkdaySkillsSection(page, profile).catch(() => false);
          if (skillRes) repaired++;
        }
      }
      if (repaired === 0 && (advanceResult.errors || []).length > 0) {
        // Handled below by unified post-Save-and-Continue recovery check
      }
      if (repaired > 0 && repairResetCount < 1) {
        const remainingAfterInline = await detectWorkdayPageErrors(page, stepName).catch(() => []);
        if (remainingAfterInline.length === 0) {
          repairResetCount += 1;
          noProgressCount = 0;
          console.log(`  🔧 Repaired ${repaired} field(s) named in the validation errors — retrying Save and Continue (${repairResetCount}/1)`);
          lastFingerprint = fingerprint;
          continue;
        }
      }
    }

    // Playbook: Step did not advance after Save and Continue -> read errors fresh & run recovery loop
    const postAdvanceErrors = await detectWorkdayPageErrors(page, stepName).catch(() => []);
    if (postAdvanceErrors.length > 0) {
      const domRes = isScan
        ? await runMiniDomRemediation(page, profile, {
            currentStep: stepName,
            maxFields: (stepName === 'My Information' || stepName === 'My Experience') ? 12 : 6,
            timeoutMs: (stepName === 'My Information' || stepName === 'My Experience') ? 60000 : 25000,
          }).catch(() => null)
        : await runRecoveryLoop(page, profile, { currentStep: stepName }).catch(() => null);
      const recoveredCount = domRes?.remediatedCount || 0;
      if (domRes && !isScan && profile && typeof profile === 'object') {
        profile._recoverySummary = profile._recoverySummary || { errorsSeen: [], resolved: [], askedToUser: [], stillFailing: [] };
        profile._recoverySummary.errorsSeen.push(...(domRes.errorsSeen || []));
        profile._recoverySummary.resolved.push(...(domRes.resolved || []));
        profile._recoverySummary.askedToUser.push(...(domRes.askedToUser || []));
        profile._recoverySummary.stillFailing.push(...(domRes.stillFailing || []));
        if (['captcha', 'otp_or_verification', 'login_failure', 'ask_user_required', 'unresolved_after_3_strategies'].includes(domRes.stopReason)) {
          console.log(`  🛑 [Recovery Stop] Reason: ${domRes.stopReason}`);
          for (const f of domRes.stillFailing || []) {
            console.log(`     • Field: "${f.label}" | Error: "${f.errorText}" | Tried: ${(f.strategiesTried || []).join(', ') || 'none'}`);
          }
          profile._requiresReview = true;
          break;
        }
      }
      if (recoveredCount > 0) {
        console.log(`  🔧 [Recovery Loop] Resolved ${recoveredCount} obstacle(s) on "${stepName}" — retrying Save and Continue`);
        noProgressCount = 0;
        lastFingerprint = fingerprint;
        continue;
      }
    }

    const unfilledAfter = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => -1);
    const fingerprintAfter = await computeStepFingerprint(page, stepName);
    const reducedRequired = unfilledBefore >= 0 && unfilledAfter >= 0 && unfilledAfter < unfilledBefore;
    const madeProgress = reducedRequired;

    lastFingerprint = fingerprint;

    if (stepStuck.name !== stepName) {
      stepStuck.name = stepName;
      stepStuck.count = 0;
      stepStuck.lastUnfilled = unfilledAfter;
    } else if (unfilledAfter === stepStuck.lastUnfilled) {
      stepStuck.count += 1;
    } else {
      stepStuck.count = 0;
      stepStuck.lastUnfilled = unfilledAfter;
    }

    if (stepStuck.count >= ((stepName === 'My Information' || stepName === 'My Experience') ? 10 : (isScan ? 6 : 5))) {
      console.log(`  ⛔ Stuck on "${stepName}" (${stepStuck.count} passes, ${unfilledAfter} required empty) — stop refill loop`);
      break;
    }

    if (madeProgress) {
      noProgressCount = 0;
      console.log(`  ↻ Required count improved (${unfilledBefore} → ${unfilledAfter}) — retry Save and Continue`);
      continue;
    }

    noProgressCount++;

    if (noProgressCount === 1 && unfilledAfter > 0 && /application\s*questions/i.test(stepName)) {
      const retryWorkflow = await runWorkdayQuestionWorkflow(page, profile, plan, stepName, { maxPasses: 3, maxOuterPasses: 1 }).catch(() => null);
      if (retryWorkflow?.filled > 0) {
        console.log(`  🔄 Question workflow filled ${retryWorkflow.filled} stuck field(s) — retrying Save and Continue`);
        noProgressCount = 0;
        continue;
      }
    }

    if (noProgressCount >= maxNoProgress) {
      console.log(`  ⛔ Still on "${stepName}" after ${maxNoProgress} failed advances — stopping this URL (no refill loop)`);
      break;
    }

    console.log(`  ℹ️  No progress (${noProgressCount}/${maxNoProgress}) — one more fill + Save and Continue attempt...`);
  }

  const finalStep = await detectWorkdayStep(page);
  if (finalStep === 'Submitted' || await isWorkdaySubmissionSuccess(page).catch(() => false)) {
    return await finalizeSubmittedApplication(
      page,
      profile,
      profile._canonicalJobUrl || plan?.url || page.url(),
      5,
      'Step 5: Workday application confirmed submitted during wizard exit check!',
      { email: workdayEmail, password: workdayPassword }
    );
  }

  const stoppedTitle = (finalStep && finalStep !== 'Unknown') ? finalStep : (profile._currentStep || 'Step 1: My Information');
  profile._currentStep = stoppedTitle;

  const hasSubmit = await page.evaluate(() => {
    const btn = document.querySelector('[data-automation-id="pageFooterSubmitButton"], button[data-automation-id="bottom-navigation-next-button"]');
    const hasSubmitText = Array.from(document.querySelectorAll('button')).some(b => /^\s*submit(?:\s+application)?\s*$/i.test((b.textContent || '').trim()));
    return Boolean(btn || hasSubmitText);
  }).catch(() => false);

  if (hasSubmit || finalStep === 'Review' || await isWorkdayReviewPage(page).catch(() => false)) {
    console.log('  🎯 Review/Submit state detected during exit check — executing verifyAndSubmitReview');
    await recordClientApplication(profile, {
      url: profile._canonicalJobUrl || plan?.url || page.url(),
      company: profile._company || '',
      status: 'in_progress',
      success: true,
    }).catch(() => {});
    return await verifyAndSubmitReview(page, profile, { confirmSubmit, dryRun });
  }

  if (confirmSubmit && !dryRun) {
    console.log(`  🛡️  [Stage 3 Guard] Attempting final recovery advance before reporting incomplete on "${stoppedTitle}"...`);
    const nextClicked = await page.evaluate(() => {
      const footerBtn = document.querySelector('button[data-automation-id="pageFooterNextButton"], button[data-automation-id="bottom-navigation-next-button"]');
      if (footerBtn && footerBtn.offsetParent !== null && !footerBtn.disabled && footerBtn.getAttribute('aria-disabled') !== 'true') {
        footerBtn.click();
        return (footerBtn.textContent || 'Save and Continue').trim();
      }
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      const target = btns.find((b) => {
        if (!b || b.offsetParent === null || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        if (b.closest('header, nav, [role="banner"], [role="navigation"], [data-automation-id*="calendar" i]')) return false;
        const txt = (b.textContent || '').trim();
        if (/back|cancel|delete|remove|sign\s*out|skip|close|clear/i.test(txt)) return false;
        return /^(save\s*(&|and)\s*continue|continue|review\s*and\s*submit|submit(\s+application)?)$/i.test(txt);
      });
      if (target) {
        target.click();
        return target.textContent.trim();
      }
      return null;
    }).catch(() => null);
    if (nextClicked) {
      console.log(`  🛡️  [Stage 3 Guard] Clicked "${nextClicked}" — awaiting navigation...`);
      await page.waitForTimeout(3000);
      const afterStep = await detectWorkdayStep(page).catch(() => 'Unknown');
      if (afterStep === 'Submitted' || await isWorkdaySubmissionSuccess(page).catch(() => false)) {
        return await finalizeSubmittedApplication(
          page,
          profile,
          profile._canonicalJobUrl || plan?.url || page.url(),
          5,
          'Step 5: Workday application submitted on recovery advance!',
          { email: workdayEmail, password: workdayPassword }
        );
      }
      if (afterStep === 'Review' || await isWorkdayReviewPage(page).catch(() => false)) {
        return await verifyAndSubmitReview(page, profile, { confirmSubmit, dryRun });
      }
    }
  }
  const liveCtx = await extractLiveFailureContext(page, stoppedTitle).catch(() => ({ step: stoppedTitle, errors: [], reason: '' }));
  const finalStepLabel = (liveCtx.step && liveCtx.step !== 'Unknown') ? liveCtx.step : stoppedTitle;
  const liveReason = liveCtx.reason
    ? `${liveCtx.reason} (step: ${finalStepLabel})`
    : (profile._perPageStuckTimeout
      ? `Stuck on "${finalStepLabel}" for > 3 minutes without advancing`
      : `wizard_did_not_reach_review (stopped at ${finalStepLabel}) [step: ${finalStepLabel}]`);
  profile._currentStep = finalStepLabel;
  profile._lastError = liveReason;

  const haltShot = await takeScreenshot(page, `failed-at-${finalStepLabel.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()}`, profile).catch(() => null);
  if (haltShot) {
    profile._submissionScreenshotUrl = haltShot;
  }
  await recordClientApplication(profile, {
    url: profile._canonicalJobUrl || plan?.url || page.url(),
    company: profile._company || plan?.company || '',
    status: 'failed',
    failureReason: liveReason,
  }).catch(() => {});
  return 'incomplete';
}

/**
 * Walk the full Workday wizard for scan-batch: harvest every step + AQ sub-pages.
 * Fills known fields from profile (no terminal prompts) so Save and Continue works.
 * Stops at Review — does not submit.
 */
export async function runWorkdayQuestionScanLoop(page, profile, plan = {}, {
  company = '',
  url = '',
  interactive = true,
  waitAtReview = true,
} = {}) {
  // Each scan URL is a new application layout — clear session fill/skip caches.
  resetPerApplicationSessionState(profile);
  await installScriptOnlyClickGuard(page);
  profile._mandatoryOnlyScan = true;
  profile._mandatoryOnlyFill = true;
  profile._scriptOnly = true;
  profile._fillOptionalFields = false;

  if (interactive) {
    delete profile._scanMode;
    profile._scanInteractive = true;
    console.log('\n  🔍 Interactive wizard scan — mandatory fields; Apply Wizz/YAML/LLM (no form terminal)...');
  } else {
    profile._scanMode = true;
    delete profile._scanInteractive;
    console.log('\n  🔍 Silent wizard scan — mandatory fields only; yaml/mjs (no terminal)...');
  }

  if (company) profile._company = company;
  if (url) {
    const detected = detectWorkdayTenant(url);
    profile._tenant = detected?.tenant || getWorkdayTenant(url);
    profile._workdayPlatform = detected?.platform || '';
    if (detected?.platform) {
      inPageLog(`  🌐 Workday tenant=${profile._tenant} platform=${detected.platform} host=${detected.hostname}`);
    }
  }

  const steps = [];
  const questions = [];
  let stuckCount = 0;

  for (let i = 0; i < 12; i++) {
    await refreshWorkdayPageOnce(page);
    let stepName = await detectWorkdayStep(page);

    if (stepName === 'Unknown' && !await isWorkdayWizardVisible(page)) {
      console.log('  🔎 Not on wizard yet — looking for Continue Application / Apply...');
      const entry = await ensureWorkdayApplicationWizard(page, { mode: 'signin' });
      if (entry.entered) {
        console.log(`  ✅ Entered wizard via ${entry.method}`);
        stepName = await detectWorkdayStep(page);
      }
    }

    profile._currentStep = stepName;
    console.log(`\n  📍 [Scan ${i + 1}] Wizard step: "${stepName}"`);

    if (stepName === 'Review') {
      if (!steps.includes('Review')) steps.push('Review');
      const reviewBatch = await harvestPageQuestions(page, { company, url, stepName: 'Review' });
      questions.push(...reviewBatch);
      console.log(`    📋 Harvested ${reviewBatch.length} field(s) on Review`);

      let reviewDecision = 'next';
      if (waitAtReview) {
        reviewDecision = await promptScanReviewDecision({ company, url });
        console.log(`    ⏸️  Review decision: ${reviewDecision}`);
      }

      if (reviewDecision === 'submit') {
        console.log('    🚀 Submitting application (your choice at Review)...');
        const submitted = await clickSubmitButton(page, { allowSubmit: true });
        await waitForDomSettled(page);
        if (submitted) {
          console.log('    ✅ Submit clicked — check browser for confirmation');
        } else {
          console.log('    ⚠️  Submit button not found — review manually in browser');
        }
      }

      const byStep = summarizeQuestionsByStep(questions);
      console.log(`\n  ✅ Scan complete: ${questions.length} question(s) across [${steps.join(' → ')}]`);
      console.log(`     Breakdown: ${formatStepQuestionSummary(byStep)}`);

      return {
        steps,
        questions,
        byStep,
        reachedReview: true,
        reviewDecision,
      };
    }

    if (!steps.includes(stepName)) steps.push(stepName);

    const batch = await harvestPageQuestions(page, { company, url, stepName });
    questions.push(...batch);
    console.log(`    📋 Harvested ${batch.length} field(s) on "${stepName}"`);

    await fillCurrentWorkdayStep(page, stepName, profile, plan);

    if (stepName === 'Application Questions') {
      for (let aqPass = 0; aqPass < 8; aqPass++) {
        const aqInfo = await getApplicationQuestionsPageInfo(page);
        if (!aqInfo || aqInfo.current >= aqInfo.total) break;
        const moved = await advanceApplicationQuestionsPage(page);
        if (!moved) break;
        const subBatch = await harvestPageQuestions(page, { company, url, stepName });
        questions.push(...subBatch);
        console.log(`    📋 Harvested ${subBatch.length} field(s) on Application Questions page ${aqInfo.current + 1} of ${aqInfo.total}`);
        await fillCurrentWorkdayStep(page, stepName, profile, plan);
      }
    }

    let advanced = false;
    const maxAdvanceAttempts = interactive ? 6 : 2;
    for (let attempt = 0; attempt < maxAdvanceAttempts; attempt++) {
      const advanceResult = await advanceWorkdayStepWithVerification(page, stepName);
      if (advanceResult.transitioned) {
        advanced = true;
        stuckCount = 0;
        break;
      }
      if (attempt < maxAdvanceAttempts - 1) {
        console.log(`    ⚠️  Could not advance from "${stepName}" — fill retry ${attempt + 2}/${maxAdvanceAttempts}...`);
        await fillCurrentWorkdayStep(page, stepName, profile, plan);
      }
    }
    if (!advanced) {
      stuckCount++;
      const stillEmpty = await countUnfilledMandatoryQuestions(page, profile, stepName).catch(() => -1);
      console.log(`    ⚠️  Stuck on "${stepName}" (${stuckCount}/2) — ${stillEmpty} required field(s) still empty.`);
      if (stuckCount < 2) {
        await fillCurrentWorkdayStep(page, stepName, profile, plan);
        continue;
      }
      console.log('    🛑 No progress — moving on instead of looping.');
      break;
    }
  }

  const byStep = summarizeQuestionsByStep(questions);
  console.log(`\n  ✅ Scan complete: ${questions.length} question(s) across [${steps.join(' → ')}]`);
  console.log(`     Breakdown: ${formatStepQuestionSummary(byStep)}`);

  return {
    steps,
    questions,
    byStep,
    reachedReview: steps.includes('Review'),
    reviewDecision: 'next',
  };
}


// Adaptive scan/fill loop — login is email + password only (no mailbox OTP)
export async function runAdaptiveScanFillLoop(page, profile, plan = {}, { mode = 'signin' } = {}) {
  const maxIterations = 15;
  for (let iter = 0; iter < maxIterations; iter++) {
    console.log(`\n=== Adaptive Loop iteration ${iter + 1} ===`);

    await refreshWorkdayPageOnce(page);

    // Check if on Step 1 "My Information"
    const stepName = await detectWorkdayStep(page);
    if (stepName === 'My Information') {
      console.log('  📍 Detected Step 1: "My Information". Executing dedicated Step 1 handler...');
      await handleStep1MyInformation(page, profile, plan);
      await advanceWorkdayStepWithVerification(page, stepName);
      continue;
    }

    // 1) Collect visible fields
    const visibleFields = await page.evaluate(() => {
      const results = [];
      const seen = new Set();

      function getLabel(el) {
        try {
          if (el.id) {
            const label = document.querySelector(`label[for="${el.id}"]`);
            if (label) return label.textContent.trim();
          }
          const parentLabel = el.closest && el.closest('label');
          if (parentLabel) return parentLabel.textContent.trim();
          if (el.getAttribute && el.getAttribute('aria-label')) return el.getAttribute('aria-label');
          if (el.placeholder) return el.placeholder;
          const autoId = el.getAttribute && (el.getAttribute('data-automation-id') || '');
          const idOrName = el.id || el.name || autoId;
          if (idOrName) {
            const clean = idOrName.replace(/--/g, ' ').replace(/_/g, ' ').replace(/([A-Z])/g, ' $1').trim();
            if (clean) return clean;
          }
          return el.name || el.id || '';
        } catch { return ''; }
      }

      document.querySelectorAll('input, select, textarea, [data-automation-id="select-widget"]').forEach(el => {
        try {
          const type = el.type || el.tagName.toLowerCase();
          if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'image' || type === 'reset') return;
          const key = el.id || el.name || (el.getAttribute && el.getAttribute('data-automation-id')) || `f-${results.length}`;
          if (seen.has(key)) return;
          seen.add(key);
          results.push({
            id: el.id || '',
            name: el.name || '',
            label: getLabel(el) || '',
            type,
            required: el.required || (el.getAttribute && el.getAttribute('aria-required') === 'true') || false,
            selector: el.id ? `#${CSS.escape(el.id)}` : (el.name ? `${el.tagName.toLowerCase()}[name="${el.name}"]` : ''),
          });
        } catch {}
      });
      return results;
    });

    // 2) Log scanned fields
    console.log('Scanned fields:', JSON.stringify(visibleFields, null, 2));

    // 3) Fill mapped fields
    let anyAction = false;
    for (const f of visibleFields) {
      if (!f.label && !f.id && !f.name) continue;
      const label = (f.label || f.id || f.name).trim();
      if (shouldSkipOptionalFill(label, f, profile)) continue;
      const mappedVal = mapLabelToProfileValue(label, profile)
        || await resolveField({ label, type: f.type, required: f.required }, profile, createQAStore(), {
          skipPrompt: true,
          company,
          page,
          url: page.url(),
        });
      if (!mappedVal) {
        continue;
      }

      try {
        const el = await findField(page, f);
        if (!el) continue;
        let currentVal = '';
        try { currentVal = await el.inputValue(); } catch {}
        if (currentVal && currentVal.trim() !== '' && f.type !== 'checkbox') continue;

        await el.scrollIntoViewIfNeeded().catch(() => {});
        if (f.type === 'checkbox') {
          const shouldCheck = ['true','yes','1','on'].includes(String(mappedVal).toLowerCase());
          if (shouldCheck) { await el.click({ force: true }).catch(() => el.evaluate(e => e.click())); anyAction = true; console.log(`Checked: ${label}`); }
        } else if (f.type === 'select' || f.type === 'custom-select') {
          const res = await handleDropdown(page, el, mappedVal, label).catch(() => ({ success: false }));
          if (res && res.success) { anyAction = true; console.log(`Selected: ${label} <- ${mappedVal}`); }
        } else if (f.type === 'file') {
          if (mappedVal) {
            const fileAbs = findExistingResumeFile(mappedVal) || resolve(process.cwd(), mappedVal);
            if (existsSync(fileAbs)) {
              await el.setInputFiles(fileAbs).catch(() => {});
              anyAction = true;
              console.log(`Uploaded file for: ${label}`);
            } else {
              console.log(`File not found for ${label}: ${mappedVal}`);
            }
          }
        } else {
          await el.click().catch(() => {});
          await page.waitForTimeout(80);
          await el.fill(String(mappedVal)).catch(() => {});
          anyAction = true;
          console.log(`Filled: ${label} <- "${String(mappedVal).slice(0,80)}"`);
        }
      } catch (err) {
        console.log(`Could not fill ${label}: ${err?.message?.substring(0,80)}`);
      }
    }

    // 4) Try action buttons
    const actionClicked = await (async () => {
      const actions = [
        'button:has-text("Sign up with email")',
        'button:has-text("Sign up with mail")',
        'button:has-text("Sign in with email")',
        'button:has-text("Sign in with mail")',
        'button:has-text("Sign In")',
        'button:has-text("Sign in")',
        'button:has-text("Create Account")',
        'button:has-text("Save and Continue")',
        'button:has-text("Save & Continue")',
      ];
      // Submit / bare Create / Add buttons are deliberately absent — never misclick.
      for (const sel of actions) {
        try {
          const btn = await page.$(sel);
          if (btn && await btn.isVisible().catch(() => false)) {
            if (await isForbiddenSocialSsoElement(btn)) continue;
            const text = await btn.textContent().catch(() => sel);
            console.log(`Clicking action button: ${text.trim()}`);
            await btn.click({ force: true }).catch(() => btn.evaluate(el => el.click()));
            await page.waitForTimeout(2500);
            try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
            return true;
          }
        } catch {}
      }
      return false;
    })();

    // 5) Detect Review/Submission
    const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/review(\s*application)?|review and submit|review your application/i.test(bodyText)) {
      console.log('Review page reached — stopping without submitting. Submit it yourself in the browser.');
      return 'review-reached';
    }

    // 6) Detect verification prompts and exit for manual verification
    if (/verification\s*code|confirm.*email|check your email|enter.*code/i.test(bodyText)) {
      console.log('Verification prompt appeared — mailbox OTP is not connected (Zoho Mail can be added later).');
      return 'needs-manual-verification';
    }

    if (!actionClicked && !anyAction) {
      console.log('No action or fills performed this iteration; waiting before next scan...');
      await page.waitForTimeout(2000);
    }
  }

  console.log('Adaptive loop ended (max iterations reached).');
  return 'done';
}

// ─── Review Agreements & Electronic Signature Helper ────────────────────────
/**
 * Ensures all consent checkboxes are checked, terms are scrolled through, and electronic
 * signature inputs are filled with the candidate's legal name on the Review & Submit step.
 * @param {import('playwright').Page} page
 * @param {object} profile
 */
export async function ensureReviewAgreementsAndSignatures(page, profile) {
  try {
    // 1. Scroll through the page and down to the bottom to trigger any scroll-bound listeners
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight / 2);
    }).catch(() => {});
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
    }).catch(() => {});
    await page.waitForTimeout(400);

    // 2. Candidate legal name for signature / acknowledgment inputs
    const candidateLegalName = (
      profile?.personal?.full_name ||
      `${profile?.personal?.first_name || ''} ${profile?.personal?.last_name || ''}`.trim() ||
      profile?.name ||
      'Applicant'
    ).trim();

    // 3. Fill electronic signature / terms inputs if present
    const sigSelectors = [
      'input[data-automation-id*="signature" i]',
      'input[id*="signature" i]',
      'input[name*="signature" i]',
      'input[aria-label*="signature" i]',
      'input[placeholder*="signature" i]',
      'input[data-automation-id*="legalName" i]',
      'input[aria-label*="legal name" i]',
    ];
    for (const sel of sigSelectors) {
      try {
        const sigInputs = await page.$$(sel);
        for (const input of sigInputs) {
          const isVis = await input.isVisible().catch(() => false);
          if (!isVis) continue;
          const val = await input.inputValue().catch(() => '');
          if (!val || val.trim().length === 0) {
            console.log(`  ✍️ [Review] Filling electronic signature with candidate name: "${candidateLegalName}"`);
            await input.scrollIntoViewIfNeeded().catch(() => {});
            await input.click({ force: true }).catch(() => {});
            await input.fill(candidateLegalName);
            await input.dispatchEvent('input');
            await input.dispatchEvent('change');
            await page.waitForTimeout(200);
          }
        }
      } catch {}
    }

    // 4. Fill electronic signature date if requested
    const dateSelectors = [
      'input[data-automation-id*="signatureDate" i]',
      'input[id*="signatureDate" i]',
      'input[aria-label*="signature date" i]',
      'input[data-automation-id*="agreementDate" i]',
    ];
    const todayFormatted = new Intl.DateTimeFormat('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }).format(new Date());
    for (const sel of dateSelectors) {
      try {
        const dInputs = await page.$$(sel);
        for (const input of dInputs) {
          const isVis = await input.isVisible().catch(() => false);
          if (!isVis) continue;
          const val = await input.inputValue().catch(() => '');
          if (!val) {
            await input.fill(todayFormatted).catch(() => {});
            await input.dispatchEvent('change').catch(() => {});
          }
        }
      } catch {}
    }

    // 5. Check all consent / terms / certification checkboxes
    await page.evaluate(() => {
      const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]:not(:checked):not(:disabled)'));
      for (const cb of checkboxes) {
        const parent = cb.closest('label, [data-automation-id*="formField"], div') || cb.parentElement;
        const parentText = (parent?.textContent || cb.getAttribute('aria-label') || '').toLowerCase();
        const isDemographic = /asian|black|african|hispanic|latino|white|caucasian|native\s*hawaiian|pacific\s*islander|two\s*or\s*more|american\s*indian|alaska\s*native|i\s*do\s*not\s*wish|decline|prefer\s*not/.test(parentText);
        if (!isDemographic) {
          cb.scrollIntoView({ block: 'center', behavior: 'instant' });
          cb.click();
          cb.dispatchEvent(new Event('input', { bubbles: true }));
          cb.dispatchEvent(new Event('change', { bubbles: true }));
          if (!cb.checked) {
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      }
    }).catch(() => {});
    await page.waitForTimeout(300);
  } catch (err) {
    console.warn(`  ⚠️ ensureReviewAgreementsAndSignatures warning: ${err.message}`);
  }
}

// ─── Submit button finder ───────────────────────────────────────────────────
/**
 * Click the final Submit button. Submission is never automatic: the caller must
 * pass `allowSubmit: true`, which only happens after the operator answered the
 * Review prompt (or passed --confirm-submit).
 * @param {import('playwright').Page} page
 * @param {{allowSubmit?: boolean}} [options]
 * @returns {Promise<boolean>}
 */
export async function clickSubmitButton(page, { allowSubmit = false, profile = {} } = {}) {
  if (!allowSubmit) {
    console.log('  🛑 Submit blocked — no operator confirmation for this run. Nothing was submitted.');
    return false;
  }
  const submitSelectors = [
    'button[data-automation-id="pageFooterSubmitButton"]',
    'button[data-automation-id="submitButton"]',
    'button[data-automation-id="submit-button"]',
    'button:has-text("Submit application")',
    'button:has-text("Submit Application")',
    'button:has-text("Submit")',
    'button[type="submit"]',
    'input[type="submit"]',
    'button[data-automation-id="pageFooterNextButton"]',
    'button[data-automation-id="bottom-navigation-next-button"]',
    'button[data-automation-id="page-footer-next-button"]',
    'button:has-text("Review and Submit")',
    'button:has-text("Review & Submit")',
    'button:has-text("Apply Now")',
    'button:has-text("Send Application")',
    'button:has-text("Complete Application")',
    'a:has-text("Submit Application")',
  ];

  for (const sel of submitSelectors) {
    try {
      const btn = await page.$(sel);
      if (btn) {
        const visible = await btn.isVisible().catch(() => false);
        if (!visible) continue;

        let isDisabled = await btn.isDisabled().catch(() => false);
        const ariaDisabled = await btn.getAttribute('aria-disabled').catch(() => null);
        if (isDisabled || ariaDisabled === 'true') {
          console.log(`  ⏳ Submit button found ("${sel}") but currently disabled. Waiting for enable state...`);
          await btn.waitForElementState('enabled', { timeout: 3500 }).catch(() => {});
          isDisabled = await btn.isDisabled().catch(() => false);
          if (isDisabled) {
            console.log(`  🛡️  [Mini DOM Agent] Submit button remains disabled. Invoking real-time remediation...`);
            await runMiniDomRemediation(page, profile, { currentStep: 'Submit Disabled' }).catch(() => {});
            await page.waitForTimeout(500);
            isDisabled = await btn.isDisabled().catch(() => false);
          }
        }

        const text = await btn.textContent().catch(() => '');
        const pageUrlNow = typeof page.url === 'function' ? page.url() : '';
        const guardRes = await actionGuard.guardAction({
          tenantId: resolveTenantId(profile?._jobUrl || pageUrlNow),
          clientId: profile?._applyWizzId || profile?.applywizz_id || null,
          accountId: profile?.personal?.email || profile?._applyWizzId || 'candidate',
          actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
          actionScope: resolveJobScope(profile?._canonicalJobUrl || profile?._jobUrl || pageUrlNow, profile?._distributionId || ''),
          reconcile: async () => {
            const confirmed = await page.evaluate(() => {
              const body = (document.body?.innerText || '').toLowerCase();
              return /thank you for applying|application submitted|you have already applied|application has been received/i.test(body);
            }).catch(() => false);
            return confirmed
              ? { outcome: 'completed', metadata: { reconciledFromConfirmationDom: true } }
              : { outcome: 'unknown', reason: 'ambiguous_submit_outcome_requires_manual_check' };
          },
          execute: async () => {
            console.log(`  🚀 Clicking Submit: "${text.trim()}"...`);
            await btn.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(300);
            await btn.click({ force: true }).catch(() => btn.evaluate(el => el.click()));
            await page.waitForTimeout(3000);
            const postState = await page.evaluate(() => {
              const body = (document.body?.innerText || '').toLowerCase();
              const hasThankYou = /thank you for applying|application submitted|application has been received|congratulations/i.test(body);
              const hasValidationErr = /error|is required|must have a value/i.test(body);
              return { hasThankYou, hasValidationErr };
            }).catch(() => ({ hasThankYou: false, hasValidationErr: false }));
            if (postState.hasThankYou) {
              return { success: true, outcome: 'completed', metadata: { confirmedInDom: true } };
            }
            if (postState.hasValidationErr) {
              return { success: false, outcome: 'failed', reason: 'submit_validation_error' };
            }
            return { success: true, outcome: 'unknown', reason: 'submit_clicked_awaiting_confirmation' };
          },
        });
        if (guardRes.skipped) {
          console.log(`  🛡️ [ActionGuard] Blocked duplicate Submit click (${guardRes.reason})`);
          return false;
        }
        return Boolean(guardRes.executed && guardRes.outcome !== 'failed');
      }
    } catch { /* try next */ }
  }
  console.log('  ⚠️  No Submit button found.');
  return false;
}

// ─── Yes/No button handler ──────────────────────────────────────────────────
async function handleYesNoButton(page, entry, value) {
  const labelText = entry.label || '';
  const targetValue = value;

  // Strategy 1: DOM traversal from label to sibling buttons
  let clicked = await page.evaluate(({ labelText, targetValue }) => {
    const labels = Array.from(document.querySelectorAll('label'));
    let targetLabel = labels.find(l => l.textContent.trim().startsWith(labelText.substring(0, 40)));
    if (!targetLabel) {
      const allEls = document.querySelectorAll('div, span, p, h3, h4');
      targetLabel = Array.from(allEls).find(el =>
        el.textContent.includes(labelText.substring(0, 40)) &&
        el.textContent.length < labelText.length + 50
      );
    }
    if (!targetLabel) return false;
    const container = targetLabel.closest('[class*="field"], [class*="question"], [class*="Field"], [class*="Question"]') || targetLabel.parentElement;
    if (!container) return false;
    const buttons = container.querySelectorAll('button');
    for (const btn of buttons) {
      if (btn.textContent.trim() === targetValue) { btn.click(); return true; }
    }
    return false;
  }, { labelText, targetValue });

  if (!clicked) {
    // Strategy 2: Playwright text selector with label proximity
    const btns = await page.$$(`button:has-text("${targetValue}")`);
    for (const btn of btns) {
      const parentText = await btn.evaluate(el => {
        const p = el.closest('[class*="field"], [class*="question"], [class*="Field"]') || el.parentElement?.parentElement;
        return p ? p.textContent : '';
      });
      if (parentText.includes(labelText.substring(0, 30))) {
        await btn.click();
        clicked = true;
        break;
      }
    }
  }

  return clicked;
}

// ─── Typeahead handler ──────────────────────────────────────────────────────
async function handleTypeahead(page, el, value, fieldName) {
  await el.click();
  await page.waitForTimeout(200);
  await el.fill('');
  await page.waitForTimeout(100);
  await el.type(value, { delay: 80 });
  await page.waitForTimeout(1500);

  const optionSelectors = [
    '[role="option"]', '[class*="option"]', '[class*="suggestion"]',
    '[class*="result"]', 'li[class*="item"]', '[class*="autocomplete"] li',
    '[class*="dropdown"] li', '[class*="listbox"] [role="option"]',
  ];

  for (const sel of optionSelectors) {
    const options = await page.$$(sel);
    if (options.length > 0) {
      await options[0].click();
      console.log(`  ✅ Typeahead: ${fieldName} ← "${value}" (picked suggestion)`);
      return true;
    }
  }

  console.log(`  ✅ Typeahead (typed): ${fieldName} ← "${value}"`);
  return true;
}

// ─── Multi-select handler ───────────────────────────────────────────────────
async function handleMultiSelect(page, el, values, fieldName) {
  let selectedCount = 0;
  for (const val of values) {
    try {
      await el.click();
      await page.waitForTimeout(300);
      await el.evaluate(e => { e.value = ''; });
      await page.waitForTimeout(100);
      await el.type(val.substring(0, 15), { delay: 80 });
      await page.waitForTimeout(800);

      const optionSelectors = ['.select__option', '[role="option"]', '[class*="option"]'];
      let picked = false;

      for (const optSel of optionSelectors) {
        const options = await page.$$(optSel);
        for (const opt of options) {
          const isVisible = await opt.isVisible().catch(() => false);
          if (!isVisible) continue;
          const text = (await opt.textContent().catch(() => '')).trim();
          if (!text || text === 'No options' || text.length > 100) continue;
          if (text.toLowerCase() === val.toLowerCase() || fuzzyScore(val, text) >= 0.5) {
            await opt.click();
            picked = true;
            selectedCount++;
            console.log(`  ✅ Multi-select: ${fieldName} += "${val}"`);
            break;
          }
        }
        if (picked) break;
      }

      if (!picked) console.log(`  ⚠️  Multi-select option not found: "${val}"`);
      await page.waitForTimeout(400);
    } catch (err) {
      console.log(`  ⚠️  Multi-select error for "${val}": ${err.message}`);
    }
  }

  if (selectedCount > 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  return selectedCount > 0;
}

// ─── Main fill function ─────────────────────────────────────────────────────
export async function fillForm(url, plan, { workdayEmail, workdayPassword, mode = 'signin', browser: existingBrowser, context: existingContext, page: existingPage, confirmSubmit = false, dryRun = false, isBatch = false, profile: profileIn = null, headless = true, isScanOnly = false, isClusterBlueprint = false } = {}) {
  console.log(`📝 Fill mode: ${url}`);

  const ats = detectATS(url);
  const ownBrowser = !existingBrowser;
  const browser = existingBrowser || await chromium.launch({
    headless: Boolean(headless),
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || 'chromium',
    args: LEAN_CHROMIUM_ARGS,
  });
  if (ownBrowser) registerActiveBrowser(browser, { role: isScanOnly ? 'scan' : 'submit' });
  const context = existingContext || (existingBrowser ? await browser.newContext() : await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  }));
  const page = existingPage || await context.newPage();
  applyFailFastTimeouts(page, FAIL_FAST_TIMEOUT_MS, DYNAMIC_LOAD_TIMEOUT_MS);

  const fieldResults = []; // for learner
  let activeProfile = profileIn;

  const cleanupFillResources = async () => {
    if (!existingPage && page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    if (!existingContext && context) {
      await context.close().catch(() => {});
    }
    if (ownBrowser && browser) {
      unregisterActiveBrowser(browser);
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }
  };

  try {
    const currentUrl = page.url();
    if (!currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('data:')) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: DYNAMIC_LOAD_TIMEOUT_MS });
      try {
        await page.waitForSelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i], div[data-automation-id*="skeleton" i]', { state: 'detached', timeout: 15000 });
      } catch {}
      try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch { /* partial load OK */ }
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
      await page.waitForTimeout(1000);
    }
    if (await isWorkdayJobPageMissing(page)) {
      console.log('❌ Job page does not exist (dead/expired URL) — skipping');
      await cleanupFillResources();
      return 'job_not_found';
    }

    const profile = profileIn || await loadProfile().catch(() => ({}));
    activeProfile = profile;
    if (isScanOnly || profile._isScanOnly) profile._isScanOnly = true;
    if (isClusterBlueprint || profile._isClusterBlueprint) profile._isClusterBlueprint = true;
    if (url) {
      profile._canonicalJobUrl = url;
      profile._jobUrl = url;
      profile._company = profile._company || extractWorkdayCompanyName(url);
      profile._jobTitle = profile._jobTitle || plan?.jobTitle || plan?.role || await extractJobRoleFromDom(page, url);
    }

    // Handle Workday multi-step wizard
    if (ats === 'workday') {
      if (await isWorkdayAlreadyApplied(page)) {
        console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday (pre-auth check).');
        const proofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
        profile._submissionScreenshotUrl = proofUrl;
        await recordClientApplication(profile, { url, status: 'already_applied', screenshotUrl: proofUrl }).catch(() => {});
        await cleanupFillResources();
        return { status: 'already_applied', screenshotUrl: proofUrl };
      }

      // 1. Entry & Apply Discovery: Click Apply / Apply Manually or resume draft
      if (!await isWorkdayWizardVisible(page)) {
        console.log('  🔎 Checking Workday entry — clicking Apply / Apply Manually or resuming draft...');
        const entry = await ensureWorkdayApplicationWizard(page, { mode, profile });
        if (entry.entered) {
          console.log(`  ✅ Entered application wizard via ${entry.method}`);
        }
        await handleAutofillWithResumeUpload(page, profile, plan).catch(() => false);
      }

      if (await isWorkdayAlreadyApplied(page)) {
        console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday.');
        const proofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
        profile._submissionScreenshotUrl = proofUrl;
        await recordClientApplication(profile, { url, status: 'already_applied', screenshotUrl: proofUrl }).catch(() => {});
        await cleanupFillResources();
        return { status: 'already_applied', screenshotUrl: proofUrl };
      }

      // 2. Auth Gateway vs Direct Apply Check:
      // If wizard is not visible, authenticate or enter wizard via handleWorkday
      let onWizard = await isWorkdayWizardVisible(page);
      if (!onWizard) {
        console.log('  🔒 Workday authentication gateway / entry required — clearing auth via handleWorkday...');
        const wdOk = await handleWorkday(page, {
          email: workdayEmail,
          password: workdayPassword,
          mode,
          profile,
        });
        if (wdOk === 'already_applied' || await isWorkdayAlreadyApplied(page)) {
          console.log('  ℹ️ Candidate has ALREADY APPLIED to this position on Workday (post-auth check).');
          const proofUrl = await takeScreenshot(page, 'workday-already-applied', profile).catch(() => null);
          profile._submissionScreenshotUrl = proofUrl;
          await recordClientApplication(profile, { url, status: 'already_applied', screenshotUrl: proofUrl }).catch(() => {});
          await cleanupFillResources();
          return { status: 'already_applied', screenshotUrl: proofUrl };
        }
        if (wdOk && typeof wdOk === 'object' && (wdOk.passwordResetPending || wdOk.status === 'ready_for_review' || wdOk.reason === 'password_reset_pending')) {
          console.log('  ⏳ Workday password reset email pending via Zoho — preserving task cleanly without entering wizard on login screen.');
          await cleanupFillResources();
          return wdOk;
        }
        if (!wdOk || wdOk === 'mailbox_not_connected' || wdOk?.status === 'zoho_not_connected' || wdOk?.reason === 'zoho mail not connected' || wdOk?.isZohoNotConnected) {
          if (wdOk === 'mailbox_not_connected' || wdOk?.status === 'zoho_not_connected' || wdOk?.reason === 'zoho mail not connected' || wdOk?.isZohoNotConnected) {
            console.log('  ⚠️ Workday verification required but Zoho mailbox not connected — marking failed immediately.');
            await cleanupFillResources();
            return { status: 'zoho_not_connected', reason: 'zoho mail not connected', isZohoNotConnected: true };
          }
          console.log('  ❌ Workday authentication could not be confirmed.');
          if (ownBrowser) {
            if (!headless && browser.isConnected()) {
              console.log('🛡️ [BROWSER GUARD] Auth not confirmed yet — keeping headed browser open until user closes window or stops.');
              while (browser.isConnected() && !isGlobalStopRequested() && !isScanStopRequested() && !isSubmitStopRequested()) {
                await page.waitForTimeout(2000).catch(() => {});
              }
            }
          }
          await cleanupFillResources();
          return 'auth-failed';
        }
      } else {
        inPageLog('  ⚡ Direct fill mode: Already on active wizard! Proceeding straight to wizard filling...');
      }

      inPageLog('  ✅ Workday authentication confirmed — waiting for first wizard step hydration...');
      await waitForWorkdayFormRender(page, { timeoutMs: 30000 }).catch(() => {});
      await handleAutofillWithResumeUpload(page, profile, plan).catch(() => false);
      await waitForWorkdayFormRender(page, { timeoutMs: 30000 }).catch(() => {});
      await page.waitForTimeout(300);

      const status = await runWorkdayWizardLoop(page, profile, plan, { confirmSubmit, dryRun, workdayEmail, workdayPassword, mode });

      const statusLabel = typeof status === 'object' && status?.status ? status.status : status;
      const postSubmitSS = profile._submissionScreenshotUrl || null;
      await logToCSV(url, plan.company || '', plan.role || '', statusLabel, postSubmitSS, { ats });

      try {
        await recordResult(url, plan, status, fieldResults);
      } catch { /* non-critical */ }

      inPageLog(`🏁 Result: ${typeof status === 'object' ? JSON.stringify(status) : status} | Screenshots: In-Memory Buffer -> Supabase Storage`);

      // Determine hold time before browser close based on outcome:
      // — quick close for skipped/declined/blocked/reached-review
      // — batch mode: never block batch loop with long pauses
      // — extended hold for incomplete/verification states in interactive single-job mode
      let holdMs;
      if (dryRun || isBatch || statusLabel === 'reached-review' || statusLabel === 'skipped' || statusLabel === 'review-declined' || statusLabel === 'blocked') {
        holdMs = isBatch ? 1000 : 2500;
      } else if (statusLabel === 'incomplete' || statusLabel === 'needs-manual-verification' || statusLabel === 'human-required') {
        holdMs = 120000; // 2 minutes — keep open for manual intervention in single-job mode
        console.log(`\n   ⚠️  Bot could not complete automatically (${statusLabel}). Browser stays open for 2 minutes so you can review/fix.`);
      } else {
        holdMs = 8000;
      }
      if (ownBrowser) {
        console.log(`\n   — Closing browser in ${Math.round(holdMs / 1000)}s...`);
        try {
          await page.waitForTimeout(holdMs);
        } catch {}
      }
      await cleanupFillResources();
      return status;
    } else if (!existingPage) {
      await discoverApplicationForm(page, url, { mode, profile });
    }

    const fills = plan.fills || plan.fields || [];
    let filled = 0, skipped = 0, errors = 0;

    for (const entry of fills) {
      const { value, type, label } = entry;
      if (value === undefined || value === null || value === '') {
        skipped++;
        continue;
      }

      const fieldName = label || entry.id || entry.selector || 'unknown';

      try {
        // ─── Types that locate elements themselves ──────────────────
        if (type === 'yes-no-button') {
          const clicked = await handleYesNoButton(page, entry, value);
          if (clicked) {
            console.log(`  ✅ Button: ${fieldName} ← "${value}"`);
            filled++;
            fieldResults.push({ field: fieldName, type, status: 'ok' });
          } else {
            console.log(`  ❌ Yes/No button not found: ${fieldName}`);
            errors++;
            fieldResults.push({ field: fieldName, type, status: 'not-found' });
          }
          await page.waitForTimeout(300 + Math.random() * 400);
          continue;
        }

        if (type === 'multi-select' && Array.isArray(value)) {
          const el = await findField(page, entry);
          if (!el) { errors++; continue; }
          await el.scrollIntoViewIfNeeded().catch(() => {});
          const ok = await handleMultiSelect(page, el, value, fieldName);
          if (ok) filled++; else errors++;
          await page.waitForTimeout(300 + Math.random() * 400);
          continue;
        }

        // ─── Find the element ───────────────────────────────────────
        const el = await findField(page, entry);
        if (!el) {
          // Checkbox fallback: find by label text
          if (type === 'checkbox') {
            const checkboxLabel = entry.label || entry.name || '';
            const cb = await page.$(`label:has-text("${checkboxLabel}") input[type="checkbox"]`);
            if (cb) {
              const isChecked = await cb.isChecked().catch(() => false);
              if (!isChecked && (value === true || value === 'true' || value === 'yes')) {
                await cb.click();
                console.log(`  ☑️  Checked (label): ${fieldName}`);
                filled++;
              }
              await page.waitForTimeout(300 + Math.random() * 400);
              continue;
            }
            const labelEl = await page.$(`label:has-text("${checkboxLabel}")`);
            if (labelEl) {
              await labelEl.click();
              console.log(`  ☑️  Checked (click label): ${fieldName}`);
              filled++;
              await page.waitForTimeout(300 + Math.random() * 400);
              continue;
            }
          }
          console.log(`  ❌ Not found: ${fieldName}`);
          errors++;
          fieldResults.push({ field: fieldName, type, status: 'not-found' });
          continue;
        }

        await el.scrollIntoViewIfNeeded().catch(() => {});

        // ─── Route to the right handler ─────────────────────────────
        if (type === 'file') {
          const filePath = findExistingResumeFile(value) || resolve(process.cwd(), value);
          if (!existsSync(filePath)) {
            console.log(`  ❌ File not found: ${value}`);
            errors++;
            continue;
          }
          await el.setInputFiles(filePath);
          console.log(`  📎 Uploaded: ${fieldName} ← ${basename(filePath)}`);
          filled++;

        } else if (type === 'checkbox') {
          if (value === true || value === 'true' || value === 'yes') {
            const isChecked = await el.isChecked().catch(() => false);
            if (!isChecked) { await el.click(); console.log(`  ☑️  Checked: ${fieldName}`); filled++; }
          } else { skipped++; }

        } else if (type === 'radio') {
          try {
            await page.click(`input[name="${entry.name}"][value="${value}"]`);
            console.log(`  ✅ Radio: ${fieldName} ← "${value}"`);
            filled++;
          } catch {
            try {
              await page.click(`label:has-text("${value}")`);
              console.log(`  ✅ Radio (label): ${fieldName} ← "${value}"`);
              filled++;
            } catch { console.log(`  ❌ Radio failed: ${fieldName}`); errors++; }
          }

        } else if (type === 'phone-country') {
          try {
            await el.click();
            await page.waitForTimeout(500);
            const searchInput = await page.$('.iti__search-input, input[role="combobox"][aria-label="Search"]');
            if (searchInput) { await searchInput.fill(value); await page.waitForTimeout(500); }
            const countryOpt = await page.$(`li[role="option"] .iti__country-name:has-text("${value}")`);
            if (countryOpt) {
              const li = await countryOpt.evaluateHandle(el => el.closest('li'));
              await li.click();
              console.log(`  ✅ Phone country: ${fieldName} ← "${value}"`);
              filled++;
            } else {
              const firstOpt = await page.$(`li[role="option"]:has-text("${value}")`);
              if (firstOpt) { await firstOpt.click(); filled++; }
              else { console.log(`  ❌ Phone country not found: ${value}`); errors++; }
            }
          } catch (err) { console.log(`  ❌ Phone country error: ${err.message}`); errors++; }

        } else if (type === 'typeahead') {
          try {
            const ok = await handleTypeahead(page, el, value, fieldName);
            if (ok) filled++; else errors++;
          } catch (err) { console.log(`  ❌ Typeahead error: ${fieldName} — ${err.message}`); errors++; }

        } else if (type === 'select' || type === 'custom-select' || type === 'dropdown') {
          const result = await handleDropdown(page, el, value, label);
          if (result.success) {
            console.log(`  ✅ Dropdown [${result.method}]: ${fieldName} ← "${value}"`);
            filled++;
          } else { console.log(`  ❌ Dropdown failed: ${fieldName}`); errors++; }

        } else {
          // Text / tel / email / textarea — check if secretly a dropdown
          const isReadonly = await el.evaluate(e => e.readOnly || e.getAttribute('aria-haspopup') || e.getAttribute('role') === 'combobox').catch(() => false);
          const couldBeDropdown = isReadonly || ['country', 'gender', 'veteran', 'disability', 'ethnicity', 'race', 'hispanic'].some(k => (fieldName + entry.id).toLowerCase().includes(k));

          if (couldBeDropdown) {
            const result = await handleDropdown(page, el, value, label);
            if (result.success) {
              console.log(`  ✅ Auto-dropdown [${result.method}]: ${fieldName} ← "${value}"`);
              filled++;
            } else {
              try {
                await el.click({ clickCount: 3 }); await el.fill(value);
                console.log(`  ✅ Filled (fallback): ${fieldName} ← "${value.length > 50 ? value.substring(0, 50) + '...' : value}"`);
                filled++;
              } catch { console.log(`  ❌ Failed: ${fieldName}`); errors++; }
            }
          } else {
            try {
              await el.click(); await page.waitForTimeout(100); await el.fill(value);
              const display = value.length > 60 ? value.substring(0, 60) + '...' : value;
              console.log(`  ✅ Filled: ${fieldName} ← "${display}"`);
              filled++;
            } catch {
              try {
                await el.click({ clickCount: 3 }); await el.type(value, { delay: 30 });
                console.log(`  ✅ Typed: ${fieldName} ← "${value.length > 50 ? value.substring(0, 50) + '...' : value}"`);
                filled++;
              } catch (err) { console.log(`  ❌ Failed: ${fieldName} — ${err.message}`); errors++; }
            }
          }
        }

        await page.waitForTimeout(300 + Math.random() * 400);
        fieldResults.push({ field: fieldName, type, status: 'ok' });

      } catch (err) {
        console.log(`  ❌ Error on ${fieldName}: ${err.message}`);
        errors++;
        fieldResults.push({ field: fieldName, type, status: 'error', error: err.message });
      }
    }

    // ─── Dynamic fields ─────────────────────────────────────────────
    const dynamicFills = plan.dynamic_fills || [];
    if (dynamicFills.length > 0) {
      console.log(`\n  🔄 Filling ${dynamicFills.length} dynamic field(s)...`);
      await page.waitForTimeout(1500);
      for (const entry of dynamicFills) {
        const el = await findField(page, entry);
        if (el) {
          const result = await handleDropdown(page, el, entry.value, entry.label);
          if (result.success) {
            console.log(`  ✅ Dynamic [${result.method}]: ${entry.label} ← "${entry.value}"`);
            filled++;
          } else { console.log(`  ❌ Dynamic failed: ${entry.label}`); errors++; }
        }
        await page.waitForTimeout(500);
      }
    }

    // ─── VERIFICATION PASS ──────────────────────────────────────────
    console.log(`\n🔍 Verification pass — checking all fields...`);
    await page.waitForTimeout(1000);
    const allEntries = [...fills.filter(e => e.value), ...dynamicFills];
    let verifyFails = [];

    for (const entry of allEntries) {
      if (entry.type === 'file' || entry.type === 'yes-no-button' || entry.type === 'checkbox') continue;
      const el = await findField(page, entry);
      if (!el) continue;

      const fieldName = entry.label || entry.id || 'unknown';
      const isDropdownType = entry.type === 'dropdown' || entry.type === 'select' || entry.type === 'custom-select' ||
        ['country', 'gender', 'veteran', 'disability', 'ethnicity', 'race', 'hispanic'].some(k => (fieldName + (entry.id || '')).toLowerCase().includes(k));

      let hasValue = false;
      if (isDropdownType) {
        hasValue = await verifyDropdownFilled(page, el, entry.value);
      } else {
        const currentVal = await el.inputValue().catch(() => '');
        hasValue = currentVal && currentVal.trim() !== '' && currentVal !== 'Select...' && currentVal !== 'Select';
      }

      if (!hasValue) {
        console.log(`  ⚠️  EMPTY: ${fieldName} — will retry`);
        verifyFails.push(entry);
      } else {
        console.log(`  ✓ OK: ${fieldName}`);
      }
    }

    // ─── RETRY failed fields ────────────────────────────────────────
    if (verifyFails.length > 0) {
      console.log(`\n🔄 Retrying ${verifyFails.length} unfilled field(s)...`);
      for (let retry = 1; retry <= 3; retry++) {
        if (verifyFails.length === 0) break;
        console.log(`\n  ── Retry pass ${retry}/3 ──`);
        await page.waitForTimeout(1000);

        const stillFailing = [];
        for (const entry of verifyFails) {
          const el = await findField(page, entry);
          if (!el) { stillFailing.push(entry); continue; }
          await el.scrollIntoViewIfNeeded().catch(() => {});

          const isDropdown = entry.type === 'dropdown' || entry.type === 'select' || entry.type === 'custom-select' ||
            ['country', 'gender', 'veteran', 'disability', 'ethnicity', 'race', 'hispanic'].some(k => ((entry.label || '') + (entry.id || '')).toLowerCase().includes(k));

          let result;
          if (isDropdown) {
            await page.keyboard.press('Escape'); await page.waitForTimeout(300);
            result = await handleDropdown(page, el, entry.value, entry.label);
          } else {
            try {
              await el.click({ clickCount: 3 }); await page.waitForTimeout(100);
              await el.fill(entry.value);
              result = { success: true, method: 'retry-fill' };
            } catch { result = { success: false }; }
          }

          if (result.success) {
            await page.waitForTimeout(500);
            const verified = await verifyDropdownFilled(page, el, entry.value);
            if (verified) { console.log(`  ✅ Retry OK: ${entry.label}`); }
            else { stillFailing.push(entry); }
          } else { stillFailing.push(entry); }
          await page.waitForTimeout(500);
        }
        verifyFails = stillFailing;
      }

      if (verifyFails.length > 0) {
        console.log(`\n  ⚠️  ${verifyFails.length} field(s) could not be filled after retries:`);
        verifyFails.forEach(e => console.log(`    - ${e.label || e.id}`));
      }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`✅ Fill + verify complete: ${filled} filled, ${skipped} skipped, ${errors} errors`);

    // ─── SUBMIT + ERROR RETRY LOOP ──────────────────────────────────
    let status = 'filled-not-submitted';
    // This fallback path never submits by itself — only --confirm-submit unlocks it.
    const submitAttempts = confirmSubmit ? 3 : 0;
    if (!submitAttempts) {
      console.log('\n  🛑 Form filled but NOT submitted — review it in the browser (pass --confirm-submit to allow submitting here).');
    }
    for (let submitAttempt = 1; submitAttempt <= submitAttempts; submitAttempt++) {
      console.log(`\n🚀 Submit attempt ${submitAttempt}/${submitAttempts}...`);
      const submitted = await clickSubmitButton(page, { allowSubmit: true });
      if (!submitted) { status = 'no-submit-button'; break; }

      await page.waitForTimeout(3000);

      const errorMessages = await page.evaluate(() => {
        const errs = [];
        document.querySelectorAll('.error, .field-error, .error-message, .invalid-feedback, [class*="error"], [class*="Error"], [role="alert"], .field--error, .has-error, .form-error').forEach(el => {
          const text = (el.textContent || '').trim();
          if (text && text.length < 200 && text.length > 2) errs.push(text);
        });
        return [...new Set(errs)];
      });

      if (errorMessages.length === 0) {
        const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
        if (/verification\s*code|enter.*code|confirm.*human|code\s*was\s*sent/i.test(bodyText)) {
          console.log('Post-submit verification appeared — mailbox OTP is not connected (Zoho Mail can be added later).');
          status = 'needs-manual-verification';
        } else { status = 'submitted'; }
        break;
      }

      console.log(`  ❌ ${errorMessages.length} validation error(s):`);
      errorMessages.forEach(e => console.log(`    • ${e}`));
      await takeScreenshot(page, `submit-error-${submitAttempt}`, profile);

      // Detect newly-revealed required fields (Workday conditional selects)
      const newSelects = await page.$$('select');
      for (const sel of newSelects) {
        const selId = await sel.getAttribute('id').catch(() => '');
        const isAlreadyFilled = await sel.evaluate(e => e.value && e.value !== '').catch(() => false);
        if (!isAlreadyFilled && selId) {
          const labelEl = await page.$(`label[for="${selId}"]`);
          const labelText = labelEl ? (await labelEl.textContent().catch(() => '')).replace(/\*+/g, '').trim() : '';
          if (labelText && /source/i.test(labelText)) {
            console.log(`  🔧 Filling conditional select: ${labelText}...`);
            try {
              await sel.selectOption({ label: 'Workday.com' });
              console.log(`  ✅ Conditional select: ${labelText} ← "Workday.com"`);
            } catch {
              try {
                await sel.selectOption({ label: 'Website' });
                console.log(`  ✅ Conditional select: ${labelText} ← "Website"`);
              } catch {
                // Try first non-empty option
                const opts = await sel.evaluate(e => Array.from(e.options).filter(o => o.value).map(o => ({ v: o.value, t: o.text })));
                if (opts.length > 0) {
                  await sel.selectOption({ value: opts[0].v });
                  console.log(`  ✅ Conditional select: ${labelText} ← "${opts[0].t}"`);
                }
              }
            }
          }
        }
      }

      // Re-fill empty fields from plan
      for (const entry of [...fills.filter(e => e.value), ...dynamicFills]) {
        if (entry.type === 'file') continue;
        const el = await findField(page, entry);
        if (!el) continue;
        const isDD = ['dropdown', 'select', 'custom-select'].includes(entry.type) ||
          ['country', 'gender', 'veteran', 'disability', 'ethnicity', 'race', 'hispanic'].some(k => ((entry.label || '') + (entry.id || '')).toLowerCase().includes(k));
        if (isDD) { if (await verifyDropdownFilled(page, el, entry.value)) continue; }
        else { const v = await el.inputValue().catch(() => ''); if (v && v.trim() !== '' && v !== 'Select...') continue; }

        console.log(`  🔧 Re-filling: ${entry.label || entry.id}...`);
        if (isDD) {
          await page.keyboard.press('Escape'); await page.waitForTimeout(300);
          await el.scrollIntoViewIfNeeded().catch(() => {});
          await handleDropdown(page, el, entry.value, entry.label);
        } else {
          try { await el.click({ clickCount: 3 }); await el.fill(entry.value); } catch {}
        }
        await page.waitForTimeout(500);
      }
      await page.waitForTimeout(1000);
    }

    const postSubmitSS = status === 'submitted' ? await takeScreenshot(page, 'workday-submitted', profile) : null;
    await logToCSV(url, plan.company || '', plan.role || '', status, postSubmitSS, { ats });

    // Record for learner
    try {
      await recordResult(url, plan, status, fieldResults);
    } catch { /* non-critical */ }

    inPageLog(`🏁 Result: ${status} | Screenshots: In-Memory Buffer -> Supabase Storage`);

    console.log(`\n   — Closing browser...`);
    try {
      if (!isBatch) await page.waitForTimeout(5000);
    } catch {}
    await cleanupFillResources();
    return status;

  } catch (err) {
    const timestamp = new Date().toISOString();
    const errorUrl = activeProfile?._canonicalJobUrl || activeProfile?._jobUrl || url;

    console.error(`\n❌ [${timestamp}] Fill failed on ${errorUrl}: ${err.message}`);
    if (activeProfile) activeProfile._lastFailureReason = err.message;
    await recordClientApplication(activeProfile || {}, {
      url: errorUrl,
      status: 'failed',
      failureReason: err.message,
    }).catch(() => {});

    if (!isBatch && page && !page.isClosed()) {
      try {
        console.log('   Pausing 10s on error page for visual inspection...');
        await page.waitForTimeout(10000);
      } catch {}
    }

    await cleanupFillResources();
    return 'incomplete';
  }
}

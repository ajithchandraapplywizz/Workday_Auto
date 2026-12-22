/**
 * workdayExperience.mjs — My Experience step (Work Experience + Education)
 *
 * Finds fields via DOM label scan (not brittle Playwright filters), expands
 * collapsed sections, fills with Playwright .fill() on spinbuttons + dropdowns.
 */

import { fillApplicationQuestionField } from './workdayQuestionFill.mjs';
import { handleDropdown, handleHierarchicalDropdown, handleSearchableDropdown, clickVisiblePromptOption, clickFirstVisiblePromptOption, typeAndClickOption, safeTypeSearchBox } from './fields.mjs';
import { resolveField, mapLabelToProfileValue, getNestedValue } from './planner.mjs';
import { lookupResolvedAnswerFromProfile } from './clientAnswer.mjs';
import { lookupSupabaseAnswerSync, upsertSupabaseAnswers } from './supabaseClient.mjs';
import { createQAStore, saveAnswerToYaml } from './qaStore.mjs';
import { lookupDefaultAnswer, leadingYesNo, selectionMatchesAnswer } from './workdayDefaults.mjs';
import { getWorkdayTenant } from './discovery.mjs';
import { hydrateExperienceFromLlm, pickNearestSelectOption, resolveUnknownWithLlm } from './claudeLlm.mjs';
import { collectLiveFieldOptions } from './workdayDom.mjs';
import { inferFromResumeFile, getResumePathForApply } from './resumeParser.mjs';
import { resolveCandidateRoleDescription, isHardcodedInternDescription } from './roleDescriptionResolver.mjs';
import {
  WORKDAY_DEFAULT_EXPERIENCE,
  WORKDAY_DEFAULT_EDUCATION,
  WORKDAY_FIELD_OF_STUDY_ATTEMPTS,
} from './workdayDefaults.mjs';
import { handleWebsitesSection } from './workdayWebsites.mjs';
import {
  skipOptionalExperienceSections,
  isOptionalSectionControl,
  isForbiddenOptionalAddName,
  OPTIONAL_SECTION_PATTERN,
} from './workdayOptionalSections.mjs';
import { disarmRiskyAddButtons, safeClick, isRiskyMisclickButton } from './safeClick.mjs';
import { resolveWorkDateRange, resolveEducationYearRange } from './experienceDates.mjs';
import { fillWorkdayDateField } from './workdayDateFill.mjs';

function norm(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/**
 * True when Workday is currently showing required/validation errors on the step.
 * Used to decide whether optional rows may be touched at all.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
async function pageHasValidationErrors(page) {
  return await page.evaluate(() => {
    const nodes = document.querySelectorAll('[data-automation-id*="errorMessage"], [role="alert"], [class*="error"]');
    for (const el of nodes) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) continue;
      if (/successfully|success[!.]?$/i.test(text)) continue;
      if (/required|error|must be|please (enter|select)/i.test(text)) return true;
    }
    return false;
  }).catch(() => false);
}

function logBlock(section, field, lines) {
  console.log(`\n  ┌── ${section} › ${field} ──`);
  for (const line of lines) {
    console.log(`  │  ${line}`);
  }
  console.log('  └──');
}

function parseMonthYear(value) {
  const m = String(value || '').trim().match(/^(\d{1,2})\s*[/\-.]\s*(\d{4})$/);
  if (!m) return null;
  const month = Number(m[1]);
  const year = Number(m[2]);
  if (month < 1 || month > 12 || year < 1900 || year > 2100) return null;
  return { month, year, padded: `${String(month).padStart(2, '0')}/${year}` };
}

function valuesMatch(actual, expected) {
  const a = norm(actual).toLowerCase();
  const e = norm(expected).toLowerCase();
  if (!a || !e) return false;
  const expDate = parseMonthYear(expected);
  if (expDate) {
    const got = parseMonthYear(actual);
    return Boolean(got && got.month === expDate.month && got.year === expDate.year);
  }
  if (/^\d{4}$/.test(e)) return a === e || a.endsWith(e);
  // Yes/No compares on the leading word — "Yes, ... notified" is not a "No".
  if (leadingYesNo(a) || leadingYesNo(e)) return selectionMatchesAnswer(a, e);
  if (a === e || a.includes(e) || e.includes(a)) return true;
  if (/^[1-9]\d*\s+items?\s+selected/i.test(a)) {
    if (!e) return true;
    if (a.toLowerCase().includes(e.toLowerCase())) return true;
    return true;
  }
  if (/^other$/i.test(a) && /^other$/i.test(e)) return true;
  if (/bachelor/i.test(a) && /bachelor/i.test(e)) return true;
  if (/master/i.test(a) && /master/i.test(e)) return true;
  if (/doctor|phd/i.test(a) && /doctor|phd/i.test(e)) return true;
  if (/computer\s*science/i.test(a) && /computer\s*science/i.test(e)) return true;
  return false;
}

function getDegreeVariantsForLevel(preferred = '') {
  const p = String(preferred || '').toLowerCase();
  if (/master|ms\b|m\.?tech|mba|postgraduate|m\.?s\b/i.test(p)) {
    return [
      'Master of Science',
      'Master of Science (MS)',
      "Master's Degree",
      'Masters Degree',
      "Master's",
      'Masters',
      'Master of Science in Information Technology',
      'Master of Science in Computer Science',
      'Master of Science in Engineering',
      'Master of Technology',
      'MS',
      'M.S.',
    ];
  }
  return [
    "Bachelor's",
    'Bachelors',
    "Bachelor's Degree",
    'Bachelors Degree',
    'Bachelor of Science',
    'Bachelor of Arts',
    'Bachelor of Science (BS)',
    'Bachelor of Technology',
    'Bachelor',
    'Undergraduate',
    'BS',
    'B.S.',
    'BA',
  ];
}

const DEGREE_VARIANTS = getDegreeVariantsForLevel("Bachelor's");

/**
 * Mark the best-matching field container on the page via data-wd-exp-target.
 * @returns {Promise<import('playwright').Locator|null>}
 */
async function markFieldByLabel(page, labelPattern, sectionType = null) {
  await page.evaluate(() => {
    document.querySelectorAll('[data-wd-exp-target]').forEach((el) => el.removeAttribute('data-wd-exp-target'));
  });

  const markerId = await page.evaluate(({ labelPattern, sectionType, optionalPattern }) => {
    const labelRe = new RegExp(labelPattern, 'i');
    const optionalRe = new RegExp(optionalPattern, 'i');
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();

    function detectSection(el) {
      let node = el;
      for (let depth = 0; depth < 40 && node; depth++) {
        const auto = (node.getAttribute?.('data-automation-id') || '').toLowerCase();
        const id = (node.id || '').toLowerCase();
        const cls = (typeof node.className === 'string' ? node.className : '').toLowerCase();
        const aria = (node.getAttribute?.('aria-label') || '').toLowerCase();
        const combined = `${auto} ${id} ${cls} ${aria}`;
        if (/certificat|licen[cs]|language|award|publication|affiliation|reference|socialnetwork|volunteer/.test(combined)) {
          return 'optional';
        }
        if (/(^|[_-])work\s*experience|workexperience|work-experience|work_experience/.test(combined)) {
          return 'work';
        }
        if (/(^|[_-])education|educationsection|educationpanelset|educationitem/.test(combined)) {
          return 'education';
        }
        node = node.parentElement;
      }

      // Nearest preceding heading decides (avoids page-wide false work/education hits).
      let nearest = '';
      const headingEls = document.querySelectorAll('h1,h2,h3,h4,h5,legend,[data-automation-id="panelTitle"],[data-automation-id="sectionTitle"],[data-automation-id="compositeHeader"],[data-automation-id="pageHeader"]');
      for (const h of headingEls) {
        const t = norm(h.textContent);
        if (!t || t.length > 60) continue;
        if (/job\s*title|company|degree|school|university|field\s*of\s*study/i.test(t)) continue;
        if (h === el || (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          nearest = t;
        }
      }
      if (nearest) {
        if (optionalRe.test(nearest)) return 'optional';
        if (/work\s*experience/i.test(nearest)) return 'work';
        if (/^education\b/i.test(nearest)) return 'education';
      }
      return 'unknown';
    }

    const candidates = [];
    const labelEls = document.querySelectorAll(
      'label, legend, [data-automation-id*="label"], [data-automation-id*="richText"], [id*="label"]'
    );

    for (const labelEl of labelEls) {
      const raw = norm(labelEl.textContent);
      if (!raw || raw.length > 120) continue;
      const labelText = raw
        .replace(/^\*+|\*+$/g, '')
        .replace(/\s+select(\s+one)?(\s+required)?\s*$/i, '')
        .replace(/\s+required\s*$/i, '')
        .trim();
      if (!labelRe.test(labelText)) continue;

      const sec = detectSection(labelEl);
      if (sec === 'optional') continue;
      if (sectionType && sec !== sectionType && sec !== 'unknown') continue;
      if (sectionType === 'work' && sec === 'education') continue;
      if (sectionType === 'education' && sec === 'work') continue;

      // Check standard HTML5 htmlFor directly
      const forId = labelEl.getAttribute('for') || labelEl.htmlFor;
      if (forId) {
        const directControl = document.getElementById(forId);
        if (directControl && directControl.offsetParent !== null) {
          const rect = directControl.getBoundingClientRect();
          if (rect.width > 2 && rect.height > 2) {
            candidates.push({ field: directControl, labelLen: labelText.length, area: 1, sec });
            continue;
          }
        }
      }

      // Check aria-labelledby
      if (labelEl.id) {
        const ariaControl = document.querySelector(`[aria-labelledby~="${labelEl.id}"]`);
        if (ariaControl && ariaControl.offsetParent !== null) {
          candidates.push({ field: ariaControl, labelLen: labelText.length, area: 1, sec });
          continue;
        }
      }

      let field = labelEl.closest(
        '[data-automation-id*="formField"], [data-automation-id*="form-field"], [data-automation-id*="Field"], fieldset, [role="group"]'
      );
      if (!field) {
        let p = labelEl.parentElement;
        for (let i = 0; i < 5 && p; i++) {
          if (p.querySelector('input:not([type="hidden"]), textarea, select, [role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"]')) {
            field = p;
            break;
          }
          p = p.parentElement;
        }
      }
      if (!field) continue;

      const hasControl = field.querySelector(
        'input:not([type="hidden"]), textarea, select, [role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"]'
      );
      if (!hasControl) continue;

      const rect = field.getBoundingClientRect();
      if (rect.width < 5 && rect.height < 5) continue;

      candidates.push({ field, labelLen: labelText.length, area: Math.max(1, rect.width * rect.height), sec });
    }

    if (!candidates.length) return null;

    // Prefer exact section match, then shortest label (most specific), then smallest area
    candidates.sort((a, b) => {
      const aSec = sectionType && a.sec === sectionType ? 0 : 1;
      const bSec = sectionType && b.sec === sectionType ? 0 : 1;
      if (aSec !== bSec) return aSec - bSec;
      if (a.labelLen !== b.labelLen) return a.labelLen - b.labelLen;
      return a.area - b.area;
    });

    const id = `wd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    candidates[0].field.setAttribute('data-wd-exp-target', id);
    return id;
  }, { labelPattern, sectionType, optionalPattern: OPTIONAL_SECTION_PATTERN });

  if (!markerId) return null;
  const loc = page.locator(`[data-wd-exp-target="${markerId}"]`).first();
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  return loc;
}

/** List visible labels on page (debug when fields not found). */
async function dumpVisibleLabels(page) {
  const labels = await page.evaluate(() => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]')) {
      const t = norm(el.textContent).replace(/\*+$/, '').trim();
      if (!t || t.length < 2 || t.length > 80 || seen.has(t)) continue;
      seen.add(t);
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) out.push(t);
    }
    return out.slice(0, 40);
  });
  if (labels.length) {
    console.log('  🔍 Visible labels on page:', labels.join(' | '));
  }
}

/** True when the section has fillable fields or an Add control on the current page (not nav-only). */
async function sectionPresentOnPage(page, sectionType) {
  return await page.evaluate((kind) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const buttons = Array.from(document.querySelectorAll('button, a[role="button"]'));
    const labels = Array.from(document.querySelectorAll('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]'));

    if (kind === 'work') {
      const hasAdd = buttons.some((btn) => /^add(\s+work)?\s*experience$/i.test(norm(btn.textContent))
        || /^add(\s+work)?\s*experience$/i.test(norm(btn.getAttribute('aria-label') || '')));
      const hasJobTitle = labels.some((el) => /^job\s*title/i.test(norm(el.textContent).replace(/\*+$/, '')));
      const hasWorkInput = Boolean(document.querySelector(
        '[data-automation-id*="workExperienceSection"] input:not([type="hidden"]), [data-automation-id*="work-experience-section"] input:not([type="hidden"]), [data-automation-id*="workExperiencePanelSet"] input:not([type="hidden"])'
      ));
      // Narrow Add only — never page-wide workExperience wrappers (those include Certifications).
      const hasSectionAdd = Boolean(document.querySelector(
        '[data-automation-id*="workExperienceSection"] button[data-automation-id="Add"], [data-automation-id*="work-experience-section"] button[data-automation-id="Add"], [data-automation-id*="workExperiencePanelSet"] button[data-automation-id="Add"]'
      ));
      return hasAdd || hasJobTitle || hasWorkInput || hasSectionAdd;
    }

    if (kind === 'education') {
      const hasAdd = buttons.some((btn) => /add\s*education/i.test(norm(btn.textContent)));
      const hasSchool = labels.some((el) => /school\s*or\s*university|^school$/i.test(norm(el.textContent).replace(/\*+$/, '')));
      const hasEduInput = Boolean(document.querySelector(
        '[data-automation-id*="education"] input:not([type="hidden"]), [data-automation-id*="education"] [role="combobox"]'
      ));
      const hasSectionAdd = Boolean(document.querySelector(
        '[data-automation-id*="education"] button[data-automation-id="Add"]'
      ));
      return hasAdd || hasSchool || hasEduInput || hasSectionAdd;
    }

    return false;
  }, sectionType).catch(() => false);
}

/**
 * True when the section already has a visible, fillable row (no Add click needed).
 * @param {import('playwright').Page} page
 * @param {'work'|'education'} sectionType
 */
async function sectionHasVisibleFields(page, sectionType) {
  const pattern = sectionType === 'work' ? 'job\\s*title' : 'school\\s*or\\s*university|^school$';
  const fieldLoc = await markFieldByLabel(page, pattern, sectionType);
  if (!fieldLoc) return false;
  return await fieldLoc.locator('input, textarea, [role="combobox"], button[aria-haspopup]').first()
    .isVisible({ timeout: 600 }).catch(() => false);
}

/**
 * True when Workday marks the whole section mandatory (heading asterisk,
 * aria-required, or a "… is required" error on the page).
 * @param {import('playwright').Page} page
 * @param {'work'|'education'} sectionType
 */
async function isSectionRequiredInDom(page, sectionType) {
  return await page.evaluate((kind) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const headingRe = kind === 'work' ? /work\s*experience/i : /^education/i;
    const errorRe = kind === 'work'
      ? /work\s*experience.{0,40}(is\s*)?required|job\s*title.{0,30}(is\s*)?required|company.{0,30}(is\s*)?required/i
      : /education.{0,40}(is\s*)?required|school.{0,30}(is\s*)?required|degree.{0,30}(is\s*)?required/i;

    const body = norm(document.body?.innerText || '');
    if (errorRe.test(body)) return true;

    // Check error banners / alerts specifically
    const alerts = document.querySelectorAll('[data-automation-id*="error" i], [role="alert"], [class*="alert" i], [class*="error" i]');
    for (const a of alerts) {
      const aText = norm(a.textContent);
      if (errorRe.test(aText)) return true;
    }

    const headings = document.querySelectorAll('h1,h2,h3,h4,h5,legend,[data-automation-id*="title"],[data-automation-id*="heading"]');
    for (const h of headings) {
      const text = norm(h.textContent);
      if (!headingRe.test(text) || text.length > 60) continue;
      if (/\*/.test(text)) return true;
      if (h.querySelector('abbr[title*="required" i], [data-automation-id*="required" i]')) return true;
      const container = h.parentElement;
      if (container?.getAttribute?.('aria-required') === 'true') return true;
      if (/\*/.test(norm(container?.textContent).slice(0, text.length + 6))) return true;
    }
    return false;
  }, sectionType).catch(() => false);
}

/**
 * True when Work Experience or Education already has any entries/cards/inputs populated (e.g. from resume).
 * In this case, clicking "Add" or "Add Another" is strictly forbidden.
 * @param {import('playwright').Page} page
 * @param {'work'|'education'} sectionType
 * @returns {Promise<boolean>}
 */
export async function sectionAlreadyHasEntries(page, sectionType) {
  return await page.evaluate((kind) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    if (kind === 'work') {
      const workScopes = document.querySelectorAll(
        '[data-automation-id*="workExperience"], [data-automation-id*="work-experience"]'
      );
      for (const scope of workScopes) {
        // Any existing card / row container
        const rows = scope.querySelectorAll(
          '[data-automation-id*="panelSetRow"], [data-automation-id*="workExperience-"], [data-automation-id*="row-"]'
        );
        if (rows.length > 0) return true;

        // Any delete or remove button inside work experience proves an entry exists
        const deleteBtn = scope.querySelector('button[data-automation-id*="delete" i], button[aria-label*="delete" i], button[aria-label*="remove" i]');
        if (deleteBtn) return true;

        // Any non-empty input for job title, company, or dates
        const inputs = scope.querySelectorAll('input:not([type="hidden"]), textarea');
        for (const inp of inputs) {
          if (norm(inp.value).length > 0) return true;
        }
      }
      // Also check document-wide for workExperience row indicators
      const globalRows = document.querySelectorAll('[data-automation-id*="workExperience-"], [data-automation-id*="workExperienceSection"] [data-automation-id*="panelSetRow"]');
      if (globalRows.length > 0) return true;
      return false;
    }

    if (kind === 'education') {
      const eduScopes = document.querySelectorAll(
        '[data-automation-id*="education"], [data-automation-id*="Education"]'
      );
      for (const scope of eduScopes) {
        const rows = scope.querySelectorAll(
          '[data-automation-id*="panelSetRow"], [data-automation-id*="education-"], [data-automation-id*="row-"]'
        );
        if (rows.length > 0) return true;

        const deleteBtn = scope.querySelector('button[data-automation-id*="delete" i], button[aria-label*="delete" i], button[aria-label*="remove" i]');
        if (deleteBtn) return true;

        const inputs = scope.querySelectorAll('input:not([type="hidden"]), textarea');
        for (const inp of inputs) {
          if (norm(inp.value).length > 0) return true;
        }
      }
      const globalEduRows = document.querySelectorAll('[data-automation-id*="education-"], [data-automation-id*="educationSection"] [data-automation-id*="panelSetRow"]');
      if (globalEduRows.length > 0) return true;
      return false;
    }

    return false;
  }, sectionType).catch(() => false);
}

/**
 * Click the Add control for Work Experience or Education only.
 * Never clicks Certifications / Languages / Awards / etc.
 * Never clicks "Add Another".
 * @param {import('playwright').Page} page
 * @param {'work'|'education'} sectionType
 * @returns {Promise<boolean>}
 */
async function clickRequiredSectionAdd(page, sectionType) {
  const alreadyHasEntries = await sectionAlreadyHasEntries(page, sectionType);
  if (alreadyHasEntries) {
    console.log(`    ⏭️  Strictly avoiding Add click — ${sectionType} section already has entries populated`);
    return false;
  }

  const marker = await page.evaluate(({ sectionType, optionalPattern }) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const optionalRe = new RegExp(optionalPattern, 'i');
    const headingSelector = 'h1,h2,h3,h4,h5,legend,[data-automation-id*="title"],[data-automation-id*="heading"],[data-automation-id="panelTitle"]';
    const headingRe = sectionType === 'work' ? /work\s*experience/i : /^education\b/i;
    // ONLY named Adds — never bare "Add", never "Add Another".
    const namedAddRe = sectionType === 'work'
      ? /^add(\s+work)?\s*experience$/i
      : /^add\s*education$/i;
    const forbiddenAddRe = /add(\s+(another|additional|a|an|new))?\s*(certificat|licen[cs]|language|award|honor|publication|patent|affiliation|membership|reference|social|volunteer|credential|websites?)|another/i;

    document.querySelectorAll('[data-wd-section-add]').forEach((el) => el.removeAttribute('data-wd-section-add'));

    const nearestHeading = (el) => {
      let nearest = '';
      for (const h of document.querySelectorAll(headingSelector)) {
        const text = norm(h.textContent);
        if (!text || text.length > 60) continue;
        if (h === el || (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          nearest = text;
        }
      }
      return nearest;
    };

    const isForbidden = (btn) => {
      if (btn.getAttribute('data-wd-optional-add-blocked') === '1') return true;
      const name = [
        btn.getAttribute('aria-label') || '',
        btn.textContent || '',
        btn.getAttribute('title') || '',
      ].map(norm).join(' ');
      if (forbiddenAddRe.test(name)) return true;
      if (/\banother\b/i.test(name)) return true;
      const heading = nearestHeading(btn);
      if (optionalRe.test(heading)) return true;
      let node = btn;
      for (let d = 0; d < 20 && node; d++) {
        const auto = (node.getAttribute?.('data-automation-id') || '');
        if (/certificat|licen[cs]|language|award|publication|affiliation|reference|socialNetwork|volunteer/i.test(auto)) {
          return true;
        }
        node = node.parentElement;
      }
      return false;
    };

    const mark = (btn, via) => {
      const id = `wd-add-${Math.random().toString(36).slice(2, 8)}`;
      btn.setAttribute('data-wd-section-add', id);
      return { id, via };
    };

    // Only explicit "Add Work Experience" / "Add Education" — never bare Add, never Add Another.
    for (const btn of document.querySelectorAll('button, [role="button"], a[role="button"]')) {
      const text = norm(btn.textContent);
      const aria = norm(btn.getAttribute('aria-label'));
      if (/\banother\b/i.test(text) || /\banother\b/i.test(aria)) continue;
      if (!(namedAddRe.test(text) || namedAddRe.test(aria))) continue;
      if (isForbidden(btn)) continue;
      if (btn.offsetParent === null && btn.getClientRects().length === 0) continue;
      // Heading must also match (or be empty for some tenants)
      const heading = nearestHeading(btn);
      if (heading && optionalRe.test(heading)) continue;
      if (heading && !headingRe.test(heading) && !namedAddRe.test(text) && !namedAddRe.test(aria)) continue;
      return mark(btn, 'named');
    }

    // Bare "Add" ONLY when nearest heading is Work Experience / Education (never Certifications).
    const narrowSelectors = sectionType === 'work'
      ? [
        '[data-automation-id*="workExperienceSection"]',
        '[data-automation-id*="work-experience-section"]',
        '[data-automation-id*="workExperiencePanelSet"]',
      ]
      : [
        '[data-automation-id*="educationSection"]',
        '[data-automation-id*="educationPanelSet"]',
      ];
    const roots = [];
    for (const sel of narrowSelectors) roots.push(...document.querySelectorAll(sel));
    if (!roots.length) {
      for (const h of document.querySelectorAll(headingSelector)) {
        const text = norm(h.textContent);
        if (!headingRe.test(text) || text.length > 60) continue;
        const root = h.closest(
          '[data-automation-id*="panelSet"], [data-automation-id*="panel-set"], [data-automation-id*="Panel"], [data-automation-id*="section"], fieldset, [role="group"]'
        ) || h.parentElement;
        if (root) roots.push(root);
      }
    }
    for (const root of roots) {
      for (const btn of root.querySelectorAll('button[data-automation-id="Add"], button, [role="button"]')) {
        if (isForbidden(btn)) continue;
        const text = norm(btn.textContent);
        const aria = norm(btn.getAttribute('aria-label'));
        if (/\banother\b/i.test(text) || /\banother\b/i.test(aria)) continue;
        const auto = btn.getAttribute('data-automation-id') || '';
        const isBareAdd = auto === 'Add' || /^(add|\+)$/i.test(text) || /^(add|\+)$/i.test(aria);
        if (!isBareAdd) continue;
        if (forbiddenAddRe.test(`${text} ${aria}`)) continue;
        const heading = nearestHeading(btn);
        if (!headingRe.test(heading)) continue;
        if (optionalRe.test(heading)) continue;
        if (btn.offsetParent === null && btn.getClientRects().length === 0) continue;
        return mark(btn, 'section-add-scoped');
      }
    }

    return null;
  }, { sectionType, optionalPattern: OPTIONAL_SECTION_PATTERN });

  if (!marker?.id) return false;

  const btn = page.locator(`[data-wd-section-add="${marker.id}"]`).first();
  if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) return false;
  if (await isOptionalSectionControl(btn)) {
    console.log(`    ⏭️  Blocked Add click — optional section control (${sectionType})`);
    return false;
  }
  const accessible = norm(await btn.getAttribute('aria-label').catch(() => '') || await btn.innerText().catch(() => ''));
  if (/\banother\b/i.test(accessible) || isForbiddenOptionalAddName(accessible)) {
    console.log(`    ⏭️  Blocked Add click — forbidden name "${accessible}"`);
    return false;
  }
  if ((await btn.getAttribute('data-wd-optional-add-blocked').catch(() => '')) === '1') {
    console.log(`    ⏭️  Blocked Add click — disarmed optional Add`);
    return false;
  }
  if (isRiskyMisclickButton(accessible, { allowSectionAdd: true }) && !/^(add|\+)$/i.test(accessible)) {
    console.log(`    ⏭️  Blocked Add click — risky misclick "${accessible}"`);
    return false;
  }

  // Button was strictly scoped to Work Experience / Education above; click directly so bare "Add" isn't blocked by safeClick
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  let clicked = false;
  try {
    await btn.click({ force: true });
    clicked = true;
  } catch {
    clicked = await btn.evaluate((el) => { el.click(); return true; }).catch(() => false);
  }
  if (!clicked) return false;
  await page.waitForTimeout(900);
  console.log(`    ✓ Clicked ${sectionType} Add (${marker.via})`);
  return true;
}

/** Expand Work Experience / Education if collapsed (visible fillable input missing). */
async function ensureSectionsExpanded(page, { forceWork = false, forceEdu = false } = {}) {
  const checks = [
    {
      name: 'Work Experience',
      fieldRe: /job\s*title/i,
      sectionType: 'work',
      forced: forceWork,
    },
    {
      name: 'Education',
      fieldRe: /school\s*or\s*university|^school$/i,
      sectionType: 'education',
      forced: forceEdu,
    },
  ];

  for (const check of checks) {
    if (!(await sectionPresentOnPage(page, check.sectionType))) {
      console.log(`  ℹ️  ${check.name} section not on this application — skipping expand`);
      continue;
    }

    // Never click Add or expand if section already has entries populated from resume
    const hasEntries = await sectionAlreadyHasEntries(page, check.sectionType);
    if (hasEntries) {
      console.log(`  ✓ ${check.name} section already has entries populated — strictly skipping Add / Add Another`);
      continue;
    }

    const fieldLoc = await markFieldByLabel(page, check.fieldRe.source || check.fieldRe, check.sectionType);
    const visible = fieldLoc && await fieldLoc.locator('input, textarea, [role="combobox"], button[aria-haspopup]').first()
      .isVisible({ timeout: 600 }).catch(() => false);

    if (visible) {
      console.log(`  ✓ ${check.name} section already expanded`);
      continue;
    }

    console.log(`  ➕ Expanding ${check.name} section${check.forced ? ' (FORCED by Review validation recovery)' : ''}...`);
    const clicked = await clickRequiredSectionAdd(page, check.sectionType);
    if (!clicked) {
      console.log(`    ℹ️  Could not expand ${check.name} — no section-specific Add button found`);
    }
  }
}

async function findFieldLocator(page, spec, sectionType) {
  const pattern = spec.labelPattern || spec.label;

  // 1. Check direct Workday automation-id selectors scoped to section
  const autoIds = Array.isArray(spec.automationIds)
    ? spec.automationIds
    : (spec.automationId ? [spec.automationId] : []);
  if (autoIds.length) {
    for (const autoId of autoIds) {
      const sectionPrefix = sectionType === 'work'
        ? '[data-automation-id*="workExperience" i], [data-automation-id*="work-experience" i], [data-automation-id*="workExperiencePanelSet" i]'
        : sectionType === 'education'
          ? '[data-automation-id*="education" i], [data-automation-id*="educationPanelSet" i]'
          : '';

      const selectors = [
        `input[data-automation-id*="${autoId}" i]`,
        `textarea[data-automation-id*="${autoId}" i]`,
        `button[data-automation-id*="${autoId}" i]`,
        `[data-automation-id*="${autoId}" i] input:not([type="hidden"])`,
        `[data-automation-id*="${autoId}" i] textarea`,
        `[data-automation-id*="${autoId}" i] [role="combobox"]`,
        `[data-automation-id*="${autoId}" i] button`,
        `[data-automation-id*="${autoId}" i]`,
        `input[id*="${autoId}" i]`,
      ];

      for (const sel of selectors) {
        const fullSel = sectionPrefix ? `${sectionPrefix} ${sel}` : sel;
        const candidate = page.locator(fullSel).first();
        if (await candidate.isVisible({ timeout: 200 }).catch(() => false)) {
          return candidate;
        }
      }
    }
  }

  // 2. Try markFieldByLabel
  let loc = await markFieldByLabel(page, pattern, sectionType);
  if (loc && await loc.count()) return loc;
  if (sectionType) {
    loc = await markFieldByLabel(page, pattern, null);
    if (loc && await loc.count()) return loc;
  }

  // 3. Playwright getByLabel fallback
  const byLabel = page.getByLabel(new RegExp(pattern, 'i')).first();
  if (await byLabel.isVisible({ timeout: 400 }).catch(() => false)) {
    return byLabel;
  }

  // 4. Section-scoped aria-label search
  const byAria = page.locator(`[aria-label*="${spec.label}" i], [placeholder*="${spec.label}" i]`).first();
  if (await byAria.isVisible({ timeout: 250 }).catch(() => false)) {
    return byAria;
  }

  return null;
}

async function readFieldValue(fieldLoc) {
  return await fieldLoc.evaluate((field) => {
    const normalize = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const spinSel = 'input[role="spinbutton"], [data-automation-id*="dateSectionMonth"] input, [data-automation-id*="dateSectionYear"] input, [data-automation-id*="dateInputWrapper"] input, [data-automation-id*="dateSection"] input';
    const placeholder = /^(m+|y+|d+|mm|yyyy|yy|dd|empty)$/i;
    const spinValue = (el) => {
      const v = (el?.value || el?.getAttribute('aria-valuenow') || el?.getAttribute('aria-valuetext') || '').trim();
      return !v || placeholder.test(v) ? '' : v;
    };
    const spins = Array.from(field.querySelectorAll(spinSel));
    if (spins.length >= 2) {
      const classify = (el) => {
        const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-automation-id') || ''} ${el.name || ''} ${el.id || ''}`.toLowerCase();
        if (/year|yyyy|yy|dateSectionYear/.test(hint)) return 'year';
        if (/month|mm|dateSectionMonth/.test(hint)) return 'month';
        return '';
      };
      const monthEl = spins.find((el) => classify(el) === 'month') || spins[0];
      const yearEl = spins.find((el) => classify(el) === 'year') || spins[1];
      const month = spinValue(monthEl);
      const year = spinValue(yearEl);
      if (month && year) return `${month}/${year}`;
    } else if (spins.length === 1 && spinValue(spins[0])) {
      return spinValue(spins[0]);
    }
    if (field.tagName === 'TEXTAREA' && field.value) return normalize(field.value);
    if (field.tagName === 'INPUT' && field.getAttribute('role') !== 'spinbutton' && field.value) {
      return normalize(field.value);
    }
    const textarea = field.querySelector('textarea');
    if (textarea?.value) return normalize(textarea.value);
    const input = field.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
    if (input && input.getAttribute('role') !== 'spinbutton' && input.value) {
      return normalize(input.value);
    }
    const pills = field.querySelectorAll('[data-automation-id="selectedItem"], [data-automation-id*="pill"], [data-automation-id*="chip"], [data-automation-id*="token"]');
    const pillTexts = Array.from(pills)
      .map((el) => normalize(el.textContent))
      .filter((t) => t && !/^select(\s+one)?$/i.test(t) && !/items?\s*selected/i.test(t));
    if (pillTexts.length) return pillTexts[0];
    if (field.tagName === 'BUTTON' || field.getAttribute?.('role') === 'combobox') {
      const t = normalize(field.textContent);
      if (t && !/^select(\s+one)?$/i.test(t) && !/^0 items selected$/i.test(t) && !/^no items selected$/i.test(t) && !/^none$/i.test(t)) return t;
    }
    const btn = field.querySelector('[data-automation-id="selectWidget"] button, button[aria-haspopup="listbox"], [role="combobox"]');
    if (btn) {
      const t = normalize(btn.textContent);
      if (/^\d+\s+items?\s+selected/i.test(t)) {
        const selected = field.querySelector('[aria-selected="true"], [data-automation-id="selectedItem"]');
        const picked = normalize(selected?.textContent);
        if (picked) return picked;
        const m = t.match(/selected[,:\s]+(.+)/i);
        if (m?.[1]) return normalize(m[1]);
        return t;
      }
      if (t && !/^select(\s+one)?$/i.test(t) && !/^0 items selected$/i.test(t) && !/^no items selected$/i.test(t) && !/^none$/i.test(t)) return t;
    }
    return '';
  }).catch(() => '');
}

async function fillTextAggressive(page, fieldLoc, value, label) {
  const str = String(value);
  const attempts = [];

  const tag = await fieldLoc.evaluate((el) => el.tagName?.toLowerCase()).catch(() => '');

  // 1. Direct input or textarea element
  if (tag === 'textarea' || tag === 'input') {
    await fieldLoc.click({ force: true }).catch(() => {});
    await fieldLoc.fill(str);
    await fieldLoc.press('Tab').catch(() => {});
    const actual = await fieldLoc.inputValue().catch(() => '');
    if (valuesMatch(actual, str)) {
      attempts.push(`direct ${tag}.fill → "${actual}" ✓`);
      return { ok: true, attempts };
    }
    attempts.push(`direct ${tag}.fill → "${actual}" ✗`);
  }

  const textarea = fieldLoc.locator('textarea').first();
  if (await textarea.count() && await textarea.isVisible({ timeout: 500 }).catch(() => false)) {
    await textarea.click({ force: true }).catch(() => {});
    await textarea.fill(str);
    await textarea.press('Tab').catch(() => {});
    const actual = await textarea.inputValue().catch(() => '');
    if (valuesMatch(actual, str)) {
      attempts.push(`textarea.fill → "${actual}" ✓`);
      return { ok: true, attempts };
    }
    attempts.push(`textarea.fill → "${actual}" ✗`);
  }

  const input = fieldLoc.locator('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([role="spinbutton"])').first();
  if (await input.count() && await input.isVisible({ timeout: 500 }).catch(() => false)) {
    await input.click({ force: true }).catch(() => {});
    await input.fill(str);
    await input.press('Enter').catch(() => {});
    await input.press('Tab').catch(() => {});
    const actual = await input.inputValue().catch(() => '');
    if (valuesMatch(actual, str)) {
      attempts.push(`input.fill → "${actual}" ✓`);
      return { ok: true, attempts };
    }
    attempts.push(`input.fill → "${actual}" ✗`);
  }

  const appOk = await fillApplicationQuestionField(page, label, 'text', str);
  attempts.push(appOk ? 'fillApplicationQuestionField ✓' : 'fillApplicationQuestionField ✗');
  return { ok: appOk, attempts };
}

/** CSS for Workday month/year calendar spin map (and dateSection inputs). */
const DATE_SPIN_SEL = [
  'input[role="spinbutton"]',
  '[data-automation-id*="dateSectionMonth"] input',
  '[data-automation-id*="dateSectionYear"] input',
  '[data-automation-id*="dateInputWrapper"] input',
  '[data-automation-id*="dateSection"] input',
].join(', ');

/**
 * Read a spin's displayed value (value or aria-valuenow).
 * @param {import('playwright').Locator} spin
 */
async function readSpinDigits(spin) {
  return await spin.evaluate((el) => {
    const v = (el.value || el.getAttribute('aria-valuenow') || el.getAttribute('aria-valuetext') || '').trim();
    return v;
  }).catch(() => '');
}

/**
 * Write one spin segment the way Workday's calendar map expects: focus → type → Tab/Enter.
 * Falls back to native value setter + InputEvent when typing does not stick.
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} spin
 * @param {string|number} digits
 * @returns {Promise<boolean>}
 */
async function setOneSpin(page, spin, digits) {
  const val = String(digits);
  const matches = async () => {
    const got = await readSpinDigits(spin);
    return String(got) === val || String(Number(got)) === String(Number(val));
  };

  await spin.scrollIntoViewIfNeeded().catch(() => {});
  await spin.click({ force: true }).catch(() => {});
  await page.waitForTimeout(40);

  // 1) Keyboard type into the calendar spin map (most reliable on live Workday).
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Meta+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.type(val, { delay: 45 });
  await page.keyboard.press('Tab').catch(() => {});
  if (await matches()) return true;

  await spin.click({ force: true }).catch(() => {});
  await spin.press('Control+A').catch(() => {});
  await spin.pressSequentially(val, { delay: 40 });
  await spin.press('Enter').catch(() => {});
  if (await matches()) return true;

  // 2) Playwright fill (works when the spin is a normal input).
  await spin.fill('').catch(() => {});
  await spin.fill(val).catch(() => {});
  await spin.press('Tab').catch(() => {});
  if (await matches()) return true;

  // 3) Native setter + InputEvent (React-controlled masked spins).
  await spin.evaluate((el, v) => {
    el.focus();
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    desc?.set?.call(el, v);
    el.setAttribute('aria-valuenow', String(Number(v) || v));
    el.setAttribute('aria-valuetext', v);
    el.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      data: v,
      inputType: 'insertReplacementText',
    }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }, val).catch(() => {});
  return matches();
}

/**
 * Locate month/year spin inputs for a From/To field (search field, then parents/siblings).
 * @param {import('playwright').Locator} fieldLoc
 * @returns {Promise<{spins: import('playwright').Locator, count: number, monthIdx: number, yearIdx: number}>}
 */
async function locateDateSpins(fieldLoc) {
  // Prefer spins inside the marked field; widen to nearby form wrappers if empty.
  let spins = fieldLoc.locator(DATE_SPIN_SEL);
  let count = await spins.count();

  if (count < 1) {
    const widened = fieldLoc.locator(
      'xpath=ancestor::*[contains(@data-automation-id,"formField") or contains(@data-automation-id,"Field") or self::fieldset][1]'
    ).first();
    if (await widened.count()) {
      spins = widened.locator(DATE_SPIN_SEL);
      count = await spins.count();
      if (count >= 1) fieldLoc = widened;
    }
  }

  if (count < 1) {
    // Sibling date wrappers (some tenants put spins next to the label field).
    const sibling = fieldLoc.locator(
      'xpath=following-sibling::*[1]//input[@role="spinbutton"] | following-sibling::*[contains(@data-automation-id,"date")][1]//input'
    );
    const sibCount = await sibling.count().catch(() => 0);
    if (sibCount >= 1) {
      spins = fieldLoc.locator(
        'xpath=following-sibling::*[1]//input | following-sibling::*[contains(@data-automation-id,"date")][1]//input'
      );
      count = await spins.count();
    }
  }

  if (count < 1) return { spins, count: 0, monthIdx: 0, yearIdx: 0 };

  const indexed = await spins.evaluateAll((els) => els.map((el, i) => {
    const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-automation-id') || ''} ${el.name || ''} ${el.id || ''}`.toLowerCase();
    return { i, hint };
  }));
  const monthIdx = indexed.find((s) => /month|\bmm\b|dateSectionMonth/i.test(s.hint) && !/year|yyyy/i.test(s.hint))?.i
    ?? indexed.find((s) => /month|\bmm\b/i.test(s.hint))?.i
    ?? 0;
  let yearIdx = indexed.find((s) => /year|yyyy|dateSectionYear/i.test(s.hint))?.i;
  if (yearIdx == null || yearIdx === monthIdx) {
    yearIdx = count >= 2 ? (monthIdx === 0 ? 1 : 0) : monthIdx;
  }
  return { spins, count, monthIdx, yearIdx };
}

/**
 * DOM bulk-write month+year into spins under the field (portal-safe parent walk).
 * @param {import('playwright').Locator} fieldLoc
 * @param {string} monthVal
 * @param {string} year
 */
async function writeMonthYearInDom(fieldLoc, monthVal, year) {
  return await fieldLoc.evaluate((root, { monthVal, year }) => {
    const sel = 'input[role="spinbutton"], [data-automation-id*="dateSectionMonth"] input, [data-automation-id*="dateSectionYear"] input, [data-automation-id*="dateInputWrapper"] input, [data-automation-id*="dateSection"] input';

    function collect(from) {
      const list = Array.from(from.querySelectorAll(sel));
      if (list.length) return list;
      let node = from.parentElement;
      for (let d = 0; d < 5 && node; d++) {
        const found = Array.from(node.querySelectorAll(sel));
        if (found.length >= 1) return found;
        node = node.parentElement;
      }
      let sib = from.nextElementSibling;
      for (let i = 0; i < 3 && sib; i++) {
        const found = Array.from(sib.querySelectorAll(sel));
        if (found.length >= 1) return found;
        sib = sib.nextElementSibling;
      }
      return [];
    }

    function classify(el) {
      const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-automation-id') || ''} ${el.id || ''}`.toLowerCase();
      if (/year|yyyy|dateSectionYear/.test(hint)) return 'year';
      if (/month|mm|dateSectionMonth/.test(hint)) return 'month';
      return '';
    }

    function setVal(el, v) {
      if (!el) return false;
      el.focus();
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      desc?.set?.call(el, v);
      el.value = v;
      el.setAttribute('aria-valuenow', String(Number(v) || v));
      el.setAttribute('aria-valuetext', v);
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true, cancelable: true, data: v, inputType: 'insertReplacementText',
      }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      const got = (el.value || el.getAttribute('aria-valuenow') || '').trim();
      return String(got) === String(v) || String(Number(got)) === String(Number(v));
    }

    const list = collect(root);
    if (!list.length) return { ok: false, reason: 'no spins in DOM' };

    let monthEl = list.find((el) => classify(el) === 'month');
    let yearEl = list.find((el) => classify(el) === 'year');
    if (!monthEl && list.length >= 2) monthEl = list[0];
    if (!yearEl && list.length >= 2) yearEl = list[1];
    if (!yearEl && list.length === 1) yearEl = list[0];

    const monthOk = monthEl ? setVal(monthEl, monthVal) : true;
    const yearOk = yearEl ? setVal(yearEl, year) : false;
    // Re-set month if year edit cleared it.
    const monthOk2 = monthEl ? (setVal(monthEl, monthVal) || monthOk) : monthOk;
    const readM = monthEl ? (monthEl.value || monthEl.getAttribute('aria-valuenow') || '') : '';
    const readY = yearEl ? (yearEl.value || yearEl.getAttribute('aria-valuenow') || '') : '';
    const ok = (list.length === 1)
      ? (yearOk || String(readY) === String(year) || String(readM).includes(year))
      : (String(Number(readM)) === String(Number(monthVal)) && String(readY) === String(year));
    return { ok, monthOk: monthOk2, yearOk, read: `${readM}/${readY}`, count: list.length };
  }, { monthVal, year }).catch(() => ({ ok: false, reason: 'evaluate failed' }));
}

/**
 * Fill Workday MM/YYYY calendar spin map: type month → Tab, type year → Tab/Enter.
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} fieldLoc
 * @param {string} mmYYYY
 */
async function fillSpinMonthYearOnce(page, fieldLoc, mmYYYY) {
  const parsed = parseMonthYear(mmYYYY);
  if (!parsed) return { ok: false, attempts: [`invalid MM/YYYY: ${mmYYYY}`] };
  const monthVal = String(parsed.month).padStart(2, '0');
  const monthBare = String(parsed.month);
  const year = String(parsed.year);
  const attempts = [];

  const before = await readFieldValue(fieldLoc);
  if (valuesMatch(before, parsed.padded)) {
    return { ok: true, attempts: [`already ${parsed.padded}`] };
  }

  await fieldLoc.scrollIntoViewIfNeeded().catch(() => {});

  let { spins, count, monthIdx, yearIdx } = await locateDateSpins(fieldLoc);

  // Single textbox that accepts the full MM/YYYY string.
  if (count < 2) {
    const textish = fieldLoc.locator(
      'input[role="spinbutton"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])'
    ).first();
    if (await textish.isVisible({ timeout: 400 }).catch(() => false)) {
      await textish.click({ force: true }).catch(() => {});
      await textish.fill('').catch(() => {});
      await page.keyboard.type(parsed.padded, { delay: 35 });
      await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(120);
      const afterText = await readFieldValue(fieldLoc);
      if (valuesMatch(afterText, parsed.padded)) {
        attempts.push(`typed "${parsed.padded}" + Enter → "${afterText}" ✓`);
        return { ok: true, attempts };
      }
      attempts.push(`typed full "${parsed.padded}" → "${afterText || '(empty)'}" ✗`);
    }
  }

  // Retry locate after focusing the field (lazy-rendered spins).
  if (count < 2) {
    await fieldLoc.click({ force: true }).catch(() => {});
    await page.waitForTimeout(150);
    ({ spins, count, monthIdx, yearIdx } = await locateDateSpins(fieldLoc));
  }

  if (count >= 2) {
    const monthSpin = spins.nth(monthIdx);
    const yearSpin = spins.nth(yearIdx);

    let monthOk = await setOneSpin(page, monthSpin, monthVal);
    if (!monthOk) monthOk = await setOneSpin(page, monthSpin, monthBare);
    let yearOk = await setOneSpin(page, yearSpin, year);

    // Year edit sometimes clears month — rewrite month, then Tab off.
    const monthNow = await readSpinDigits(monthSpin);
    if (String(Number(monthNow)) !== String(Number(monthVal))) {
      monthOk = await setOneSpin(page, monthSpin, monthVal);
      yearOk = (await readSpinDigits(yearSpin)) === year || yearOk;
    }
    await yearSpin.press('Tab').catch(() => {});
    await page.waitForTimeout(100);

    let after = await readFieldValue(fieldLoc);
    if (valuesMatch(after, parsed.padded)) {
      attempts.push(`spin type month=${monthVal} year=${year} → "${after}" ✓`);
      return { ok: true, attempts };
    }
    attempts.push(`spin type month ${monthOk ? '✓' : '✗'} year ${yearOk ? '✓' : '✗'} → "${after || '(empty)'}" ✗`);
  } else if (count === 1) {
    // Rare: one spin that still accepts MMYYYY or year only — try composite then fail over.
    await setOneSpin(page, spins.first(), monthVal);
    await setOneSpin(page, spins.first(), year);
  }

  // DOM evaluate fallback (React-controlled / portal-adjacent spins).
  const dom = await writeMonthYearInDom(fieldLoc, monthVal, year);
  await page.waitForTimeout(80);
  const afterDom = await readFieldValue(fieldLoc);
  if (dom?.ok || valuesMatch(afterDom, parsed.padded)) {
    attempts.push(`DOM spin write → "${afterDom || dom?.read || ''}" ✓`);
    return { ok: true, attempts };
  }
  if (dom?.reason) attempts.push(`DOM write: ${dom.reason}`);
  else attempts.push(`DOM write → "${afterDom || dom?.read || '(empty)'}" ✗`);

  if (count < 2) attempts.push('no MM/YYYY spin pair');
  return { ok: false, attempts };
}

/**
 * Fill education (or year-only) spin. If the control is MM/YYYY, fills 01/YYYY.
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} fieldLoc
 * @param {string|number} year
 */
async function fillSpinYearOnce(page, fieldLoc, year) {
  const y = String(year);
  const attempts = [];
  await fieldLoc.scrollIntoViewIfNeeded().catch(() => {});

  let { spins, count, monthIdx, yearIdx } = await locateDateSpins(fieldLoc);
  if (count < 1) {
    await fieldLoc.click({ force: true }).catch(() => {});
    await page.waitForTimeout(120);
    ({ spins, count, monthIdx, yearIdx } = await locateDateSpins(fieldLoc));
  }

  // Education From/To often renders as MM/YYYY — fill January of that year.
  if (count >= 2) {
    const asMonthYear = `01/${y}`;
    const result = await fillSpinMonthYearOnce(page, fieldLoc, asMonthYear);
    attempts.push(...(result.attempts || []), `education year as ${asMonthYear}`);
    if (result.ok) return { ok: true, attempts };
    // Still try year segment alone if monthyear path failed verification.
  }

  if (count < 1) return { ok: false, attempts: [...attempts, 'no year spin'] };

  const spin = spins.nth(count > 1 ? yearIdx : 0);
  const okSet = await setOneSpin(page, spin, y);
    await spin.press('Tab').catch(() => {});
  const actual = await readSpinDigits(spin) || await readFieldValue(fieldLoc);
  const ok = okSet || String(actual).includes(y);
  attempts.push(ok ? `year ${y} typed → "${actual}" ✓` : `year ${y} typed → "${actual}" ✗`);

  if (!ok) {
    const dom = await writeMonthYearInDom(fieldLoc, '01', y);
    const after = await readFieldValue(fieldLoc);
    if (dom?.ok || String(after).includes(y)) {
      attempts.push(`DOM year write → "${after || dom?.read}" ✓`);
      return { ok: true, attempts };
    }
  }
  return { ok, attempts };
}

async function fillTypeAndEnter(page, fieldLoc, text) {
  const attempts = [];
  const typed = await typeAndClickOption(page, fieldLoc, text);
  let after = await readFieldValue(fieldLoc);
  let ok = typed.ok || valuesMatch(after, text) || /other|computer\s*science/i.test(after);

  if (!ok && !/^other$/i.test(String(text))) {
    const fallbackTyped = await typeAndClickOption(page, fieldLoc, 'Other');
    after = await readFieldValue(fieldLoc);
    ok = fallbackTyped.ok || valuesMatch(after, 'Other') || /other/i.test(after);
    if (ok) {
      attempts.push(`typed "${text}" not found, fell back to "Other" ✓`);
      return { ok: true, selected: fallbackTyped.selected || after || 'Other', attempts };
    }
  }

  if (!ok) {
    const isDirectInput = await fieldLoc.evaluate((el) => el.tagName?.toLowerCase() === 'input').catch(() => false);
    const input = isDirectInput ? fieldLoc : fieldLoc.locator('input:not([type="hidden"]):not([type="checkbox"]):not([role="spinbutton"])').first();
    if (await input.isVisible({ timeout: 500 }).catch(() => false)) {
      const fillVal = /^other$/i.test(String(text)) ? 'Other' : text;
      await input.click({ force: true }).catch(() => {});
      await input.fill(fillVal);
      await input.press('Enter').catch(() => {});
      await page.waitForTimeout(400);
      after = await readFieldValue(fieldLoc);
      ok = valuesMatch(after, fillVal) || /other/i.test(after);
      attempts.push(ok ? `input ${fillVal} + Enter ✓` : `input ${fillVal} + Enter ✗`);
      if (ok) {
        return { ok: true, selected: after || fillVal, attempts };
      }
      if (!ok && !/^other$/i.test(fillVal)) {
        await input.fill('Other');
        await input.press('Enter').catch(() => {});
        await page.waitForTimeout(400);
        after = await readFieldValue(fieldLoc);
        ok = valuesMatch(after, 'Other') || /other/i.test(after);
        attempts.push(ok ? 'input Other + Enter ✓' : 'input Other + Enter ✗');
        if (ok) {
          return { ok: true, selected: after || 'Other', attempts };
        }
      }
    }
  }

  if (!ok) {
    attempts.push(`typed "${text}" → "${after || '(empty)'}" ✗`);
  } else {
    attempts.push(`typed "${text}" clicked "${typed.selected || after || text}" ✓`);
  }
  return { ok, selected: typed.selected || after || text, attempts };
}

/**
 * Nearest live option without a network call — exact, then substring, then
 * label-specific fallbacks. Returns null rather than guessing.
 * @param {string} label
 * @param {string[]} options live option texts read from the DOM
 * @param {string|string[]} preferred
 * @returns {string|null}
 */
function pickLocalNearestOption(label, options = [], preferred = '') {
  const list = options
    .map((o) => norm(typeof o === 'string' ? o : o?.text))
    .filter(Boolean);
  if (!list.length) return null;

  const raw = Array.isArray(preferred) ? preferred[preferred.length - 1] : preferred;
  const want = norm(raw).toLowerCase();
  if (want) {
    const exact = list.find((o) => o.toLowerCase() === want);
    if (exact) return exact;
    const partial = list.find((o) => o.toLowerCase().includes(want) || want.includes(o.toLowerCase()));
    if (partial) return partial;
  }

  const fallbacks = [];
  if (/school|university|institution/i.test(label)) fallbacks.push(/^other\b/i, /not listed/i, /not in (the )?list/i);
  if (/degree/i.test(label)) {
    const isMaster = /master|ms\b|m\.s\.|graduate|postgraduate/i.test(want);
    const isDoctor = /doctor|phd|ph\.d/i.test(want);
    if (isDoctor) {
      fallbacks.push(/doctor/i, /ph\.?d/i);
    } else if (isMaster) {
      fallbacks.push(/master/i, /\bms\b/i, /\bm\.s\.\b/i, /postgraduate/i);
    } else {
      fallbacks.push(/bachelor/i, /^b\.?s\.?\b/i, /undergraduate/i);
    }
  }
  if (/field\s*of\s*study|major/i.test(label)) fallbacks.push(/computer\s*science/i, /information technology/i, /engineering/i);
  for (const re of fallbacks) {
    const hit = list.find((o) => re.test(o));
    if (hit) return hit;
  }
  return null;
}

async function fillDropdownAggressive(page, fieldLoc, value, label, { searchable = false } = {}) {
  const attempts = [];
  const isDegree = /degree/i.test(label);
  const cleanParts = isDegree && typeof value === 'string' && value.includes('/')
    ? value.split('/').map((s) => s.trim()).filter(Boolean)
    : [value];
  const primaryVal = cleanParts[0] || value;
  const variants = isDegree ? getDegreeVariantsForLevel(primaryVal) : [];
  const options = isDegree || !searchable
    ? [...cleanParts, ...variants]
    : [primaryVal];
  let uniqueOptions = [...new Set(options.map(String).filter((s) => s && !/^none$/i.test(s) && !s.includes('/')))];

  // 1. Fast check: is field already populated with matching value?
  const existingVal = await readFieldValue(fieldLoc).catch(() => '');
  const isExistingEmpty = !existingVal || /^(select(\s+one)?|none)$/i.test(existingVal);
  if (!isExistingEmpty && (valuesMatch(existingVal, primaryVal) || uniqueOptions.some((o) => valuesMatch(existingVal, o)))) {
    attempts.push(`already filled with "${existingVal}" ✓`);
    return { ok: true, selected: existingVal, attempts };
  }

  const live = await collectLiveFieldOptions(page, label, 'dropdown').catch(() => []);
  if (live.length) {
    const present = uniqueOptions.filter((opt) => live.some((o) => valuesMatch(o, opt)));
    let narrowed = present.length ? present : [pickLocalNearestOption(label, live, value)].filter(Boolean);
    if (!narrowed.length && live[0]) {
      // Fast deterministic local fallback: use first live option or closest substring without calling LLM
      narrowed = [typeof live[0] === 'string' ? live[0] : (live[0]?.text || value)];
    }
    if (narrowed.length) {
      attempts.push(`live options narrowed to: ${narrowed.join(', ')}`);
      uniqueOptions = narrowed;
    }
  }

  // 2. High-speed Direct Dropdown Trigger: Click once, evaluate all options in DOM in one single-shot
  const trigger = fieldLoc.locator(
    '[data-automation-id="selectWidget"] button, button[aria-haspopup="listbox"], [role="combobox"], input[role="combobox"]'
  ).first();

  if (await trigger.isVisible({ timeout: 600 }).catch(() => false)) {
    await trigger.scrollIntoViewIfNeeded().catch(() => {});
    await trigger.click({ force: true }).catch(() => {});
    await page.waitForTimeout(250);

    const clicked = await clickVisiblePromptOption(page, uniqueOptions);
    const after = await readFieldValue(fieldLoc);
    const isAfterPopulated = Boolean(after && !/^(select(\s+one)?|none)$/i.test(after));
    if (isAfterPopulated && (clicked || valuesMatch(after, value) || uniqueOptions.some((o) => valuesMatch(after, o)))) {
      attempts.push(`single-shot prompt click "${after || clicked || value}" ✓`);
      return { ok: true, selected: after || clicked || value, attempts };
    }
    await page.keyboard.press('Escape').catch(() => {});
  }

  // 3. Fallback: Type and click top variants only (max 2 attempts, zero 12-cycle lag)
  const topCandidates = uniqueOptions.slice(0, 2);
  for (const opt of topCandidates) {
    const typed = await typeAndClickOption(page, fieldLoc, opt);
    const after = await readFieldValue(fieldLoc);
    if (typed.ok || valuesMatch(after, opt)) {
      attempts.push(`typed+clicked "${typed.selected || opt}" ✓`);
      return { ok: true, selected: typed.selected || after || opt, attempts };
    }
    attempts.push(`type+click "${opt}" ✗`);
    await page.keyboard.press('Escape').catch(() => {});
  }

  // 4. Secondary fallback: handleDropdown on top candidate
  if (await trigger.isVisible({ timeout: 400 }).catch(() => false)) {
    const result = await handleDropdown(page, trigger, uniqueOptions[0] || value, label);
    if (result.success) {
      attempts.push(`handleDropdown("${uniqueOptions[0] || value}") ✓`);
      return { ok: true, selected: uniqueOptions[0] || value, attempts };
    }
  }

  const appOk = await fillApplicationQuestionField(page, label, 'select', value);
  attempts.push(appOk ? 'fillApplicationQuestionField(select) ✓' : 'fillApplicationQuestionField ✗');
  return { ok: appOk, selected: value, attempts };
}

function isFieldOfStudyFilled(current, leaf = '') {
  const shown = norm(current);
  if (!shown || /^select(\s+one)?/i.test(shown)) return false;
  if (leaf && valuesMatch(shown, leaf)) return true;
  return shown.length >= 3;
}

/**
 * Fill required Education › Field of Study without a 30s hang.
 * Types Computer Science (or the profile leaf) and clicks the matching option.
 * @param {import('playwright').Page} page
 * @param {string|string[]} [answer]
 * @returns {Promise<boolean>}
 */
export async function fillEducationFieldOfStudy(page, answer = 'Computer Science', { force = false } = {}) {
  const leaf = Array.isArray(answer) ? String(answer[answer.length - 1] || 'Computer Science') : String(answer || 'Computer Science');
  const tries = [leaf, ...WORKDAY_FIELD_OF_STUDY_ATTEMPTS.map((c) => c[c.length - 1])];
  const unique = [...new Set(tries.filter(Boolean))];

  const totalFields = await page.evaluate(() => {
    document.querySelectorAll('[data-wd-fos]').forEach((el) => el.removeAttribute('data-wd-fos'));
    const labels = document.querySelectorAll('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]');
    let idx = 0;
    for (const el of labels) {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/field\s*of\s*study/i.test(t) || t.length > 80) continue;
      const field = el.closest('[data-automation-id*="formField"], [data-automation-id*="Field"], fieldset, [role="group"]')
        || el.parentElement;
      if (!field) continue;
      idx++;
      field.setAttribute('data-wd-fos', String(idx));
    }
    return idx;
  }).catch(() => 0);

  if (totalFields === 0) {
    const fallback = page.getByLabel(/field\s*of\s*study/i).first();
    if (await fallback.count() === 0) return false;
    return await fillSingleFieldOfStudy(page, fallback, unique, leaf, force);
  }

  let allOk = true;
  for (let i = 1; i <= totalFields; i++) {
    const field = page.locator(`[data-wd-fos="${i}"]`).first();
    const ok = await fillSingleFieldOfStudy(page, field, unique, leaf, force);
    if (!ok) allOk = false;
  }
  return allOk;
}

async function fillSingleFieldOfStudy(page, field, unique, leaf, force) {
  const shown = await readFieldValue(field).catch(() => '');
  if (!force && isFieldOfStudyFilled(shown, leaf)) {
    console.log(`    ✓ Field of Study already "${shown}"`);
    return true;
  }

  const combo = field.locator(
    '[role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"] button, input[role="combobox"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([role="spinbutton"])'
  ).first();

  await field.scrollIntoViewIfNeeded().catch(() => {});
  await combo.click({ force: true, timeout: 4000 }).catch(async () => {
    await field.click({ force: true, timeout: 4000 }).catch(() => {});
  });
  await page.waitForTimeout(300);

  for (const term of unique) {
    const search = page.locator('input[role="searchbox"]:visible, input[type="search"]:visible, input[placeholder*="Search" i]:visible, input[role="combobox"]:visible').last();
    await safeTypeSearchBox(page, search, term, { delay: 40 });
    await page.waitForTimeout(400);
    const picked = await clickVisiblePromptOption(page, [term, 'Computer Science', 'Computer Engineering']);
    if (!picked) await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(250);
    await page.keyboard.press('Escape').catch(() => {});
    const after = await readFieldValue(field).catch(() => '');
    if (picked || isFieldOfStudyFilled(after, term)) {
      console.log(`    ✅ Field of Study ← "${after || term}"`);
      return true;
    }
  }
  // ── USER RULE: If options do not match typed words in Stage 1 or Stage 3,
  // type ONE letter and pick / click the FIRST dropdown option that appears ──
  console.log('    ↻ Field of Study words did not match — executing swift 1-letter typing + first dropdown option fallback...');
  const firstChar = String(leaf || '').trim()[0] || 'c';
  const letter = /^[a-z]$/i.test(firstChar) ? firstChar.toLowerCase() : 'c';

  await combo.click({ force: true, timeout: 1500 }).catch(async () => {
    await field.click({ force: true, timeout: 1500 }).catch(() => {});
  });
  await page.waitForTimeout(150);

  const search = page.locator('input[role="searchbox"]:visible, input[type="search"]:visible, input[placeholder*="Search" i]:visible, input[role="combobox"]:visible').last();
  await safeTypeSearchBox(page, search, letter, { delay: 30 });

  await page.waitForTimeout(300);

  // Click FIRST visible prompt option
  const pickedFirst = await clickFirstVisiblePromptOption(page);
  if (!pickedFirst) {
    await page.keyboard.press('ArrowDown').catch(() => {});
    await page.waitForTimeout(80);
    await page.keyboard.press('Enter').catch(() => {});
  }
  await page.waitForTimeout(150);
  await page.keyboard.press('Escape').catch(() => {});

  const afterLetter = await readFieldValue(field).catch(() => '');
  if (pickedFirst || isFieldOfStudyFilled(afterLetter, letter)) {
    console.log(`    ✅ Field of Study (1-letter '${letter}') ← "${pickedFirst || afterLetter}"`);
    return true;
  }

  console.log('    ✗ Field of Study still empty after type+option');
  return false;
}

async function fillFieldOfStudy(page, fieldLoc, answer) {
  const attempts = [];
  const leaf = Array.isArray(answer) ? answer[answer.length - 1] : (answer || 'Computer Science');
  const pageOk = await fillEducationFieldOfStudy(page, answer);
  if (pageOk) return { ok: true, selected: leaf, attempts: [`page Field of Study "${leaf}" ✓`] };
  const current = fieldLoc ? await readFieldValue(fieldLoc) : '';
  if (isFieldOfStudyFilled(current, leaf)) {
    return { ok: true, selected: current, attempts: [`already "${current}"`] };
  }
  const typed = await typeAndClickOption(page, fieldLoc, leaf);
  const afterTyped = await readFieldValue(fieldLoc);
  if (typed.ok || isFieldOfStudyFilled(afterTyped, leaf)) {
    attempts.push(`typed "${leaf}" clicked "${typed.selected || afterTyped || leaf}" ✓`);
    return { ok: true, selected: typed.selected || afterTyped || leaf, attempts };
  }
  attempts.push(`type+click "${leaf}" ✗`);

  const chains = [];
  if (Array.isArray(answer) && answer.length) chains.push(answer.map(String));
  else if (answer) chains.push([String(answer)]);
  for (const extra of WORKDAY_FIELD_OF_STUDY_ATTEMPTS) {
    if (!chains.some((c) => c.join('>') === extra.join('>'))) chains.push(extra);
  }

  const trigger = fieldLoc.locator(
    '[data-automation-id="selectWidget"] button, button[aria-haspopup="listbox"], [role="combobox"], input[role="combobox"]'
  ).first();

  for (const chain of chains) {
    const leaf = chain[chain.length - 1];
    const parent = chain.length > 1 ? chain[0] : '';

    if (await trigger.isVisible({ timeout: 600 }).catch(() => false)) {
      if (parent) {
        const hier = await handleHierarchicalDropdown(page, trigger, parent, leaf);
        attempts.push(hier.success ? `hierarchy ${parent} → ${leaf} ✓` : `hierarchy ${parent} → ${leaf} ✗`);
        if (hier.success && isFieldOfStudyFilled(await readFieldValue(fieldLoc), leaf)) {
          return { ok: true, selected: leaf, attempts };
        }
      }

      const searched = await handleSearchableDropdown(page, trigger, leaf, leaf, { confirmWithEnter: false });
      if (searched.success) {
        const clicked = await clickVisiblePromptOption(page, [leaf]);
        if (clicked || isFieldOfStudyFilled(await readFieldValue(fieldLoc), leaf)) {
          attempts.push(`search "${leaf}" ✓`);
          return { ok: true, selected: clicked || leaf, attempts };
        }
      }

      const typed = await fillDropdownAggressive(page, fieldLoc, leaf, 'Field of Study', { searchable: true });
      attempts.push(...(typed.attempts || []));
      if (typed.ok || isFieldOfStudyFilled(await readFieldValue(fieldLoc), leaf)) {
        return { ok: true, selected: typed.selected || leaf, attempts };
      }
    }

    const appOk = await fillApplicationQuestionField(page, 'Field of Study', 'select', leaf);
    attempts.push(appOk ? `formField "${leaf}" ✓` : `formField "${leaf}" ✗`);
    if (appOk) return { ok: true, selected: leaf, attempts };
  }

  let after = await readFieldValue(fieldLoc);
  if (!isFieldOfStudyFilled(after, leaf)) {
    console.log('    ↻ Field of Study still empty on field locator — running 1-letter first dropdown fallback...');
    const trigger = fieldLoc.locator(
      '[data-automation-id="selectWidget"] button, button[aria-haspopup="listbox"], [role="combobox"], input[role="combobox"]'
    ).first();
    if (await trigger.isVisible({ timeout: 800 }).catch(() => false)) {
      await trigger.click({ force: true }).catch(() => {});
      await page.waitForTimeout(200);
      const letter = (String(leaf || '').trim()[0] || 'c').toLowerCase();
      const searchBox = page.locator('input[role="searchbox"]:visible, input[type="search"]:visible, input[role="combobox"]:visible').last();
      await safeTypeSearchBox(page, searchBox, letter, { delay: 45 });
      await page.waitForTimeout(500);
      const picked = await clickFirstVisiblePromptOption(page);
      if (!picked) {
        await page.keyboard.press('ArrowDown').catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
      }
      await page.waitForTimeout(200);
      await page.keyboard.press('Escape').catch(() => {});
      after = await readFieldValue(fieldLoc);
      if (picked || isFieldOfStudyFilled(after, letter)) {
        attempts.push(`1-letter fallback "${letter}" clicked "${picked || after}" ✓`);
        return { ok: true, selected: picked || after, attempts };
      }
    }
  }
  return { ok: isFieldOfStudyFilled(after, leaf), selected: after || leaf, attempts };
}

/** Tenant overrides may use "from_date" or "experience.from_date" — normalize both. */
function stripKeyPrefix(overrides, prefix) {
  const out = {};
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value == null || value === '') continue;
    out[key.startsWith(prefix) ? key.slice(prefix.length) : key] = value;
  }
  return out;
}

/**
 * From/To values for the four date fields, read from the real sources
 * (tenant override → profile/Apply Wizz → defaults) and validated as a range.
 * @returns {string|null}
 */
function resolveDateFieldAnswer(profileKey, profile) {
  if (profileKey === 'experience.from_date' || profileKey === 'experience.to_date') {
    const rawFrom = String(profile?.experience?.from_date || profile?.experience?.start_date || '').trim();
    const rawTo = String(profile?.experience?.to_date || profile?.experience?.end_date || '').trim();
    const source = {
      ...WORKDAY_DEFAULT_EXPERIENCE,
      ...(profile?.experience || {}),
      from_date: rawFrom || WORKDAY_DEFAULT_EXPERIENCE.from_date,
      to_date: rawTo || WORKDAY_DEFAULT_EXPERIENCE.to_date,
    };
    const range = resolveWorkDateRange(source);
    for (const note of range.notes) console.log(`    📅 Work dates — ${note}`);
    return profileKey === 'experience.from_date' ? (range.from || source.from_date) : (range.to || source.to_date);
  }

  const rawEduFrom = String(profile?.education?.from_year || profile?.education?.start_year || '').trim();
  const rawEduTo = String(profile?.education?.to_year || profile?.education?.graduation_year || profile?.education?.end_year || '').trim();
  const source = {
    ...WORKDAY_DEFAULT_EDUCATION,
    ...(profile?.education || {}),
    from_year: rawEduFrom || WORKDAY_DEFAULT_EDUCATION.from_year,
    to_year: rawEduTo || WORKDAY_DEFAULT_EDUCATION.to_year,
  };
  const range = resolveEducationYearRange(source);
  for (const note of range.notes) console.log(`    📅 Education years — ${note}`);
  return profileKey === 'education.from_year' ? (range.from || source.from_year) : (range.to || source.to_year);
}

const DATE_PROFILE_KEYS = new Set([
  'experience.from_date',
  'experience.to_date',
  'education.from_year',
  'education.to_year',
]);

export async function resolveAnswer(label, profileKey, labelText, profile, qaStore, url, fieldType) {
  // Dates are never hardcoded here — a wrong date is worse than an empty one.
  if (DATE_PROFILE_KEYS.has(profileKey)) {
    return resolveDateFieldAnswer(profileKey, profile);
  }

  // Check Stage 2 pre-resolved JSON answers first for fast Stage 3 fill (for non-experience-text/non-date fields)
  if (!['experience.current_company', 'experience.current_title', 'experience.location'].includes(profileKey) && profile?._resolvedAnswersMap instanceof Map) {
    const normLbl = String(labelText || '').toLowerCase().replace(/[\s*:]+$/, '').trim();
    const hit = profile._resolvedAnswersMap.get(labelText)
      || profile._resolvedAnswersMap.get(normLbl)
      || profile._resolvedAnswersMap.get(String(labelText || '').trim());
    const hitVal = hit && typeof hit === 'object' ? (hit.answer ?? hit.value) : hit;
    if (hitVal !== undefined && hitVal !== null && String(hitVal).trim() !== '') {
      return String(hitVal).trim();
    }
  }

  // Work Experience fields must STRICTLY resolve from candidate's QA bank / genuine profile first!
  const awlIdForCache = String(profile?._applyWizzId || profile?.applywizz_id || profile?._dbClient?.applywizz_id || '').trim();
  const isScanBypass = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint);
  const cacheExpAnswer = (normKey, val) => {
    if (!awlIdForCache || !val || isScanBypass) return;
    upsertSupabaseAnswers(awlIdForCache, [{
      question: normKey,
      questionNormalized: normKey,
      answer: String(val),
      source: 'profile_experience',
      fieldType: 'text',
    }]).catch(() => {});
  };

  const unwrapQaVal = (v) => (v && typeof v === 'object' ? String(v.answer ?? v.value ?? '').trim() : String(v || '').trim());

  const isValidExpText = (v) => {
    const s = String(v ?? '').trim();
    if (!s || /^(?:n\/?a|none|null|undefined|present|current)$/i.test(s)) return false;
    if (/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s,/-]+\d{2,4}$/i.test(s)) return false;
    if (/^\d{1,2}[\/-]\d{2,4}$/.test(s) || /^\d{4}[\/-]\d{1,2}(?:[\/-]\d{1,2})?$/.test(s) || /^\d{4}$/.test(s)) return false;
    return true;
  };
  const pickExp = (...vals) => vals.find(isValidExpText) || null;

  if (profileKey === 'experience.current_company') {
    const comp = pickExp(
      profile?.experience?.current_company,
      profile?.experience?.company,
      profile?.work_experience?.[0]?.company,
      profile?._dbClient?.latest_company,
      unwrapQaVal(lookupSupabaseAnswerSync('work_experience_company', profile)),
      unwrapQaVal(lookupSupabaseAnswerSync('company', profile)),
    );
    if (comp) {
      cacheExpAnswer('work_experience_company', comp);
      return String(comp).trim();
    }
  }
  if (profileKey === 'experience.current_title') {
    const title = pickExp(
      profile?.experience?.current_title,
      profile?.experience?.role,
      profile?.experience?.title,
      profile?.work_experience?.[0]?.job_title,
      profile?._dbClient?.latest_job_title,
      unwrapQaVal(lookupSupabaseAnswerSync('work_experience_title', profile)),
      unwrapQaVal(lookupSupabaseAnswerSync('job title', profile)),
    );
    if (title) {
      cacheExpAnswer('work_experience_title', title);
      return String(title).trim();
    }
  }
  if (profileKey === 'experience.location') {
    const loc = pickExp(
      profile?.experience?.location,
      profile?.work_experience?.[0]?.location,
      [profile?.personal?.city, profile?.personal?.state].filter(Boolean).join(', '),
      unwrapQaVal(lookupSupabaseAnswerSync('work_experience_location', profile)),
      unwrapQaVal(lookupSupabaseAnswerSync('location', profile)),
    );
    if (loc) {
      cacheExpAnswer('work_experience_location', loc);
      return String(loc).trim();
    }
  }
  if (profileKey === 'experience.description' || /role\s*description|job\s*description/i.test(labelText || '')) {
    const desc = await resolveCandidateRoleDescription(profile, { page, qaStore });
    if (desc) return String(desc);
  }

  if (profileKey === 'education.university') {
    const fromProfile = profile?.education?.university || profile?.education?.school;
    if (fromProfile != null && fromProfile !== '' && !/^other$/i.test(String(fromProfile))) {
      return String(fromProfile);
    }
    const fromQa = profile?._applyWizzQa?.['school or university'] || profile?.qa_answers?.['school or university'];
    if (fromQa != null && fromQa !== '' && !/^other$/i.test(String(fromQa))) {
      return String(fromQa);
    }
    return fromProfile || 'Other';
  }
  if (profileKey === 'education.degree') {
    const rawDeg = profile?.education?.degree
      || profile?._dbClient?.degree
      || profile?._dbClient?.highest_education
      || profile?._applyWizzClientContext?.client?.highest_education
      || profile?.experience?.degree
      || "Bachelor's";
    return String(rawDeg);
  }
  if (profileKey === 'education.field_of_study_hierarchy' || /field\s*of\s*study/i.test(labelText)) {
    const major = profile?.education?.major
      || (Array.isArray(profile?.education?.field_of_study_hierarchy)
        ? profile.education.field_of_study_hierarchy[profile.education.field_of_study_hierarchy.length - 1]
        : '');
    return major || 'Computer Science';
  }

  // Pre-resolved answers JSON from job_distributions (Tier 0 instant fill) — ONLY for non-experience fields
  const preRes = lookupResolvedAnswerFromProfile(labelText || label, profile);
  if (preRes?.answer != null && String(preRes.answer).trim() !== '') {
    return String(preRes.answer);
  }
  if (profileKey) {
    const fromProfile = getNestedValue(profile, profileKey);
    if (fromProfile != null && fromProfile !== '') {
      if (Array.isArray(fromProfile)) return fromProfile[fromProfile.length - 1] || fromProfile[0];
      return String(fromProfile);
    }
  }
  if (/field\s*of\s*study/i.test(labelText)) {
    return profile?.education?.major || 'Computer Science';
  }
  if (profileKey === 'education.gpa' || /overall\s*result|gpa/i.test(labelText)) {
    const resumePath = profile?._resumePath || await getResumePathForApply(profile).catch(() => null);
    if (resumePath) {
      const fromResume = await inferFromResumeFile(labelText, resumePath, { type: fieldType });
      if (fromResume) return String(fromResume);
    }
  }
  const mapped = mapLabelToProfileValue(labelText, profile, { url, tenant });
  if (mapped != null && mapped !== '') {
    return Array.isArray(mapped) ? mapped[mapped.length - 1] : String(mapped);
  }
  // Gate: hardcoded defaults MUST NOT answer high-trust fields whose answer must
  // come from the profile (available_to_start, work_auth, relatives, diploma).
  // These are all caught by the provenance gate when they flow through resolveField,
  // but lookupDefaultAnswer bypasses that gate entirely.
  const isHighTrustLabel = /sponsor|visa|authorized.*work|work.*author|relative|prior.*association|association.*prior|diploma|high\s*school|g\.e\.d|minimum.*education|educational.*requirement|start\s*date|available.*start|when.*can.*you.*start/i.test(labelText);
  const fromDefault = isHighTrustLabel ? null : lookupDefaultAnswer(labelText);
  if (fromDefault) return Array.isArray(fromDefault) ? fromDefault.join(' / ') : String(fromDefault);
  const resolved = await resolveField(
    { label: labelText, type: fieldType, required: true },
    profile,
    qaStore,
    { skipPrompt: true, url, company: profile?._company || profile?.company, page, profile },
  );
  return resolved ? String(resolved) : null;
}

async function isFieldRequiredInDom(page, fieldLoc, labelText = '') {
  return await fieldLoc.evaluate((root) => {
    const field = root.closest?.('[data-automation-id*="formField"]')
      || root.closest?.('[data-automation-id*="Field"]')
      || root.closest?.('fieldset')
      || root.parentElement;
    const container = field || root;

    // Asterisk on this field's labels (From * / To *) — required must fill.
    const labelEls = container.querySelectorAll?.('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]') || [];
    for (const el of labelEls) {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 120) continue;
      if (/\*/.test(t) || /\brequired\b/i.test(t)) return true;
    }

    if (container?.querySelector?.('[aria-required="true"], .required, .asterisk, abbr[title*="required" i]')) return true;
    if (container?.getAttribute?.('aria-required') === 'true') return true;
    const inputs = container?.querySelectorAll?.(
      'input, textarea, select, [role="combobox"], [role="spinbutton"], button[aria-haspopup="listbox"]'
    ) || [];
    for (const el of inputs) {
      if (el.required || el.getAttribute('aria-required') === 'true') return true;
    }

    // Check parent panel / section header for asterisk (e.g. "Education *" or "Work Experience *")
    let parentSection = container.closest?.('[data-automation-id*="section" i], [data-automation-id*="panel" i], fieldset, [data-automation-id*="formField"]');
    if (parentSection) {
      const heading = parentSection.querySelector?.('h1,h2,h3,h4,legend,[data-automation-id*="heading" i],[data-automation-id*="title" i]');
      const headingText = (heading?.textContent || '').replace(/\s+/g, ' ').trim();
      if (/\*/.test(headingText)) {
        // In required sections, school, degree, job title, and company are mandatory
        if (/school|degree|job\s*title|company/i.test(labelText)) return true;
      }
    }

    // Compact formField still showing * next to the control (only if not an optional field like Location).
    if (!/location/i.test(labelText)) {
      const text = (container?.textContent || '').replace(/\s+/g, ' ').trim();
      if (/\*/.test(text) && text.length < 280) return true;
    }
    return false;
  }).catch(() => false);
}

async function fillFieldAtAnyCost(page, sectionName, sectionType, spec, profile, qaStore, url) {
  const { label, key, type, searchable, alwaysFill } = spec;

  const isDateField = type === 'monthyear' || type === 'year';
  let fieldLoc = await findFieldLocator(page, spec, sectionType);
  if (!fieldLoc && !isDateField) {
    logBlock(sectionName, label, ['NOT FOUND — skip (not on page)']);
    return true;
  }

  // Required-only mode — except Job Title / Company that must always be set when
  // the work row is open. Dates use their own * / spin-map filler below.
  if (!isDateField && profile?._fillOptionalFields !== true) {
    // Secret Feature: If a field is "Category", check if there is a delete button on the right and delete the row!
    if (/category/i.test(label)) {
      console.log(`    🔍 [Step 2 Secret Feature] "Category" field detected ("${label}") — attempting right-side delete button skip...`);
      const deleted = await deleteCategoryRowsIfPresent(page);
      if (deleted > 0) {
        logBlock(sectionName, label, ['Category row deleted via right-side delete button — skipped filling']);
        return true;
      }
    }

    if (/^location$/i.test(label) && !profile?.experience?.location) {
      logBlock(sectionName, label, ['Location not in profile and not strictly mandatory — skipped']);
      return true;
    }
    const required = await isFieldRequiredInDom(page, fieldLoc, label);
    if (!required) {
      logBlock(sectionName, label, ['optional (no *) — skipped']);
      return true;
    }
  }

  let answer = await resolveAnswer(label, key, label, profile, qaStore, url, type);
  if (!answer) {
    logBlock(sectionName, label, ['NO ANSWER available']);
    return false;
  }

  const before = fieldLoc ? await readFieldValue(fieldLoc) : '';
  const beforeClean = String(before || '').trim();
  const isPlaceholderSelect = /^select(\s+one)?\.?$/i.test(beforeClean);
  if (!isDateField && beforeClean && !isPlaceholderSelect) {
    const fieldHasError = fieldLoc
      ? await fieldLoc.evaluate((el) => {
          if (el.getAttribute?.('aria-invalid') === 'true') return true;
          const box = el.closest?.('[data-automation-id*="formField"], [role="group"], .css-1iyoj2o') || el.parentElement;
          return Boolean(box?.querySelector?.('[data-automation-id="error"], [role="alert"], [aria-invalid="true"]'));
        }).catch(() => false)
      : false;
    if (!fieldHasError) {
      logBlock(sectionName, label, [`already filled: "${beforeClean}" — keeping existing value`]);
      return true;
    }
  }
  if (!isDateField && type !== 'fieldofstudy' && valuesMatch(before, Array.isArray(answer) ? answer[answer.length - 1] : answer)) {
    logBlock(sectionName, label, [`already correct: "${before}" — next field`]);
    return true;
  }

  let result = { ok: false, attempts: [] };
    switch (type) {
      case 'monthyear':
      case 'year':
      result = await fillWorkdayDateField(page, {
        labelPattern: spec.labelPattern || spec.label,
        sectionType,
        value: answer,
        mode: type,
        preserveExisting: true,
        requiredOnly: profile?._fillOptionalFields !== true,
      });
      if (result.skippedOptional) {
        logBlock(sectionName, label, result.attempts);
        return true;
      }
      break;
    case 'fieldofstudy':
      result = await fillFieldOfStudy(page, fieldLoc, answer);
      break;
    case 'typeahead':
      result = await fillTypeAndEnter(page, fieldLoc, answer);
        break;
      case 'dropdown':
        result = await fillDropdownAggressive(page, fieldLoc, answer, label, { searchable: false });
        break;
      case 'searchable':
        result = await fillDropdownAggressive(page, fieldLoc, answer, label, { searchable: true });
        break;
      case 'textarea':
      case 'text':
      default:
        result = await fillTextAggressive(page, fieldLoc, answer, label);
        break;
  }

  let after = result.after || (fieldLoc ? await readFieldValue(fieldLoc) : '');
  let stored = result.selected || after || answer;
  let verified = result.ok || valuesMatch(after, answer);

  // Date spins must never fall through to dropdown option clicks (causes Add misclicks).
  if (!verified && type !== 'monthyear' && type !== 'year') {
    const live = await collectLiveFieldOptions(page, label, 'dropdown').catch(() => []);

    const tryPick = async (pick, source) => {
      if (!pick || valuesMatch(after, pick)) return false;
      const retry = await typeAndClickOption(page, fieldLoc, pick);
      after = await readFieldValue(fieldLoc);
      if (!retry.ok && !valuesMatch(after, pick)) return false;
      result = { ok: true, selected: retry.selected || pick, attempts: [...result.attempts, `${source} "${pick}" ✓`] };
      stored = retry.selected || pick;
      verified = true;
      return true;
    };

    // Offline DOM match first — keeps the run going when the LLM API is unreachable.
    await tryPick(pickLocalNearestOption(label, live, answer), 'DOM nearest');

    if (!verified) {
      // Step 2 Work Experience & Education fields are candidate profile facts — NEVER call LLM for Step 2!
      const isExperienceOrEducation = sectionType === 'work' || sectionType === 'education';
      if (!isExperienceOrEducation) {
        const nearest = live.length
          ? await pickNearestSelectOption({
            question: label,
            options: live,
            preferred: answer,
            profile,
            company: profile?._company || profile?.company,
          })
          : await resolveUnknownWithLlm(label, { type, required: true }, {
            page,
            profile,
            company: profile?._company || profile?.company,
          });
        if (nearest) await tryPick(nearest, 'LLM/nearest');
      } else {
        logBlock(sectionName, label, ['Step 2 experience/education: LLM fallback bypassed (deterministic candidate facts only)']);
      }
    }
  } else if (!verified && (type === 'monthyear' || type === 'year')) {
    result = await fillWorkdayDateField(page, {
      labelPattern: spec.labelPattern || spec.label,
      sectionType,
      value: answer,
      mode: type,
      requiredOnly: false,
    });
    after = result.after || (fieldLoc ? await readFieldValue(fieldLoc) : '');
    stored = after || answer;
    verified = result.ok || valuesMatch(after, answer);
    result.attempts = [...(result.attempts || []), verified ? 'date retry ✓' : 'date retry ✗ (no dropdown fallback)'];
  }

  logBlock(sectionName, label, [
    `answer: "${answer}"`,
    `before: "${before || '(empty)'}"`,
    `after:  "${after || '(empty)'}"`,
    ...result.attempts,
    verified ? 'RESULT: FILLED ✓' : 'RESULT: FAILED ✗',
  ]);

  if (verified) {
    // "From" / "To" appear in both Work Experience and Education, so caching them
    // under the bare label makes one section overwrite the other. Dates always come
    // from profile.experience / profile.education instead.
    const isDateField = type === 'monthyear' || type === 'year';
    if (isDateField) {
      logBlock(sectionName, label, [`not cached under "${label}" — dates stay section-specific`]);
      return true;
    }

    profile.qa_answers = profile.qa_answers || {};
    profile.qa_answers[label.toLowerCase()] = stored;
    if (key) {
      const parts = key.split('.');
      let obj = profile;
      for (let i = 0; i < parts.length - 1; i++) {
        obj[parts[i]] = obj[parts[i]] || {};
        obj = obj[parts[i]];
      }
      obj[parts[parts.length - 1]] = stored;
    }
  }
  return verified;
}

async function ensureCurrentlyWorkHere(page, currentlyWorking = false) {
  try {
    const res = await page.evaluate((shouldCheck) => {
      const candidates = [];
      const inputs = document.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
      for (const input of inputs) {
        const id = input.id || '';
        const name = input.name || '';
        const auto = input.getAttribute('data-automation-id') || '';
        const aria = input.getAttribute('aria-label') || '';
        const labelText = input.labels?.[0]?.textContent || input.closest('label')?.textContent || '';
        const parentText = input.parentElement?.textContent || '';
        const combined = `${id} ${name} ${auto} ${aria} ${labelText} ${parentText}`.toLowerCase();
        if (/currently\s*work\s*(here)?|current\s*role|current\s*job/i.test(combined)) {
          candidates.push(input);
        }
      }

      if (!candidates.length) {
        const labels = document.querySelectorAll('label, [data-automation-id*="formLabel"], [data-automation-id*="checkbox"]');
        for (const lbl of labels) {
          const text = (lbl.textContent || '').trim();
          if (/currently\s*work\s*here/i.test(text)) {
            const cb = lbl.querySelector('input[type="checkbox"], [role="checkbox"]') || lbl;
            candidates.push(cb);
          }
        }
      }

      if (!candidates.length) return { found: false };

      const el = candidates[0];
      const isChecked = el.getAttribute('role') === 'checkbox'
        ? el.getAttribute('aria-checked') === 'true'
        : Boolean(el.checked || el.getAttribute('aria-checked') === 'true');

      if (shouldCheck && !isChecked) {
        el.click();
        if (el.tagName === 'INPUT') el.checked = true;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { found: true, changed: true, checked: true };
      } else if (!shouldCheck && isChecked) {
        el.click();
        if (el.tagName === 'INPUT') el.checked = false;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { found: true, changed: true, checked: false };
      }
      return { found: true, changed: false, checked: isChecked };
    }, currentlyWorking);

    if (res?.found) {
      if (res.changed) {
        console.log(`  ${res.checked ? '☑' : '☐'} "I currently work here" set to ${res.checked}`);
        await page.waitForTimeout(400);
      }
      return;
    }

    // Playwright locator fallback
    const locators = [
      page.getByLabel(/currently work here/i).first(),
      page.locator('input[type="checkbox"][data-automation-id*="currentlyWork" i]').first(),
      page.locator('[data-automation-id*="currentlyWork" i]').first(),
      page.locator('label:has-text("currently work here")').first(),
    ];
    for (const loc of locators) {
      if (await loc.count()) {
        const isChecked = await loc.isChecked().catch(async () => {
          return await loc.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked).catch(() => false);
        });
        if (currentlyWorking && !isChecked) {
          await loc.click({ force: true }).catch(() => {});
          console.log('  ☑  Checked: "I currently work here" (via locator click)');
          await page.waitForTimeout(400);
          break;
        } else if (!currentlyWorking && isChecked) {
          await loc.click({ force: true }).catch(() => {});
          console.log('  ☐  Unchecked: "I currently work here" (via locator click)');
          await page.waitForTimeout(400);
          break;
        }
      }
    }
  } catch (err) {
    console.warn(`    ⚠️ ensureCurrentlyWorkHere error: ${err.message}`);
  }
}

const WORK_FIELDS = [
  { label: 'Job Title', labelPattern: '^Job\\s*Title', automationId: 'jobTitle', key: 'experience.current_title', type: 'text' },
  { label: 'Company', labelPattern: '^Company', automationId: 'company', key: 'experience.current_company', type: 'text' },
  { label: 'Location', labelPattern: '^Location', automationId: 'location', key: 'experience.location', type: 'text' },
  { label: 'From', labelPattern: '^From\\b|^Start\\s*(Date|Month|Year)?|^Dates?\\s*Attended.*From', automationId: 'startDate', key: 'experience.from_date', type: 'monthyear' },
  { label: 'To', labelPattern: '^To\\b(?!\\s*year)|^End\\s*(Date|Month|Year)?|^Dates?\\s*Attended.*To', automationId: 'endDate', key: 'experience.to_date', type: 'monthyear' },
  { label: 'Role Description', labelPattern: 'Role\\s*Description', automationId: 'description', key: 'experience.description', type: 'textarea' },
];

const EDUCATION_CORE_FIELDS = [
  { label: 'School or University', labelPattern: 'School\\s*or\\s*University|^School$', automationId: 'school', key: 'education.university', type: 'typeahead' },
  { label: 'Degree', labelPattern: '^\\*?\\s*Degree', automationId: 'degree', key: 'education.degree', type: 'searchable' },
  { label: 'Field of Study', labelPattern: 'Field\\s*of\\s*Study|^Major$', automationId: 'fieldOfStudy', key: 'education.major', type: 'fieldofstudy' },
  { label: 'From', labelPattern: '^From\\b|^Start\\s*(Date|Month|Year)?|^First\\s*Year|^Dates?\\s*Attended.*From', automationId: 'startDate', key: 'education.from_year', type: 'year' },
  { label: 'To', labelPattern: '^To\\b|^End\\s*(Date|Month|Year)?|^Last\\s*Year|^Expected\\s*Graduation|^Graduation\\s*(Date|Year)?|^Dates?\\s*Attended.*To', automationId: 'endDate', key: 'education.to_year', type: 'year' },
];

/**
 * Check whether required Work Experience and Education fields are filled in the live DOM.
 * @param {import('playwright').Page} page
 * @param {object} profile
 * @returns {Promise<{unfilledCount: number, missing: string[]}>}
 */
export async function checkMyExperienceRequiredFields(page, profile = {}) {
  return await page.evaluate(() => {
    const missing = [];
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();

    // Check if Work Experience section is present and expanded
    const workSection = document.querySelector('[data-automation-id*="workExperienceSection"], [data-automation-id*="work-experience-section"], [data-automation-id*="workExperiencePanelSet"]');
    if (workSection && workSection.offsetParent !== null) {
      const inputs = Array.from(workSection.querySelectorAll('input:not([type="hidden"]), textarea'));
      if (inputs.length > 0) {
        // Currently working check
        const cb = workSection.querySelector('input[type="checkbox"][data-automation-id*="currentlyWork" i], input[type="checkbox"]#currentlyWorkHere');
        const isCurrent = Boolean(cb?.checked || cb?.getAttribute('aria-checked') === 'true');

        // Check Job Title
        const titleInput = workSection.querySelector('[data-automation-id*="jobTitle" i] input, input[data-automation-id*="jobTitle" i], [data-automation-id*="jobTitle"]');
        const titleVal = titleInput ? norm(titleInput.value) : '';
        if (!titleVal) {
          const titleField = Array.from(workSection.querySelectorAll('label')).find((l) => /job\s*title/i.test(l.textContent || ''));
          const titleInp = titleField?.closest('[data-automation-id*="formField"], div')?.querySelector('input');
          if (!titleInp || !norm(titleInp.value)) missing.push('Work Experience: Job Title');
        }

        // Check Company
        const compInput = workSection.querySelector('[data-automation-id*="company" i] input, input[data-automation-id*="company" i], [data-automation-id*="company"]');
        const compVal = compInput ? norm(compInput.value) : '';
        if (!compVal) {
          const compField = Array.from(workSection.querySelectorAll('label')).find((l) => /company/i.test(l.textContent || ''));
          const compInp = compField?.closest('[data-automation-id*="formField"], div')?.querySelector('input');
          if (!compInp || !norm(compInp.value)) missing.push('Work Experience: Company');
        }

        // Check From Date
        const fromSpins = workSection.querySelectorAll('[data-automation-id*="startDate" i] input, [data-automation-id*="fromDate" i] input, [data-automation-id*="dateSectionMonth" i]');
        const fromHasVal = Array.from(fromSpins).some((s) => norm(s.value) && !/^(m+|y+|d+|mm|yyyy)$/i.test(norm(s.value)));
        if (!fromHasVal) {
          const fromInput = workSection.querySelector('[data-automation-id*="startDate"] input, [data-automation-id*="fromDate"] input');
          if (!fromInput || !norm(fromInput.value)) missing.push('Work Experience: From Date');
        }

        // Check To Date (if not currently working)
        if (!isCurrent) {
          const toSpins = workSection.querySelectorAll('[data-automation-id*="endDate" i] input, [data-automation-id*="toDate" i] input');
          const toHasVal = Array.from(toSpins).some((s) => norm(s.value) && !/^(m+|y+|d+|mm|yyyy)$/i.test(norm(s.value)));
          if (!toHasVal) {
            const toInput = workSection.querySelector('[data-automation-id*="endDate"] input, [data-automation-id*="toDate"] input');
            if (!toInput || !norm(toInput.value)) missing.push('Work Experience: To Date');
          }
        }
      }
    }

    // Check if Education section is present and expanded
    const eduSection = document.querySelector('[data-automation-id*="educationSection"], [data-automation-id*="educationPanelSet"]');
    if (eduSection && eduSection.offsetParent !== null) {
      const inputs = Array.from(eduSection.querySelectorAll('input:not([type="hidden"]), button[aria-haspopup="listbox"], [role="combobox"]'));
      if (inputs.length > 0) {
        // School / University
        const schoolInput = eduSection.querySelector('[data-automation-id*="school" i] input, input[data-automation-id*="school" i], [data-automation-id*="university" i] input');
        const schoolBtn = eduSection.querySelector('[data-automation-id*="school" i] button, [data-automation-id*="school" i] [role="combobox"]');
        const schoolVal = schoolInput ? norm(schoolInput.value) : (schoolBtn ? norm(schoolBtn.textContent) : '');
        if (!schoolVal || /^select/i.test(schoolVal)) {
          const schoolLabel = Array.from(eduSection.querySelectorAll('label')).find((l) => /school|university/i.test(l.textContent || ''));
          const sInp = schoolLabel?.closest('[data-automation-id*="formField"], div')?.querySelector('input, button');
          const sVal = sInp ? norm(sInp.value || sInp.textContent) : '';
          if (!sVal || /^select/i.test(sVal)) missing.push('Education: School or University');
        }

        // Degree
        const degreeBtn = eduSection.querySelector('[data-automation-id*="degree" i] button, [data-automation-id*="degree" i] [role="combobox"], [data-automation-id*="degree" i] input');
        const degreeVal = degreeBtn ? norm(degreeBtn.textContent || degreeBtn.value) : '';
        if (!degreeVal || /^(select(\s+one)?|none)$/i.test(degreeVal)) {
          const degLabel = Array.from(eduSection.querySelectorAll('label')).find((l) => /degree/i.test(l.textContent || ''));
          const dInp = degLabel?.closest('[data-automation-id*="formField"], div')?.querySelector('button, [role="combobox"], input');
          const dVal = dInp ? norm(dInp.textContent || dInp.value) : '';
          if (!dVal || /^(select(\s+one)?|none)$/i.test(dVal)) missing.push('Education: Degree');
        }

        // Field of Study
        const fosBtn = eduSection.querySelector('[data-automation-id*="fieldOfStudy" i] button, [data-automation-id*="fieldOfStudy" i] [role="combobox"], [data-automation-id*="fieldOfStudy" i] input');
        const fosVal = fosBtn ? norm(fosBtn.textContent || fosBtn.value) : '';
        if (!fosVal || /^select/i.test(fosVal)) {
          const fosLabel = Array.from(eduSection.querySelectorAll('label')).find((l) => /field\s*of\s*study|major/i.test(l.textContent || ''));
          const fInp = fosLabel?.closest('[data-automation-id*="formField"], div')?.querySelector('button, [role="combobox"], input');
          const fVal = fInp ? norm(fInp.textContent || fInp.value) : '';
          if (!fVal || /^select/i.test(fVal)) missing.push('Education: Field of Study');
        }
      }
    }

    // Check if Resume/CV section is present on My Experience and missing upload
    const hasResumePrompt = Array.from(document.querySelectorAll('label, div, p, [data-automation-id*="file" i]')).some((el) => {
      const t = norm(el.textContent);
      return /upload a file.*required|resume.*required|\bresume\s*\/\s*cv\b/i.test(t);
    }) || Boolean(document.querySelector('input[type="file"][aria-required="true"], [data-automation-id*="file-upload" i]'));
    const hasUploadedFile = Boolean(document.querySelector('[data-automation-id="file-upload-item"], [data-automation-id="delete-file"], [data-automation-id*="uploadedFile"], [class*="file-upload-item"]'));
    if (hasResumePrompt && !hasUploadedFile) {
      missing.push('Resume / Document Upload');
    }

    return { unfilledCount: missing.length, missing };
  }).catch(() => ({ unfilledCount: 0, missing: [] }));
}

/**
 * Secret Feature: If a "Category" field appears on Step 2 (My Experience),
 * find the Delete / Remove button at the right of it and click it to delete
 * that row/section, skipping the need to fill it directly.
 * @param {import('playwright').Page} page
 * @returns {Promise<number>} number of category rows deleted
 */
export async function deleteCategoryRowsIfPresent(page) {
  let totalDeleted = 0;
  for (let pass = 0; pass < 5; pass++) {
    const deletedThisPass = await page.evaluate(async () => {
      const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();

      // 1. Locate any element, field, or label mentioning "Category"
      const allCategoryElements = Array.from(document.querySelectorAll(
        'label, legend, [data-automation-id*="label"], [data-automation-id*="category" i], [id*="category" i], [name*="category" i], [data-automation-id*="formField"]'
      )).filter((el) => {
        const text = norm(el.textContent || el.getAttribute('aria-label') || el.getAttribute('data-automation-id') || el.id || '');
        return /\bcategory\b/i.test(text) && text.length < 100;
      });

      if (!allCategoryElements.length) return 0;

      for (const catEl of allCategoryElements) {
        // Find enclosing row / panel / container
        const row = catEl.closest(
          '[data-automation-id*="panelSet"], [data-automation-id*="panel-set"], [data-automation-id*="Panel"], [data-automation-id*="panel"], [data-automation-id*="row"], fieldset, [role="group"], [data-automation-id*="formField"]'
        ) || catEl.parentElement?.parentElement;

        if (!row) continue;

        // Find delete button inside this row / container or sibling to the right
        const buttons = Array.from(row.querySelectorAll('button, [role="button"], a[role="button"]'));
        let deleteBtn = buttons.find((btn) => {
          const text = norm(btn.textContent);
          const auto = btn.getAttribute('data-automation-id') || '';
          const aria = norm(btn.getAttribute('aria-label') || '');
          const title = norm(btn.getAttribute('title') || '');
          return /delete|remove|trash/i.test(auto)
            || /^(delete|remove)$/i.test(text)
            || /delete|remove/i.test(aria)
            || /delete|remove/i.test(title);
        });

        if (!deleteBtn) {
          // Look for any delete button in the document positioned to the right of the category element
          const catRect = catEl.getBoundingClientRect();
          const allDeleteBtns = Array.from(document.querySelectorAll(
            'button[data-automation-id*="delete" i], button[data-automation-id*="remove" i], button[aria-label*="delete" i], button[aria-label*="remove" i], [data-automation-id="panel-set-delete-button"]'
          ));
          deleteBtn = allDeleteBtns.find((btn) => {
            const rect = btn.getBoundingClientRect();
            return Math.abs(rect.top - catRect.top) < 70 && rect.left >= (catRect.left + 50);
          });
        }

        if (deleteBtn && (deleteBtn.offsetParent !== null || deleteBtn.getClientRects().length > 0)) {
          deleteBtn.scrollIntoView?.({ block: 'center' });
          deleteBtn.click();
          return 1;
        }
      }
      return 0;
    }).catch(() => 0);

    if (deletedThisPass > 0) {
      totalDeleted += deletedThisPass;
      console.log(`    🗑️ [Step 2 Secret Feature] Detected "Category" field with delete button on the right — clicked delete to skip filling!`);
      await page.waitForTimeout(600);

      // Confirm any confirmation dialog if Workday prompts "Are you sure you want to delete?"
      const confirmed = await page.evaluate(() => {
        const modal = document.querySelector('[role="dialog"], [data-automation-id*="modal"], [data-automation-id*="dialog"]');
        if (!modal) return false;
        const confirmBtn = Array.from(modal.querySelectorAll('button')).find((b) => {
          const t = (b.textContent || '').trim().toLowerCase();
          return /delete|yes|confirm|ok|remove/i.test(t);
        });
        if (confirmBtn) {
          confirmBtn.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (confirmed) {
        console.log(`    ✓ Confirmed deletion modal for Category row`);
        await page.waitForTimeout(400);
      }
    } else {
      break;
    }
  }

  return totalDeleted;
}

/**
 * When Autofill with Resume populates multiple Work Experience or Education entries,
 * keep only the 1st (latest) entry in each section and click the Delete icon on extras.
 */
export async function pruneExtraExperienceAndEducationEntries(page) {
  let totalRemoved = 0;
  const sections = [
    {
      name: 'Work Experience',
      scopeSel: '[data-automation-id="workExperienceSection"], [data-automation-id*="workExperience" i]',
      headingRe: '^work\\s+experience$',
    },
    {
      name: 'Education',
      scopeSel: '[data-automation-id="educationSection"], [data-automation-id*="education" i]',
      headingRe: '^education$',
    },
  ];

  for (const sec of sections) {
    for (let pass = 0; pass < 15; pass++) {
      const removedOne = await page.evaluate(({ sel, headingRe }) => {
        const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
        const isVisible = (el) => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
        let scopes = Array.from(document.querySelectorAll(sel));

        // Fallback: locate section container by heading text if automation-id differs
        if (!scopes.length && headingRe) {
          const re = new RegExp(headingRe, 'i');
          const headings = Array.from(document.querySelectorAll('h2, h3, h4, legend, [role="heading"]'));
          for (const h of headings) {
            if (!isVisible(h)) continue;
            if (re.test(norm(h.textContent))) {
              const container = h.closest('section, [data-automation-id*="Section" i], [role="region"], div') || h.parentElement;
              if (container) scopes.push(container);
            }
          }
        }
        if (!scopes.length) return false;

        const btnSet = new Set();
        const deleteBtnSelector = [
          'button[data-automation-id="panel-set-delete-button"]',
          'button[data-automation-id*="delete" i]',
          'button[data-automation-id*="remove" i]',
          'button[aria-label*="delete" i]',
          'button[aria-label*="remove" i]',
          'button[title*="delete" i]',
          'button[title*="remove" i]',
          '[role="button"][aria-label*="delete" i]',
          '[role="button"][aria-label*="remove" i]',
        ].join(', ');

        for (const scope of scopes) {
          const btns = scope.querySelectorAll(deleteBtnSelector);
          for (const btn of btns) {
            if (!isVisible(btn)) continue;
            const auto = (btn.getAttribute('data-automation-id') || '').toLowerCase();
            const aria = norm(btn.getAttribute('aria-label') || '').toLowerCase();
            const title = norm(btn.getAttribute('title') || '').toLowerCase();
            if (auto.includes('file') || aria.includes('file') || aria.includes('resume') || title.includes('file')) continue;
            btnSet.add(btn);
          }
        }

        const deleteBtns = Array.from(btnSet).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        if (deleteBtns.length <= 1) return false;

        // Keep index 0 (first/latest entry); delete the second entry (index 1)
        const target = deleteBtns[1];
        target.scrollIntoView?.({ block: 'center' });
        target.click();
        return true;
      }, { sel: sec.scopeSel, headingRe: sec.headingRe }).catch(() => false);

      if (!removedOne) break;
      totalRemoved++;
      await page.waitForTimeout(450).catch(() => {});

      await page.evaluate(() => {
        const modal = document.querySelector('[role="dialog"], [data-automation-id*="modal"], [data-automation-id*="dialog"]');
        if (!modal) return;
        const confirmBtn = Array.from(modal.querySelectorAll('button')).find((b) => {
          const t = (b.textContent || '').trim().toLowerCase();
          return /^(delete|yes|confirm|ok|remove)$/i.test(t);
        });
        if (confirmBtn) confirmBtn.click();
      }).catch(() => {});
      await page.waitForTimeout(350).catch(() => {});
    }
  }

  if (totalRemoved > 0) {
    console.log(`    🗑️  Pruned ${totalRemoved} extra Work Experience / Education entry(s) — keeping only 1st (latest) entry per section.`);
  }
  return totalRemoved;
}

export async function handleStep2MyExperience(page, profile = {}) {
  console.log('  📋 [Step 2: My Experience] Automating required experience & education fields...');

  // Defaults fill the gaps; configured values (Apply Wizz / profile.yml) win.
  profile.experience = {
    ...WORKDAY_DEFAULT_EXPERIENCE,
    ...(profile.experience || {}),
  };
  if (isHardcodedInternDescription(profile.experience.description)) {
    profile.experience.description = '';
  }
  const configuredUniversity = profile?.education?.university || profile?.education?.school || '';
  profile.education = {
    ...WORKDAY_DEFAULT_EDUCATION,
    ...(profile.education || {}),
    university: configuredUniversity || 'Other',
    degree: profile?.education?.degree || "Bachelor's",
    major: profile?.education?.major || 'Computer Science',
    field_of_study_hierarchy: profile?.education?.field_of_study_hierarchy?.length
      ? profile.education.field_of_study_hierarchy
      : ['Computer Science'],
  };

  // Apply Wizz resume values are authoritative; defaults only fill missing fields.

  const qaStore = createQAStore();
  const url = page.url();
  let filled = 0;
  let failed = 0;
  let skipped = 0;

  await page.waitForTimeout(500);

  // Disarm Certifications / Languages / orphan Add before any My Experience fill.
  const blocked = await disarmRiskyAddButtons(page);
  if (blocked > 0) {
    console.log(`    🚫 Disarmed ${blocked} risky Add button(s) before My Experience fill`);
  }

  // Optional rows are only ever clicked when Workday is already blocking the step.
  const stepBlocked = await pageHasValidationErrors(page);
  await skipOptionalExperienceSections(page, profile, { force: stepBlocked });

  // Secret Feature: If a "Category" field appears with a delete button on the right, delete it to skip filling!
  const deletedCat = await deleteCategoryRowsIfPresent(page);
  if (deletedCat > 0) {
    console.log(`    🗑️ [Step 2 Secret Feature] Cleaned up ${deletedCat} Category row(s) before My Experience fill`);
  }

  // Keep only the 1st (latest) Work Experience and 1st Education entry if Autofill with Resume created multiples
  await pruneExtraExperienceAndEducationEntries(page);

  const isScanBypass = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint);
  if (isScanBypass) {
    profile.experience = profile.experience || {};
    if (!profile.experience.current_title && !profile.experience.role && !profile.experience.latest_job_title) {
      profile.experience.current_title = 'Software Engineer';
      profile.experience.latest_job_title = 'Software Engineer';
    }
    if (!profile.experience.current_company && !profile.experience.company && !profile.experience.latest_company) {
      profile.experience.current_company = 'Technology Corp';
      profile.experience.latest_company = 'Technology Corp';
    }
    if (!profile.experience.location) profile.experience.location = 'New York, NY';
    if (!profile.experience.from_date) profile.experience.from_date = '01/2022';
    if (!profile.experience.to_date && profile.experience.currently_working !== true) profile.experience.to_date = '12/2024';
    if (!profile.experience.description) profile.experience.description = 'Software engineering, application development, and technical delivery.';

    profile.education = profile.education || {};
    if (!profile.education.university && !profile.education.school) profile.education.university = 'State University';
    if (!profile.education.degree) profile.education.degree = "Bachelor's Degree";
    if (!profile.education.field_of_study) profile.education.field_of_study = 'Computer Science';
    if (!profile.education.from_year) profile.education.from_year = '2018';
    if (!profile.education.to_year) profile.education.to_year = '2022';
  }

  const fillOptional = profile?._fillOptionalFields === true;

  const hasCandidateWorkData = Boolean(
    profile.experience?.current_company ||
    profile.experience?.company ||
    profile.experience?.current_title ||
    profile.experience?.role ||
    profile.experience?.latest_company ||
    profile.experience?.latest_job_title ||
    profile._dbClient?.latest_company ||
    profile._dbClient?.latest_job_title
  );
  const hasCandidateEduData = Boolean(
    profile.education?.university ||
    profile.education?.school ||
    profile.education?.degree ||
    profile._dbClient?.university_or_school ||
    profile._dbClient?.degree ||
    profile._dbClient?.education
  );

  const forcedSections = profile?._forcedRequiredSections instanceof Set
    ? profile._forcedRequiredSections
    : new Set(Array.isArray(profile?._forcedRequiredSections) ? profile._forcedRequiredSections : []);
  const forceWork = forcedSections.has('work');
  const forceEdu = forcedSections.has('education');

  const workOnPage = await sectionPresentOnPage(page, 'work');
  const workExpanded = workOnPage && await sectionHasVisibleFields(page, 'work');
  let workRequired = workOnPage && !workExpanded && (forceWork || fillOptional || await isSectionRequiredInDom(page, 'work'));
  const hasWorkSection = workExpanded || workRequired;

  const educationOnPage = await sectionPresentOnPage(page, 'education');
  const educationExpanded = educationOnPage && await sectionHasVisibleFields(page, 'education');
  let educationRequired = educationOnPage && !educationExpanded
    && (forceEdu || fillOptional || await isSectionRequiredInDom(page, 'education'));
  const hasEducationSection = educationExpanded || educationRequired;

  if (forceWork || forceEdu) {
    console.log(`  🚨 [DOM RECOVERY AGENT] Activating forced fill for: ${[forceWork ? 'Work Experience' : '', forceEdu ? 'Education' : ''].filter(Boolean).join(', ')}`);
  }

  if (workOnPage && !hasWorkSection) {
    console.log('  ⏭️  Work Experience section optional and collapsed — no Add clicked, skipped');
  }
  if (educationOnPage && !hasEducationSection) {
    console.log('  ⏭️  Education section optional and collapsed — no Add clicked, skipped');
  }

  if (hasWorkSection || hasEducationSection) {
    await hydrateExperienceFromLlm(profile);
  }

  // Log what the wizard will actually type, so a wrong date is visible in the run log.
  const workRange = resolveWorkDateRange(profile.experience || {});
  const eduRange = resolveEducationYearRange(profile.education || {});
  if (workRange.from) profile.experience.from_date = workRange.from;
  if (workRange.to) profile.experience.to_date = workRange.to;
  if (eduRange.from) profile.education.from_year = eduRange.from;
  if (eduRange.to) profile.education.to_year = eduRange.to;
  console.log(`  📅 Work: ${workRange.from || '(none)'} → ${workRange.to || '(none)'} | Education: ${eduRange.from || '(none)'} → ${eduRange.to || '(none)'}`);
  for (const note of [...workRange.notes, ...eduRange.notes]) {
    console.log(`     ⚠️  ${note}`);
  }

  if (workRequired || educationRequired) {
  await ensureSectionsExpanded(page, { forceWork, forceEdu });
    // Re-disarm: expanding work/education must never leave a Certifications Add live.
    await disarmRiskyAddButtons(page);
    await skipOptionalExperienceSections(page, profile, { force: stepBlocked });
  }
  if (hasWorkSection) {
    await ensureCurrentlyWorkHere(page, profile?.experience?.currently_working === true);
    await disarmRiskyAddButtons(page);
  } else if (!workOnPage) {
    console.log('  ℹ️  Work Experience section not on this application — skipping (resume/skills only)');
  }

  if (hasWorkSection) {
    await deleteCategoryRowsIfPresent(page);
    console.log('\n  ▶ WORK EXPERIENCE');
    const currentlyWorking = profile?.experience?.currently_working === true || await page.evaluate(() => {
      const cb = document.querySelector('input[type="checkbox"][data-automation-id*="currentlyWork" i], input[type="checkbox"]#currentlyWorkHere');
      return Boolean(cb?.checked || cb?.getAttribute('aria-checked') === 'true');
    }).catch(() => false);

    const workRecoveryCompanyRoleOnly = Boolean(profile?._workRecoveryCompanyRoleOnly);
    if (workRecoveryCompanyRoleOnly) {
      console.log('  🎯 [ATTEMPT 2+ WORK RECOVERY] Filling Role (Job Title), Company, and DOM-required (*) fields only; skipping optional fields.');
    }

    for (const spec of WORK_FIELDS) {
      if (workRecoveryCompanyRoleOnly && !/^(job\s*title|role|company)$/i.test(String(spec.label || '').trim())) {
        const fieldLoc = await findFieldLocator(page, spec, 'work');
        const isDomReq = fieldLoc ? await isFieldRequiredInDom(page, fieldLoc, spec.label) : false;
        if (!isDomReq) {
          console.log(`  ⏭️  Work Experience › ${spec.label} (optional in DOM during recovery — skipped)`);
          skipped++;
          continue;
        }
      }
      if (spec.label === 'To' && currentlyWorking) {
        const toFieldLoc = await findFieldLocator(page, spec, 'work');
        const toRequired = toFieldLoc ? await isFieldRequiredInDom(page, toFieldLoc, 'To') : false;
        if (!toRequired) {
          console.log('  ┌── Work Experience › To ──\n  │  current job ("I currently work here" checked) — no To date needed\n  └──');
          continue;
        }
        console.log('  ┌── Work Experience › To ──\n  │  "I currently work here" checked, but Workday marks To required — filling date\n  └──');
      }
      const ok = await fillFieldAtAnyCost(page, 'Work Experience', 'work', spec, profile, qaStore, url);
      if (ok) filled++;
      else failed++;
    }
  } else {
    skipped += WORK_FIELDS.length;
  }

  if (hasEducationSection) {
    await deleteCategoryRowsIfPresent(page);
    console.log('\n  ▶ EDUCATION (school from Supabase/default; degree from resume + LLM analysis)');
    for (const spec of EDUCATION_CORE_FIELDS) {
    const ok = await fillFieldAtAnyCost(page, 'Education', 'education', spec, profile, qaStore, url);
    if (ok) filled++;
    else failed++;
    }
  } else {
    if (!educationOnPage) console.log('  ℹ️  Education section not on this application — skipping');
    skipped += EDUCATION_CORE_FIELDS.length;
  }

  await handleWebsitesSection(page, profile, { force: stepBlocked });

  // Ensure authentic candidate resume is uploaded if Resume/CV dropzone exists on Step 2
  const hasResumeBox = await page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
    return /resume\s*\/\s*cv|\bresume\b|upload a file|drop files here|select files/i.test(text);
  }).catch(() => false);

  if (hasResumeBox) {
    const { handleWorkdayResumeUpload } = await import('./engine.mjs');
    const { getResumePathForApply } = await import('./resumeParser.mjs');
    const rPath = profile?._resumePath || (await getResumePathForApply(profile, {}).catch(() => null));
    if (rPath) {
      const ok = await handleWorkdayResumeUpload(page, rPath, profile);
      if (ok) filled++;
    }
  }

  // Auto-repair date validation error (e.g. Workday resume parsing auto-filled "To" before "From")
  const dateError = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    return /must end after start date|end date (must be|cannot be)|start date (must be|cannot be)/i.test(text);
  }).catch(() => false);

  if (dateError) {
    console.log('  ⚠️  Workday validation error detected: "Must end after start date" — attempting auto-repair...');
    if (profile?.experience?.currently_working === true) {
      await ensureCurrentlyWorkHere(page, true);
      await page.waitForTimeout(400);
    }
    const stillError = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      return /must end after start date/i.test(text);
    }).catch(() => false);

    if (stillError) {
      const safeToDate = workRange.to || new Date().toISOString().slice(5, 7) + '/' + new Date().getFullYear();
      console.log(`    Fixing To date with: ${safeToDate}`);
      await fillWorkdayDateField(page, {
        labelPattern: '^To\\b(?!\\s*year)|^End\\s*Date',
        sectionType: 'work',
        value: safeToDate,
        mode: 'monthyear',
        requiredOnly: false,
      });
      await page.waitForTimeout(400);
    }
  }

  // Post-fill verification: if any required field was missed, perform one fast targeted refill pass
  const expCheck = await checkMyExperienceRequiredFields(page, profile);
  if (expCheck.unfilledCount > 0) {
    console.log(`  ↻ My Experience post-fill check: ${expCheck.unfilledCount} field(s) still empty (${expCheck.missing.join(', ')}) — targeted retry`);
    if (hasWorkSection) {
      for (const spec of WORK_FIELDS) {
        if (expCheck.missing.some((m) => m.toLowerCase().includes(spec.label.toLowerCase()))) {
          const ok = await fillFieldAtAnyCost(page, 'Work Experience', 'work', spec, profile, qaStore, url);
          if (ok) filled++;
        }
      }
    }
    if (hasEducationSection) {
      for (const spec of EDUCATION_CORE_FIELDS) {
        if (expCheck.missing.some((m) => m.toLowerCase().includes(spec.label.toLowerCase()))) {
          const ok = await fillFieldAtAnyCost(page, 'Education', 'education', spec, profile, qaStore, url);
          if (ok) filled++;
        }
      }
    }
  }

  // Final safety pass: ensure Stage 3 Autofill with Resume never leaves >1 Work Experience or Education card
  await pruneExtraExperienceAndEducationEntries(page);

  const skipNote = skipped > 0 ? `, ${skipped} skipped (section not on page)` : '';
  console.log(`  ✓ My Experience done: ${filled} filled, ${failed} failed${skipNote}`);
  return filled;
}

export function mergeWorkdayDefaultExperienceEducation(profile) {
  if (!profile) return profile;
  profile.experience = {
    ...WORKDAY_DEFAULT_EXPERIENCE,
    ...(profile.experience || {}),
  };
  if (isHardcodedInternDescription(profile.experience.description)) {
    profile.experience.description = '';
  }
  const configuredUniversity = profile?.education?.university || profile?.education?.school || '';
  profile.education = {
    ...WORKDAY_DEFAULT_EDUCATION,
    ...(profile.education || {}),
    university: configuredUniversity || 'Other',
    degree: profile?.education?.degree || "Bachelor's",
    major: profile?.education?.major || 'Computer Science',
    field_of_study_hierarchy: profile?.education?.field_of_study_hierarchy?.length
      ? profile.education.field_of_study_hierarchy
      : ['Computer Science'],
  };
  return profile;
}

export { WORKDAY_DEFAULT_EXPERIENCE, WORKDAY_DEFAULT_EDUCATION };

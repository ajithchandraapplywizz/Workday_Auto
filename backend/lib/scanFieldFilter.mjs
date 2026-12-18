/**
 * scanFieldFilter.mjs — Skip optional / unimportant fields.
 * Default: only mandatory fields (*, aria-required, required flag) are filled or prompted.
 * Script-only policy: Playwright never fills or clicks non-required junk.
 */

import { isMinimumAgeQuestion } from './minimumAge.mjs';

const SKIP_LABEL_PATTERNS = [
  /\boptional\b/i,
  /\bnot required\b/i,
  /if you would like/i,
  /employee\s*id.*if applicable/i,
  /cover letter/i,
  /additional attachment/i,
  /upload a file|drop files here|select files/i,
  /facebook|twitter|x\.com|instagram|social media|social profile|social link/i,
  /would you like to receive/i,
  /\bsms\b|text message/i,
  /pronouns?/i,
  /preferred name/i,
  /nickname/i,
  /middle name/i,
  /name suffix|name prefix|\bsuffix\b|\bprefix\b/i,
  /address line 2/i,
  /phone extension|\bextension\b/i,
  /add another/i,
  /recruitment privacy statement.*vibe|vibe philosophy/i,
  /linkedin url|portfolio url|website url/i,
  /websites?\s*\(/i,
  /type to add skills|enter a skill below|add skills/i,
  /overall result|gpa|grade point/i,
  /highest level of education completed/i,
  /role description|job description/i,
  /notice period/i,
  /^(willing to relocate|relocation preference)$/i,
  /linkedin profile|portfolio|github|website url/i,
  /^password\b/i,
  /verify password|confirm password|re-?enter password/i,
  /indicates a required field/i,
  /application questions\s*\d+\s*of/i,
  // My Experience optional sections — never fill (even if Workday pre-renders empty rows)
  /^certificat/i,
  /certification\s*name|license\s*(number|name)|issuing\s*organization/i,
  /\blicens(e|ure|ing)\b/i,
  /^languages?$/i,
  /language\s*proficiency|native\s*language/i,
  /^(awards?|honors?|achievements?)$/i,
  /^(publications?|patents?)$/i,
  /^affiliations?$/i,
  /^references?(\s*\d+)?$/i,
  /^volunteer(\s+(experience|work|name|organization|hours|activities?))?$/i,
  /social\s*networks?/i,
  // Extra optional chrome — script-only skips these
  /additional information|anything else we should know|^comments?\s*$/i,
  /upload (another|additional)|add another file/i,
  /preferred (first|last)?\s*name/i,
  /other name|former name|maiden name/i,
  /twitter|facebook|instagram|tiktok/i,
  /dateSection(Month|Year|Day)/i,
  /^dateSection/i,
];

/**
 * OFCCP Self Identify (CC-305) required widgets — never treat as optional My Experience "Languages".
 * @param {string} label
 * @param {object} [field]
 * @param {string} [stepName]
 */
export function isCc305SelfIdentifyField(label = '', field = {}, stepName = '') {
  const plain = String(label || '').replace(/\*+/g, '').trim();
  const step = String(stepName || field?.stepName || '');
  const blob = `${step} ${field?.containerText || ''}`.toLowerCase();
  const onSelfIdentify = /self[- ]?identif|cc-?305|voluntary self-identification of disability|omb control number/i.test(blob);
  if (!onSelfIdentify && !/self[- ]?identif|disability|cc-?305/i.test(step)) return false;
  if (/^(language|name|date)$/i.test(plain)) return true;
  if (/please check one of the boxes below/i.test(plain)) return true;
  if (/disability/i.test(plain) && /check one|boxes below/i.test(String(label || ''))) return true;
  return false;
}

function isOptionalIfApplicableLabel(label = '') {
  const lower = String(label || '').toLowerCase();
  if (/employee\s*id.*if applicable/i.test(lower)) return true;
  if (/enter\s*n\/?a\s*if\s*not\s*applicable/i.test(lower)) return false;
  if (/or\s+n\/?a\b/i.test(lower)) return false;
  if (/if applicable/i.test(lower) && !/\*/.test(label) && !/\brequired\b/i.test(lower)) return true;
  return false;
}

/**
 * Workday required signal. Skip lists must never override this.
 */
export function hasRequiredSignal(label = '', field = {}) {
  const text = String(label || '').trim();
  if (/\bnot\s+required\b/i.test(text)) return false;
  if (field?.ariaRequired === true || field?.ariaRequired === 'true') return true;
  if (field?.required === true || field?.hasRequiredMarker === true) return true;
  if (/\*/.test(text)) return true;
  if (/\boptional\b/i.test(text)) return false;
  if (/\b(required|mandatory)\b/i.test(text) && !/indicates a required field/i.test(text)) return true;

  const container = String(field?.containerText || '');
  if (/\bnot\s+required\b/i.test(container)) return false;
  const plain = text.replace(/\*+$/, '').trim();
  const anchor = plain.slice(0, Math.min(plain.length, 48));
  if (anchor && container) {
    const idx = container.indexOf(anchor);
    if (idx >= 0) {
      const near = container.slice(Math.max(0, idx - 6), idx + anchor.length + 10);
      if (/\*/.test(near)) return true;
    }
  }
  return false;
}

/**
 * True when the field is a Country Phone Code / Country Code field.
 * Workday automatically binds and autofills Country Phone Code from the Country selected at the top.
 * STRICT POLICY: NEVER touch, click, focus, or fill Country Phone Code.
 */
export function isCountryPhoneCodeField(label = '', field = {}) {
  const text = String(label || '').trim().toLowerCase();
  const idOrName = String(field?.id || field?.name || field?.automationId || '').toLowerCase();
  return /country\s*(\/\s*territory\s*)?phone\s*code|^country\s*code$|phone.*country.*code|territory\s*phone\s*code|dialing\s*code|country\s*dial\s*code/i.test(text)
    || /countryphonecode|country-phone-code|country_phone_code|countrycode|country-code/i.test(idOrName)
    || /country.*phone.*code|phone.*country.*code/i.test(idOrName)
    || /\(\+(?:1|91|44|61|33|49)\)/.test(text);
}

/**
 * Detects whether a label or field is phone-related (Phone Number, Phone Device Type, Mobile, etc.)
 * Strictly mandatory across all Workday forms regardless of whether marked required or optional.
 * Note: Country Phone Code is explicitly EXCLUDED (auto-bound by Country selection; never touched).
 */
export function isPhoneRelatedField(label = '', field = {}) {
  const text = String(label || '').trim().toLowerCase();
  const idOrName = String(field?.id || field?.name || field?.automationId || '').toLowerCase();
  if (/phone\s*extension|\bextension\b/i.test(text) && !/number|type|device|code/i.test(text)) return false;
  if (isCountryPhoneCodeField(label, field)) return false;
  if (/phone(\s*device)?\s*type|phone\s*type|device\s*type/i.test(text)) return true;
  if (/phone(\s*number)?|mobile(\s*number|\s*phone)?|cell(\s*phone)?|telephone/i.test(text)) return true;
  if (/phonenumber|phone-number|phonetype|phone-device-type/i.test(idOrName)) return true;
  return false;
}

export function isSkippableUnimportantLabel(label = '', field = {}, stepName = '') {
  const text = String(label || '').trim();
  if (!text) return true;
  // Never treat internal Workday DOM wrapper labels or raw UUIDs as fillable questions (even inside required containers)
  const plainNoStar = text.replace(/\*+/g, '').trim();
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(plainNoStar)
    || /^(?:multiselect\s*input\s*container|prompt\s*selection\s*label|items\s*selected|language\s*selector\s*button|select\s*one)$/i.test(plainNoStar)
  ) {
    return true;
  }
  if (isCountryPhoneCodeField(label, field)) return true;
  if (isPhoneRelatedField(label, field)) return false;
  if (isCc305SelfIdentifyField(label, field, stepName)) return false;
  if (hasRequiredSignal(text, field)) return false;
  if (isMinimumAgeQuestion(text)) return false;
  const lower = text.toLowerCase();
  if (/^languages?$/i.test(lower)) {
    const ctx = `${field?.containerText || ''} ${field?.stepName || stepName || ''}`.toLowerCase();
    if (/self\s*identify|cc-305|omb control number/i.test(ctx)) return false;
  }
  const looksLikeQuestion = /\?/.test(text)
    || /^(are you|have you|do you|will you|please (select|indicate|confirm|choose))/i.test(text);
  if (SKIP_LABEL_PATTERNS.some((re) => re.test(lower))) return true;
  // Skip instructional "voluntary" chrome — never skip a real question on that page
  if (/\bvoluntary\b/i.test(lower)) {
    if (
      looksLikeQuestion
      || /gender|sex|race|ethnic|veteran|hispanic|latino|disability|terms and conditions|consent|certify|years old|age of/i.test(lower)
    ) {
      return false;
    }
    return true;
  }
  if (isOptionalIfApplicableLabel(text)) return true;
  return false;
}

/**
 * True when Workday marks the field mandatory (red *, aria-required, or DOM required flag).
 * Does not treat instructional "required field" page text as mandatory by itself.
 */
export function isMandatoryField(label = '', field = {}, stepName = '') {
  const text = String(label || '').trim();
  if (!text) return false;
  if (/\bnot\s+required\b/i.test(text)) return false;
  if (isCountryPhoneCodeField(label, field)) return false; // Strictly auto-populated by Country selection — never mandatory/touch
  if (isPhoneRelatedField(label, field)) return true;
  if (isMinimumAgeQuestion(text)) return true;
  if (isCc305SelfIdentifyField(label, field, stepName)) return true;
  if (SKIP_LABEL_PATTERNS.some((re) => re.test(text.toLowerCase()))) return false;
  const plain = text.replace(/\*+$/, '').trim();
  if (/^(race(\s*[\/\-]\s*ethnicity)?|ethnicity|gender|sex|hispanic|latino|veteran(\s*status)?)$/i.test(plain)) return true;
  const effectiveStep = String(stepName || field?.stepName || '');
  if (/voluntary|self[- ]?identif|disclos|eeo|equal|diversity/i.test(effectiveStep) && /gender|sex|race|ethnic|veteran|hispanic|latino|disability/i.test(text)) return true;

  // Workday Application Questions step: all custom questions on this page are mandatory to submit application
  if (/application\s*questions?|custom\s*questions?|candidate\s*questions?|additional\s*questions?|assessment/i.test(effectiveStep)) {
    if (!SKIP_LABEL_PATTERNS.some((re) => re.test(text.toLowerCase()))) {
      return true;
    }
  }

  // Any explicit question format (ends with ? or starts with question verb)
  const looksLikeQuestion = /\?/.test(text)
    || /^(are you|have you|do you|will you|can you|how many|what is|which|please (select|indicate|confirm|specify|choose))\b/i.test(text);
  if (looksLikeQuestion && !SKIP_LABEL_PATTERNS.some((re) => re.test(text.toLowerCase()))) {
    return true;
  }

  // Choice fields (dropdown, radio, select, combobox) for core application data
  const fType = String(field?.fieldType || field?.type || '').toLowerCase();
  if (/dropdown|select|radio|combobox/i.test(fType) && !SKIP_LABEL_PATTERNS.some((re) => re.test(text.toLowerCase()))) {
    if (/how did you hear|referral source|source|country|phone.*type/i.test(text)) return true;
  }

  return hasRequiredSignal(text, field);
}

/**
 * Include in scan harvest / terminal prompt / scan fill.
 */
export function shouldIncludeInScan(label = '', field = {}, stepName = '') {
  const text = String(label || '').trim();
  if (!text) return false;
  if (/^password\b|confirm\s*password|verify\s*password/i.test(text)) return false;
  if (isCountryPhoneCodeField(label, field)) return false; // Auto-bound by Country; never scan or prompt
  if (isCc305SelfIdentifyField(label, field, stepName)) return true;
  if (isMinimumAgeQuestion(text)) return true;
  if (isMandatoryField(text, field, stepName)) return true;
  // Allow short EEO labels (Race, Sex) that are otherwise under the length floor
  const plain = text.replace(/\*+$/, '').trim();
  const shortEeo = /^(race|ethnicity|gender|sex|hispanic|veteran(\s*status)?)$/i.test(plain);
  if (shortEeo) return true;
  if (text.length < 3) return false;
  if (/upload\s*(another|additional)|drop\s*files|cover\s*letter/i.test(text)) return false;

  const effectiveStep = String(stepName || field?.stepName || '');
  if (/application\s*questions?|custom\s*questions?|candidate\s*questions?/i.test(effectiveStep)) {
    if (!SKIP_LABEL_PATTERNS.some((re) => re.test(text.toLowerCase()))) {
      return true;
    }
  }

  return false;
}

/** Skip fill/prompt for optional fields (default). Set profile._fillOptionalFields = true to fill everything. */
export function shouldSkipOptionalFill(label = '', field = {}, profile = {}, stepName = '') {
  if (isPhoneRelatedField(label, field)) return false;
  if (profile?._fillOptionalFields === true) return false;
  return !shouldIncludeInScan(label, field, stepName);
}

/** @deprecated Use shouldSkipOptionalFill */
export function shouldSkipScanFill(label = '', field = {}, profile = {}) {
  return shouldSkipOptionalFill(label, field, profile);
}

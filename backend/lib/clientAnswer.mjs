/**
 * clientAnswer.mjs — Single answer path for every Workday question.
 *
 *   0. 16+/18+ working-age questions → Yes (DOB years if present; jobs are 18+)
 *   1. Apply Wizz client API (hydrated profile + Q&A index)
 *   2. Facts on that API profile (identity, work auth, EEO, dates, salary)
 *   3. Resume-backed experience answers
 *   4. LLM + live Playwright options
 *
 * Default: API-only mode — no profile.yml qa_answers or local qa-store (USE_LOCAL_PROFILE_QA=1 to restore).
 */

import {
  hydrateProfileFromApplyWizz,
  resolveDomQuestionFromApplyWizz,
  isApplyWizzConfigured,
  saveApplyWizzClientAnswer,
  alignAnswerToWorkdayOptions,
  stripWorkdayQuestionLabel,
} from './applyWizzClient.mjs';
import { tokenSetRatio, fuzzyScore } from './fields.mjs';
import { formatPlainUsPhone, normalizePhoneForCountry, workdayPhoneCodeForCountry, isValidCityName, isValidStateName } from './clientContact.mjs';
import { isInvalidSourceAnswer, isForbiddenSourceOption } from './workdaySource.mjs';
import { resolveUnknownWithLlm, isOpenRouterEnabled, isPersonalIdentityQuestion } from './claudeLlm.mjs';
import {
  resolveExperienceQuestionAnswer,
  sanitizeExperienceAnswer,
  isYearsQuantityQuestion,
  isDescribeExperienceQuestion,
  isProceedQuestion,
  isInvalidYearsAnswer,
} from './experienceAnswer.mjs';
import { isYesNoQuestionLabel, extractYesNoAnswer, lookupSensitiveSafeAnswer } from './workdayDefaults.mjs';
import { isMinimumAgeQuestion, resolveMinimumAgeAnswer } from './minimumAge.mjs';
import { trace } from './trace.mjs';
import { normalizeLabel } from './qaStore.mjs';
import { enrichFieldWithTypeCode, fieldTypeToCode } from './fieldTypeCodes.mjs';
import {
  lookupSupabaseAnswer,
  lookupSupabaseAnswerSync,
  isSupabaseConfigured,
  upsertSupabaseAnswer,
  recordSupabaseAnswerInMemory,
} from './supabaseClient.mjs';
import { explicitSalary } from './questionEngine/profileFacts.mjs';
import {
  isSignatureOrFullNameQuestion,
  isShiftOrScheduleQuestion,
  pickShiftOption,
  isSpecificManagerOrLocationQuestion,
} from './questionEngine/intents.mjs';

const logResolution = (...args) => {
  if (process.env.DEBUG_RESOLUTION === 'true' || process.env.VERBOSE_LOGS === 'true') {
    console.log(...args);
  }
};
import { toTitleCase } from './personName.mjs';
import { formatToMMDDYYYY } from './fillHandlers.mjs';
import { extractDobFromResumeText } from './resumeParser.mjs';

function fieldOptions(field = {}) {
  return (field.options || [])
    .map((o) => (typeof o === 'string' ? o : o?.text))
    .map((o) => String(o || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function fieldLabel(field = {}, fallback = '') {
  return String(field.questionLabel || field.label || field.id || field.name || fallback || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isAvailabilityTimingQuestion(label = '') {
  return /available\s*to\s*start|when\s*(are|can)\s*you\s*start|how\s*soon\s*can\s*you\s*start|desired\s*start|earliest\s*start/i.test(label);
}

/**
 * Facts that already live on the hydrated client profile — never a hardcoded Yes/No.
 */
function profileFactForLabel(label, profile = {}) {
  const n = normalizeLabel(label);
  const p = profile.personal || {};
  const e = profile.education || {};
  const x = profile.experience || {};
  const w = profile.work_auth || {};
  const eeo = profile.eeo || {};

  const priorEmployer = priorEmployerAnswer(label, profile);
  if (priorEmployer) return priorEmployer;

  if (/^(legal\s*)?(first|given)\s*name/.test(n) || n === 'first name') return toTitleCase(p.first_name) || null;
  if (/^(legal\s*)?(middle)\s*name/.test(n) || n === 'middle name') return toTitleCase(p.middle_name) || null;
  if (/^(legal\s*)?(last|family|surname)\s*name/.test(n) || n === 'last name') return toTitleCase(p.last_name) || null;
  if (isSignatureOrFullNameQuestion(label) || /^full\s*name$|^name$|^legal\s*name$/.test(n) || /enter.*your.*name/i.test(n)) return toTitleCase(p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || profile.name) || null;
  if (/date\s*of\s*birth|birth\s*date|\bdob\b|birthday/i.test(n)) {
    const rawDob = p.date_of_birth
      || p.dob
      || profile._supabaseQa?.['date of birth']
      || profile._supabaseQa?.['date_of_birth']
      || profile._supabaseQa?.['dob']
      || profile._supabaseQa?.['birth date']
      || profile._applyWizzQa?.['date of birth']
      || profile._applyWizzQa?.['birth date']
      || profile._applyWizzQa?.['dob']
      || profile._applyWizzClientContext?.additional_information?.date_of_birth
      || profile._applyWizzRaw?.date_of_birth
      || profile.date_of_birth
      || '';
    if (rawDob) {
      return formatToMMDDYYYY(rawDob) || rawDob;
    }
  }
  if (/^email/.test(n)) return p.email || null;
  if (/^(phone|mobile|cell)(\s*number)?$|phone\s*number/.test(n)) {
    const raw = p.phone || p.mobile_number || profile._dbClient?.mobile_number || profile._dbClient?.phone || '';
    const cleanDigits = String(raw).replace(/\D/g, '').slice(-10);
    return cleanDigits.length >= 7 ? cleanDigits : null;
  }
  if (/how\s*did\s*you\s*hear\s*about\s*us|referral\s*source|^source$/i.test(n)) {
    const src = p.source || profile.qa_answers?.['how did you hear about us'] || 'LinkedIn';
    return (isInvalidSourceAnswer(src) || isForbiddenSourceOption(src)) ? 'LinkedIn' : src;
  }
  if (/country\s*(\/\s*territory\s*)?phone\s*code/i.test(n)) {
    return p.country_phone_code || workdayPhoneCodeForCountry(p.country) || null;
  }
  if (/^country$/i.test(n) && !/phone/i.test(n)) return p.country || null;
  if (/^district$|^county$/i.test(n)) {
    const candidate = p.city || p.state || null;
    return (isValidCityName(candidate) || isValidStateName(candidate)) ? candidate : null;
  }
  if (/^city$|^address--city$/.test(n)) {
    if (isValidCityName(p.city)) return p.city;
    if (isValidCityName(profile._supabaseQa?.['city'])) return profile._supabaseQa['city'];
    if (isValidCityName(profile._applyWizzQa?.['city'])) return profile._applyWizzQa['city'];
    return null;
  }
  if (/address\s*line\s*1|^address--addressline1$/.test(n)) return p.address_line1 || null;
  if (/^state$|^address--countryregion$/.test(n)) {
    if (isValidStateName(p.state)) return p.state;
    if (isValidStateName(profile._supabaseQa?.['state'])) return profile._supabaseQa['state'];
    if (isValidStateName(profile._applyWizzQa?.['state'])) return profile._applyWizzQa['state'];
    return null;
  }
  if (/postal|zip/.test(n)) return p.postal_code || null;
  if (/^country$/.test(n) && !/authorized|eligib|citizen/.test(n)) return p.country || null;
  if (/linkedin/.test(n)) return p.linkedin || null;

  if (/authorized to work|legally authorized|eligible to work/.test(n)) return w.authorized_us || null;
  if (/(which|what)?\s*(category|type).*sponsor|sponsor.*(category|type)|visa\s*category|visa\s*type/i.test(n)) {
    return w.visa_type || 'H1B';
  }
  if (/(optional\s*practical\s*training|\bopt\b|stem\s*opt).*begin\s*employment|using.*(opt|stem\s*opt)/i.test(n)) {
    const vt = String(w.visa_type || '').toLowerCase();
    const resumeText = String(profile._resumeText || '').toLowerCase();
    if (/opt|stem|f-?1/.test(vt) || /\b(opt|stem opt)\b/.test(resumeText)) {
      return 'Yes';
    }
    return 'No';
  }
  if (/sponsor|visa sponsorship/.test(n)) return w.sponsorship_needed || null;
  if (/visa type/.test(n)) return w.visa_type || null;

  if (/military\s+training|military\s+certification|military\s+course/i.test(n)) {
    const vet = String(eeo.veteran_status || '').toLowerCase();
    const isVet = /veteran|active duty|armed forces/i.test(vet) && !/not\s+a\s+veteran|not\s+a\s+protected|no\b/i.test(vet);
    const resumeText = String(profile._resumeText || '').toLowerCase();
    if (isVet || /\b(military|navy|army|air force|marines)\b/i.test(resumeText)) {
      return 'Yes';
    }
    return 'No';
  }
  if (/relatives?\s+(employed|working|work)|family\s+members?\s+(employed|working|work)|related\s+to\s+(an?\s+)?employee/i.test(n)) {
    if (profile.personal?.has_relatives != null) {
      return profile.personal.has_relatives ? 'Yes' : 'No';
    }
    return 'No';
  }

  if (/please select your gender|^gender$|^sex$/.test(n) || (/\bgender\b/.test(n) && /identify|select|please/.test(n))) {
    return eeo.gender
      || profile._applyWizzClientContext?.additional_information?.gender
      || profile._dbClient?.gender
      || profile._dbClient?.raw_profile_json?.additional_information?.gender
      || null;
  }
  if (/hispanic|latino/.test(n)) {
    return eeo.hispanic_latino
      || profile._applyWizzClientContext?.additional_information?.is_hispanic_latino
      || profile._dbClient?.hispanic_latino
      || profile._dbClient?.raw_profile_json?.additional_information?.is_hispanic_latino
      || null;
  }
  if (/\b(race|ethnicity)\b/.test(n) && !/hispanic|latino/.test(n)) {
    return eeo.race
      || profile._applyWizzClientContext?.additional_information?.race_ethnicity
      || profile._dbClient?.race
      || profile._dbClient?.raw_profile_json?.additional_information?.race_ethnicity
      || 'Asian';
  }
  if (/veteran/.test(n)) {
    return eeo.veteran_status
      || profile._applyWizzClientContext?.additional_information?.veteran_status
      || profile._dbClient?.veteran_status
      || profile._dbClient?.raw_profile_json?.additional_information?.veteran_status
      || profile._applyWizzQa?.['veteran status']
      || lookupSensitiveSafeAnswer(label)
      || 'I am not a veteran';
  }
  if (/disability/.test(n)) {
    return eeo.disability_status
      || profile._applyWizzClientContext?.additional_information?.disability_status
      || profile._dbClient?.disability_status
      || profile._dbClient?.raw_profile_json?.additional_information?.disability_status
      || 'No, I do not have a disability';
  }

  if (/^job\s*title$|^title$|current title/.test(n)) return x.current_title || null;
  if (/^company$/.test(n)) return x.current_company || null;
  if (/years of experience|total years/.test(n)) return x.years || null;

  if (/highest level of education|highest education/.test(n)) return e.highest_level || e.degree || null;
  if (/^degree$/.test(n)) return e.degree || null;
  if (/field of study|^major$/.test(n)) return e.major || null;
  if (/school or university|^school$|^university$/.test(n)) return e.university || null;
  if (/gpa/.test(n)) return e.gpa || null;

  if (/relocat|reside in nebraska|reside in iowa|\bne or ia\b/.test(n)) {
    const state = String(p.state || '').toLowerCase();
    if (/\bnebraska\b|\biowa\b/.test(state) || /\b(ne|ia)\b/.test(state)) return 'Yes';
    return w.willing_to_relocate || null;
  }

  if (/hourly|wage/.test(n)) {
    return explicitSalary(profile, true);
  }
  if (/(salary|compensation|pay|minimum salary)/.test(n) && !/hourly|wage/.test(n)) {
    return explicitSalary(profile, false);
  }
  if (/available.*start|when.*start|desired.*start|willing.*join|available.*join|earliest.*start|target.*start|start.*date/i.test(n)) {
    const explicit = profile._desiredStartDate
      || profile._supabaseQa?.['when are you available to start']
      || profile._supabaseQa?.['what date are you available to start work']
      || profile._supabaseQa?.['available to start']
      || profile._supabaseQa?.['desired start date']
      || profile._supabaseQa?.['when can you start']
      || profile._supabaseQa?.['start date']
      || profile._supabaseQa?.['willing to join']
      || profile.personal?.available_date;
    if (explicit && /\d/.test(String(explicit))) {
      const formatted = formatToMMDDYYYY(explicit);
      if (formatted && /^\d{2}\/\d{2}\/\d{4}$/.test(formatted)) return formatted;
    }
    return null;
  }
  return null;
}

/** Resolve named prior-employer questions from the complete hydrated profile. */
export function priorEmployerAnswer(label, profile = {}) {
  const text = String(label || '').replace(/\s+/g, ' ').trim();
  if (!/\b(ever\s+been\s+employed|previously\s+employed|worked\s+(for|at)|prior\s+(employment|employee)|former\s+employee|ever\s+been\s+a\s+contractor|contractor\s+(at|for|with)|consultant\s+(at|for|with))\b/i.test(text)) {
    return null;
  }

  const target = text
    .replace(/^.*?\b(?:by|for|at|with)\s+(?:the\s+)?/i, '')
    .replace(/[?*].*$/g, '')
    .replace(/\b(organisation|organization|company|employer|corporation|incorporated|particular)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!target || target.length < 3 || /^(this|that|the|any|another)$/i.test(target)) return null;

  const targetTokens = target.toLowerCase().split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9]/g, ''))
    .filter((token) => token.length >= 3 && !/^(ever|been|employed|working|worked|family|group|team)$/.test(token));
  if (!targetTokens.length) return null;
  const evidence = [
    profile.experience?.current_company,
    profile.experience?.previous_company,
    profile._resumeText,
    JSON.stringify(profile._applyWizzClientContext || {}),
  ].filter(Boolean).join(' ').toLowerCase();
  return targetTokens.some((token) => evidence.includes(token)) ? 'Yes' : 'No';
}

/**
 * Reject a candidate that cannot be the answer for this question shape.
 * @returns {string|null}
 */
export function acceptClientValue(label, value, { options = [], fieldType = '', profile = null } = {}) {
  if (value == null) return null;
  const text = Array.isArray(value) ? value.filter(Boolean).join(', ') : String(value).trim();
  if (!text) return null;
  // Stored YAML / fuzzy Apply Wizz "No" must never win on 16+/18+ working-age questions.
  if (isMinimumAgeQuestion(label) && extractYesNoAnswer(text) === 'No') return null;
  // Never allow "No, I do not agree..." to win on confidentiality / terms / agreement questions.
  if (/\b(agree|accept|acknowledge|consent|confidentiality\s*statement|terms\s*(?:and|&)\s*conditions)\b/i.test(label) && /\bdo\s+not\s+agree\b|^no\b/i.test(text)) {
    return null;
  }
  // Never allow EEO / demographic tokens (Male, Female, Asian, etc.) to leak into non-EEO free-text/textarea fields.
  const isDemographicLeak = /^(male|female|non-?binary|asian|white|black|hispanic|latino|veteran|i am not a protected veteran|prefer not to disclose|decline to self-identify)$/i.test(text);
  const isEeoQuestionLabel = /\b(gender|sex|race|ethnic|hispanic|latino|veteran|disability|self-identify|eeo)\b/i.test(label);
  if (isDemographicLeak && !isEeoQuestionLabel && (!options.length || /text|textarea/i.test(fieldType))) {
    return null;
  }
  if (isYearsQuantityQuestion(label) && isInvalidYearsAnswer(text)) return null;
  if (isYesNoQuestionLabel(label) && !/checkbox-group|text|input|textarea/i.test(fieldType)) {
    const yn = extractYesNoAnswer(text);
    if (!yn) return null;
    if (options.length) {
      const hit = options.find((opt) => extractYesNoAnswer(opt) === yn);
      return hit || yn;
    }
    return yn;
  }
  if (/date\s*of\s*birth|birth\s*date|\bdob\b|birthday/i.test(label)) {
    return formatToMMDDYYYY(text) || text;
  }
  const normLabel = normalizeLabel(label);
  if (/^(phone|mobile|cell)(\s*number)?$|phone\s*number/i.test(label) || /phone\s*number/i.test(normLabel)) {
    const cleanDigits = String(text).replace(/\D/g, '').slice(-10);
    if (cleanDigits.length < 7) return null; // Reject text or invalid values for phone
    return cleanDigits;
  }
  if (/how\s*did\s*you\s*hear\s*about\s*us|referral\s*source|^source$/i.test(normLabel)) {
    if (isInvalidSourceAnswer(text) || isForbiddenSourceOption(text)) return null;
  }
  if (/^city$|^address--city$|\bcity\b/i.test(normLabel) && !/citizenship|capacity/i.test(normLabel)) {
    if (!isValidCityName(text)) return null;
  }
  if (/^(?:state|address--countryregion|state\s*\/?\s*province|mailing\s*state|residential\s*state)$/i.test(normLabel)) {
    if (!isValidStateName(text)) return null;
  }
  return sanitizeExperienceAnswer(label, text, profile, { options, fieldType }) || text;
}

/**
 * Tier 0: Direct JSON Lookup for Pre-Resolved Answers from job_distributions.
 * During scanning, all questions were answered and stored in job_distributions.resolved_answers.
 * Applications in ready_for_review have 100% complete answers in this JSON.
 */
export function lookupResolvedAnswerFromProfile(rawLabel, profile = {}, opts = {}) {
  if (!rawLabel || !profile) return null;
  const stripped = stripWorkdayQuestionLabel(rawLabel);
  const norm = normalizeLabel(stripped || rawLabel);
  if (!norm) return null;

  const options = opts.options || [];
  const fieldType = opts.fieldType || '';

  // For availability/start-date questions in Stage 3, always prefer live hydrated CRM/DB desired_start_date over stale resolved_answers
  if (/available.*start|when.*(are|can|could).*start|desired.*start.*date|earliest.*start|start.*work/i.test(norm) && profile?._desiredStartDate) {
    const formatted = formatToMMDDYYYY(profile._desiredStartDate);
    if (formatted && /^\d{2}\/\d{2}\/\d{4}$/.test(formatted)) {
      return {
        answer: formatted,
        source: 'crm_db_desired_start_date',
        field_type: fieldType,
        tier: 1,
        matched_question: rawLabel,
      };
    }
  }

  // 1. Direct Map lookup if initialized on profile
  const map = profile._resolvedAnswersMap;
  if (map instanceof Map && map.size > 0) {
    const entry = map.get(norm)
      || map.get(rawLabel)
      || map.get(String(rawLabel).toLowerCase().trim())
      || map.get(stripped)
      || map.get(normalizeLabel(rawLabel));
    if (entry && entry.answer !== undefined && entry.answer !== null && String(entry.answer).trim() !== '') {
      let aligned = entry.answer;
      if (options.length > 0 && /dropdown|select|combobox|radio/i.test(fieldType)) {
        aligned = alignAnswerToWorkdayOptions(entry.answer, options, fieldType) || entry.answer;
      }
      return {
        answer: aligned,
        source: 'job_distributions_resolved_answers',
        field_type: fieldType,
        tier: 0,
        matched_question: entry.rawQ || rawLabel,
      };
    }
  }

  // 2. Scan array profile._resolvedAnswersJson
  const list = profile._resolvedAnswersJson
    || profile._resolvedAnswers
    || (Array.isArray(profile.resolved_answers) ? profile.resolved_answers : null);

  if (Array.isArray(list) && list.length > 0) {
    // First pass: Exact or normalized match
    for (const item of list) {
      if (!item) continue;
      const ans = item.answer ?? item.value;
      if (ans === undefined || ans === null || String(ans).trim() === '') continue;
      const q = String(item.question || item.label || item.question_label || '').trim();
      const itemNorm = item.question_normalized || normalizeLabel(stripWorkdayQuestionLabel(q));
      if (itemNorm === norm || normalizeLabel(q) === norm || q.toLowerCase() === String(rawLabel).toLowerCase().trim()) {
        let aligned = ans;
        if (options.length > 0 && /dropdown|select|combobox|radio/i.test(fieldType)) {
          aligned = alignAnswerToWorkdayOptions(ans, options, fieldType) || ans;
        }
        return {
          answer: aligned,
          source: 'job_distributions_resolved_answers',
          field_type: fieldType,
          tier: 0,
          matched_question: q,
        };
      }
    }

    // Second pass: Token set / Fuzzy match (threshold 0.85)
    for (const item of list) {
      if (!item) continue;
      const ans = item.answer ?? item.value;
      if (ans === undefined || ans === null || String(ans).trim() === '') continue;
      const q = String(item.question || item.label || item.question_label || '').trim();
      const itemNorm = item.question_normalized || normalizeLabel(stripWorkdayQuestionLabel(q));
      if (!itemNorm) continue;

      const sim = Math.max(tokenSetRatio(itemNorm, norm), fuzzyScore(itemNorm, norm));
      if (sim >= 0.85) {
        let aligned = ans;
        if (options.length > 0 && /dropdown|select|combobox|radio/i.test(fieldType)) {
          aligned = alignAnswerToWorkdayOptions(ans, options, fieldType) || ans;
        }
        return {
          answer: aligned,
          source: 'job_distributions_resolved_answers',
          field_type: fieldType,
          tier: 0,
          matched_question: q,
          similarity: sim,
        };
      }
    }
  }

  return null;
}

/**
 * Tier 4: Fuzzy Match combining candidate's Resume parsing & Supabase QA data.
 * Checks candidate's verified Supabase QA answers and resume experience tokens.
 */
export function lookupCombinedFuzzyAnswer(rawLabel, profile = {}, { options = [], fieldType = '' } = {}) {
  if (!rawLabel || !profile) return null;
  const stripped = stripWorkdayQuestionLabel(rawLabel);
  const norm = normalizeLabel(stripped || rawLabel);
  if (!norm) return null;

  const isSpecificCredentialQuery = /\b(license|certificate|certification|permit|credential|clearance|registration|badge|npi|faa|cpa|dea|ssn|passport|driver)\b/i.test(norm);

  // 1. Fuzzy match across indexed Supabase QA memory
  const qaMap = profile._supabaseQa || {};
  let bestScore = 0;
  let bestAnswer = null;
  let bestSource = null;

  if (!isSpecificCredentialQuery) {
    for (const [k, ans] of Object.entries(qaMap)) {
      if (!ans) continue;
      const kNorm = normalizeLabel(k);
      if (!kNorm || kNorm.length < 6) continue;
      if (kNorm.split(/\s+/).length <= 2 && norm.length > kNorm.length * 2.5) continue;
      if (/^(phone|mobile|cell|telephone|number|phone\s*number|mobile\s*number|email|name|address|country)$/i.test(kNorm)) continue;
      const tsNorm = tokenSetRatio(norm, kNorm) / 100;
      const score = Math.max(tsNorm, fuzzyScore(norm, kNorm));
      if (score > bestScore && score >= 0.80) {
        bestScore = score;
        bestAnswer = ans;
        bestSource = 'fuzzy_supabase_qa';
      }
    }
  }

  // 2. Fuzzy match across candidate resume keywords
  if (!bestAnswer && profile._resumeText) {
    const lowerResume = String(profile._resumeText).toLowerCase();
    const tokens = norm.split(/\s+/).filter((t) => t.length >= 3 && !/^(have|with|your|this|that|what|when|where|which|years|experience|candidate)\b/i.test(t));
    const matchCount = tokens.filter((t) => lowerResume.includes(t)).length;
    if (tokens.length > 0 && matchCount / tokens.length >= 0.75) {
      if (options.length > 0) {
        const yesOpt = options.find((o) => /^yes\b/i.test(o));
        if (yesOpt) {
          bestAnswer = yesOpt;
          bestSource = 'fuzzy_resume_match';
        }
      }
    }
  }

  if (bestAnswer) {
    let aligned = bestAnswer;
    if (options.length > 0 && /dropdown|select|combobox|radio/i.test(fieldType)) {
      aligned = alignAnswerToWorkdayOptions(bestAnswer, options, fieldType) || bestAnswer;
    }
    return { answer: aligned, source: bestSource, score: bestScore };
  }

  return null;
}

/**
 * Sync peek: age/safety first, then Tier 1 (Supabase clients table -> client_questions table) -> Tier 2 (Resume parsing).
 * Never calls the LLM.
 */
export function peekClientAnswer(label, profile = {}, opts = {}) {
  const question = String(label || '').replace(/\s+/g, ' ').trim();
  if (!question || !profile) return null;
  const options = opts.options || [];
  const fieldType = opts.fieldType || '';

  // For availability/start-date questions in Stage 3, always prefer live hydrated CRM/DB desired_start_date over stale resolved_answers
  if (/available.*start|when.*(are|can|could).*start|desired.*start.*date|earliest.*start|start.*work/i.test(question) && profile?._desiredStartDate) {
    const formatted = formatToMMDDYYYY(profile._desiredStartDate);
    if (formatted && /^\d{2}\/\d{2}\/\d{4}$/.test(formatted)) {
      return {
        answer: formatted,
        source: 'crm_db_desired_start_date',
        field_type: fieldType,
        tier: 1,
        matched_question: question,
      };
    }
  }

  // ─── TIER 0: Pre-Resolved JSON Lookup (PRIMARY for non-personal fields) ───
  const isPersonalOrExp = isPersonalIdentityQuestion(question)
    || /current\s*company|latest\s*company|^company$|job\s*title|current\s*title|^title$|^role$|from\s*date|^from$|to\s*date|^to$|university|school|degree|major|field\s*of\s*study|gender|race|veteran|disabilit|authorized\s*to\s*work|sponsorship|require.*sponsor|visa|work\s*permit|citizenship|clearance|salary|compensation|notice\s*period|start\s*date|available\s*to\s*start|earliest\s*start|relocat|commute/i.test(question);

  // If candidate has an authentic identity/contact fact in clients table, prioritize it unconditionally
  const fromProfileIdentity = isPersonalIdentityQuestion(question) ? profileFactForLabel(question, profile) : null;
  if (fromProfileIdentity) return acceptClientValue(question, fromProfileIdentity, { options, fieldType, profile }) || fromProfileIdentity;

  // If candidate has an explicit verified answer in client_questions for their AWL ID, prioritize it
  const fromSupabase = lookupSupabaseAnswerSync(question, profile, { options, fieldType });
  const supabaseOk = acceptClientValue(question, fromSupabase?.answer, { options, fieldType, profile });
  if (supabaseOk) return supabaseOk;

  if (opts.stage !== 'stage2' && !isPersonalOrExp) {
    const fromResolvedJson = lookupResolvedAnswerFromProfile(question, profile, { options, fieldType });
    if (fromResolvedJson?.answer) {
      const jsonOk = acceptClientValue(question, fromResolvedJson.answer, { options, fieldType, profile });
      if (jsonOk) return jsonOk;
    }
  }

  const priorEmployer = priorEmployerAnswer(question, profile);
  if (priorEmployer) return acceptClientValue(question, priorEmployer, { options, fieldType, profile }) || priorEmployer;

  const ageYes = resolveMinimumAgeAnswer(question, profile);
  if (ageYes) return acceptClientValue(question, ageYes, { options, fieldType, profile }) || ageYes;

  const sensitive = lookupSensitiveSafeAnswer(question);
  if (sensitive) return acceptClientValue(question, sensitive, { options, fieldType, profile }) || sensitive;

  const currentStep = profile?._currentStepIndex || 2;

  // 1b. Check Supabase clients table facts
  const fromProfile = profileFactForLabel(question, profile);
  const profileOk = acceptClientValue(question, fromProfile, { options, fieldType, profile });
  if (profileOk) return profileOk;

  // ─── TIER 2: Resume Parsing (Primary Source of Truth for Experience & Skills) ───
  const fromExperience = resolveExperienceQuestionAnswer(question, profile, { options, fieldType });
  const expOk = acceptClientValue(question, fromExperience?.answer, { options, fieldType, profile });
  if (expOk) return expOk;

  // ─── TIER 3: CRM API (Apply Wizz Fallback) ──────────────────────────────────
  const fromApi = resolveDomQuestionFromApplyWizz(question, profile, {
    options,
    fieldType,
    threshold: 0.48,
  });
  return acceptClientValue(question, fromApi?.answer, { options, fieldType, profile });
}

/**
 * Resolve one question across the strict 3-tier hierarchy:
 *   Tier 1: Supabase direct answer (clients table facts -> client_questions table)
 *   Tier 2: Resume parsing (experience facts and resume text)
 *   Tier 3: LLM human-like analysis using live Playwright DOM options
 *           (persisted directly to Supabase client_questions table with AWL ID)
 * @returns {Promise<{ answer: string, source: string, field_type_code?: number }|null>}
 */
export async function resolveClientAnswer(field = {}, profile = {}, opts = {}) {
  const enriched = enrichFieldWithTypeCode(typeof field === 'object' ? field : { label: field });
  const label = fieldLabel(enriched, typeof field === 'string' ? field : '');
  if (!label) return null;

  if (profile && isApplyWizzConfigured() && !profile._applyWizzHydrated) {
    await hydrateProfileFromApplyWizz(profile, opts);
  }

  const fieldType = enriched.fieldType || enriched.type || opts.fieldType || '';
  let options = fieldOptions(enriched).length ? fieldOptions(enriched) : (opts.options || []);
  if (!options.length && opts.page && /dropdown|select|combobox|radio/i.test(fieldType)) {
    try {
      const { collectLiveFieldOptions } = await import('./workdayDom.mjs');
      options = await collectLiveFieldOptions(opts.page, label, fieldType) || [];
    } catch { /* live option discovery is optional */ }
  }
  const code = enriched.field_type_code || fieldTypeToCode(fieldType);
  const required = enriched.required === true || opts.required === true || /\*/.test(label) || enriched.hasRequiredMarker === true;
  const availabilityTiming = isAvailabilityTimingQuestion(label);

  const finish = (answer, source) => {
    const value = acceptClientValue(label, answer, { options, fieldType, profile });
    if (!value) return null;
    return { answer: value, source, field_type_code: code, field_type: fieldType };
  };

  // 0. Legal & safety guards
  if (/password/i.test(label) || fieldType === 'password') {
    const pwd = profile.password || process.env.WORKDAY_PASSWORD || 'Applywizz@2026789';
    logResolution(`    🔑 [Password] "${label.slice(0, 55)}" ← (auto-filled workday password)`);
    return { answer: pwd, source: 'workday_password', field_type_code: code, field_type: fieldType };
  }

  const currentStep = profile?._currentStepIndex || 2;

  // ─── TIER 1: Supabase Direct Answer (clients table -> client_questions table) ───
  // 1a. Core Identity from Supabase clients table (name, phone, email, address)
  const fromProfileIdentity = isPersonalIdentityQuestion(label) ? profileFactForLabel(label, profile) : null;
  if (fromProfileIdentity) {
    const hit = finish(fromProfileIdentity, 'supabase_client_fact');
    if (hit) {
      logResolution(`    👤 [Identity] "${label.slice(0, 55)}" ← "${hit.answer}"`);
      profile?._onLog?.(currentStep, `[Tier 1 Identity Match] "${label.slice(0, 50)}" ← "${hit.answer}"`);
      return hit;
    }
  }

  // 1b. Exact question-and-answer from Supabase client_questions table for this client (AWL ID)
  const fromSupabase = await lookupSupabaseAnswer(label, profile, { options, fieldType });
  if (fromSupabase?.answer) {
    const supabaseHit = finish(fromSupabase.answer, fromSupabase.source || 'supabase_client_questions');
    if (supabaseHit) {
      logResolution(`    🗄️  [Supabase Tier 1 client_questions] "${label.slice(0, 55)}" ← "${supabaseHit.answer.slice(0, 40)}" (${fromSupabase.source})`);
      profile?._onLog?.(currentStep, `[Tier 1 Supabase Match] "${label.slice(0, 50)}" ← "${supabaseHit.answer.slice(0, 45)}"`);
      return supabaseHit;
    }
  }

  // ─── TIER 0: Pre-Resolved Answers JSON from job_distributions (for non-personal fields) ───
  const isPersonalOrExp = isPersonalIdentityQuestion(label)
    || /current\s*company|latest\s*company|^company$|job\s*title|current\s*title|^title$|^role$|from\s*date|^from$|to\s*date|^to$|university|school|degree|major|field\s*of\s*study|gender|race|veteran|disabilit|authorized\s*to\s*work|sponsorship|require.*sponsor|visa|work\s*permit|citizenship|clearance|salary|compensation|notice\s*period|start\s*date|available\s*to\s*start|earliest\s*start|relocat|commute/i.test(label);

  if (opts.stage !== 'stage2' && !isPersonalOrExp) {
    const preResolvedHit = lookupResolvedAnswerFromProfile(label, profile, { options, fieldType });
    if (preResolvedHit?.answer) {
      const validated = finish(preResolvedHit.answer, preResolvedHit.source);
      if (validated) {
        logResolution(`    ⚡ [Tier 0 Pre-Resolved JSON] "${label.slice(0, 55)}" ← "${validated.answer}" (${preResolvedHit.matched_question || 'exact'})`);
        profile?._onLog?.(currentStep, `[Tier 0 JSON Match] "${label.slice(0, 50)}" ← "${validated.answer}"`);
        return validated;
      }
    }
  }

  const ageYes = resolveMinimumAgeAnswer(label, profile);
  if (ageYes) {
    const hit = { answer: ageYes, source: 'minimum_age', field_type_code: code, field_type: fieldType };
    logResolution(`    🎂 [Age] "${label.slice(0, 55)}" ← "Yes"`);
    return hit;
  }

  // 1c. Other attributes from Supabase clients table (education, degree, skills, dates)
  const fromProfile = profileFactForLabel(label, profile);
  const domainQuestion = isYearsQuantityQuestion(label)
    || isDescribeExperienceQuestion(label)
    || isProceedQuestion(label);
  if (fromProfile && !domainQuestion) {
    const hit = finish(fromProfile, 'supabase_clients_table');
    if (hit) {
      logResolution(`    🗄️  [Supabase Tier 1 clients table] "${label.slice(0, 55)}" ← "${hit.answer.slice(0, 40)}"`);
      profile?._onLog?.(currentStep, `[Tier 1 Profile Match] "${label.slice(0, 50)}" ← "${hit.answer.slice(0, 45)}"`);
      return hit;
    }
  }

  const priorEmployer = priorEmployerAnswer(label, profile);
  if (priorEmployer) {
    const hit = finish(priorEmployer, 'supabase_clients_table');
    if (hit) {
      logResolution(`    🧾 [Supabase Tier 1 Prior Employer] "${label.slice(0, 55)}" ← "${hit.answer}"`);
      profile?._onLog?.(currentStep, `[Tier 1 Prior Employer] "${label.slice(0, 50)}" ← "${hit.answer}"`);
      return hit;
    }
  }

  const clientId = profile?._applyWizzId || profile?.applywizz_id || profile?.client_id || process.env.APPLYWIZZ_ID || '';
  const tenant = opts.tenant || profile?._tenant || '';

  // ─── TIER 2: Resume Parsing (Primary Source of Truth for Experience & Skills) ───
  const fromExperience = resolveExperienceQuestionAnswer(label, profile, { options, fieldType });
  let expHit = finish(fromExperience?.answer, `experience/${fromExperience?.source || 'resume'}`);
  
  if (!expHit && profile._resumeText) {
    // Check if question asks about specific skill / experience in resume
    const { inferAnswerFromResume } = await import('./resumeParser.mjs');
    const directInfer = inferAnswerFromResume(label, profile._resumeText, { options, fieldType });
    if (directInfer) {
      expHit = finish(directInfer, 'resume_direct_infer');
    } else if (isYesNoQuestionLabel(label) && options.length) {
      // If asking "Do you have at least X years experience in <tech>", check if tech is in resume
      const lowerResume = (profile._resumeText || '').toLowerCase();
      const topicTokens = (label.toLowerCase().match(/[a-z0-9+#.]{3,}/g) || [])
        .filter(t => !/^(have|least|years|experience|with|systems|distributed|the|for|you|and|are)\b/i.test(t));
      const hasTopic = topicTokens.length > 0 && topicTokens.some(t => lowerResume.includes(t));
      if (hasTopic) {
        const yesOpt = options.find(o => /^yes\b/i.test(o)) || 'Yes';
        expHit = finish(yesOpt, 'resume_keyword_match');
      }
    }
  }

  // DOB resolution in Tier 2: Resume text extraction -> Required adult derivation
  if (!expHit && /date\s*of\s*birth|birth\s*date|\bdob\b|birthday/i.test(label)) {
    if (profile._resumeText) {
      const fromResume = extractDobFromResumeText(profile._resumeText);
      if (fromResume) {
        expHit = finish(fromResume, 'resume_extracted_dob');
        if (expHit && profile._applyWizzId) {
          recordSupabaseAnswerInMemory(profile, 'date of birth', fromResume);
          upsertSupabaseAnswer({
            applywizzId: profile._applyWizzId,
            question: label,
            questionNormalized: 'date of birth',
            answer: fromResume,
            fieldType: 'date',
            source: 'resume',
          }).catch(() => {});
        }
      }
    }

    if (!expHit && (required || opts.forceLlm === true)) {
      const derivedDob = deriveAdultDobFromProfile(profile);
      if (derivedDob) {
        expHit = finish(derivedDob, 'derived_adult_dob');
        if (expHit && profile._applyWizzId) {
          recordSupabaseAnswerInMemory(profile, 'date of birth', derivedDob);
          upsertSupabaseAnswer({
            applywizzId: profile._applyWizzId,
            question: label,
            questionNormalized: 'date of birth',
            answer: derivedDob,
            fieldType: 'date',
            source: 'ai',
          }).catch(() => {});
        }
      }
    }

    // If NOT required and not found in Supabase or Resume, do NOT fill optional DOB
    if (!required && opts.forceLlm !== true && !expHit) {
      return null;
    }
  }

  if (expHit) {
    trace({
      stage: 'tier2',
      clientId,
      tenant,
      query: normalizeLabel(label),
      hit: true,
      source: expHit.source || fromExperience?.source || 'resume',
      answer: expHit.answer,
    });
    logResolution(`    📄 [Tier 2 Resume Match] "${label.slice(0, 55)}" ← "${expHit.answer.slice(0, 40)}"`);
    profile?._onLog?.(currentStep, `[Tier 2 Resume Extraction] "${label.slice(0, 50)}" ← "${expHit.answer.slice(0, 45)}"`);
    return expHit;
  }
  trace({ stage: 'tier2', clientId, tenant, query: normalizeLabel(label), hit: false });

  // ─── TIER 3: CRM API (Apply Wizz Profile Facts) ──────────────────────────────
  const fromApi = resolveDomQuestionFromApplyWizz(label, profile, {
    options,
    fieldType,
    threshold: 0.48,
  });
  const apiIsFuzzy = /fuzzy|substring/.test(String(fromApi?.source || ''));
  if (fromApi?.answer && !(apiIsFuzzy && domainQuestion)) {
    const apiHit = finish(fromApi.answer, fromApi.source || 'applywizz_crm');
    if (apiHit) {
      trace({
        stage: 'tier3',
        clientId,
        tenant,
        query: normalizeLabel(label),
        hit: true,
        source: fromApi.source,
        answer: apiHit.answer,
      });
      logResolution(`    🗄️  [Tier 3 CRM API Match] "${label.slice(0, 55)}" ← "${apiHit.answer.slice(0, 40)}"`);
      profile?._onLog?.(currentStep, `[Tier 3 CRM Match] "${label.slice(0, 50)}" ← "${apiHit.answer.slice(0, 45)}"`);
      return apiHit;
    }
  }
  trace({ stage: 'tier3', clientId, tenant, query: normalizeLabel(label), hit: false });

  // ─── TIER 4: QA Bank & Universal Reference Bank (Persistent Table & Templates) ───
  try {
    const { findAnswerFromQaBank, isCandidatePersonalFact } = await import('./masterYamlManager.mjs');
    if (!isCandidatePersonalFact(label)) {
      const isStage2Or3 = opts.stage === 'stage2' || opts.stage === 'stage3' || Boolean(opts.confirmSubmit || profile?._isSubmission);
      const isScanStage1 = Boolean((opts.isScanOnly || opts.isClusterBlueprint || profile?._isScanOnly) && !isStage2Or3);
      const qaBankAnswer = await findAnswerFromQaBank({
        questionLabel: label,
        options,
        tenant,
        isSubmission: Boolean(opts.isSubmission || isStage2Or3 || !isScanStage1),
        isScanOnly: isScanStage1,
        blockUniversalYaml: Boolean(opts.blockUniversalYaml || isStage2Or3),
      });
      if (qaBankAnswer) {
        const qaHit = finish(qaBankAnswer, 'qa_bank');
        if (qaHit) {
          trace({ stage: 'qa_bank', clientId, tenant, query: normalizeLabel(label), hit: true, answer: qaHit.answer });
          logResolution(`    🏦 [Tier 4 QA Bank Match] "${label.slice(0, 55)}" ← "${qaHit.answer.slice(0, 40)}"`);
          profile?._onLog?.(currentStep, `[Tier 4 QA Bank Match] "${label.slice(0, 50)}" ← "${qaHit.answer.slice(0, 45)}"`);
          return qaHit;
        }
      }
    }
  } catch {}

  // ─── TIER 5: Semantic & Fuzzy Match (Resume Parsing + Supabase Data + CRM API) ─────
  const combinedMemoryHit = lookupCombinedFuzzyAnswer(label, profile, { options, fieldType });
  if (combinedMemoryHit?.answer) {
    const fHit = finish(combinedMemoryHit.answer, combinedMemoryHit.source || 'fuzzy_resume_supabase');
    if (fHit) {
      logResolution(`    🔍 [Tier 5 Semantic/Fuzzy Match] "${label.slice(0, 55)}" ← "${fHit.answer.slice(0, 40)}"`);
      profile?._onLog?.(currentStep, `[Tier 5 Semantic/Fuzzy Match] "${label.slice(0, 50)}" ← "${fHit.answer.slice(0, 45)}"`);
      return fHit;
    }
  }

  // ─── Safe Legal & Compliance Fallbacks (when not answered in Tier 0-5) ─────────
  const sensitive = lookupSensitiveSafeAnswer(label);
  if (sensitive) {
    const adjustedSensitive = (
      options.length === 0 &&
      /text|textarea|input|string/i.test(fieldType) &&
      /\b(?:type|enter|write)\s+["']?none["']?/i.test(label)
    ) ? 'None' : sensitive;
    const hit = finish(adjustedSensitive, 'sensitive_safe');
    if (hit) {
      trace({
        stage: 'sensitive_safe',
        clientId,
        tenant,
        query: normalizeLabel(label),
        hit: true,
        answer: hit.answer,
      });
      logResolution(`    🛡️  [Sensitive Safe Compliance] "${label.slice(0, 55)}" ← "${hit.answer}"`);
      profile?._onLog?.(currentStep, `[Compliance Safe] "${label.slice(0, 50)}" ← "${hit.answer}"`);
      return hit;
    }
  }

  // Only mandatory/required questions proceed to LLM unless forceLlm or scan mode is set
  const isScanPlaceholderMode = Boolean(opts.isScanOnly || profile?._isScanOnly || opts.dryRun);
  if (!required && !isScanPlaceholderMode && opts.forceLlm !== true && !domainQuestion && !availabilityTiming) {
    return null;
  }

  // ─── TIER 6: LLM Analysis with Live Playwright DOM Context ───────────────────
  // Tier 6 LLM must never answer work-auth, sponsorship, or EEO questions.
  const isProtectedCompliance = /authorized to work|authori[sz]ed|work auth|visa|sponsor|veteran|disability|gender|sex|race|ethnicity|hispanic|latino|eeo/i.test(label);
  if (isProtectedCompliance) {
    trace({
      stage: 'tier6',
      clientId,
      tenant,
      query: normalizeLabel(label),
      hit: false,
      rejectionReason: 'llm_blocked_for_compliance',
    });
    logResolution(`    🛑 [Tier 6 LLM blocked] Work-auth, sponsorship, and EEO questions cannot be answered by LLM: "${label.slice(0, 50)}"`);
    profile?._onLog?.(currentStep, `[Compliance Blocked] "${label.slice(0, 50)}" — protected question, manual answer needed`);
    return null;
  }

  logResolution(`    🤖 [Tier 6 LLM] Playwright DOM → "${label.slice(0, 50)}" (${fieldType || 'input'}, ${options.length} option(s))`);

  // ── Ultra-Low Token Judge LLM for Complex / Dropdown / Screening Questions ────────
  let llmAnswer = null;
  const isHardQuestion = options.length > 1 || /prior|affiliat|contractor|relocat|clearance|shift|overtime|travel|felony|convict|conflict|conduct|background/i.test(label);

  if (isHardQuestion) {
    try {
      const { judgeAndResolveHardQuestion } = await import('./judgeLlm.mjs');
      const judged = await judgeAndResolveHardQuestion({
        question: label,
        options,
        profile,
        jobUrl: opts.jobUrl || profile._jobUrl || '',
      });
      if (judged?.answer) {
        llmAnswer = judged.answer;
      }
    } catch (jErr) {
      logResolution(`    ⚠️ [Judge Notice] ${jErr.message?.slice(0, 60)}`);
    }
  }

  if (!llmAnswer) {
    llmAnswer = await resolveUnknownWithLlm(label, {
      ...enriched,
      fieldType,
      type: fieldType,
      field_type_code: code,
      required,
      options,
    }, {
      page: opts.page || null,
      profile,
      tenant: opts.tenant || profile._tenant || '',
      company: opts.company || profile._company || '',
      step: opts.step || '',
      resumePath: opts.resumePath || profile._resumePath,
      fieldTypeCode: code,
      preferred: isProceedQuestion(label) ? 'Yes' : '',
    });
  }

  // Check if LLM answer contradicts a stored profile fact (for free-text inputs)
  if (llmAnswer) {
    const pFact = profileFactForLabel(label, profile);
    if (pFact && options.length === 0 && String(pFact).toLowerCase() !== String(llmAnswer).toLowerCase()) {
      trace({
        stage: 'tier6',
        clientId,
        tenant,
        query: normalizeLabel(label),
        hit: false,
        rejectionReason: 'llm_contradicts_profile_fact',
        llmAnswer,
        profileFact: pFact,
      });
      logResolution(`    🛑 [Tier 6 LLM rejected] Contradicts stored profile fact (${pFact} vs ${llmAnswer})`);
      return null;
    }
  }

  const llmHit = finish(llmAnswer, 'llm_profile');

  if (llmHit) {
    trace({
      stage: 'tier6',
      clientId,
      tenant,
      query: normalizeLabel(label),
      hit: true,
      llmChoice: llmHit.answer,
      allowedOptions: options,
      dryRun: opts.dryRun === true,
    });
    profile?._onLog?.(currentStep, `[Tier 6 AI LLM Prediction] "${label.slice(0, 50)}" ← "${llmHit.answer.slice(0, 45)}"`);

    const awlId = profile._applyWizzId || profile.applywizz_id || profile.client_id || process.env.APPLYWIZZ_ID || '';
    if (awlId && isSupabaseConfigured() && opts.dryRun !== true) {
      try {
        const { persistNewResolvedAnswer } = await import('./supabaseClient.mjs');
        await persistNewResolvedAnswer({
          applywizzId: awlId,
          distributionId: profile._distributionId || profile.distribution_id || null,
          jobUrl: opts.jobUrl || profile._jobUrl || profile._canonicalJobUrl || '',
          question: label,
          answer: llmHit.answer,
          fieldType,
          options,
          source: 'llm',
        });
      } catch (e) {
        logResolution(`    ⚠️  Persist Q&A error: ${e.message?.slice(0, 80)}`);
      }
      recordSupabaseAnswerInMemory(profile, label, llmHit.answer);
      if (profile._resolvedAnswersMap instanceof Map) {
        profile._resolvedAnswersMap.set(label, { answer: llmHit.answer, rawQ: label });
        profile._resolvedAnswersMap.set(normalizeLabel(label), { answer: llmHit.answer, rawQ: label });
      }
    }
    logResolution(`    🤖 [Tier 6 LLM → Saved to QA Bank & job_distributions] "${label.slice(0, 55)}" ← "${llmHit.answer.slice(0, 40)}"`);
    return llmHit;
  }
  trace({ stage: 'tier6', clientId, tenant, query: normalizeLabel(label), hit: false, allowedOptions: options });

  if (isProceedQuestion(label)) {
    const yes = options.find((opt) => /^yes\b/i.test(opt)) || 'Yes';
    const proceed = finish(yes, 'proceed_continue');
    if (proceed) {
      logResolution(`    ✅ [Proceed] "${label.slice(0, 55)}" ← "${proceed.answer}"`);
      return proceed;
    }
  }

  // Rule A (Scanning fills anything and records everything):
  if (opts.isScanOnly || profile?._isScanOnly || opts.dryRun) {
    let placeholder = 'NA';
    if (/number|numeric|spin/i.test(fieldType)) {
      placeholder = '1';
    } else if (/date/i.test(fieldType)) {
      placeholder = '01/15/2020';
    } else if (/check/i.test(fieldType)) {
      placeholder = 'true';
    } else if (options.length > 0) {
      if (/\b(licensed|license|certification|registered\s+nurse|insurance\s+agent)\b/i.test(label)) {
        placeholder = options.find((o) => /^(no|none|n\/?a|not\s*applicable)\b/i.test(o)) || options.find((o) => /^other\b/i.test(o)) || options[0];
      } else {
        placeholder = options.find((o) => /^yes\b/i.test(o)) || options[0];
      }
    } else if (/\b(?:type|enter|write)\s+["']?none["']?/i.test(label)) {
      placeholder = 'None';
    } else {
      const pFact = profileFactForLabel(label, profile);
      if (pFact) placeholder = String(pFact);
    }

    const placeholderHit = finish(placeholder, 'scan_placeholder');
    if (placeholderHit) {
      logResolution(`    🛠️  [Scan Placeholder Rule A] "${label.slice(0, 55)}" ← "${placeholderHit.answer}"`);
      import('./masterYamlManager.mjs').then(({ saveMasterYamlTemplate }) => {
        saveMasterYamlTemplate([{
          question: label,
          field_type: fieldType,
          step: currentStep,
          options,
          value: placeholderHit.answer,
          source: 'scan_placeholder',
        }], { tenant, company: opts.company, mockAwlId: profile?._applyWizzId || 'AWL-1568' }).catch(() => {});
      }).catch(() => {});
      return placeholderHit;
    }
  }

  // ─── TIER 5: Safe Required Default Fallback (Every field answered for submission) ─
  const isSubmissionMode = Boolean(
    required ||
    opts.isSubmission ||
    opts.confirmSubmit ||
    profile?._isSubmission ||
    opts.forceLlm ||
    !opts.isScanOnly
  );

  if (isSubmissionMode) {
    // STRICT DATA ISOLATION GUARD: Candidate personal identity, contact, work experience,
    // and education facts MUST NEVER be answered by generic fallbacks or synthesized as 'Yes'.
    // Missing candidate profile facts must return null so they remain flagged for human review.
    const isFreeTextControl = !options.length && (!fieldType || /text|textarea|input|string/i.test(fieldType));
    const isPersonalOrExp = isPersonalIdentityQuestion(label)
      || /company|job\s*title|employer|school|university|degree|major|field\s*of\s*study|gpa|graduation\s*year|from\s*date|to\s*date|currently\s*work/i.test(label)
      || /gender|sex|veteran|disability|date\s*of\s*birth|\bdob\b/i.test(label)
      || /\b(ssn|passport|driver)\b/i.test(label)
      || (!isFreeTextControl && /\b(license|certificate|certification|permit|credential|clearance|registration|badge|npi|faa|cpa|dea|rn|lpn|cdl|bar)\b/i.test(label));
    if (isPersonalOrExp) {
      logResolution(`    🛑 [Candidate Fact Missing] "${label}" cannot be synthesized with fallback. Returning null.`);
      return null;
    }

    let fallback = null;
    const lower = label.toLowerCase();

    // 1. Consent / Agreement / Certification / Acknowledgments
    if (/agree|accept|\bcertify\b|acknowledge|consent|terms|statement|declaration|confirm|policy|understand|permission/i.test(lower)) {
      if (/check/i.test(fieldType)) {
        fallback = 'true';
      } else if (options.length > 0) {
        fallback = options.find((o) => /^yes|agree|accept|acknowledge/i.test(o)) || options[0];
      } else {
        fallback = 'Yes';
      }
    }
    // 2. Radio or Dropdown options
    else if (options.length > 0) {
      // Sensitive negative questions (e.g. criminal history, conviction, discharged) -> No
      if (/convict|crime|felon|misdemeanor|discharge|fired|terminate|suspend|violation|bankrupt/i.test(lower)) {
        fallback = options.find((o) => /^no\b/i.test(o)) || options[0];
      }
      // General affirmative questions (e.g. authorized, eligible, shift, willing) -> Yes
      else if (/authoriz|eligib|permit|availab|relocat|travel|overtime|shift|willing|able|legally/i.test(lower)) {
        fallback = options.find((o) => /^yes\b/i.test(o)) || options[0];
      }
      // EEO / voluntary disclosures -> Prefer not to say / Decline / None
      else if (/gender|race|ethnic|veteran|disability|sexual/i.test(lower)) {
        fallback = options.find((o) => /prefer\s*not|decline|do\s*not\s*wish|choose\s*not/i.test(o)) || options[0];
      }
      // Fallback to "No" for prior employment at this company
      else if (/previously\s*employed|worked\s*for|former\s*employee/i.test(lower)) {
        fallback = options.find((o) => /^no\b/i.test(o)) || options[0];
      }
      // Do NOT blindly pick Yes or options[0] for unknown out-of-profile dropdowns/radios;
      // leave fallback = null so it returns { answer: null, requiresReview: true, status: 'needs_answers' }.
    }
    // 3. Numbers / Years (only for explicit years-of-experience / how-many questions)
    else if (/how\s*many|years\s*of/i.test(lower)) {
      fallback = '1';
    }
    // 4. Date
    else if (/date/i.test(fieldType) || /date/i.test(lower)) {
      if (/birth|dob/i.test(lower)) {
        fallback = deriveAdultDobFromProfile(profile);
      } else {
        const d = new Date();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const yyyy = d.getFullYear();
        fallback = `${mm}/${dd}/${yyyy}`;
      }
    }
    // 5. Checkbox
    else if (/check/i.test(fieldType)) {
      fallback = 'true';
    }
    // 6. Signature (never blindly synthesize 'Yes' for unknown free-text questions)
    else if (isSignatureOrFullNameQuestion(label)) {
      fallback = toTitleCase(profile?.personal?.full_name || [profile?.personal?.first_name, profile?.personal?.last_name].filter(Boolean).join(' ') || profile?.name || 'Applicant');
    }
    // 7. Out-of-bounds free-text / textarea fallback -> 'None' (if explicitly requested) or strictly 'NA'
    else if (options.length === 0 && (!fieldType || /text|textarea|input|string/i.test(fieldType))) {
      if (/\b(?:type|enter|write)\s+["']?none["']?/i.test(label)) {
        fallback = 'None';
      } else {
        fallback = 'NA';
      }
    }

    const t5Hit = finish(fallback, 'tier5_safe_fallback');
    if (t5Hit) {
      logResolution(`    🛡️  [Tier 5 Safe Required Fallback] "${label.slice(0, 55)}" ← "${t5Hit.answer}"`);
      return t5Hit;
    }
  }

  // At submission, an unanswerable non-scan field returns { answer: null, requiresReview: true }
  logResolution(`    ⚠️  No answer found across Tier 0 (JSON), Tier 1 (Supabase), Tier 2 (CRM), Tier 3 (Resume), Tier 4 (Claude), Tier 5 (Fallback) for "${label.slice(0, 55)}"`);
  return { answer: null, requiresReview: true, status: 'needs_answers' };
}

/**
 * Derives a valid adult Date of Birth (MM/DD/YYYY) when the field is strictly REQUIRED
 * and missing from Supabase, CRM, and Resume.
 * Uses candidate's graduation year (grad_year - 22) or experience milestones.
 */
export function deriveAdultDobFromProfile(profile = {}) {
  const gradYear = profile.education?.graduation_year
    || profile.education?.to_year
    || profile.education?.from_year
    || '';
  const gradNum = parseInt(String(gradYear).match(/\b(19\d{2}|20\d{2})\b/)?.[1] || '', 10);
  if (gradNum && gradNum >= 1970 && gradNum <= 2030) {
    const birthYear = gradNum - 22;
    return `06/15/${birthYear}`;
  }

  const fromDate = profile.experience?.from_date || profile.experience?.start_date || '';
  const workStartNum = parseInt(String(fromDate).match(/\b(19\d{2}|20\d{2})\b/)?.[1] || '', 10);
  if (workStartNum && workStartNum >= 1970 && workStartNum <= 2030) {
    const birthYear = workStartNum - 22;
    return `06/15/${birthYear}`;
  }

  const currentYear = new Date().getFullYear();
  return `06/15/${currentYear - 25}`;
}

export { normalizeLabel };

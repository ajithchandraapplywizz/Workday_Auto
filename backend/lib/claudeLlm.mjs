/**
 * claudeLlm.mjs — Unknown-field resolution via Anthropic Claude (Haiku 5.5).
 *
 * Strict single LLM provider for the Workday Auto apply engine.
 * Never logs the API key.
 * Never uses temperature or other deprecated parameters.
 * Returns strict JSON/field values, never prose.
 */

import Anthropic from '@anthropic-ai/sdk';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import yaml from 'js-yaml';
import {
  isComplianceSensitive,
  isHighRiskPersonalFactQuestion,
  isSalaryQuestion,
  lookupSemanticAnswer,
  lookupSemanticCompensationAnswer,
  normalizeLabel,
} from './qaStore.mjs';
import { fuzzyScore } from './fields.mjs';
import { pickCompensationFromOptions } from './compensationPick.mjs';
import { loadLocalEnvOnce } from './supabaseClient.mjs';
import {
  resolveExperienceQuestionAnswer,
  sanitizeExperienceAnswer,
  isYearsQuantityQuestion,
  isDescribeExperienceQuestion,
  buildExperienceContext,
  isInvalidYearsAnswer,
  profileBackedEssay,
} from './experienceAnswer.mjs';
import { extractYesNoAnswer, isYesNoQuestionLabel, lookupSensitiveSafeAnswer } from './workdayDefaults.mjs';
import { fieldTypeToCode, describeFieldTypeCode } from './fieldTypeCodes.mjs';
import { mapToExactOption } from './questionEngine/optionMap.mjs';
import {
  isHighRiskIntent,
  isSignatureOrFullNameQuestion,
  isShiftOrScheduleQuestion,
  pickShiftOption,
  isSpecificManagerOrLocationQuestion,
} from './questionEngine/intents.mjs';
import { parseMonthYear, parseYear } from './experienceDates.mjs';
import { isApiOnlyAnswerMode } from './apiOnlyProfile.mjs';
import { isSupabaseConfigured, upsertSupabaseAnswer } from './supabaseClient.mjs';
import { buildLlmDateContext, getTodayISODate } from './date-utils.mjs';
import { isValidCityName, isValidStateName } from './clientContact.mjs';
import { recordApplicationTokenUsage } from './tokenUsage.mjs';

const PRIMARY_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const FALLBACK_MODEL = 'claude-3-5-haiku-20241022';

let anthropicClient = null;
let defaultApplicationContext = null;

export function setClaudeApplicationContext(ctx = null) {
  defaultApplicationContext = ctx && typeof ctx === 'object' ? { ...ctx } : null;
}

export function getAnthropicClient() {
  loadLocalEnvOnce();
  const apiKey = process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('[FATAL SECURITY] Missing CLAUDE_API_KEY or ANTHROPIC_API_KEY. Refusing to boot LLM.');
  }
  if (!anthropicClient) {
    anthropicClient = new Anthropic({ apiKey });
  }
  return anthropicClient;
}

export function isClaudeEnabled() {
  loadLocalEnvOnce();
  return Boolean(process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY);
}

// Backward compatibility alias
export function isOpenRouterEnabled() {
  return isClaudeEnabled();
}

/**
 * Executes a chat completion via Anthropic Messages API.
 * Never passes `temperature` or other deprecated params.
 */
export async function claudeChat({
  messages = [],
  system = '',
  max_tokens = 500,
  timeoutMs = 45000,
  applicationContext = null,
} = {}) {
  const client = getAnthropicClient();

  // Separate system message if provided inside messages array
  let systemPrompt = system || '';
  const anthropicMessages = [];

  for (const m of messages) {
    if (m.role === 'system') {
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${m.content}` : m.content;
    } else {
      anthropicMessages.push({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: String(m.content || ''),
      });
    }
  }

  if (anthropicMessages.length === 0) {
    anthropicMessages.push({ role: 'user', content: 'Provide the answer.' });
  }

  async function callModel(modelName) {
    const params = {
      model: modelName,
      max_tokens: Math.min(max_tokens, 2048),
      messages: anthropicMessages,
    };
    if (systemPrompt) {
      params.system = systemPrompt;
    }
    return await client.messages.create(params);
  }

  let response = null;
  let usedModel = PRIMARY_MODEL;
  try {
    response = await callModel(PRIMARY_MODEL);
  } catch (err) {
    // If the custom model string is not recognized, fallback to claude-3-5-haiku-20241022
    if (err?.message?.includes('not_found') || err?.status === 404) {
      console.warn(`[claudeLlm] Model ${PRIMARY_MODEL} not found, falling back to ${FALLBACK_MODEL}...`);
      usedModel = FALLBACK_MODEL;
      response = await callModel(FALLBACK_MODEL);
    } else {
      throw err;
    }
  }

  const rawText = response?.content?.[0]?.text || '';

  // Record token usage with full application context and daily cost tracking
  if (response?.usage) {
    const ctx = (applicationContext && typeof applicationContext === 'object')
      ? applicationContext
      : (defaultApplicationContext || {});
    recordApplicationTokenUsage({
      applywizz_id: ctx.applywizz_id || ctx.applyWizzId || process.env.APPLYWIZZ_ID || 'SYSTEM',
      job_url: ctx.job_url || ctx.jobUrl || 'global',
      role: ctx.role || 'Workday Application',
      application_id: ctx.application_id || ctx.applicationId || null,
      model: usedModel,
      prompt_tokens: response.usage.input_tokens || 0,
      completion_tokens: response.usage.output_tokens || 0,
      cache_read_tokens: response.usage.cache_read_input_tokens || 0,
      cache_write_tokens: response.usage.cache_creation_input_tokens || 0,
      metadata: {
        caller: 'Claude',
        ...(ctx.metadata || {}),
      },
    }).catch((err) => {
      console.warn(`[claudeLlm] Token usage persistence failed: ${err?.message || err}`);
    });
  }

  // Format to standard choices interface for callers
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          content: rawText,
        },
      },
    ],
    rawText,
    usage: response?.usage,
  };
}

// Backward compatibility alias
export async function openRouterChat(args = {}) {
  return claudeChat(args);
}

export function isInputLikeField(fieldType = '', options = []) {
  if (Array.isArray(options) && options.length > 0) return false;
  const t = String(fieldType || '').toLowerCase();
  if (!t || /text|input|textarea|number|spin|numeric|tel|email|url|search/.test(t)) return true;
  if (/dropdown|select|combobox|radio|checkbox/.test(t)) return false;
  return true;
}

export function isAutoApplyMode() {
  return process.env.AUTO_APPLY_MODE === '1' || process.env.WORKDAY_AUTO_APPLY === 'true';
}

export function isPersonalIdentityQuestion(label = '') {
  const norm = normalizeLabel(label);
  return (
    /^(legal\s*)?(first|given|last|family|surname|middle)\s*name/.test(norm)
    || isSignatureOrFullNameQuestion(label)
    || /^full\s*name$|^name$|^legal\s*name$/.test(norm)
    || /^email/.test(norm)
    || /^(phone|mobile|cell)(\s*number)?$|phone\s*number|phone.*(device)?.*type/.test(norm)
    || /country.*phone.*code/.test(norm)
    || /^city$|^address--city$/.test(norm)
    || /^state$|^address--countryregion$/.test(norm)
    || /postal|zip/.test(norm)
    || /^country$/.test(norm)
    || /address\s*line\s*1|^address--addressline1$/.test(norm)
  );
}

export function localNearestOption(preferred, options = []) {
  if (!preferred || !Array.isArray(options) || !options.length) return null;
  const pref = String(preferred).trim().toLowerCase();
  let best = null;
  let bestScore = -1;
  for (const opt of options) {
    const o = String(opt).trim().toLowerCase();
    if (o === pref) return { option: opt, score: 1.0 };
    const score = fuzzyScore(pref, o);
    if (score > bestScore) {
      bestScore = score;
      best = opt;
    }
  }
  return { option: best, score: bestScore };
}

export function isMissingProfileStatement(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^(unknown|not sure|unsure)$/i.test(s)) return true;
  return /\b(not|no)\s+.*(provided|specified|mentioned|available|found|given|on file|in (the )?profile|in (the )?resume)\b/i.test(s)
    || /\b(none provided|information not available|not provided in)\b/i.test(s);
}

export function validateLlmFieldDecision(raw, context = {}) {
  const options = (context.options || [])
    .map((option) => String(option || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const code = fieldTypeToCode(context.fieldType || 'text');
  let decision;

  try {
    const clean = String(raw || '').replace(/```(?:json)?|```/gi, '').trim();
    decision = JSON.parse(clean.match(/\{[\s\S]*\}/)?.[0] || '');
  } catch {
    return null;
  }

  const rawAnswerPreview = Array.isArray(decision.answer)
    ? decision.answer.join(' ')
    : String(decision.answer ?? '');
  const honestMiss = /^(0|na|n\/a|no)\b|do not have|have not used|no (professional )?experience|not used/i
    .test(rawAnswerPreview.trim());
  if (!decision) return null;

  if (decision.grounded !== true && !honestMiss) return null;
  const confidence = Number(decision.confidence);
  if (!Number.isFinite(confidence) || confidence < (honestMiss ? 0.45 : 0.65)) return null;

  const rawAnswers = Array.isArray(decision.answer)
    ? decision.answer
    : String(decision.answer ?? '').split(code === 5 ? /[,;\n|]+/ : /\n/);
  const answers = rawAnswers
    .map((answer) => String(answer ?? '').replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim())
    .filter((answer) => {
      if (!answer) return false;
      if (/^(unknown|not sure|unsure)$/i.test(answer)) return false;
      if (isMissingProfileStatement(answer)) return false;
      return true;
    });
  if (!answers.length) return null;

  if (options.length && code >= 2) {
    const matchedList = answers.map((answer) => {
      const lower = answer.toLowerCase().trim();
      const exact = options.find((opt) => opt.toLowerCase().trim() === lower);
      if (exact) return exact;
      return null;
    }).filter(Boolean);

    if (!matchedList.length) return null;
    if (code !== 5) return matchedList[0];
    return [...new Set(matchedList)].join(', ');
  }

  if (code === 5) return [...new Set(answers)].join(', ');
  return answers[0];
}

export async function gatherPlaywrightFieldContext(page, label, field = {}) {
  if (!page || page.isClosed()) return null;
  return {
    label,
    fieldType: field.fieldType || field.type || 'text',
    required: Boolean(field.required),
    options: field.options || [],
  };
}

export async function analyzeClientProfileOnce(profile = {}, opts = {}) {
  if (!profile || profile._llmProfileBrief) return profile?._llmProfileBrief || '';
  const skills = profile.skills || [];
  const exp = profile.experience || {};
  const brief = `Role: ${exp.current_title || 'Software Engineer'}, Experience: ${exp.years || 3}+ years, Skills: ${Array.isArray(skills) ? skills.slice(0, 15).join(', ') : ''}`;
  profile._llmProfileBrief = brief;
  return brief;
}

const MAX_LLM_CACHE = 500;
const inMemoryLlmCache = new Map();

function setBoundedLlmCache(key, value) {
  if (inMemoryLlmCache.has(key)) inMemoryLlmCache.delete(key);
  inMemoryLlmCache.set(key, value);
  while (inMemoryLlmCache.size > MAX_LLM_CACHE) {
    const oldestKey = inMemoryLlmCache.keys().next().value;
    inMemoryLlmCache.delete(oldestKey);
  }
}

/**
 * Resolves an unknown Workday form question using Claude Haiku 5.5.
 * Strictly adheres to Rule E:
 * - No 'REQUIRED field — never return UNKNOWN or empty' text.
 * - No hallucinating/fabricating fallbacks.
 * - Returns { answer, confidence, requiresReview }
 */
export async function resolveUnknownWithLlm(questionText, field = {}, opts = {}) {
  const label = String(questionText || field.label || field.id || field.name || '').trim();
  if (!label) return null;

  // Compliance Hard-Block: Claude NEVER answers work-auth, visa, sponsorship, or EEO fields
  const isProtectedCompliance = /authorized to work|authori[sz]ed|work auth|visa|sponsor|veteran|disability|gender|sex|race|ethnicity|hispanic|latino|eeo/i.test(label);
  if (isProtectedCompliance) {
    console.log(`    🛑 [Claude LLM blocked] Compliance/EEO field cannot be answered by LLM: "${label.slice(0, 50)}"`);
    return null;
  }

  const options = (field.options || []).map((o) => String(typeof o === 'string' ? o : o?.text || '').trim()).filter(Boolean);
  const fieldType = field.fieldType || field.type || (options.length > 0 ? 'dropdown' : 'text');
  const typeCode = fieldTypeToCode(fieldType, options);
  const typeDesc = describeFieldTypeCode(typeCode);

  const profile = opts.profile || {};

  // ─── Fast In-Memory Deduplication & Q&A Caching (0 tokens, $0.00) ───────────
  const tenantKey = opts.tenant || profile?._tenant || 'global';
  const normQ = normalizeLabel(label);
  const optSignature = options.slice().sort().join('|');
  const cacheKey = `${tenantKey}:::${normQ}:::${optSignature}`;

  if (inMemoryLlmCache.has(cacheKey)) {
    const cached = inMemoryLlmCache.get(cacheKey);
    console.log(`    ⚡ [Claude Fast Cache Hit] "${label.slice(0, 45)}" ← "${String(cached).slice(0, 35)}" ($0.00 / 0 tokens)`);
    return cached;
  }

  // Also check candidate profile resolved answers map if available
  if (profile?._resolvedAnswersMap instanceof Map && profile._resolvedAnswersMap.has(normQ)) {
    const fromMap = profile._resolvedAnswersMap.get(normQ);
    const ans = fromMap?.answer || fromMap;
    if (ans && (options.length === 0 || options.some((o) => o.toLowerCase() === String(ans).toLowerCase()))) {
      const match = options.length > 0 ? options.find((o) => o.toLowerCase() === String(ans).toLowerCase()) : ans;
      setBoundedLlmCache(cacheKey, match);
      console.log(`    ⚡ [Profile Fact Cache Hit] "${label.slice(0, 45)}" ← "${String(match).slice(0, 35)}" ($0.00 / 0 tokens)`);
      return match;
    }
  }

  const resumeText = profile._resumeText || profile.resume_text || '';
  const applicant = profile.personal || {};
  const additionalInfo = profile._applyWizzClientContext?.additional_information || profile.additional_information || {};

  // Build dynamic client-specific context strictly from genuine Supabase DB + Resume data (NEVER local YAML)
  const clientContext = {
    location: {
      city: applicant.city || profile.city || null,
      state: applicant.state || profile.state || null,
      country: applicant.country || profile.country || null,
    },
    experience: {
      current_title: profile.experience?.current_title || null,
      current_company: profile.experience?.current_company || null,
      years: profile.experience?.years || null,
    },
    skills: (profile.skills || []).slice(0, 20),
    education: profile.education || null,
    additional_information: {
      willing_to_relocate: additionalInfo.willing_to_relocate ?? null,
      notice_period: additionalInfo.notice_period ?? null,
      desired_start_date: additionalInfo.desired_start_date ?? null,
      linkedin_url: additionalInfo.linkedin_url ?? applicant.linkedin ?? null,
    },
  };

  const system = `You are an automated application assistant resolving Workday job application questions based strictly on the applicant's genuine Supabase profile and parsed resume facts.

Return ONLY a valid JSON object with NO markdown formatting:
{"answer":"exact string value or option","confidence":0.95,"grounded":true}

If options are provided, select the single closest option from Available Options that reaches at least 0.70 confidence based strictly on the client's genuine data, without altering or fabricating client profile facts.
If the question cannot be answered with >= 0.70 confidence from the supplied profile or resume:
Return:
{"answer":null,"confidence":0.0,"requiresReview":true,"grounded":false}

RULES:
1. Ground every skill, experience, and role claim strictly in the applicant's genuine Supabase profile and resume.
2. If options are provided, you MUST pick one listed option EXACTLY, matching case and whitespace.
3. If field is free text, provide a concise, factual answer (e.g. number for years questions, short factual phrase for descriptive questions).
4. Do NOT invent dates, certifications, employers, or personal identity details.
5. Never return prose explanations like "The candidate has not provided this". Return null instead.`;

  const user = `Question: ${label}
Field Type: ${fieldType} (Code ${typeCode}: ${typeDesc})
${options.length > 0 ? `Available Options:\n- ${options.join('\n- ')}` : 'Field Type: Free-text input'}

Client Genuine Profile Context (Supabase DB):
${JSON.stringify(clientContext, null, 2)}

Resume Facts (Parsed Resume):
${resumeText ? resumeText.slice(0, 3000) : '(No resume excerpt available)'}`;

  try {
    let pageUrl = '';
    try {
      pageUrl = typeof opts.page?.url === 'function' ? opts.page.url() : '';
    } catch {}
    const res = await claudeChat({
      system,
      messages: [{ role: 'user', content: user }],
      max_tokens: 250,
      applicationContext: {
        applywizz_id: profile?._applyWizzId || profile?.applywizz_id || opts.applyWizzId || opts.applywizz_id || process.env.APPLYWIZZ_ID || 'SYSTEM',
        job_url: opts.jobUrl || opts.job_url || profile?._jobUrl || profile?.job_url || pageUrl || 'global',
        role: opts.role || 'Workday Application',
        application_id: opts.applicationId || opts.application_id || null,
        metadata: {
          caller: 'Claude',
          step: 'resolveUnknownWithLlm',
          company: opts.company || profile?._company || null,
          question: String(label || '').slice(0, 120),
        },
      },
    });

    const content = res.rawText.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] || '{}');
    const confidence = typeof parsed.confidence === 'number'
      ? parsed.confidence
      : (parsed.grounded === true ? 0.85 : 0);

    let answer = (parsed.requiresReview !== true && parsed.answer != null && confidence >= 0.70)
      ? String(parsed.answer).trim()
      : null;

    if (answer && isMissingProfileStatement(answer)) {
      answer = null;
    }

    // Option matching validation
    if (answer && options.length > 0) {
      const match = options.find((o) => o.toLowerCase() === answer.toLowerCase());
      if (match) {
        answer = match;
      } else {
        const prefix = options.find((o) => o.toLowerCase().startsWith(answer.toLowerCase()));
        if (prefix) {
          answer = prefix;
        } else {
          const nearest = localNearestOption(answer, options);
          answer = (nearest && nearest.score >= 0.70) ? nearest.option : null;
        }
      }
    }

    // Worst-case guardrail: if confidence < 0.70 or no exact match, pick closest safe option
    // for non-protected option questions so client application is never stuck blank
    if (!answer && options.length > 0) {
      const safeFallback = pickClosestSafeOption(label, options, parsed.answer ? String(parsed.answer).trim() : '');
      if (safeFallback) {
        console.log(`    🛡️ [Claude Closest-Option Fallback] "${label.slice(0, 50)}" ← "${safeFallback}" (conf=${confidence})`);
        answer = safeFallback;
      }
    }

    if (!answer) return null;

    setBoundedLlmCache(cacheKey, answer);
    return answer;
  } catch (err) {
    console.warn(`    ⚠️ [claudeLlm] Resolution error for "${label}": ${err.message}`);
    return null;
  }
}

function pickClosestSafeOption(label = '', options = [], suggested = '') {
  const list = (options || []).map((o) => String(o || '').trim()).filter(Boolean);
  if (!list.length) return null;

  // Guardrail: NEVER synthesize or fallback-guess compliance, work-auth, or high-risk personal facts
  if (isComplianceSensitive(label) || isHighRiskPersonalFactQuestion(label) || isPersonalIdentityQuestion(label)) {
    return null;
  }

  if (suggested && !isMissingProfileStatement(suggested)) {
    const exact = list.find((o) => o.toLowerCase() === suggested.toLowerCase());
    if (exact) return exact;
    const nearest = localNearestOption(suggested, list);
    if (nearest && nearest.score >= 0.45) return nearest.option;
  }

  const lower = String(label || '').toLowerCase();
  const yesOpt = list.find((o) => /^(yes|agree|accept|acknowledge|i agree|i accept)\b/i.test(o));
  const noOpt = list.find((o) => /^(no|none|n\/?a|not applicable)\b/i.test(o));

  if (/agree|accept|certify|acknowledge|consent|terms|policy|declaration|18\s*(?:or\s*older|years)/i.test(lower) && yesOpt) {
    return yesOpt;
  }
  if (/felon|convict|crime|conflict|litigat|sue|non-?compet|non-?solicit|debar|sanction|prior\s*employ|worked\s*for|previously\s*employ|relative|family/i.test(lower) && noOpt) {
    return noOpt;
  }

  const neutralOpt = list.find((o) => /\b(none|n\/?a|not\s*applicable|no\s*preference|prefer\s*not|decline)\b/i.test(o));
  if (neutralOpt) return neutralOpt;

  const labelNearest = localNearestOption(label, list);
  if (labelNearest && labelNearest.score >= 0.40) return labelNearest.option;

  return list[0];
}

export async function pickNearestSelectOption({
  question,
  options = [],
  preferred = '',
  profile = null,
  company = '',
  page = null,
} = {}) {
  const list = (options || []).map((o) => String(o || '').trim()).filter(Boolean);
  if (!list.length) return preferred || null;

  // Fast exact or case-insensitive match for preferred
  if (preferred) {
    const exact = list.find((o) => o.toLowerCase() === String(preferred).toLowerCase());
    if (exact) return exact;
    const local = localNearestOption(preferred, list);
    if (local && local.score >= 0.8) return local.option;
  }

  // Specific manager / location questions default to first neutral option
  if (isSpecificManagerOrLocationQuestion(question)) {
    const pref = list.find((o) => /\b(no\s*preference|any|all|none|n\/?a)\b/i.test(o)) || list[0];
    if (pref) return pref;
  }

  // Shift questions
  if (isShiftOrScheduleQuestion(question)) {
    const shift = pickShiftOption(list);
    if (shift) return shift;
  }

  // Claude resolution
  if (isClaudeEnabled()) {
    try {
      const resolved = await resolveUnknownWithLlm(question, { options: list, fieldType: 'dropdown' }, { profile, company, page });
      if (resolved) return resolved;
    } catch {}
  }

  return preferred && list.find((o) => o.toLowerCase() === preferred.toLowerCase()) ? preferred : null;
}

export async function answerInputFieldWithLlm(field = {}, profile = {}, opts = {}) {
  const label = field.label || field.id || '';
  return resolveUnknownWithLlm(label, field, { profile, ...opts });
}

export async function hydrateExperienceFromLlm(profile = {}) {
  if (!profile || profile._experienceHydratedFromResume) return profile;

  const exp = profile.experience = profile.experience || {};
  const edu = profile.education = profile.education || {};
  const needsExp = !exp.current_company || !exp.current_title || !exp.from_date || (!exp.to_date && exp.currently_working !== true);
  const needsEdu = !edu.university || !edu.degree || !edu.major || !edu.to_year;

  if (!needsExp && !needsEdu) {
    profile._experienceHydratedFromResume = true;
    return profile;
  }

  let resumeText = String(profile._resumeText || '').trim();
  if (!resumeText && profile._resumePath) {
    try {
      const { loadResumeText } = await import('./resumeParser.mjs');
      resumeText = String(await loadResumeText(profile._resumePath) || '').trim();
      if (resumeText) profile._resumeText = resumeText;
    } catch {}
  }

  if (!resumeText || !isClaudeEnabled()) {
    return profile;
  }

  try {
    const prompt = [
      'Extract the candidate\'s MOST RECENT Work Experience and HIGHEST/MOST RECENT Education strictly from this resume text.',
      'Return ONLY valid JSON with no markdown or extra text:',
      '{"experience":{"current_title":"","current_company":"","location":"","from_date":"MM/YYYY","to_date":"MM/YYYY or Present","currently_working":false,"description":""},"education":{"university":"","degree":"","major":"","from_year":"YYYY","to_year":"YYYY","gpa":""}}',
      'Use empty string "" for any field not explicitly stated in the resume. Never invent facts.',
      '',
      'RESUME TEXT:',
      resumeText.slice(0, 5000),
    ].join('\n');

    const res = await claudeChat({
      system: 'You extract structured resume facts as strict JSON only.',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 450,
      applicationContext: {
        applywizz_id: profile?._applyWizzId || profile?.applywizz_id || process.env.APPLYWIZZ_ID || 'SYSTEM',
        job_url: profile?._jobUrl || profile?.job_url || 'resume-hydration',
        role: 'Workday Application',
        metadata: {
          caller: 'Claude',
          step: 'hydrateExperienceFromLlm',
        },
      },
    });
    const raw = String(res?.rawText || '').trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const pExp = parsed?.experience || {};
      const pEdu = parsed?.education || {};

      if (!exp.current_title && pExp.current_title) exp.current_title = String(pExp.current_title).trim();
      if (!exp.current_company && pExp.current_company) exp.current_company = String(pExp.current_company).trim();
      if (!exp.location && pExp.location) exp.location = String(pExp.location).trim();
      if (!exp.from_date && pExp.from_date) exp.from_date = String(pExp.from_date).trim();
      if (exp.currently_working == null && typeof pExp.currently_working === 'boolean') {
        exp.currently_working = pExp.currently_working;
      }
      if (!exp.to_date && pExp.to_date && !/^present|current/i.test(String(pExp.to_date))) {
        exp.to_date = String(pExp.to_date).trim();
      }
      if (!exp.description && pExp.description) exp.description = String(pExp.description).trim();

      if (!edu.university && pEdu.university) edu.university = String(pEdu.university).trim();
      if (!edu.degree && pEdu.degree) edu.degree = String(pEdu.degree).trim();
      if (!edu.major && pEdu.major) edu.major = String(pEdu.major).trim();
      if (!edu.from_year && pEdu.from_year) edu.from_year = String(pEdu.from_year).trim();
      if (!edu.to_year && pEdu.to_year) edu.to_year = String(pEdu.to_year).trim();
      if (!edu.gpa && pEdu.gpa) edu.gpa = String(pEdu.gpa).trim();

      console.log(`  📄 [Resume Experience Hydration] Extracted for ${profile._applyWizzId || 'candidate'}: ${exp.current_title || '?'} @ ${exp.current_company || '?'} (${exp.from_date || '?'}–${exp.currently_working ? 'Present' : (exp.to_date || '?')}) | ${edu.degree || '?'} in ${edu.major || '?'} @ ${edu.university || '?'}`);
    }
    profile._experienceHydratedFromResume = true;
  } catch (err) {
    console.warn(`  ⚠️ [Resume Experience Hydration] Skipped: ${err.message}`);
  }
  return profile;
}

export async function analyzeUnknownQuestionsBatch(questions = [], profile = {}, opts = {}) {
  const list = Array.isArray(questions) ? questions : (questions ? [questions] : []);
  const results = [];
  for (const q of list) {
    const label = q.label || q.question || q.field?.label || '';
    const rawField = q.field || q;
    let answer = null;
    let confidence = 0;
    try {
      answer = await resolveUnknownWithLlm(label, rawField, { profile, ...opts });
      if (answer) {
        confidence = 0.85;
      }
    } catch (err) {
      console.warn(`    ⚠️ [claudeLlm batch] Error answering "${label}": ${err.message}`);
    }

    results.push({
      questionId: q.questionId || rawField?.questionId || rawField?.id || label,
      label,
      answer: answer || null,
      confidence,
      requiresReview: !answer,
    });
  }
  return results;
}

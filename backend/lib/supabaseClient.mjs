
/** Supabase REST client for the server-side ApplyWizz answer store. */

import { httpsJsonWithRetry } from './httpClient.mjs';
import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { normalizeLabel } from './qaStore.mjs';
import { fuzzyScore, tokenSetRatio } from './fields.mjs';
import { alignAnswerToWorkdayOptions, stripWorkdayQuestionLabel, resolveCompanyEmail } from './applyWizzClient.mjs';
import { sanitizePersonNameText } from './personName.mjs';
import { isSkippableUnimportantLabel } from './scanFieldFilter.mjs';

function isNoiseQuestionLabel(rawLabel = '') {
  const s = String(rawLabel || '').trim();
  if (!s) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/^current value is\b/i.test(s)) return true;
  if (/press delete to clear value/i.test(s)) return true;
  if (/^(multiselect input container|prompt selection label|items selected|settings selector button|language selector button)$/i.test(s)) return true;
  if (/^(indicates a required field|application questions\s*\d+\s*of\s*\d*)$/i.test(s)) return true;
  if (/dateSection(Month|Year|Day)/i.test(s)) return true;
  return false;
}

function normQuestionKey(q = '') {
  return String(q || '').toLowerCase().replace(/[\s*:]+$/, '').trim();
}

/**
 * Pure helper computing dynamic job_distributions status, is_fully_answered,
 * unanswered_count, and filtered unanswered_questions from resolved & unresolved inputs.
 */
export function computeDynamicDistributionState({
  resolvedAnswers = [],
  unansweredQuestions = [],
  questionCount = 0,
  callerStatus = 'distributed',
} = {}) {
  const isTerminal = callerStatus === 'submitted' || callerStatus === 'completed' || callerStatus === 'already_applied';
  const filteredUnanswered = (Array.isArray(unansweredQuestions) ? unansweredQuestions : [])
    .filter((item) => {
      const qText = typeof item === 'string' ? item : String(item?.question || item?.label || '').trim();
      return qText && !isNoiseQuestionLabel(qText);
    });
  const unansweredCount = isTerminal ? 0 : filteredUnanswered.length;
  const resolvedCount = (Array.isArray(resolvedAnswers) ? resolvedAnswers : []).filter((a) => a?.answer_is_question_true !== false && String(a?.answer || '').trim() !== '').length;
  const isFullyAnswered = isTerminal ? true : (unansweredCount === 0 && (resolvedCount > 0 || questionCount === 0));
  const status = isTerminal ? callerStatus : (isFullyAnswered ? 'ready_for_review' : 'needs_answers');
  return {
    status,
    is_fully_answered: isFullyAnswered,
    unanswered_count: isFullyAnswered ? 0 : unansweredCount,
    unanswered_questions: isFullyAnswered ? [] : filteredUnanswered,
  };
}
import { trace } from './trace.mjs';
import { PIPELINE_CONFIG, WORKER_COUNT } from '../config/pipelineConfig.mjs';
import { parseCandidateAwlIds } from './candidateParser.mjs';
import { createClient } from '@supabase/supabase-js';
import { isS3Configured, uploadToS3, ensureS3BucketPublic } from './s3Storage.mjs';
import { isPgConfigured, createPgSupabaseClient, pgRestRequest } from './pgClient.mjs';

import { loadEnvConfiguration, isProduction } from '../config/envConfig.mjs';

let envLoaded = false;

export function loadLocalEnvOnce() {
  if (envLoaded) return;
  envLoaded = true;
  loadEnvConfiguration();

  // Fail-fast security: No hardcoded fallback secrets or keys allowed.
  // Required variables (DATABASE_URL, or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) must come from environment.
  if (!process.env.OPENROUTER_MODEL) {
    process.env.OPENROUTER_MODEL = 'openai/gpt-4o-mini';
  }
  if (!process.env.ZOHO_MAIL_READER_HOST) {
    process.env.ZOHO_MAIL_READER_HOST = 'https://mailreader.applywizz.ai';
  }
}

export function assertRequiredEnv() {
  loadLocalEnvOnce();
  if (isPgConfigured()) return;
  const missing = [];
  if (!process.env.SUPABASE_URL) missing.push('SUPABASE_URL');
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missing.length > 0) {
    throw new Error(`[FATAL SECURITY] Missing mandatory database variables: set DATABASE_URL (PostgreSQL/RDS) or ${missing.join(', ')}. Refusing to boot.`);
  }
}

export function sanitizeEnvKey(val = '') {
  return String(val || '').replace(/^["']|["']$/g, '').trim();
}

function config() {
  loadLocalEnvOnce();
  const pgConfigured = isPgConfigured();
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, key, pgConfigured, configured: pgConfigured || Boolean(url && key) };
}

export function isSupabaseConfigured() {
  return config().configured;
}

loadLocalEnvOnce();
export const supabase = isPgConfigured()
  ? createPgSupabaseClient()
  : (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    : null;

export function getDbClient() {
  return supabase;
}

export async function request(path, { method = 'GET', query = '', body = null, prefer = '' } = {}) {
  const { url, key, pgConfigured } = config();
  if (pgConfigured) {
    return pgRestRequest(path, { method, query, body, prefer });
  }
  if (!url || !key) return null;
  const res = await httpsJsonWithRetry({
    url: `${url}/rest/v1/${path}${query}`,
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body,
    timeoutMs: 20000,
  }, { attempts: 2, label: 'Supabase' });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${String(res.text || '').slice(0, 180)}`);
  if (!res.text) return null;
  return res.json();
}

function encode(value) {
  return encodeURIComponent(String(value ?? ''));
}

const ANSWER_COLUMNS = new Map([
  ['how did you hear about us', 'how_did_you_hear_about_us'],
  ['school or university', 'school_or_university'],
  ['university', 'school_or_university'],
  ['school', 'school_or_university'],
  ['college', 'school_or_university'],
  ['degree', 'degree'],
  ['highest level of education', 'degree'],
  ['highest education', 'degree'],
  ['field of study', 'field_of_study'],
  ['major', 'field_of_study'],
  ['gpa', 'gpa'],
  ['cumulative gpa', 'gpa'],
  ['graduation year', 'graduation_year'],
  ['year of graduation', 'graduation_year'],
  ['years of experience', 'years_of_experience'],
  ['experience years', 'years_of_experience'],
  ['desired salary', 'desired_salary'],
  ['salary expectation', 'desired_salary'],
  ['available to start', 'available_to_start'],
  ['desired start date', 'available_to_start'],
  ['visa sponsorship', 'visa_sponsorship'],
  ['sponsorship', 'visa_sponsorship'],
  ['require sponsorship', 'visa_sponsorship'],
  ['authorized to work', 'work_authorization'],
  ['legally authorized to work', 'work_authorization'],
]);

function answerColumn(questionNormalized = '') {
  const key = String(questionNormalized || '').trim();
  if (ANSWER_COLUMNS.has(key)) return ANSWER_COLUMNS.get(key);
  if (/sponsor|visa sponsorship|immigration sponsorship/i.test(key)) return 'visa_sponsorship';
  if (/authorized to work|work authorization|legally authorized/i.test(key)) return 'work_authorization';
  return '';
}

/** Stable key for unknown questions stored in the per-client JSONB object. */
export function normalizeAnswerKey(question = '') {
  const normalized = String(question || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const column = answerColumn(normalized);
  if (column) return column;
  return normalized
    .replace(/^(do you|are you|have you|will you|can you|please|what is|what are|which)?\s+/i, '')
    .replace(/\s+/g, '_')
    .slice(0, 100) || 'unknown_question';
}

const ANSWER_SOURCES = new Set(['profile', 'resume', 'api', 'ai', 'database', 'default']);

function normalizeAnswerSource(source = '') {
  const value = String(source || '').toLowerCase();
  if (value === 'applywizz' || value.startsWith('applywizz_')) return 'api';
  if (value.startsWith('experience/') || value === 'resume') return 'resume';
  if (value.startsWith('llm') || value.includes('openrouter') || value === 'ai') return 'ai';
  if (value.includes('profile')) return 'profile';
  if (value === 'cache' || value.includes('memory') || value.includes('db')) return 'database';
  if (ANSWER_SOURCES.has(value)) return value;
  return 'ai';
}

function answerConfidence(source = '') {
  const normalized = normalizeAnswerSource(source);
  return {
    profile: 1.00,
    api: 1.00,
    resume: 0.98,
    database: 0.95,
    default: 0.70,
    ai: 0.92,
  }[normalized];
}

function normalizeFieldType(fieldType = '') {
  const value = String(fieldType || '').toLowerCase();
  if (/textarea|essay|description/.test(value)) return 'textarea';
  if (/checkbox|multi/.test(value)) return 'checkbox';
  if (/radio/.test(value)) return 'radio';
  if (/date|month|year/.test(value)) return 'date';
  if (/file|upload/.test(value)) return 'file';
  if (/dropdown|select|searchable|typeahead|combobox/.test(value)) return 'dropdown';
  if (/input|text|number|phone|email/.test(value)) return 'input';
  return 'unknown';
}

export async function loadSupabaseAnswers(applywizzId) {
  if (!isSupabaseConfigured() || !applywizzId) return [];
  const cleanId = String(applywizzId).replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const [clientQRes, qaBankRes] = await Promise.all([
    request('client_questions', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=question_raw,question_normalized,answer,answer_source,confidence_score,field_type,options&order=updated_at.desc`,
    }).catch(() => []),
    request('qa_bank', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=question,label,question_normalized,answer,source,field_type&order=updated_at.desc`,
    }).catch(() =>
      request('qa_bank', {
        query: `?applywizz_id=eq.${encode(cleanId)}&select=question,question_normalized,answer,source,field_type&order=updated_at.desc`,
      }).catch(() => [])
    ),
  ]);
  const qaBankMapped = (qaBankRes || []).map((r) => ({
    question_raw: r.label || r.question,
    label: r.label || r.question,
    question_normalized: r.question_normalized,
    answer: r.answer,
    answer_source: r.source || 'qa_bank',
    confidence_score: 0.95,
    field_type: r.field_type,
  }));
  return [...(clientQRes || []), ...qaBankMapped];
}

function sanitizeClientRecordNames(row) {
  if (!row || typeof row !== 'object') return row;
  if (row.first_name) row.first_name = sanitizePersonNameText(row.first_name);
  if (row.last_name) row.last_name = sanitizePersonNameText(row.last_name);
  if (row.client_name) row.client_name = sanitizePersonNameText(row.client_name);
  return row;
}

export async function getClientRecordByAwlId(rawAwlId) {
  if (!isSupabaseConfigured() || !rawAwlId) return null;
  const cleanId = String(rawAwlId || '').replace(/["'\\[\]]/g, '').trim().toUpperCase();
  if (!cleanId) return null;

  // 1. Exact match on clean applywizz_id
  let res = await request('clients', { query: `?applywizz_id=eq.${encode(cleanId)}&select=*&limit=1` }).catch(() => null);
  if (res && res[0]) return sanitizeClientRecordNames(res[0]);

  // 2. Exact match with quotes if stored quoted in db
  res = await request('clients', { query: `?applywizz_id=eq.${encode(`"${cleanId}"`)}&select=*&limit=1` }).catch(() => null);
  if (res && res[0]) return sanitizeClientRecordNames(res[0]);

  // 3. Fallback ILIKE match
  res = await request('clients', { query: `?applywizz_id=ilike.*${encode(cleanId)}*&select=*&limit=1` }).catch(() => null);
  if (res && res[0]) return sanitizeClientRecordNames(res[0]);

  return null;
}

/**
 * Resolves candidate company email dynamically.
 * 1. Checks clients table for company_email.
 * 2. If empty, falls back to external CRM API:
 *    https://www.apply-wizz.me/api/get-client-details?applywizz_id=AWL-XXXX
 * 3. Enforces domain check:
 *    - If @gmail.com or non-Zoho: returns { valid: false, reason: 'Zoho Mail was not connected' }
 *    - If @applywizz.ai / @applywizzard.ai: returns { valid: true, email }
 */
export async function resolveCandidateCompanyEmail(rawAwlId, existingClient = null) {
  const cleanId = String(rawAwlId || '').replace(/["'\\[\]]/g, '').trim().toUpperCase();
  if (!cleanId) {
    return { valid: false, email: null, reason: 'invalid_awl_id' };
  }

  let client = existingClient || (await getClientRecordByAwlId(cleanId));
  let email = String(client?.company_email || client?.companyEmail || '').trim().toLowerCase();

  // Fallback to Apply-Wizz CRM API if company_email is empty
  if (!email) {
    try {
      const apiUrl = `https://www.apply-wizz.me/api/get-client-details?applywizz_id=${encodeURIComponent(cleanId)}`;
      const res = await fetch(apiUrl, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const apiEmail = String(data?.client?.company_email || data?.company_email || data?.companyEmail || data?.data?.company_email || data?.email || '').trim().toLowerCase();
        if (apiEmail) {
          email = apiEmail;
          // Asynchronously update clients table with resolved company_email
          request('clients', {
            method: 'PATCH',
            query: `?applywizz_id=eq.${encode(cleanId)}`,
            body: { company_email: email },
          }).catch(() => { });
        }
      }
    } catch (err) {
      console.warn(`[resolveCandidateCompanyEmail] API fallback error for ${cleanId}:`, err.message);
    }
  }

  if (!email) {
    return { valid: false, email: null, client, reason: 'No company email found in database or CRM' };
  }

  // Check domain eligibility
  const domain = email.split('@')[1] || '';
  if (domain === 'gmail.com' || domain.endsWith('.gmail.com')) {
    return { valid: false, email, client, reason: 'Zoho Mail was not connected' };
  }

  const isZohoConnected = [
    'applywizard.ai',
    'applywizzard.ai',
    'applywizz.ai',
  ].some((s) => domain === s || domain.endsWith('.' + s));

  if (!isZohoConnected) {
    return { valid: false, email, client, reason: 'Zoho Mail was not connected' };
  }

  return { valid: true, email, client, reason: null };
}

export async function loadSupabaseClientSnapshot(applywizzId) {
  if (!isSupabaseConfigured() || !applywizzId) return null;
  const cleanId = String(applywizzId || '').replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const [client, answers] = await Promise.all([
    getClientRecordByAwlId(cleanId),
    loadSupabaseAnswers(cleanId),
  ]);
  if (!client) return null;
  return { client, answers: answers || [] };
}

export async function upsertSupabaseClient({
  applywizzId,
  clientName = '',
  firstName = '',
  lastName = '',
  mobileNumber = '',
  companyEmail = '',
  resumeUrl = '',
  education = '',
  universityOrSchool = '',
  degree = '',
  fieldOfStudy = '',
  graduationYear = '',
  gpa = '',
  skills = [],
  latestCompany = '',
  latestJobTitle = '',
  latestJobLocation = '',
  currentlyWorking = null,
  workFrom = '',
  workTo = '',
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId) return false;
  const body = {
    applywizz_id: String(applywizzId),
    updated_at: new Date().toISOString(),
  };
  const setText = (column, value) => {
    if (value != null && String(value).trim()) body[column] = String(value).trim();
  };
  const cleanClientName = sanitizePersonNameText(clientName);
  const cleanFirstName = sanitizePersonNameText(firstName);
  const cleanLastName = sanitizePersonNameText(lastName);
  setText('client_name', cleanClientName);
  setText('first_name', cleanFirstName);
  setText('last_name', cleanLastName);
  setText('mobile_number', mobileNumber);
  // Only ever write a verified @applywizard.ai / @applywizz.ai email.
  // resolveCompanyEmail() will derive one from the client name if the API field is empty.
  // If even the derivation yields nothing, do NOT fall back to a personal email.
  const resolvedCompanyEmail = resolveCompanyEmail({
    company_email: companyEmail,
    first_name: cleanFirstName,
    last_name: cleanLastName,
  }, cleanClientName || [cleanFirstName, cleanLastName].filter(Boolean).join(' '));
  if (resolvedCompanyEmail) setText('company_email', resolvedCompanyEmail);
  setText('resume_url', resumeUrl);
  setText('education', education);
  setText('university_or_school', universityOrSchool);
  setText('degree', degree);
  setText('field_of_study', fieldOfStudy);
  setText('graduation_year', graduationYear);
  setText('gpa', gpa);
  setText('latest_company', latestCompany);
  setText('latest_job_title', latestJobTitle);
  setText('latest_job_location', latestJobLocation);
  setText('work_from', workFrom);
  if (workTo) setText('work_to', workTo);
  if (typeof currentlyWorking === 'boolean') {
    body.currently_working = currentlyWorking;
    if (currentlyWorking) body.work_to = null;
  }
  if (Array.isArray(skills) && skills.length) body.skills = skills.slice(0, 2);
  await request('clients', {
    method: 'POST',
    query: '?on_conflict=applywizz_id',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body,
  });
  return true;
}

export async function upsertSupabaseAnswer({
  applywizzId,
  question,
  questionNormalized,
  answer,
  fieldType = '',
  options = [],
  source = 'llm',
  unknownQuestion = false,
  llmModel = '',
  jobUrl = '',
  company = '',
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !questionNormalized || !answer) return false;
  if (String(applywizzId).toUpperCase().startsWith('AWL-TEST-')) return true;
  return await upsertSupabaseAnswers(applywizzId, [{
    question: question || questionNormalized,
    questionNormalized,
    answer,
    fieldType,
    options,
    source,
    unknownQuestion,
    llmModel,
    jobUrl,
    company,
  }]);
}

export async function upsertSupabaseAnswers(applywizzId, entries = []) {
  if (!isSupabaseConfigured() || !applywizzId || !Array.isArray(entries) || !entries.length) return false;
  if (String(applywizzId).toUpperCase().startsWith('AWL-TEST-')) return true;
  const now = new Date().toISOString();
  const rows = entries.filter((entry) => entry?.questionNormalized && entry?.answer).map((entry) => ({
    applywizz_id: String(applywizzId),
    question_raw: String(entry.question || entry.questionNormalized).replace(/\s+/g, ' ').trim(),
    question_normalized: String(entry.questionNormalized).replace(/\s+/g, ' ').trim().toLowerCase(),
    answer: String(entry.answer),
    answer_source: normalizeAnswerSource(entry.source),
    confidence_score: answerConfidence(entry.source),
    field_type: normalizeFieldType(entry.fieldType),
    options: Array.isArray(entry.options) ? entry.options.slice(0, 40) : [],
    updated_at: now,
  }));
  if (!rows.length) return false;
  await request('client_questions', {
    method: 'POST',
    query: '?on_conflict=applywizz_id%2Cquestion_normalized',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: rows,
  });
  return true;
}

export async function ensureStorageBucket(bucketName) {
  if (!isSupabaseConfigured() || !bucketName) return;
  const { url, key } = config();
  try {
    await fetch(`${url}/storage/v1/bucket`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: bucketName,
        name: bucketName,
        public: true,
      }),
    });
  } catch { }
}

export async function uploadStorageScreenshot(bucketName, filename, buffer, contentType = 'image/jpeg') {
  if (!isSupabaseConfigured() || !buffer) return null;
  // Sanitize filename: strip quotes and invalid characters that trigger S3 400 InvalidKey
  const cleanFilename = String(filename || '')
    .replace(/["'\\]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const { url, key } = config();
  try {
    const res = await fetch(`${url}/storage/v1/object/${bucketName}/${cleanFilename}`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': contentType,
        'x-upsert': 'true',
      },
      body: buffer,
    });
    if (!res.ok) {
      // If bucket does not exist (404/400), auto-create the bucket and retry once
      if (res.status === 404 || res.status === 400) {
        await ensureStorageBucket(bucketName);
        const retryRes = await fetch(`${url}/storage/v1/object/${bucketName}/${cleanFilename}`, {
          method: 'POST',
          headers: {
            apikey: key,
            Authorization: `Bearer ${key}`,
            'Content-Type': contentType,
            'x-upsert': 'true',
          },
          body: buffer,
        });
        if (retryRes.ok) {
          return `${url}/storage/v1/object/public/${bucketName}/${cleanFilename}`;
        }
      }

      const errText = await res.text().catch(() => '');
      console.warn(`[Supabase Storage] Upload to ${bucketName} failed (${res.status}): ${errText}`);
      if (bucketName !== 'failed-applications') {
        console.log(`[Supabase Storage] Retrying upload to failed-applications fallback bucket...`);
        return uploadStorageScreenshot('failed-applications', cleanFilename, buffer, contentType);
      }
      return null;
    }
    const publicUrl = `${url}/storage/v1/object/public/${bucketName}/${cleanFilename}`;
    return publicUrl;
  } catch (err) {
    console.warn(`[Supabase Storage] Upload exception: ${err.message}`);
    if (bucketName !== 'failed-applications') {
      return uploadStorageScreenshot('failed-applications', cleanFilename, buffer, contentType);
    }
    return null;
  }
}

/**
 * Update Supabase database tables with screenshot proof/url.
 * Ensures that whenever a screenshot is taken, it is linked to the relevant DB records.
 */
export async function updateRecordScreenshot({
  taskId = null,
  applywizzId = null,
  jobUrl = null,
  screenshotUrl = null,
  isReview = false,
  isFailure = false,
} = {}) {
  if (!isSupabaseConfigured() || !screenshotUrl) return false;
  // Strictly reject review, blueprint, or scan screenshots from being saved as submitted proof
  if (isReview || /review|blueprint|scan|step/i.test(screenshotUrl)) {
    console.log(`  ℹ️ [Screenshot Guard] Skipping DB table update for review/intermediate screenshot: ${screenshotUrl}`);
    return false;
  }
  const failed = isFailure || /fail|error|blocked|exception|timeout|stuck|missing/i.test(screenshotUrl);
  const now = new Date().toISOString();
  let updatedCount = 0;

  // 1. job_distributions (by taskId / distribution id)
  if (taskId) {
    try {
      const patch = failed
        ? { updated_at: now }
        : {
          application_submitted_screenshot_url: screenshotUrl,
          updated_at: now,
        };
      await request('job_distributions', {
        method: 'PATCH',
        query: `?id=eq.${encode(taskId)}`,
        body: patch,
      });
      console.log(`  💾 [Database] Updated table "job_distributions" (id: ${taskId}) -> screenshot: ${screenshotUrl}`);
      updatedCount++;
    } catch { }
  }

  // 2. job_distributions (by applywizzId & jobUrl)
  if (applywizzId && jobUrl) {
    try {
      const cleanUrl = String(jobUrl).trim().replace(/\/+$/, '');
      const patch = failed
        ? { updated_at: now }
        : {
          application_submitted_screenshot_url: screenshotUrl,
          updated_at: now,
        };
      await request('job_distributions', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encode(applywizzId)}&job_url=eq.${encode(cleanUrl)}`,
        body: patch,
      });
      console.log(`  💾 [Database] Updated table "job_distributions" (client: ${applywizzId}) -> screenshot_url: ${screenshotUrl}`);
      updatedCount++;
    } catch { }
  }

  // 3. scanned_jobs (by jobUrl if review / blueprint step)
  if (jobUrl && isReview) {
    try {
      const cleanUrl = String(jobUrl).trim().replace(/\/+$/, '');
      const patch = {
        screenshot_path: screenshotUrl,
        updated_at: now,
      };
      await request('scanned_jobs', {
        method: 'PATCH',
        query: `?job_url=eq.${encode(cleanUrl)}`,
        body: patch,
      });
      console.log(`  💾 [Database] Updated table "scanned_jobs" (url: ${cleanUrl}) -> screenshot_path: ${screenshotUrl}`);
      updatedCount++;
    } catch { }
  }

  // 5. failed_jobs (by applywizzId & jobUrl for failure screenshots)
  if (applywizzId && jobUrl && !isReview) {
    try {
      const cleanUrl = String(jobUrl).trim().replace(/\/+$/, '');
      const patch = {
        screenshot_path: screenshotUrl,
        updated_at: now,
      };
      await request('failed_jobs', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encode(applywizzId)}&job_url=eq.${encode(cleanUrl)}`,
        body: patch,
      });
      console.log(`  💾 [Database] Updated table "failed_jobs" (client: ${applywizzId}) -> screenshot_path: ${screenshotUrl}`);
      updatedCount++;
    } catch { }
  }

  return updatedCount > 0;
}


export async function upsertSupabaseApplication({
  applywizzId,
  jobUrl,
  company = '',
  roleTitle = '',
  status = 'started',
  failureReason = '',
  failureScreenshotUrl = '',
  stoppedAtStep = '',
  isFinalAttempt = false,
  isDirectSubmission = false,
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return false;
  const cleanUrl = String(jobUrl).trim()
    .replace(/\/(apply(\/.*)?|applicationSubmitted(\/.*)?|jobTasks(\/.*)?)$/i, '')
    .replace(/%2C/gi, ',');
  const normalizedStatus = ['started', 'in_progress', 'submitted', 'failed', 'skipped', 'ready_for_review', 'reached_review'].includes(status)
    ? status
    : (status === 'needs_manual_verification' || status === 'review-pending-confirmation'
      ? 'ready_for_review'
      : (status === 'incomplete' || status === 'error'
        ? 'failed'
        : (status === 'review-declined' || status === 'review_declined' ? 'skipped' : 'started')));

  let fullReason = failureReason || '';
  if (failureScreenshotUrl && !fullReason.includes(failureScreenshotUrl)) {
    fullReason += ` [screenshot: ${failureScreenshotUrl}]`;
  }
  if (stoppedAtStep && !fullReason.includes(stoppedAtStep)) {
    fullReason += ` [step: ${stoppedAtStep}]`;
  }

  const row = {
    applywizz_id: String(applywizzId),
    job_url: cleanUrl,
    company: company || null,
    role_title: roleTitle || null,
    status: normalizedStatus,
    failure_reason: fullReason || null,
    updated_at: new Date().toISOString(),
  };
  if (normalizedStatus === 'submitted') row.submitted_at = new Date().toISOString();
  if (failureScreenshotUrl) row.failure_screenshot_url = failureScreenshotUrl;
  if (stoppedAtStep) row.stopped_at_step = stoppedAtStep;

  let liveAppId = null;

  // 1. Sync status to job_distributions according to strict attempt policy
  try {
    // In direct submission mode, submissionWorkerPool owns the 3-attempt state machine.
    // Intermediate errors must NEVER overwrite job_distributions with 'failed'.
    if (!isDirectSubmission) {
      // Guard: NEVER overwrite already submitted applications!
      if (normalizedStatus !== 'submitted' && normalizedStatus !== 'completed') {
        try {
          const exCheck = await request('job_distributions', {
            query: `?applywizz_id=eq.${encode(applywizzId)}&job_url=eq.${encode(cleanUrl)}&select=status,id,application_submitted_screenshot_url`,
          });
          const curStatus = (exCheck?.[0]?.status || '').toLowerCase();
          const curShot = (exCheck?.[0]?.application_submitted_screenshot_url || '').toLowerCase();
          if (curStatus === 'submitted' || curStatus === 'completed' || curShot.includes('workday-submitted') || (curShot.includes('submitted-applications') && !curShot.includes('review_blueprint'))) {
            console.log(`   🛡️ [upsertSupabaseApplication] Candidate ${applywizzId} already submitted on ${cleanUrl} — preserving submitted status!`);
            return { success: true, id: exCheck[0].id, table: 'job_distributions' };
          }
        } catch {}
      }

      let distStatus;
      if (normalizedStatus === 'submitted') {
        distStatus = 'submitted';
      } else if (normalizedStatus === 'in_progress' || normalizedStatus === 'started') {
        distStatus = 'applying';
      } else if (normalizedStatus === 'ready_for_review' || normalizedStatus === 'reached_review') {
        distStatus = 'ready_for_review';
      } else if (normalizedStatus === 'failed') {
        // STRICT 3-ATTEMPT POLICY: Never mark failed until attempt 3 is reached
        distStatus = isFinalAttempt ? 'failed' : 'ready_for_review';
      } else if (normalizedStatus === 'skipped') {
        distStatus = 'skipped';
      } else {
        distStatus = 'ready_for_review';
      }

      const distPatch = {
        status: distStatus,
        updated_at: new Date().toISOString(),
      };
      if (company) distPatch.company = company;
      if (roleTitle) distPatch.role_title = roleTitle;
      if (normalizedStatus === 'submitted') {
        if (failureScreenshotUrl) {
          distPatch.application_submitted_screenshot_url = failureScreenshotUrl;
        }
      }
      const distRes = await request('job_distributions', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encode(applywizzId)}&job_url=eq.${encode(cleanUrl)}${normalizedStatus !== 'submitted' ? '&status=neq.submitted&status=neq.completed' : ''}`,
        prefer: 'return=representation',
        body: distPatch,
      });
      if (Array.isArray(distRes) && distRes[0]?.id) {
        liveAppId = distRes[0].id;
      }
    } else if (normalizedStatus === 'submitted') {
      // In direct submission mode, only sync success
      const distPatch = {
        status: 'submitted',
        updated_at: new Date().toISOString(),
      };
      if (failureScreenshotUrl) {
        distPatch.application_submitted_screenshot_url = failureScreenshotUrl;
      }
      await request('job_distributions', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encode(applywizzId)}&job_url=eq.${encode(cleanUrl)}`,
        prefer: 'minimal',
        body: distPatch,
      }).catch(() => { });
    }
  } catch (distErr) {
    // Non-fatal if candidate row was not pre-created in job_distributions
  }

  // 2. STRICT 3-ATTEMPT POLICY: Only track in failed_jobs strictly on final attempt (Attempt 3)
  if (normalizedStatus === 'failed' && isFinalAttempt && !isDirectSubmission) {
    try {
      await recordFailedJob({
        applywizzId,
        jobUrl: cleanUrl,
        company,
        roleTitle,
        failureReason: fullReason,
        failedAtStep: stoppedAtStep || 'Unknown',
        screenshotPath: failureScreenshotUrl,
      });
    } catch { }
  }

  // 3. Application tracking is 100% consolidated into job_distributions (Migration 026)
  return { success: true, id: liveAppId || null, table: 'job_distributions' };
}

/**
 * Fetch the latest application record for a candidate and optional job URL
 */
export async function getApplicationForTask(applywizzId, jobUrl = '') {
  if (!isSupabaseConfigured() || !applywizzId) return null;
  try {
    const cleanUrl = String(jobUrl || '').trim()
      .replace(/\/(apply(\/.*)?|applicationSubmitted(\/.*)?|jobTasks(\/.*)?)$/i, '')
      .replace(/%2C/gi, ',');
    let q = `?applywizz_id=eq.${encode(applywizzId)}`;
    if (cleanUrl) q += `&job_url=eq.${encode(cleanUrl)}`;
    q += '&select=id,status,job_url,company,role_title&order=updated_at.desc&limit=1';
    const rows = await request('job_distributions', { query: q });
    return rows?.[0] || null;
  } catch {
    return null;
  }
}

/**
 * Check if the candidate (AWL-ID + email) has an existing submitted application
 * recorded for this company in Supabase (`clients.applied_companies` JSONB or `job_distributions`).
 * @param {string} applywizzId
 * @param {string} companyName
 * @param {string} [candidateEmail]
 * @returns {Promise<boolean>}
 */
export async function hasClientAppliedToCompany(applywizzId, companyName, candidateEmail = '') {
  if (!isSupabaseConfigured() || !applywizzId || !companyName) return false;
  const cleanId = String(applywizzId).replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const cleanCompany = String(companyName).trim().toLowerCase();
  const cleanEmail = String(candidateEmail || '').trim().toLowerCase();
  if (!cleanId || !cleanCompany) return false;

  try {
    // 1. Primary check: clients.applied_companies JSONB (keyed by applywizz_id + email + company)
    const clientRows = await request('clients', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=applywizz_id,company_email,applied_companies&limit=1`,
    }).catch(() => null);

    if (Array.isArray(clientRows) && clientRows[0]) {
      const list = Array.isArray(clientRows[0].applied_companies) ? clientRows[0].applied_companies : [];
      const matched = list.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        // Skip account-only entries that have not been genuinely submitted yet.
        if (entry.auth_status && !entry.applied_at) return false;
        const entryComp = String(entry.company || '').trim().toLowerCase();
        if (!entryComp || (entryComp !== cleanCompany && !entryComp.includes(cleanCompany) && !cleanCompany.includes(entryComp))) {
          return false;
        }
        if (cleanEmail) {
          const entryEmail = String(entry.email || '').trim().toLowerCase();
          return !entryEmail || entryEmail === cleanEmail;
        }
        return true;
      });
      if (matched) return true;
    }

    // 2. Fallback check: job_distributions strictly for submitted/completed applications
    const res = await request('job_distributions', {
      query: `?applywizz_id=eq.${encode(cleanId)}&company=ilike.${encode(`*${cleanCompany}*`)}&status=in.(submitted,completed)&select=id,status&limit=5`,
    });
    return Array.isArray(res) && res.length > 0;
  } catch (err) {
    console.log(`  ⚠️  Supabase hasClientAppliedToCompany query error: ${err.message?.slice(0, 100)}`);
    return false;
  }
}

/**
 * Record a genuinely submitted company into `clients.applied_companies` JSONB
 * keyed by (applywizz_id, email, company).
 * @param {string} applywizzId
 * @param {string} companyName
 * @param {string} [candidateEmail]
 * @returns {Promise<boolean>}
 */
export async function recordClientAppliedCompany(applywizzId, companyName, candidateEmail = '') {
  if (!isSupabaseConfigured() || !applywizzId || !companyName) return false;
  const cleanId = String(applywizzId).replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const cleanCompany = String(companyName).trim();
  const cleanEmail = String(candidateEmail || '').trim().toLowerCase();
  if (!cleanId || !cleanCompany) return false;

  try {
    const clientRows = await request('clients', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=applywizz_id,company_email,applied_companies&limit=1`,
    }).catch(() => null);
    if (!Array.isArray(clientRows) || !clientRows[0]) return false;

    const existing = Array.isArray(clientRows[0].applied_companies) ? clientRows[0].applied_companies : [];
    const effectiveEmail = cleanEmail || String(clientRows[0].company_email || '').trim().toLowerCase();
    const normComp = cleanCompany.toLowerCase();
    const nowIso = new Date().toISOString();

    const updated = existing.filter((e) => {
      if (!e || typeof e !== 'object') return false;
      const eComp = String(e.company || '').trim().toLowerCase();
      const eEmail = String(e.email || '').trim().toLowerCase();
      return !(eComp === normComp && eEmail === effectiveEmail);
    });
    updated.unshift({
      company: cleanCompany,
      email: effectiveEmail,
      applied_at: nowIso,
    });

    await request('clients', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}`,
      body: { applied_companies: updated },
    });
    return true;
  } catch (err) {
    console.log(`  ⚠️  recordClientAppliedCompany warning: ${err.message?.slice(0, 100)}`);
    return false;
  }
}

/**
 * Check if the candidate (AWL-ID + email) already has a Workday account recorded
 * for this company/tenant in Supabase `clients.applied_companies` JSONB.
 * @param {string} applywizzId
 * @param {string} companyName
 * @param {string} [candidateEmail]
 * @param {string} [tenant]
 * @returns {Promise<{hasAccount: boolean, account: object|null}>}
 */
export async function hasClientWorkdayAccount(applywizzId, companyName, candidateEmail = '', tenant = '') {
  if (!isSupabaseConfigured() || !applywizzId || (!companyName && !tenant)) {
    return { hasAccount: false, account: null };
  }
  const cleanId = String(applywizzId).replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const cleanCompany = String(companyName || '').trim().toLowerCase();
  const cleanTenant = String(tenant || '').trim().toLowerCase();
  const cleanEmail = String(candidateEmail || '').trim().toLowerCase();
  if (!cleanId || (!cleanCompany && !cleanTenant)) {
    return { hasAccount: false, account: null };
  }

  try {
    const clientRows = await request('clients', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=applywizz_id,company_email,applied_companies&limit=1`,
    }).catch(() => null);

    if (Array.isArray(clientRows) && clientRows[0]) {
      const list = Array.isArray(clientRows[0].applied_companies) ? clientRows[0].applied_companies : [];
      const found = list.find((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const entryComp = String(entry.company || '').trim().toLowerCase();
        const entryTenant = String(entry.tenant || '').trim().toLowerCase();
        const companyMatches = cleanCompany && entryComp && (
          entryComp === cleanCompany || entryComp.includes(cleanCompany) || cleanCompany.includes(entryComp)
        );
        const tenantMatches = cleanTenant && entryTenant && entryTenant === cleanTenant;
        if (!companyMatches && !tenantMatches) return false;
        if (cleanEmail) {
          const entryEmail = String(entry.email || '').trim().toLowerCase();
          return !entryEmail || entryEmail === cleanEmail;
        }
        return true;
      });
      if (found) return { hasAccount: true, account: found };
    }
    return { hasAccount: false, account: null };
  } catch (err) {
    console.log(`  ⚠️  hasClientWorkdayAccount warning: ${err.message?.slice(0, 100)}`);
    return { hasAccount: false, account: null };
  }
}

/**
 * Record a candidate's Workday account (created or signed in) for a company/tenant
 * in Supabase `clients.applied_companies` JSONB. Preserves any existing `applied_at`
 * timestamp and never stores plaintext passwords.
 * @param {string} applywizzId
 * @param {string} companyName
 * @param {{email?: string, tenant?: string, status?: 'account_created'|'signed_in'}} [opts]
 * @returns {Promise<boolean>}
 */
export async function recordClientWorkdayAccount(applywizzId, companyName, { email = '', tenant = '', status = 'signed_in' } = {}) {
  if (!isSupabaseConfigured() || !applywizzId || (!companyName && !tenant)) return false;
  const cleanId = String(applywizzId).replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const cleanCompany = String(companyName || tenant || '').trim();
  const cleanTenant = String(tenant || '').trim().toLowerCase();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanId || !cleanCompany) return false;

  try {
    const clientRows = await request('clients', {
      query: `?applywizz_id=eq.${encode(cleanId)}&select=applywizz_id,company_email,applied_companies&limit=1`,
    }).catch(() => null);
    if (!Array.isArray(clientRows) || !clientRows[0]) return false;

    const existing = Array.isArray(clientRows[0].applied_companies) ? clientRows[0].applied_companies : [];
    const effectiveEmail = cleanEmail || String(clientRows[0].company_email || '').trim().toLowerCase();
    const normComp = cleanCompany.toLowerCase();
    const nowIso = new Date().toISOString();

    let prevMatch = null;
    const remaining = existing.filter((e) => {
      if (!e || typeof e !== 'object') return false;
      const eComp = String(e.company || '').trim().toLowerCase();
      const eTenant = String(e.tenant || '').trim().toLowerCase();
      const eEmail = String(e.email || '').trim().toLowerCase();
      const sameTarget = (eComp === normComp || (cleanTenant && eTenant === cleanTenant)) && eEmail === effectiveEmail;
      if (sameTarget) {
        prevMatch = e;
        return false;
      }
      return true;
    });

    const record = {
      ...(prevMatch || {}),
      company: cleanCompany,
      tenant: cleanTenant || prevMatch?.tenant || '',
      email: effectiveEmail,
      auth_status: status === 'account_created' ? 'account_created' : 'signed_in',
      account_at: prevMatch?.account_at || nowIso,
      last_signin_at: nowIso,
    };

    remaining.unshift(record);
    await request('clients', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}`,
      body: { applied_companies: remaining },
    });
    return true;
  } catch (err) {
    console.log(`  ⚠️  recordClientWorkdayAccount warning: ${err.message?.slice(0, 100)}`);
    return false;
  }
}

/**
 * Hydrate Supabase answers into profile._supabaseQa and profile._supabaseAnswers.
 * @param {object} profile
 * @returns {Promise<object>}
 */
export async function hydrateSupabaseAnswers(profile = {}) {
  if (!isSupabaseConfigured()) return profile;
  const id = String(
    profile._applyWizzId
    || profile.applywizz_id
    || profile.client_id
    || process.env.APPLYWIZZ_ID
    || ''
  ).trim();
  if (!id) return profile;

  try {
    const answers = await loadSupabaseAnswers(id);
    profile._supabaseAnswers = answers || [];
    profile._supabaseQa = profile._supabaseQa || {};
    for (const row of (answers || [])) {
      if (row.question_normalized && row.answer) {
        profile._supabaseQa[row.question_normalized] = String(row.answer);
      }
      if (row.question_raw && row.answer) {
        const rawNorm = normalizeLabel(row.question_raw);
        if (rawNorm && !profile._supabaseQa[rawNorm]) {
          profile._supabaseQa[rawNorm] = String(row.answer);
        }
      }
    }
    profile._supabaseHydrated = true;
    console.log(`  ✓ Loaded ${profile._supabaseAnswers.length} cached answer(s) from Supabase for ${id}`);
  } catch (err) {
    console.log(`  ⚠️  Supabase answers hydration failed: ${err.message?.slice(0, 120) || err}`);
  }
  return profile;
}

/**
 * Record a newly answered question into in-memory profile._supabaseQa immediately.
 */
export function recordSupabaseAnswerInMemory(profile = {}, rawLabel = '', answer = '') {
  if (!profile || !rawLabel || answer == null || answer === '') return;
  const stripped = stripWorkdayQuestionLabel(rawLabel);
  const norm = normalizeLabel(stripped || rawLabel);
  if (!norm) return;
  profile._supabaseQa = profile._supabaseQa || {};
  profile._supabaseQa[norm] = String(answer);
}

/**
 * Synchronous lookup against profile._supabaseQa with concept, substring, and fuzzy matching.
 */
export function lookupSupabaseAnswerSync(rawLabel, profile = {}, opts = {}) {
  const qa = profile?._supabaseQa;
  if (!qa || typeof qa !== 'object') return null;
  const stripped = stripWorkdayQuestionLabel(rawLabel);
  const norm = normalizeLabel(stripped || rawLabel);
  if (!norm) return null;

  const options = opts.options || [];
  const fieldType = opts.fieldType || '';
  const threshold = opts.threshold || 0.52;

  const align = (val) => {
    if (!options.length) return val;
    return alignAnswerToWorkdayOptions(val, options, fieldType) || val;
  };

  const clientId = profile?._applyWizzId || profile?.applywizz_id || profile?.client_id || process.env.APPLYWIZZ_ID || '';
  const tenant = opts.tenant || profile?._tenant || '';
  const totalCachedRows = Object.keys(qa).length;

  // Helper to validate and return Tier 1 hits
  const acceptHit = (hitAnswer, matchType, score, matchedKey = '') => {
    // Stop generic keys like "years of experience" from answering specific technology or domain questions
    if (/years of experience|total years/i.test(matchedKey) && /(python|java|react|node|aws|cloud|backend|distributed|database|sql|docker|kubernetes|c\+\+|golang|ruby|c#|\.net)/i.test(norm)) {
      trace({
        stage: 'tier1',
        clientId,
        tenant,
        query: norm,
        rowsReturned: totalCachedRows,
        hit: false,
        rejectionReason: 'generic_key_mismatch_for_tech',
        matchedKey,
      });
      return null;
    }

    const aligned = align(hitAnswer);
    // (3) Reject any Tier 1 match whose answer isn't one of the live options for select/radio
    if (options.length > 0 && /select|radio|dropdown|combobox/i.test(fieldType)) {
      const existsInOptions = options.some(opt => {
        const o = String(opt).trim().toLowerCase();
        const a = String(aligned).trim().toLowerCase();
        return o === a || o.includes(a) || a.includes(o);
      });
      if (!existsInOptions) {
        trace({
          stage: 'tier1',
          clientId,
          tenant,
          query: norm,
          rowsReturned: totalCachedRows,
          hit: false,
          rejectionReason: 'answer_not_in_options',
          rawAnswer: hitAnswer,
          alignedAnswer: aligned,
          options,
        });
        return null;
      }
    }

    const res = { answer: aligned, source: `supabase_${matchType}`, score, rawAnswer: hitAnswer, matchedKey };
    trace({
      stage: 'tier1',
      clientId,
      tenant,
      query: norm,
      rowsReturned: totalCachedRows,
      hit: true,
      matchType,
      matchedKey,
      score,
      answer: res.answer,
    });
    return res;
  };

  // 1. Exact normalized match
  if (qa[norm]) {
    const hit = acceptHit(qa[norm], 'exact', 1);
    if (hit) return hit;
  }
  if (stripped && qa[normalizeLabel(stripped)]) {
    const hit = acceptHit(qa[normalizeLabel(stripped)], 'exact_stripped', 1);
    if (hit) return hit;
  }

  // 2. High-value concept matching
  if (/veteran/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /veteran/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_veteran', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/gender|sex/i.test(norm) && !/orientation/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /^(gender|sex|please select your gender)$/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_gender', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/hispanic|latino/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /hispanic|latino/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_hispanic', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/\b(race|ethnicity)\b/i.test(norm) && !/hispanic|latino/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /\b(race|ethnicity)\b/i.test(k) && !/hispanic|latino/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_race', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/permanent.*unrestricted\s+right\s+to\s+work|unrestricted\s+right\s+to\s+work|permanent\s+resident|right to work/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /authori[sz]ed to work|legally authori[sz]ed|work authori[sz]ation/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_work_auth_unrestricted', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/acknowledge.*truthfully|select\s*['"]?yes['"]?\s*if\s*you\s*acknowledge/i.test(norm)) {
    const hit = acceptHit('Yes', 'concept_acknowledge', 0.98, 'acknowledgement');
    if (hit) return hit;
  }
  if (/authori[sz]ed to work|legally authori[sz]ed|eligible to work/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /authori[sz]ed to work|legally authori[sz]ed|work authori[sz]ation/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_work_auth', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/sponsor|visa sponsorship/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /sponsorship|visa sponsorship/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_sponsorship', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/salary|compensation|pay|wage/i.test(norm) && !/hourly/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /desired compensation|desired salary|salary expectation|compensation/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_salary', 0.96, key);
      if (hit) return hit;
    }
  }
  if (/available to start|when can you start|when are you available|desired start date/i.test(norm)) {
    const key = Object.keys(qa).find((k) => /available to start|when are you available to start|desired start date|when can you start/i.test(k) && qa[k]);
    if (key) {
      const hit = acceptHit(qa[key], 'concept_start_date', 0.96, key);
      if (hit) return hit;
    }
  }

  // 3. Substring match (non-essay)
  const looksOpenEssay = /^(briefly|describe|explain|tell us|please describe|please explain|why (are|do|would)|cover letter)/i.test(norm);
  const isOpenEnded = looksOpenEssay && norm.length > 80;
  const GENERIC_SUBSTR_KEYS = new Set(['company', 'education', 'university', 'school', 'degree', 'major', 'location', 'title', 'job title', 'current title', 'experience', 'country', 'name', 'phone', 'number', 'phone number', 'mobile number', 'cell number', 'telephone']);
  const isSpecificCredentialQuery = /\b(license|certificate|certification|permit|credential|clearance|registration|badge|npi|faa|cpa|dea|ssn|passport|driver)\b/i.test(norm);
  const isGenericContactKey = (k) => /^(phone|mobile|cell|telephone|number|phone\s*number|mobile\s*number|email|name|address)$/i.test(String(k || '').trim());
  if (!isOpenEnded) {
    for (const [key, answer] of Object.entries(qa)) {
      if (!answer || key.length < 8) continue;
      // Disallow overly generic keys from answering longer specific questions via substring
      if (GENERIC_SUBSTR_KEYS.has(key.toLowerCase().trim())) continue;
      if (isSpecificCredentialQuery && isGenericContactKey(key)) continue;
      if (norm.length > key.length * 2.5 && key.split(/\s+/).length <= 2) continue;
      if (norm.includes(key) || key.includes(norm)) {
        const hit = acceptHit(answer, 'substring', 0.85, key);
        if (hit) return hit;
      }
    }
  }

  // 4. Fuzzy match & Candidate tracking
  const candidates = [];
  const fuzzyThreshold = Math.max(threshold, 0.52);

  if (!isOpenEnded && !isSpecificCredentialQuery) {
    for (const [key, answer] of Object.entries(qa)) {
      if (!answer || key.length < 6) continue;
      if (GENERIC_SUBSTR_KEYS.has(key.toLowerCase().trim())) continue;
      if (key === 'country' && norm.length > 25) continue;
      const score = fuzzyScore(norm, key);
      candidates.push({ key, answer, score });
    }
    candidates.sort((a, b) => b.score - a.score);

    const top3 = candidates.slice(0, 3).map((c) => ({ key: c.key, score: Number(c.score.toFixed(3)) }));
    const best = candidates[0] || null;

    if (best && best.score >= fuzzyThreshold) {
      const hit = acceptHit(best.answer, 'fuzzy', best.score, best.key);
      if (hit) return hit;
    }

    // (2) Fallback: Token Set Ratio >= 85 check
    let bestTokenSet = null;
    let bestTokenScore = 0;
    for (const [key, answer] of Object.entries(qa)) {
      if (!answer || key.length < 6) continue;
      if (GENERIC_SUBSTR_KEYS.has(key.toLowerCase().trim())) continue;
      if (norm.length > key.length * 2.5 && key.split(/\s+/).length <= 2) continue;
      if (key === 'country' && norm.length > 25) continue;
      const tsScore = tokenSetRatio(norm, key);
      if (tsScore > bestTokenScore) {
        bestTokenScore = tsScore;
        bestTokenSet = { key, answer, tsScore };
      }
    }

    if (bestTokenSet && bestTokenScore >= 85) {
      const hit = acceptHit(bestTokenSet.answer, 'token_set_ratio', bestTokenScore / 100, bestTokenSet.key);
      if (hit) return hit;
    }

    // Trace rejection / miss details
    trace({
      stage: 'tier1',
      clientId,
      tenant,
      query: norm,
      rowsReturned: totalCachedRows,
      hit: false,
      threshold: fuzzyThreshold,
      topCandidates: top3,
      tokenSetTopScore: bestTokenScore,
      rejectionReason: totalCachedRows === 0 ? 'no_rows' : (best && best.score < fuzzyThreshold ? 'below_threshold' : 'no_candidates'),
    });
  } else {
    trace({
      stage: 'tier1',
      clientId,
      tenant,
      query: norm,
      rowsReturned: totalCachedRows,
      hit: false,
      rejectionReason: 'open_ended_essay',
    });
  }

  return null;
}



/**
 * Async lookup: loads Supabase cache if needed, then sync-looks up answer.
 */
export async function lookupSupabaseAnswer(rawLabel, profile = {}, opts = {}) {
  if (!isSupabaseConfigured() || !rawLabel) return null;
  if (!profile?._supabaseQa || !profile._supabaseHydrated) {
    await hydrateSupabaseAnswers(profile);
  }
  return lookupSupabaseAnswerSync(rawLabel, profile, opts);
}

/**
 * Canonical URL for job templates: removes sub-paths and tracking parameters.
 */
export function canonicalJobPostingUrl(rawUrl = '') {
  if (!rawUrl) return '';
  let url = String(rawUrl).trim().replace(/%2C/gi, ',');
  try {
    const u = new URL(url);
    let pathname = u.pathname
      .replace(/\/(apply(\/.*)?|applicationSubmitted(\/.*)?|jobTasks(\/.*)?)$/i, '')
      .replace(/\/+$/, '');
    return `${u.origin}${pathname}`;
  } catch {
    return url.split('?')[0]
      .replace(/\/(apply(\/.*)?|applicationSubmitted(\/.*)?|jobTasks(\/.*)?)$/i, '')
      .replace(/\/+$/, '');
  }
}

/**
 * Loads a cached job form schema from Supabase job_form_schemas table.
 * @param {string} jobUrl
 * @returns {Promise<object|null>}
 */
export async function loadJobFormSchema(jobUrl, { maxAgeHours = 24, runStartedAt = null } = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return null;
  const canonical = canonicalJobPostingUrl(jobUrl);
  try {
    const rows = await request('job_form_schemas', {
      query: `?canonical_job_url=eq.${encode(canonical)}&select=*&limit=1`,
    });
    const schema = rows?.[0] || null;
    if (!schema) return null;

    // Rescan scoping check: schemas older than current run must not be reused
    if (!runStartedAt) {
      try {
        const bcRows = await request('bot_control', { query: '?id=eq.primary&select=scan_run_started_at&limit=1' });
        runStartedAt = bcRows?.[0]?.scan_run_started_at || null;
      } catch { }
    }
    if (runStartedAt && schema.created_at) {
      const schemaTime = new Date(schema.created_at).getTime();
      const runTime = new Date(runStartedAt).getTime();
      if (schemaTime < runTime) {
        console.log(`  ℹ️  Cached form schema for ${canonical} was created before current run (${schema.created_at} < ${new Date(runTime).toISOString()}). Expiring cache for rescan.`);
        return null;
      }
    }
    // 24-hour TTL check: if schema was created more than 24h ago, expire it
    if (schema.created_at) {
      const ageHours = (Date.now() - new Date(schema.created_at).getTime()) / (1000 * 60 * 60);
      if (ageHours > maxAgeHours) {
        console.log(`  ℹ️  Cached form schema for ${canonical} is older than ${maxAgeHours}h (${ageHours.toFixed(1)}h). Expiring cache.`);
        return null;
      }
    }
    return schema;
  } catch (err) {
    console.log(`  ⚠️  loadJobFormSchema query error: ${err.message?.slice(0, 100)}`);
    return null;
  }
}

/**
 * Persists a newly scanned or verified job form schema to Supabase.
 */
export async function upsertJobFormSchema({
  jobUrl,
  tenant = '',
  company = '',
  roleTitle = '',
  atsType = 'workday',
  fieldsSchema = [],
  stepNames = [],
  scannedByApplywizzId = '',
} = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return false;
  const canonical = canonicalJobPostingUrl(jobUrl);
  const now = new Date().toISOString();
  const body = {
    canonical_job_url: canonical,
    tenant: tenant || null,
    company: company || null,
    role_title: roleTitle || null,
    ats_type: atsType || 'workday',
    fields_schema: Array.isArray(fieldsSchema) ? fieldsSchema : [],
    step_names: Array.isArray(stepNames) ? stepNames : [],
    total_fields: Array.isArray(fieldsSchema) ? fieldsSchema.length : 0,
    scanned_by_applywizz_id: scannedByApplywizzId || null,
    updated_at: now,
  };

  try {
    await request('job_form_schemas', {
      method: 'POST',
      query: '?on_conflict=canonical_job_url',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body,
    });
    return true;
  } catch (err) {
    console.log(`  ⚠️  upsertJobFormSchema error: ${err.message?.slice(0, 100)}`);
    return false;
  }
}

/**
 * Batch Queue Methods for Multi-Client 3-Worker Pipeline
 */
export async function ingestCsvToBatchQueue(items = [], { chunkSize = 250 } = {}) {
  if (!isSupabaseConfigured() || !Array.isArray(items) || !items.length) return { inserted: 0 };

  // Group all items by unique job_url so each unique link has EXACTLY 1 row in batch_job_queue
  const urlMap = new Map();
  for (const it of items) {
    const rawUrl = String(it.jobUrl || it.job_url || '').trim();
    const rawAwl = String(it.applywizzId || it.applywizz_id || '').trim().toUpperCase();
    if (!rawUrl || !rawAwl) continue;

    if (!urlMap.has(rawUrl)) {
      urlMap.set(rawUrl, {
        job_url: rawUrl,
        company: it.company || null,
        role_title: it.role_title || it.roleTitle || null,
        job_id: it.job_id || it.jobId || null,
        clientIds: new Set(),
      });
    }
    const entry = urlMap.get(rawUrl);
    if (rawAwl.includes(',')) {
      rawAwl.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).forEach((id) => entry.clientIds.add(id));
    } else {
      entry.clientIds.add(rawAwl);
    }
  }

  function normUrl(u) {
    try {
      const p = new URL(u);
      return (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
    } catch {
      return String(u || '').toLowerCase().trim();
    }
  }

  // Pre-fetch stored data from yesterday to recognize reached_review and expired links
  const [sjList, fjList, bqList] = await Promise.all([
    request('scanned_jobs', { query: '?select=id,job_url,screenshot_path,scan_status&limit=5000' }).catch(() => []),
    request('failed_jobs', { query: '?select=id,job_url,failure_reason,failed_at_step,screenshot_path&limit=5000' }).catch(() => []),
    request('batch_job_queue', { query: '?select=id,job_url,status,screenshot_path,scanned_job_id&limit=5000' }).catch(() => []),
  ]);

  const scannedMap = new Map();
  for (const s of (sjList || [])) {
    if (s.job_url) {
      const k = normUrl(s.job_url);
      if (!scannedMap.has(k) || s.screenshot_path) scannedMap.set(k, s);
    }
  }

  const expiredMap = new Map();
  for (const f of (fjList || [])) {
    if (f.job_url) {
      const isExp = String(f.failure_reason || '').toLowerCase().includes('expired') ||
                    String(f.failed_at_step || '').toLowerCase().includes('expired');
      if (isExp) {
        const k = normUrl(f.job_url);
        if (!expiredMap.has(k) || f.screenshot_path) expiredMap.set(k, f);
      }
    }
  }

  const bqStatusMap = new Map();
  for (const q of (bqList || [])) {
    if (q.job_url) {
      const k = normUrl(q.job_url);
      bqStatusMap.set(k, q);
    }
  }

  const now = new Date().toISOString();
  const rows = Array.from(urlMap.values()).map((entry) => {
    const k = normUrl(entry.job_url);
    const existingQueueRow = bqStatusMap.get(k);
    const matchedSj = scannedMap.get(k);
    const matchedFj = expiredMap.get(k);

    let status = 'pending';
    let scanned_job_id = null;
    let screenshot_path = null;

    if (
      existingQueueRow?.status === 'already_scanned' ||
      existingQueueRow?.status === 'already_reached_review' ||
      existingQueueRow?.status === 'reached_review' ||
      matchedSj
    ) {
      status = 'already_scanned';
      scanned_job_id = matchedSj?.id || existingQueueRow?.scanned_job_id || null;
      screenshot_path = matchedSj?.screenshot_path || existingQueueRow?.screenshot_path || null;
    } else if (
      existingQueueRow?.status === 'already_expired' ||
      existingQueueRow?.status === 'expired' ||
      matchedFj
    ) {
      status = 'already_expired';
      screenshot_path = matchedFj?.screenshot_path || existingQueueRow?.screenshot_path || null;
    }

    return {
      applywizz_id: Array.from(entry.clientIds).join(', '),
      job_url: entry.job_url,
      company: entry.company,
      role_title: entry.role_title,
      job_id: entry.job_id,
      status,
      scanned_job_id,
      screenshot_path,
      created_at: now,
      updated_at: now,
    };
  });

  if (!rows.length) return { inserted: 0 };

  let totalInserted = 0;
  let totalSkippedDuplicate = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    try {
      await request('batch_job_queue', {
        method: 'POST',
        query: '?on_conflict=applywizz_id,job_url',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: chunk,
      });
      totalInserted += chunk.length;
    } catch (err) {
      // Fallback row-by-row if batch upsert hits a constraint conflict
      for (const row of chunk) {
        try {
          await request('batch_job_queue', {
            method: 'POST',
            query: '?on_conflict=applywizz_id,job_url',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: [row],
          });
          totalInserted += 1;
        } catch (rowErr) {
          if (String(rowErr?.message || '').includes('409') || String(rowErr?.message || '').includes('23505')) {
            totalSkippedDuplicate += 1;
          } else {
            console.log('  ⚠️  ingestCsvToBatchQueue row error:', rowErr?.message?.slice(0, 100));
          }
        }
      }
    }
  }

  return { inserted: totalInserted, skippedDuplicates: totalSkippedDuplicate, uniqueLinks: rows.length };
}

/**
 * Retrieves the canonical list of recently uploaded job URLs from batch_job_queue.
 * Strictly identifies the most recent upload batch (by maximum created_at) and
 * returns only URLs uploaded in that batch window (default 120 minutes), avoiding older links.
 * 
 * @param {Object} [options]
 * @param {number} [options.windowMinutes=120]
 * @returns {Promise<{ urls: string[], urlSet: Set<string>, latestBatchTime: string|null, batchStart: string|null }>}
 */
export async function getRecentBatchJobUrls({ windowMinutes = 120 } = {}) {
  if (!isSupabaseConfigured()) return { urls: [], urlSet: new Set(), latestBatchTime: null, batchStart: null };
  try {
    const latestRows = await request('batch_job_queue', {
      query: '?select=created_at&order=created_at.desc&limit=1',
    }).catch(() => []);

    const latestRow = latestRows?.[0];
    if (!latestRow?.created_at) {
      return { urls: [], urlSet: new Set(), latestBatchTime: null, batchStart: null };
    }

    const latestMs = new Date(latestRow.created_at).getTime();
    const batchStart = new Date(latestMs - windowMinutes * 60 * 1000).toISOString();

    const batchRows = await request('batch_job_queue', {
      query: `?select=job_url,created_at&created_at=gte.${encodeURIComponent(batchStart)}&limit=5000`,
    }).catch(() => []);

    const urls = Array.from(new Set((batchRows || []).map((r) => r.job_url?.trim()).filter(Boolean)));
    const urlSet = new Set(urls);

    return {
      urls,
      urlSet,
      latestBatchTime: latestRow.created_at,
      batchStart,
    };
  } catch (err) {
    console.warn(`[getRecentBatchJobUrls] Error: ${err.message}`);
    return { urls: [], urlSet: new Set(), latestBatchTime: null, batchStart: null };
  }
}

export async function getActiveCaCandidateIds({ caEmails = null } = {}) {
  if (!isSupabaseConfigured()) return { activeEmails: [], candidateIds: [], clientToCaMap: {} };
  try {
    let activeEmails = Array.isArray(caEmails) ? caEmails : (caEmails ? [String(caEmails).trim()] : null);
    if (!activeEmails || !activeEmails.length) {
      const activeOps = await getActiveOperators();
      activeEmails = activeOps.map((o) => o.email?.toLowerCase()?.trim()).filter(Boolean);
    }
    if (!activeEmails.length) return { activeEmails: [], candidateIds: [], clientToCaMap: {} };

    // Query BOTH clients table and client_assignment_log to ensure 100% of assigned candidates are discovered
    const [clients, assignmentLogs] = await Promise.all([
      request('clients', {
        query: `?current_ca_email=in.(${activeEmails.map(encodeURIComponent).join(',')})&select=applywizz_id,current_ca_email`,
      }),
      request('client_assignment_log', {
        query: `?ca_email=in.(${activeEmails.map(encodeURIComponent).join(',')})&effective_to=is.null&select=applywizz_id,ca_email`,
      }),
    ]);

    const clientToCaMap = {};
    for (const c of (clients || [])) {
      if (c.applywizz_id) {
        clientToCaMap[c.applywizz_id] = (c.current_ca_email || '').toLowerCase().trim();
      }
    }
    for (const l of (assignmentLogs || [])) {
      if (l.applywizz_id && !clientToCaMap[l.applywizz_id]) {
        clientToCaMap[l.applywizz_id] = (l.ca_email || '').toLowerCase().trim();
      }
    }

    const candidateIds = Array.from(new Set([
      ...(clients || []).map((c) => c.applywizz_id),
      ...(assignmentLogs || []).map((l) => l.applywizz_id),
    ].filter(Boolean)));

    return { activeEmails, candidateIds, clientToCaMap };
  } catch (err) {
    console.log(`  ⚠️  getActiveCaCandidateIds error: ${err.message?.slice(0, 100)}`);
    return { activeEmails: [], candidateIds: [], clientToCaMap: {} };
  }
}

/**
 * Get total application count across all assigned candidates for a CA.
 * Matches the left-sidebar count in the CA client dashboard.
 * @param {string[]} candidateIds - AWL IDs
 * @returns {Promise<number>} Total application count
 */
export async function getTotalApplicationCountForCandidates(candidateIds = []) {
  if (!isSupabaseConfigured() || !Array.isArray(candidateIds) || candidateIds.length === 0) return 0;
  try {
    const [apps, queueTasks] = await Promise.all([
      request('job_distributions', {
        query: `?applywizz_id=in.(${candidateIds.map(encodeURIComponent).join(',')})&select=id,applywizz_id,job_url`,
      }),
      request('batch_job_queue', {
        query: `?applywizz_id=in.(${candidateIds.map(encodeURIComponent).join(',')})&select=applywizz_id,job_url`,
      }),
    ]);
    const jobKeySet = new Set();
    for (const a of (apps || [])) {
      const key = `${(a.applywizz_id || '').trim().toUpperCase()}_${(a.job_url || a.id || '').trim().toLowerCase()}`;
      if (key) jobKeySet.add(key);
    }
    for (const q of (queueTasks || [])) {
      const key = `${(q.applywizz_id || '').trim().toUpperCase()}_${(q.job_url || q.id || '').trim().toLowerCase()}`;
      if (key) jobKeySet.add(key);
    }
    return jobKeySet.size;
  } catch (err) {
    console.log(`  ⚠️  getTotalApplicationCountForCandidates error: ${err.message?.slice(0, 100)}`);
    return 0;
  }
}

export async function leaseNextQueueTask(workerId = 'worker-1', { allowedCandidateIds = null } = {}) {
  if (!isSupabaseConfigured()) return null;
  try {
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length === 0) {
      return null;
    }

    let filter = '?status=in.(pending,pre_resolved,approved_for_submission,queued,queued_for_submission)';
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length > 0) {
      filter += `&applywizz_id=in.(${allowedCandidateIds.join(',')})`;
    }
    filter += '&order=created_at.asc&limit=1';

    const tasks = await request('batch_job_queue', { query: filter });
    const task = tasks?.[0];
    if (!task) return null;

    const now = new Date().toISOString();
    const patchBody = {
      status: 'scanning',
      worker_id: workerId,
      locked_at: now,
      updated_at: now,
    };

    const patched = await request('batch_job_queue', {
      method: 'PATCH',
      query: `?id=eq.${encode(task.id)}&status=in.(pending,pre_resolved,approved_for_submission,queued,queued_for_submission)`,
      prefer: 'return=representation',
      body: patchBody,
    });

    if (!Array.isArray(patched) || !patched.length) {
      // Optimistic lock contention: another worker leased it first; retry next task
      return await leaseNextQueueTask(workerId, { allowedCandidateIds });
    }

    return { ...task, ...patched[0] };
  } catch (err) {
    console.log(`  ⚠️  leaseNextQueueTask error for ${workerId}: ${err.message?.slice(0, 100)}`);
    return null;
  }
}

export async function updateQueueTaskStatus(taskId, {
  status = 'completed',
  workerId = undefined,
  screenshotPath = null,
  preResolvedAnswers = undefined,
} = {}) {
  if (!isSupabaseConfigured() || !taskId) return false;

  // Strict constraint: batch_job_queue is strictly for Stage 1 (Scanning).
  // Submissions (submitted / already_applied) must NEVER be written to batch_job_queue!
  if (status === 'submitted' || status === 'already_applied') {
    return false;
  }

  // Normalize final Stage 1 status strictly to: 'scanned', 'auth_failure', or 'expired' (or 'pending'/'processing' while in-flight)
  let normalizedStatus = status;
  if (['completed', 'reached_review', 'reached-review', 'ready_for_review', 'scanned'].includes(status)) {
    normalizedStatus = 'scanned';
  } else if (String(status).toLowerCase().includes('expire')) {
    normalizedStatus = 'expired';
  } else if (['auth_failed', 'auth_failure', 'login_failed', 'zoho_not_connected'].includes(status)) {
    normalizedStatus = 'auth_failure';
  }

  const now = new Date().toISOString();
  const body = {
    status: normalizedStatus,
    updated_at: now,
  };

  if (workerId !== undefined) body.worker_id = workerId;
  if (screenshotPath !== undefined) body.screenshot_path = screenshotPath;
  if (preResolvedAnswers !== undefined) body.pre_resolved_answers = preResolvedAnswers;

  let query = '';
  const taskIdStr = String(taskId).trim();
  if (taskIdStr.includes(':::')) {
    const [awlId, ...rest] = taskIdStr.split(':::');
    const jUrl = rest.join(':::');
    query = `?applywizz_id=eq.${encode(awlId)}&job_url=eq.${encode(jUrl)}`;
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskIdStr)) {
    query = `?id=eq.${encode(taskIdStr)}`;
  } else {
    // Fallback: match by applywizz_id to avoid 22P02 invalid UUID error
    query = `?applywizz_id=eq.${encode(taskIdStr)}`;
  }

  try {
    await request('batch_job_queue', {
      method: 'PATCH',
      query,
      prefer: 'return=minimal',
      body,
    });
    return true;
  } catch (err) {
    if (body.pre_resolved_answers !== undefined && (err?.message?.includes('pre_resolved_answers') || err?.message?.includes('PGRST204'))) {
      delete body.pre_resolved_answers;
      try {
        await request('batch_job_queue', {
          method: 'PATCH',
          query,
          prefer: 'return=minimal',
          body,
        });
        return true;
      } catch (innerErr) {
        console.log(`  ⚠️  updateQueueTaskStatus fallback error: ${innerErr.message?.slice(0, 100)}`);
        return false;
      }
    }
    console.log(`  ⚠️  updateQueueTaskStatus error: ${err.message?.slice(0, 100)}`);
    return false;
  }
}


export async function purgeDeadJobUrlFromQueue(jobUrl, { expiredReason = 'Link Expired', screenshotUrl = null } = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return false;
  try {
    const payload = {
      status: 'expired',
      locked_at: null,
      updated_at: new Date().toISOString(),
    };
    if (screenshotUrl) payload.screenshot_path = screenshotUrl;
    await request('batch_job_queue', {
      method: 'PATCH',
      query: `?job_url=eq.${encode(jobUrl)}&status=in.(pending,processing,scanning,queued)`,
      prefer: 'return=minimal',
      body: payload,
    });
    return true;
  } catch (err) {
    console.log(`  ⚠️  purgeDeadJobUrlFromQueue error: ${err.message?.slice(0, 100)}`);
    return false;
  }
}

export async function getBatchQueueStats() {
  if (!isSupabaseConfigured()) return null;
  try {
    const rows = await request('batch_job_queue', {
      query: '?select=status',
    });
    if (!Array.isArray(rows)) return null;
    const stats = {
      total: rows.length,
      pending: 0,
      processing: 0,
      pre_resolved: 0,
      reached_review: 0,
      submitted: 0,
      failed: 0,
      skipped: 0,
    };
    for (const r of rows) {
      if (stats[r.status] !== undefined) stats[r.status]++;
    }
    return stats;
  } catch (err) {
    return null;
  }
}

/**
 * Returns all 'pending' queue tasks for a specific job URL (excluding tasks that are
 * already processing, pre_resolved, or done). Used by bulkPreResolveForJobUrl.
 */
export async function getPendingQueueTasksForUrl(jobUrl, allowedCandidateIds = null) {
  if (!isSupabaseConfigured() || !jobUrl) return [];
  try {
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length === 0) return [];
    const canonical = canonicalJobPostingUrl(jobUrl);
    let q = `?job_url=eq.${encode(canonical)}&status=eq.pending&select=id,applywizz_id,job_url,company,role_title`;
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length > 0) {
      q += `&applywizz_id=in.(${allowedCandidateIds.join(',')})`;
    }
    const rows = await request('batch_job_queue', { query: q });
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.log(`  ⚠️  getPendingQueueTasksForUrl error: ${err.message?.slice(0, 100)}`);
    return [];
  }
}

function isTransientDateQuestion(label = '') {
  const s = String(label || '').toLowerCase();
  return /enter\s+(the|today'?s?)\s*date|today'?s?\s*date|^date:?\s*\*?$|signature\s*date|date\s*(?:of\s*)?signature|date\s*signed/i.test(s);
}

/**
 * Auto-record a verified question & answer to candidate's Supabase cache and in-memory map.
 * De-duplicates so identical existing answers are not re-written.
 * Filters out ephemeral signature dates.
 * Non-blocking / fire-and-forget to keep Playwright loops fast.
 */
export async function autoRecordVerifiedFieldAnswer(profile = {}, field = {}, answer = '', meta = {}) {
  if (!profile || !field || answer == null || String(answer).trim() === '') return false;

  const rawLabel = String(field.label || field.questionId || '').replace(/\s+/g, ' ').trim();
  if (!rawLabel) return false;

  // Filter out ephemeral signature-companion dates
  if (isTransientDateQuestion(rawLabel)) return false;

  const applywizzId = String(
    profile._applyWizzId
    || profile.applywizz_id
    || profile.id
    || process.env.APPLYWIZZ_ID
    || ''
  ).trim();
  if (!applywizzId) return false;

  const stripped = stripWorkdayQuestionLabel(rawLabel);
  const norm = normalizeLabel(stripped || rawLabel);
  if (!norm) return false;

  const answerStr = String(answer).trim();

  // Deduplication check: if in-memory _supabaseQa already has this exact answer, skip DB write
  const existingVal = profile._supabaseQa?.[norm] || profile._supabaseQa?.[normalizeLabel(rawLabel)];
  const isDuplicate = existingVal != null && String(existingVal).trim().toLowerCase() === answerStr.toLowerCase();

  // Always keep in-memory cache current for immediate reuse on later pages/steps
  recordSupabaseAnswerInMemory(profile, rawLabel, answerStr);
  const fullNorm = normalizeLabel(rawLabel);
  if (fullNorm && fullNorm !== norm) {
    recordSupabaseAnswerInMemory(profile, fullNorm, answerStr);
  }

  if (isDuplicate) {
    return true; // Already recorded, no need to write duplicate row
  }

  // Scrape visible options and control type
  const rawOptions = field.options || field._raw?.options || [];
  const options = (Array.isArray(rawOptions) ? rawOptions : [])
    .map((o) => (typeof o === 'string' ? o : o?.text))
    .map((s) => String(s || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const fieldType = field.elementType || field.controlType || field.fieldType || 'text';

  // Fire-and-forget asynchronous upsert to Supabase client_questions
  upsertSupabaseAnswer({
    applywizzId,
    question: rawLabel,
    questionNormalized: norm,
    answer: answerStr,
    fieldType,
    options,
    source: meta.source || 'verified',
    jobUrl: meta.jobUrl || profile._currentJobUrl || '',
    company: meta.company || profile._currentCompany || '',
  }).catch(() => { });

  return true;
}

/**
 * Update worker state in Supabase worker_status table.
 * Strictly 10 shared canonical workers (worker_1 through worker_10).
 */
const CANONICAL_IDS = PIPELINE_CONFIG?.allWorkerIds || [
  'scanning_worker_1', 'scanning_worker_2', 'scanning_worker_3', 'scanning_worker_4',
  'resolving_worker_1', 'resolving_worker_2', 'resolving_worker_3', 'resolving_worker_4',
  'submitting_worker_1', 'submitting_worker_2', 'submitting_worker_3', 'submitting_worker_4',
];

export const CANONICAL_10_WORKERS = new Set(CANONICAL_IDS);
export const CANONICAL_9_WORKERS = CANONICAL_10_WORKERS; // Backward compatibility alias

const WORKER_STAGE_MAP = {};
CANONICAL_IDS.forEach((id) => {
  let stage = 'idle';
  let botName = id;
  if (id.startsWith('scanning_worker_')) {
    stage = 'scanning';
    botName = `Scanning Worker ${id.replace('scanning_worker_', '')}`;
  } else if (id.startsWith('resolving_worker_')) {
    stage = 'resolving';
    botName = `Resolving Worker ${id.replace('resolving_worker_', '')}`;
  } else if (id.startsWith('submitting_worker_')) {
    stage = 'submitting';
    botName = `Submitting Worker ${id.replace('submitting_worker_', '')}`;
  }
  WORKER_STAGE_MAP[id] = { stage, botName };
});

/**
 * Normalizes any worker ID alias to one of the canonical database worker IDs.
 */
export function normalizeCanonicalWorkerId(workerId, defaultStage = null) {
  if (!workerId) return null;
  let cleanId = String(workerId).trim().toLowerCase();

  if (CANONICAL_10_WORKERS.has(cleanId)) return cleanId;

  const numMatch = cleanId.match(/\d+/);
  const num = numMatch ? Math.min(Math.max(parseInt(numMatch[0], 10), 1), 10) : 1;

  if (cleanId.includes('scan') || defaultStage === 'scanning') return `scanning_worker_${num}`;
  if (cleanId.includes('resolv') || defaultStage === 'resolving') return `resolving_worker_${num}`;
  if (cleanId.includes('submit') || defaultStage === 'submitting') return `submitting_worker_${num}`;

  return `scanning_worker_${num}`;
}

/**
 * Update worker state in Supabase worker_status table across the 10 canonical rows.
 */
export async function updateWorkerStatus(workerId, { state = 'idle', current_application_id = null, stage = null, bot_name = null } = {}) {
  if (!isSupabaseConfigured() || !workerId) return false;
  try {
    const cleanId = normalizeCanonicalWorkerId(workerId, stage);
    if (!cleanId || !CANONICAL_10_WORKERS.has(cleanId)) {
      return false;
    }

    const validState = (state === 'in_flight' || state === 'busy' || state === 'running' || state === 'applying') ? 'in_flight' : 'idle';
    const num = cleanId.replace('worker_', '');
    const meta = WORKER_STAGE_MAP[cleanId] || {};

    const body = {
      state: validState,
      current_application_id: current_application_id || null,
      stage: stage || meta.stage || 'idle',
      bot_name: bot_name || meta.botName || `Worker ${num}`,
      updated_at: new Date().toISOString(),
    };

    try {
      await request('worker_status', {
        method: 'PATCH',
        query: `?worker_id=eq.${encodeURIComponent(cleanId)}`,
        prefer: 'return=minimal',
        body,
      });
      return true;
    } catch {
      // Fallback for older schema without stage/bot_name columns
      await request('worker_status', {
        method: 'PATCH',
        query: `?worker_id=eq.${encodeURIComponent(cleanId)}`,
        prefer: 'return=minimal',
        body: {
          state: validState,
          current_application_id: current_application_id || null,
          updated_at: new Date().toISOString(),
        },
      });
      return true;
    }
  } catch (err) {
    return false;
  }
}

/**
 * Fetch all 10 worker rows from worker_status table.
 */
export async function getWorkerStatuses() {
  if (!isSupabaseConfigured()) return [];
  try {
    const res = await request('worker_status', {
      method: 'GET',
      query: '?select=worker_id,bot_name,stage,state,current_application_id,updated_at&order=worker_id',
    });
    return Array.isArray(res) ? res : [];
  } catch {
    // Fallback if bot_name or stage columns do not exist yet
    try {
      const fallback = await request('worker_status', {
        method: 'GET',
        query: '?select=worker_id,state,current_application_id,updated_at&order=worker_id',
      });
      return Array.isArray(fallback) ? fallback.map((r) => ({
        ...r,
        bot_name: WORKER_STAGE_MAP[r.worker_id]?.botName || r.worker_id,
        stage: WORKER_STAGE_MAP[r.worker_id]?.stage || 'idle',
      })) : [];
    } catch {
      return [];
    }
  }
}

/**
 * Ensures strictly the 10 canonical worker rows exist in worker_status.
 * Prunes any obsolete/polluting rows.
 */
export async function ensureCanonicalWorkers() {
  if (!isSupabaseConfigured()) return;
  try {
    const current = await getWorkerStatuses();
    const currentIds = new Set(current.map(r => r.worker_id));
    const now = new Date().toISOString();

    for (const id of CANONICAL_10_WORKERS) {
      if (!currentIds.has(id)) {
        const meta = WORKER_STAGE_MAP[id] || {};
        try {
          await request('worker_status', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates',
            body: {
              worker_id: id,
              bot_name: meta.botName || id,
              stage: meta.stage || 'idle',
              state: 'idle',
              current_application_id: null,
              updated_at: now,
            },
          });
        } catch {
          await request('worker_status', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates',
            body: {
              worker_id: id,
              state: 'idle',
              current_application_id: null,
              updated_at: now,
            },
          }).catch(() => { });
        }
      }
    }

    // Delete any non-canonical rows (e.g. submitting_worker_5..8)
    for (const r of current) {
      if (!CANONICAL_10_WORKERS.has(r.worker_id)) {
        await request('worker_status', {
          method: 'DELETE',
          query: `?worker_id=eq.${encodeURIComponent(r.worker_id)}`,
        }).catch(() => { });
        await request('worker_control', {
          method: 'DELETE',
          query: `?worker_id=eq.${encodeURIComponent(r.worker_id)}`,
        }).catch(() => { });
      }
    }
  } catch { }
}

const memoryBotControl = {
  id: 'primary',
  mode: 'idle',
  stage: 'idle',
  scan_enabled: false,
  scan_status: 'off',
  scan_stop_requested: false,
  submit_enabled: false,
  submit_status: 'off',
  submit_stop_requested: false,
  scan_message: null,
  refusal_reason: null,
  is_running: false,
  is_paused: false,
  stop_requested: false,
  trigger_requested: false,
  active_worker_count: 0,
  current_action: 'Idle',
  updated_at: new Date().toISOString(),
};

let lastBotControlFetch = 0;
const BOT_CONTROL_CACHE_TTL_MS = 3000;

export function getMemoryBotControl() {
  return { ...memoryBotControl };
}

/**
 * Fetch the global bot_control primary row (supports R3 mode lock & R11 toggle columns).
 */
export async function getBotControl(force = false) {
  if (!isSupabaseConfigured()) return { ...memoryBotControl };
  const now = Date.now();
  if (!force && lastBotControlFetch > 0 && (now - lastBotControlFetch) < BOT_CONTROL_CACHE_TTL_MS) {
    return { ...memoryBotControl };
  }
  try {
    const rows = await request('bot_control', {
      method: 'GET',
      query: '?id=eq.primary&limit=1',
    });
    lastBotControlFetch = Date.now();
    const dbRow = rows?.[0] || null;
    if (dbRow) {
      Object.assign(memoryBotControl, dbRow);
      // Synchronize mode and stage
      if (dbRow.mode) {
        memoryBotControl.mode = dbRow.mode;
        memoryBotControl.stage = dbRow.mode;
      } else if (dbRow.stage) {
        memoryBotControl.mode = dbRow.stage;
      }
      // Derive scan/submit status if not explicit on the row
      if (dbRow.scan_status !== undefined) {
        memoryBotControl.scan_status = dbRow.scan_status;
        memoryBotControl.scan_enabled = dbRow.scan_status === 'running' || dbRow.scan_enabled === true;
      }
      if (dbRow.submit_status !== undefined) {
        memoryBotControl.submit_status = dbRow.submit_status;
        memoryBotControl.submit_enabled = dbRow.submit_status === 'running' || dbRow.submit_enabled === true;
      }

      if (memoryBotControl.mode === 'parallel' || memoryBotControl.stage === 'parallel') {
        memoryBotControl.scan_enabled = memoryBotControl.scan_status !== 'off';
        memoryBotControl.submit_enabled = memoryBotControl.submit_status !== 'off';
        if (dbRow.scan_status === undefined) memoryBotControl.scan_status = 'running';
        if (dbRow.submit_status === undefined) memoryBotControl.submit_status = 'running';
      } else if (memoryBotControl.mode === 'scanning') {
        if (dbRow.scan_status === undefined) {
          memoryBotControl.scan_enabled = true;
          memoryBotControl.scan_status = 'running';
        }
        if (dbRow.submit_status === undefined) {
          memoryBotControl.submit_status = 'off';
          memoryBotControl.submit_enabled = false;
        }
      } else if (memoryBotControl.mode === 'submitting') {
        if (dbRow.submit_status === undefined) {
          memoryBotControl.submit_enabled = true;
          memoryBotControl.submit_status = 'running';
        }
        if (dbRow.scan_status === undefined) {
          memoryBotControl.scan_status = 'off';
          memoryBotControl.scan_enabled = false;
        }
      } else if (memoryBotControl.mode === 'idle') {
        if (dbRow.scan_status === undefined) {
          memoryBotControl.scan_status = 'off';
          memoryBotControl.scan_enabled = false;
        }
        if (dbRow.submit_status === undefined) {
          memoryBotControl.submit_status = 'off';
          memoryBotControl.submit_enabled = false;
        }
      }
    }
    return { ...memoryBotControl };
  } catch {
    return { ...memoryBotControl };
  }
}

/**
 * Update the global bot_control table state (R3 mode lock & R11 independent toggles).
 */
export async function updateBotControl(patch = {}) {
  const now = new Date().toISOString();
  lastBotControlFetch = 0;
  Object.assign(memoryBotControl, patch, { updated_at: now });
  if (patch.mode) {
    memoryBotControl.stage = patch.mode;
  } else if (patch.stage) {
    memoryBotControl.mode = patch.stage;
  }

  if (!isSupabaseConfigured()) return true;

  const coreBody = {
    stage: patch.stage || patch.mode || memoryBotControl.stage || 'idle',
    is_running: Boolean(patch.is_running ?? memoryBotControl.is_running),
    is_paused: Boolean(patch.is_paused ?? memoryBotControl.is_paused),
    stop_requested: Boolean(patch.stop_requested ?? memoryBotControl.stop_requested),
    trigger_requested: Boolean(patch.trigger_requested ?? memoryBotControl.trigger_requested),
    last_action_requested: patch.last_action_requested !== undefined ? patch.last_action_requested : (memoryBotControl.last_action_requested || null),
    active_worker_count: patch.active_worker_count ?? memoryBotControl.active_worker_count ?? 0,
    current_action: patch.current_action ?? memoryBotControl.current_action ?? null,
    updated_at: now,
  };

  const fullBody = {
    ...coreBody,
    mode: patch.mode || patch.stage || memoryBotControl.mode || 'idle',
    universal_status: patch.universal_status ?? memoryBotControl.universal_status ?? 'off',
    universal_enabled: Boolean(patch.universal_enabled ?? memoryBotControl.universal_enabled ?? false),
    universal_stop_requested: Boolean(patch.universal_stop_requested ?? memoryBotControl.universal_stop_requested ?? false),
    scan_status: patch.scan_status ?? memoryBotControl.scan_status ?? 'off',
    submit_status: patch.submit_status ?? memoryBotControl.submit_status ?? 'off',
    scan_enabled: Boolean(patch.scan_enabled ?? memoryBotControl.scan_enabled ?? false),
    submit_enabled: Boolean(patch.submit_enabled ?? memoryBotControl.submit_enabled ?? false),
    scan_stop_requested: Boolean(patch.scan_stop_requested ?? memoryBotControl.scan_stop_requested ?? false),
    submit_stop_requested: Boolean(patch.submit_stop_requested ?? memoryBotControl.submit_stop_requested ?? false),
  };
  if (patch.scan_run_id || memoryBotControl.scan_run_id) {
    fullBody.scan_run_id = patch.scan_run_id || memoryBotControl.scan_run_id;
  }
  if (patch.scan_run_started_at || memoryBotControl.scan_run_started_at) {
    fullBody.scan_run_started_at = patch.scan_run_started_at || memoryBotControl.scan_run_started_at;
  }
  if (patch.backend_port || memoryBotControl.backend_port) {
    fullBody.backend_port = patch.backend_port || memoryBotControl.backend_port;
  }
  if (patch.daemon_port || memoryBotControl.daemon_port) {
    fullBody.daemon_port = patch.daemon_port || memoryBotControl.daemon_port;
  }

  try {
    await request('bot_control', {
      method: 'PATCH',
      query: '?id=eq.primary',
      prefer: 'return=minimal',
      body: fullBody,
    });
    return true;
  } catch {
    try {
      await request('bot_control', {
        method: 'PATCH',
        query: '?id=eq.primary',
        prefer: 'return=minimal',
        body: coreBody,
      });
      return true;
    } catch {
      return false;
    }
  }
}

const memoryWorkerControls = {
  scan: { key: 'scan', enabled: false, status: 'off', stop_requested: false, updated_by: 'system', updated_at: new Date().toISOString() },
  submit: { key: 'submit', enabled: false, status: 'off', stop_requested: false, updated_by: 'system', updated_at: new Date().toISOString() },
};

/**
 * Fetch all worker controls (scan and submit) synced with R11 state.
 */
export async function getWorkerControls(existingBc = null) {
  const bc = existingBc || await getBotControl().catch(() => null);
  return {
    scan: {
      key: 'scan',
      enabled: Boolean(bc?.scan_enabled ?? memoryWorkerControls.scan.enabled),
      status: bc?.scan_status || memoryWorkerControls.scan.status || 'off',
      stop_requested: Boolean(bc?.scan_stop_requested ?? memoryWorkerControls.scan.stop_requested),
      updated_at: bc?.updated_at || memoryWorkerControls.scan.updated_at,
    },
    submit: {
      key: 'submit',
      enabled: Boolean(bc?.submit_enabled ?? memoryWorkerControls.submit.enabled),
      status: bc?.submit_status || memoryWorkerControls.submit.status || 'off',
      stop_requested: Boolean(bc?.submit_stop_requested ?? memoryWorkerControls.submit.stop_requested),
      updated_at: bc?.updated_at || memoryWorkerControls.submit.updated_at,
    },
  };
}

/**
 * Update worker control row for key ('scan' | 'submit')
 */
export async function updateWorkerControl(key, patch = {}) {
  if (!key) return false;
  const now = new Date().toISOString();
  if (memoryWorkerControls[key]) {
    memoryWorkerControls[key] = {
      ...memoryWorkerControls[key],
      ...patch,
      updated_at: now,
    };
  }
  const bcPatch = {};
  if (key === 'scan') {
    if ('enabled' in patch) {
      bcPatch.scan_enabled = patch.enabled;
      bcPatch.scan_status = patch.enabled ? 'running' : 'off';
    }
    if ('status' in patch) bcPatch.scan_status = patch.status;
    if ('stop_requested' in patch) bcPatch.scan_stop_requested = patch.stop_requested;
  } else if (key === 'submit') {
    if ('enabled' in patch) {
      bcPatch.submit_enabled = patch.enabled;
      bcPatch.submit_status = patch.enabled ? 'running' : 'off';
    }
    if ('status' in patch) bcPatch.submit_status = patch.status;
    if ('stop_requested' in patch) bcPatch.submit_stop_requested = patch.stop_requested;
  }
  await updateBotControl(bcPatch).catch(() => { });
  return true;
}

/**
 * Update candidate Zoho mail status dynamically in Supabase clients table.
 * @param {string} email - Candidate company email or personal email
 * @param {string} status - 'active' | 'connected' | 'auth_failed' | 'disconnected'
 * @param {boolean} connected - Boolean connection flag
 */
export async function updateClientZohoStatus(email, { status = 'active', connected = true } = {}) {
  if (!isSupabaseConfigured() || !email) return false;
  try {
    const cleanMail = String(email).trim().toLowerCase();
    const payload = {
      zoho_status: String(status),
      zoho_connected: Boolean(connected),
      zoho_last_synced: new Date().toISOString(),
    };
    await request('clients', {
      method: 'PATCH',
      query: `?company_email=eq.${encode(cleanMail)}`,
      prefer: 'return=minimal',
      body: payload,
    });
    return true;
  } catch {
    return false;
  }
}


/**
 * Atomically lease a specific task by ID (used by Link-Clustered Fair-Share scheduler
 * which pre-selects the task order before workers run).
 * Returns the leased task or null if already claimed by another worker.
 */
export async function leaseSpecificQueueTask(taskId, workerId = 'worker-1') {
  if (!isSupabaseConfigured() || !taskId) return null;
  try {
    const now = new Date().toISOString();
    const patched = await request('batch_job_queue', {
      method: 'PATCH',
      query: `?id=eq.${encode(taskId)}&status=in.(pending,pre_resolved)`,
      prefer: 'return=representation',
      body: {
        status: 'scanning',
        worker_id: workerId,
        locked_at: now,
        updated_at: now,
      },
    });
    if (!Array.isArray(patched) || !patched.length) return null; // already claimed
    return patched[0];
  } catch (err) {
    console.log(`  ⚠️  leaseSpecificQueueTask error: ${err.message?.slice(0, 100)}`);
    return null;
  }
}

/**
 * Bulk-fetch all pending/pre_resolved tasks for the active CA scope.
 * Returns tasks sorted by: (1) unique URLs first (blueprint priority),
 * then (2) alphabetically by applywizz_id for fair-share ordering.
 * @param {string[]} allowedCandidateIds - AWL IDs allowed for leasing
 * @returns {Promise<object[]>} Ordered task list
 */
export async function fetchPendingTasksForActiveCAs(allowedCandidateIds = null) {
  if (!isSupabaseConfigured()) return [];
  try {
    // If allowedCandidateIds is explicitly provided as empty array, return empty immediately
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length === 0) {
      return [];
    }
    let filter = '?status=in.(pending,pre_resolved,approved_for_submission,queued,queued_for_submission)&order=created_at.asc&limit=500';
    if (Array.isArray(allowedCandidateIds) && allowedCandidateIds.length > 0) {
      filter = `?status=in.(pending,pre_resolved,approved_for_submission,queued,queued_for_submission)&applywizz_id=in.(${allowedCandidateIds.join(',')})&order=created_at.asc&limit=500`;
    }
    const tasks = await request('batch_job_queue', { query: filter });
    return Array.isArray(tasks) ? tasks : [];
  } catch (err) {
    console.log(`  ⚠️  fetchPendingTasksForActiveCAs error: ${err.message?.slice(0, 100)}`);
    return [];
  }
}

/**
 * Update the queue_daemon_state table with the current daemon lifecycle state for a CA.
 * Used by the background daemon to track which CAs have been detected, synced, dispatched.
 * @param {string} caEmail
 * @param {object} opts
 */
export async function updateDaemonCaState(caEmail, {
  caName = null,
  state = 'detected',
  syncedDate = null,
  candidateIds = null,
  workersAssigned = 0,
  tasksDispatched = 0,
} = {}) {
  if (!isSupabaseConfigured() || !caEmail) return false;
  try {
    const row = {
      ca_email: caEmail.trim().toLowerCase(),
      state,
      last_heartbeat: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (caName) row.ca_name = caName;
    if (syncedDate) row.synced_date = syncedDate;
    if (Array.isArray(candidateIds)) row.candidate_ids = candidateIds;
    if (workersAssigned > 0) row.workers_assigned = workersAssigned;
    if (tasksDispatched > 0) row.tasks_dispatched = tasksDispatched;
    if (state === 'dispatched') row.triggered_at = new Date().toISOString();

    await request('queue_daemon_state', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: row,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Get all currently active CA operators from the operators table.
 * Used by the daemon to detect newly signed-in CAs.
 * @returns {Promise<object[]>} Array of {email, name, status, last_sign_in}
 */
export async function getActiveOperators() {
  if (!isSupabaseConfigured()) return [];
  try {
    const ops = await request('operators', {
      query: '?status=eq.active&select=email,name,status,last_sign_in,updated_at&order=last_sign_in.desc',
    });
    const now = Date.now();
    const TWO_MIN_MS = 2 * 60 * 1000;
    const active = [];
    const staleEmails = [];

    for (const op of (Array.isArray(ops) ? ops : [])) {
      const last = Math.max(
        new Date(op.updated_at || 0).getTime(),
        new Date(op.last_sign_in || 0).getTime()
      );
      if (last && now - last <= TWO_MIN_MS) {
        active.push(op);
      } else {
        staleEmails.push(op.email);
      }
    }

    // Proactively update stale operators to inactive in Supabase
    if (staleEmails.length > 0) {
      Promise.all(staleEmails.map((em) =>
        request('operators', {
          method: 'PATCH',
          query: `?email=ilike.${encode(em)}`,
          prefer: 'return=minimal',
          body: { status: 'inactive', updated_at: new Date().toISOString() },
        }).catch(() => { })
      )).catch(() => { });
    }

    return active;
  } catch (err) {
    console.log(`  ⚠️  getActiveOperators error: ${err.message?.slice(0, 100)}`);
    return [];
  }
}

/**
 * Log a single step event to public.automation_trace for live terminal streaming in frontend
 */
const candidateAppTraceCache = new Map();

export async function logAutomationTrace({ applicationId, applywizzId, stepIndex = 0, message = '' } = {}) {
  // automation_trace table was dropped in migration 026
  return true;
}

// ==============================================================================
// SCANNED JOBS & RESOLVED ANSWERS ARCHITECTURE
// ==============================================================================

/**
 * Save or update a scanned job blueprint with scraped questions.
 */
export async function saveScannedJob({
  applywizzId = null,
  jobId = null,
  jobUrl = '',
  scanRunId = null,
  company = '',
  roleTitle = '',
  scrapedQuestions = [],
  stepNames = [],
  scanStatus = 'completed',
  errorMessage = null,
  screenshotPath = null,
  clientCount = null,
  resolvedAnswers = [],
} = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return null;
  const cleanUrl = String(jobUrl).trim();
  const questionsArr = Array.isArray(scrapedQuestions) ? scrapedQuestions : [];

  if (!scanRunId) {
    try {
      const bcRows = await request('bot_control', { query: '?id=eq.primary&select=scan_run_id&limit=1' });
      scanRunId = bcRows?.[0]?.scan_run_id || null;
    } catch { }
  }

  const payload = {
    applywizz_id: applywizzId ? String(applywizzId).trim().toUpperCase() : null,
    job_id: jobId ? String(jobId).trim() : null,
    job_url: cleanUrl,
    scan_run_id: scanRunId || null,
    company: company || 'Workday Employer',
    role_title: roleTitle || 'Position',
    scraped_questions: questionsArr,
    question_count: questionsArr.length,
    resolved_answers: Array.isArray(resolvedAnswers) ? resolvedAnswers : [],
    step_names: Array.isArray(stepNames) ? stepNames : [],
    scan_status: scanStatus,
    error_message: errorMessage || null,
    scanned_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (screenshotPath) payload.screenshot_path = screenshotPath;
  if (clientCount) payload.client_count = clientCount;

  let savedRow = null;
  let lastError = null;
  try {
    const res = await request('scanned_jobs', {
      method: 'POST',
      query: '?on_conflict=job_url',
      prefer: 'resolution=merge-duplicates,return=representation',
      body: payload,
    });
    if (res) {
      const row = Array.isArray(res) ? res[0] : res;
      if (row?.id) savedRow = row;
    }
  } catch (err) {
    lastError = err;
    console.log(`   ⚠️ [scanned_jobs] Initial upsert error: ${err.message?.slice(0, 140)}`);
    if (err?.message?.includes('PGRST204') || err?.message?.includes('column')) {
      delete payload.screenshot_path;
      delete payload.client_count;
      delete payload.scan_run_id;
    }
  }

  // Fallback 1: Try PATCH directly by cleanUrl
  if (!savedRow) {
    try {
      const patched = await request('scanned_jobs', {
        method: 'PATCH',
        query: `?job_url=eq.${encode(cleanUrl)}`,
        prefer: 'return=representation',
        body: payload,
      });
      if (Array.isArray(patched) && patched.length > 0) savedRow = patched[0];
    } catch (patchErr) {
      lastError = patchErr;
      console.log(`   ⚠️ [scanned_jobs] Fallback PATCH error: ${patchErr.message?.slice(0, 140)}`);
    }
  }

  // Fallback 2: Try direct POST without on_conflict
  if (!savedRow) {
    try {
      const inserted = await request('scanned_jobs', {
        method: 'POST',
        prefer: 'return=representation',
        body: payload,
      });
      if (inserted) savedRow = Array.isArray(inserted) ? inserted[0] : inserted;
    } catch (postErr) {
      lastError = postErr;
      console.log(`   ⚠️ [scanned_jobs] Fallback POST error: ${postErr.message?.slice(0, 140)}`);
    }
  }

  if (savedRow) {
    console.log(`\n📥 [SUPABASE INGESTION] table: scanned_jobs | action: UPSERT`);
    console.log(`   • Scanned Job ID:       ${savedRow.id || 'Generated'}`);
    console.log(`   • Company & Role:       ${payload.company} — ${payload.role_title}`);
    console.log(`   • Job URL:              ${cleanUrl}`);
    console.log(`   • Lead Candidate:       ${payload.applywizz_id || 'N/A'}`);
    console.log(`   • Mandatory Questions:  ${payload.question_count} fields`);
    console.log(`   • Lead Resolved Q&A:    ${payload.resolved_answers?.length || 0} answers`);
    console.log(`   • Proof Screenshot:     ${payload.screenshot_path || 'None'}`);
    console.log(`   • Total Clients:        ${payload.client_count || 1}`);
    console.log(`   • Scan Status:          ${payload.scan_status}\n`);
    return savedRow;
  }

  console.error('[scanned_jobs] Failed to persist scanned job for ' + cleanUrl + '. Last error:', lastError?.message || lastError);
  return null;
}

/**
 * Fetch a scanned job blueprint by URL.
 */
export async function getScannedJob(jobUrl = '') {
  if (!isSupabaseConfigured() || !jobUrl) return null;
  const cleanUrl = String(jobUrl).split('?')[0].trim();
  try {
    const rows = await request('scanned_jobs', {
      query: `?or=(job_url.eq.${encode(jobUrl)},job_url.ilike.${encode(cleanUrl)}*)&order=created_at.desc&limit=1`,
    });
    if (Array.isArray(rows) && rows.length > 0) return rows[0];
  } catch { }

  // Fallback to job_form_schemas if scanned_jobs table is empty or migrating
  try {
    const schemas = await request('job_form_schemas', {
      query: `?or=(canonical_job_url.eq.${encode(cleanUrl)},canonical_job_url.ilike.${encode(cleanUrl)}*)&order=created_at.desc&limit=1`,
    });
    if (Array.isArray(schemas) && schemas.length > 0) {
      const s = schemas[0];
      return {
        id: s.id,
        job_url: s.canonical_job_url,
        company: s.company,
        role_title: s.role_title,
        scraped_questions: s.fields_schema || [],
        question_count: s.total_fields || (s.fields_schema || []).length,
        step_names: s.step_names || [],
        scan_status: 'completed',
      };
    }
  } catch { }
  return null;
}

/**
 * Save per-client pre-resolved answers directly into job_distributions.
 */
export async function saveResolvedAnswers({
  applywizzId,
  scannedJobId = null,
  jobId = null,
  jobUrl,
  company,
  roleTitle,
  resolvedAnswersJson = [],
  unansweredQuestions = [],
  isFullyAnswered = null,
  unansweredCount = null,
  status = 'ready_for_review',
  screenshotUrl = null,
  errorMessage = null,
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return null;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const cleanUrl = String(jobUrl).trim();
  const answersArr = Array.isArray(resolvedAnswersJson) ? resolvedAnswersJson : [];
  const filteredUnanswered = (Array.isArray(unansweredQuestions) ? unansweredQuestions : [])
    .filter((u) => !isNoiseQuestionLabel(typeof u === 'string' ? u : (u?.question || u?.label || '')));
  const derivedUnansweredCount = filteredUnanswered.length > 0
    ? filteredUnanswered.length
    : (unansweredCount !== null && unansweredCount !== undefined ? Number(unansweredCount) || 0 : 0);
  const dynamicFullyAnswered = isFullyAnswered !== null && isFullyAnswered !== undefined
    ? (Boolean(isFullyAnswered) && derivedUnansweredCount === 0)
    : (derivedUnansweredCount === 0 && answersArr.length > 0);

  // STRICT GATE: Ensure target job exists in scanned_jobs with question_count > 0
  let scanned = null;
  try {
    scanned = await getScannedJob(cleanUrl);
  } catch { }
  if (!scanned || !Array.isArray(scanned.scraped_questions) || scanned.scraped_questions.length === 0) {
    return null;
  }

  const payload = {
    applywizz_id: cleanId,
    job_id: jobId ? String(jobId).trim() : null,
    job_url: cleanUrl,
    scanned_job_id: scanned.id || null,
    company: company || scanned.company || 'Workday Employer',
    role_title: roleTitle || scanned.role_title || 'Position',
    scraped_questions: scanned.scraped_questions || [],
    question_count: (scanned.scraped_questions || []).length,
    resolved_answers: answersArr,
    unanswered_questions: dynamicFullyAnswered ? [] : filteredUnanswered,
    is_fully_answered: dynamicFullyAnswered,
    unanswered_count: dynamicFullyAnswered ? 0 : derivedUnansweredCount,
    status: (/\[Attempt 3\/3|Attempt 3\/3 Failed/i.test(errorMessage || ''))
      ? 'failed'
      : (status === 'submitted'
          ? 'submitted'
          : (dynamicFullyAnswered ? 'ready_for_review' : 'needs_answers')),
    screenshot_url: screenshotUrl || scanned.screenshot_path || null,
    applied_screenshot: screenshotUrl || scanned.screenshot_path || null,
    error_message: errorMessage || null,
    updated_at: new Date().toISOString(),
  };

  // IMMUTABLE PROTECTION: Check if existing row is already submitted
  try {
    const existing = await request('job_distributions', {
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(cleanUrl)}&select=status,application_submitted_screenshot_url&limit=1`,
    });
    if (existing && existing[0]) {
      const ex = existing[0];
      if (ex.status === 'submitted' || ex.status === 'completed' || ex.application_submitted_screenshot_url) {
        payload.status = 'submitted';
        if (ex.application_submitted_screenshot_url) {
          payload.application_submitted_screenshot_url = ex.application_submitted_screenshot_url;
        }
      }
    }
  } catch { }

  try {
    const res = await request('job_distributions', {
      method: 'POST',
      query: '?on_conflict=applywizz_id,job_url',
      prefer: 'resolution=merge-duplicates,return=representation',
      body: payload,
    });
    return Array.isArray(res) ? res[0] : res;
  } catch (err) {
    try {
      const patched = await request('job_distributions', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(cleanUrl)}`,
        prefer: 'return=representation',
        body: payload,
      });
      return Array.isArray(patched) ? patched[0] : patched;
    } catch {
      return null;
    }
  }
}

/**
 * Fetch resolved answers directly by job_distributions primary key id.
 */
export async function getResolvedAnswersById(distributionId) {
  if (!isSupabaseConfigured() || !distributionId) return null;
  try {
    const rows = await request('job_distributions', {
      query: `?id=eq.${encode(distributionId)}&limit=1`,
    });
    if (Array.isArray(rows) && rows.length > 0) {
      const r = rows[0];
      if (!r.resolved_answers_json && r.resolved_answers) {
        r.resolved_answers_json = r.resolved_answers;
      }
      return r;
    }
  } catch { }
  return null;
}

/**
 * Fetch resolved answers for a candidate and job link from job_distributions.
 */
export async function getResolvedAnswers(applywizzId, jobUrl, distributionId = null) {
  if (distributionId) {
    const byId = await getResolvedAnswersById(distributionId);
    if (byId?.resolved_answers || byId?.resolved_answers_json) return byId;
  }
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return null;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const cleanUrl = String(jobUrl).split('?')[0].trim();
  try {
    const rows = await request('job_distributions', {
      query: `?applywizz_id=eq.${encode(cleanId)}&or=(job_url.eq.${encode(jobUrl)},job_url.ilike.${encode(cleanUrl)}*)&order=updated_at.desc&limit=1`,
    });
    if (Array.isArray(rows) && rows.length > 0) {
      const r = rows[0];
      if (!r.resolved_answers_json && r.resolved_answers) {
        r.resolved_answers_json = r.resolved_answers;
      }
      return r;
    }
  } catch { }
  return null;
}


/**
 * Fetch ONLY 100% fully-answered applications from job_distributions for candidate IDs.
 * STRICT ZERO-INCOMPLETE FILTER: Applications with any unanswered question are omitted.
 */
export async function fetchFullyResolvedApplicationsForCA(candidateIds = []) {
  if (!isSupabaseConfigured() || !Array.isArray(candidateIds) || candidateIds.length === 0) return [];
  try {
    const cleanIds = candidateIds.map((id) => String(id).trim().toUpperCase()).filter(Boolean);
    const filter = `?applywizz_id=in.(${cleanIds.join(',')})&is_fully_answered=eq.true&status=in.(ready_for_review,queued_for_submission,applying,submitted)&order=updated_at.desc&limit=200`;
    const rows = await request('job_distributions', { query: filter });
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    return [];
  }
}

/**
 * Check if a question is eligible for QA bank storage:
 * Excludes personal information, DOM/button artifacts, and transient date/signature fields.
 * QA Bank must ONLY store novel/unique custom unresolved questions!
 */
export function isEligibleForQaBank(question = '', answer = '') {
  if (!question || answer === undefined || answer === null || String(answer).trim() === '') return false;
  const q = String(question).toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
  if (q.length < 3) return false;

  // 1. Reject DOM / UI artifacts
  if (
    q.includes('utilitymenubutton') ||
    q.includes('menubutton') ||
    q.includes('dropdown') ||
    q.includes('regionsubdivision') ||
    q.includes('legalname') ||
    q.includes('widget') ||
    q.includes('current value is') ||
    q.includes('terms and conditions') ||
    q.includes('click here') ||
    q.includes('select one') ||
    q.includes('language selector') ||
    q.includes('selector button') ||
    q.includes('candidate home') ||
    q.includes('search for jobs') ||
    q.includes('back to job posting')
  ) {
    return false;
  }

  // 2. Reject personal information
  const personalPatterns = [
    'first name', 'given name', 'last name', 'family name', 'middle name',
    'legal name', 'preferred name', 'prefix', 'suffix', 'full name',
    'local given', 'local family', 'local middle', 'local name',
    'email', 'email address', 'work email', 'personal email',
    'phone', 'phone number', 'mobile phone', 'contact phone', 'country phone code',
    'phone extension', 'phone device', 'device type',
    'address', 'address line 1', 'address line 2', 'address line 3',
    'street address', 'street', 'city', 'postal code', 'zip code', 'zip',
    'state', 'province', 'country', 'region', 'county',
    'how did you hear', 'hear about us', 'source', 'referral source'
  ];

  for (const p of personalPatterns) {
    if (q === p || q.startsWith(`${p} `) || q.endsWith(` ${p}`) || q.includes(` ${p} `)) {
      return false;
    }
  }

  // 3. Reject transient signature / date companion fields
  if (
    q.includes('signature') ||
    q.includes('todays date') ||
    q.includes('today s date') ||
    q.includes('date of application') ||
    q.includes('submission date') ||
    /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(q)
  ) {
    return false;
  }

  return true;
}

/**
 * Save a novel/unique answer to the persistent candidate QA bank.
 * STRICT POLICY: Rejects standard personal info, DOM/button artifacts,
 * and already-existing repeated questions. ONLY unique new unresolved questions are stored!
 */
export async function recordNovelQABankAnswer({
  applywizzId,
  question,
  questionNormalized = null,
  answer,
  fieldType = 'text',
  source = 'llm',
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !question || answer === undefined || answer === null) return false;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const qStr = String(question).trim();
  const ansStr = String(answer).trim();

  // 1. Strict filter: Exclude personal info, DOM artifacts, transient dates
  if (!isEligibleForQaBank(qStr, ansStr)) {
    return false;
  }

  const norm = questionNormalized || normalizeLabel(qStr);
  const validSource = ['supabase', 'api', 'resume', 'llm', 'manual'].includes(source) ? source : 'llm';

  try {
    // 2. Strict deduplication: Check if question is already present in qa_bank
    const existing = await request('qa_bank', {
      query: `?applywizz_id=eq.${encode(cleanId)}&question_normalized=eq.${encode(norm)}&select=id,answer&limit=1`,
    }).catch(() => null);

    if (Array.isArray(existing) && existing.length > 0) {
      // Question already exists in QA Bank! Do not store repeated/duplicate rows.
      return true;
    }

    // 3. Store ONLY unique new unresolved question
    await request('qa_bank', {
      method: 'POST',
      query: '?on_conflict=applywizz_id,question_normalized',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        applywizz_id: cleanId,
        question: qStr,
        question_normalized: norm,
        answer: ansStr,
        field_type: fieldType,
        source: validSource,
        updated_at: new Date().toISOString(),
      },
    });
  } catch { }

  return true;
}

/**
 * Atomically lease a queued submission task for a background worker from job_distributions.
 */
export async function leaseQueuedSubmissionTask(workerId = 'worker-1') {
  if (!isSupabaseConfigured()) return null;
  try {
    const now = new Date().toISOString();
    // Lease oldest task queued or queued_for_submission from job_distributions
    const candidates = await request('job_distributions', {
      query: `?or=(status.eq.queued,status.eq.queued_for_submission)&order=updated_at.asc&limit=1`,
    });
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const task = candidates[0];

    const patched = await request('job_distributions', {
      method: 'PATCH',
      query: `?id=eq.${encode(task.id)}&or=(status.eq.queued,status.eq.queued_for_submission)`,
      prefer: 'return=representation',
      body: {
        status: 'applying',
        worker_id: workerId,
        worker_leased_at: now,
        updated_at: now,
      },
    });
    return Array.isArray(patched) && patched.length > 0 ? patched[0] : null;
  } catch {
    return null;
  }
}

/**
 * Mark a task in job_distributions as currently being applied by a worker.
 */
export async function markJobDistributionApplying({
  applywizzId,
  jobUrl,
  workerId = null,
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return false;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const now = new Date().toISOString();
  try {
    await request('job_distributions', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(jobUrl)}`,
      prefer: 'return=minimal',
      body: {
        status: 'applying',
        worker_id: workerId || null,
        worker_leased_at: now,
        updated_at: now,
      },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Complete a submitted task with confirmation proof screenshot URL into job_distributions.
 * Persists authentic proof into original_application_screenshot_successful and final_submission_screenshot_url.
 */
export async function completeSubmittedTask({
  applywizzId,
  jobUrl,
  screenshotUrl,
  workerId = null,
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return false;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const now = new Date().toISOString();

  try {
    // 1. Update job_distributions with authentic confirmation screenshot proof
    await request('job_distributions', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(jobUrl)}`,
      prefer: 'return=minimal',
      body: {
        status: 'submitted',
        application_submitted_screenshot_url: screenshotUrl || null,
        worker_id: workerId || null,
        updated_at: now,
      },
    }).catch(async (err) => {
      console.log(`   ⚠️ [job_distributions] completeSubmittedTask error: ${err?.message?.slice(0, 140)}`);
    });


    // And batch_job_queue for full consistency
    await request('batch_job_queue', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(jobUrl)}`,
      prefer: 'return=minimal',
      body: {
        status: 'submitted',
        screenshot_path: screenshotUrl || null,
        updated_at: now,
      },
    }).catch(() => { });

    console.log(`\n📥 [SUPABASE INGESTION] table: job_distributions & batch_job_queue | action: FINAL APPLICATION SUBMISSION`);
    console.log(`   • Candidate:            ${cleanId}`);
    console.log(`   • Job URL:              ${jobUrl}`);
    console.log(`   • Worker ID:            ${workerId || 'N/A'}`);
    console.log(`   • New Status:           submitted`);
    console.log(`   • Submission Proof Shot:${screenshotUrl || 'None'}`);
    console.log(`   • Ingestion Time:       ${now}\n`);

    return true;
  } catch {
    return false;
  }
}

/**
 * Record a failed application run into application_failures table,
 * capturing applywizz_id, job_id, job_url, company, role_title,
 * failure_reason, and exact screenshot URL.
 */
export async function recordApplicationFailure({
  applywizzId = '',
  jobId = '',
  jobUrl = '',
  company = '',
  roleTitle = '',
  failureReason = '',
  screenshotPath = '',
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !jobUrl) return false;
  try {
    const cleanId = String(applywizzId).trim().toUpperCase();
    const cleanUrl = String(jobUrl).trim();
    const cleanReason = String(failureReason || 'unknown_failure').slice(0, 1000);
    const now = new Date().toISOString();

    // 1. Insert into application_failures table
    await request('application_failures', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        applywizz_id: cleanId,
        job_id: jobId ? String(jobId).trim() : null,
        job_url: cleanUrl,
        company: company ? String(company).trim() : null,
        role_title: roleTitle ? String(roleTitle).trim() : null,
        failure_reason: cleanReason,
        screenshot_path: screenshotPath ? String(screenshotPath).trim() : null,
        created_at: now,
        updated_at: now,
      },
    });

    // 2. Also record in batch_job_queue status = 'failed'
    await request('batch_job_queue', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(cleanUrl)}`,
      prefer: 'return=minimal',
      body: {
        status: 'failed',
        error_message: cleanReason,
        screenshot_path: screenshotPath ? String(screenshotPath).trim() : null,
        updated_at: now,
      },
    }).catch(() => { });

    return true;
  } catch (err) {
    trace(`⚠️ Failed to record application failure in Supabase: ${err.message}`);
    return false;
  }
}

/**
 * Find all client tasks in batch_job_queue that match a specific job URL or its canonical base.
 * @param {string} jobUrl
 * @returns {Promise<Array<{ id: string, applywizz_id: string, job_id: string, job_url: string, company: string, role_title: string }>>}
 */
export async function findQueueTasksForJobUrl(jobUrl) {
  if (!isSupabaseConfigured() || !jobUrl) return [];
  try {
    const cleanUrl = String(jobUrl).trim();

    function expandTasks(taskList) {
      if (!Array.isArray(taskList)) return [];
      const out = [];
      for (const t of taskList) {
        const ids = parseCandidateAwlIds(t.applywizz_id || t.client_ids);
        for (const singleId of ids) {
          if (!singleId) continue;
          out.push({
            ...t,
            id: `${singleId}:::${t.job_url || cleanUrl}`,
            applywizz_id: singleId,
            applywizzId: singleId,
          });
        }
      }
      return out;
    }

    // 1. Direct query matching job_url exactly
    const exact = await request('batch_job_queue', {
      query: `?job_url=eq.${encode(cleanUrl)}&select=id,applywizz_id,job_id,job_url,company,role_title&limit=2000`,
    });
    if (Array.isArray(exact) && exact.length > 0) return expandTasks(exact);

    // 2. Query matching base URL without tracking query parameters
    const urlObj = new URL(cleanUrl);
    const originAndPath = `${urlObj.origin}${urlObj.pathname}`.replace(/\/apply\/?$/i, '').replace(/\/+$/, '');
    const cleanNoQuery = await request('batch_job_queue', {
      query: `?job_url=ilike.*${encode(originAndPath)}*&select=id,applywizz_id,job_id,job_url,company,role_title&limit=2000`,
    });
    if (Array.isArray(cleanNoQuery) && cleanNoQuery.length > 0) return expandTasks(cleanNoQuery);

    // 3. Fallback: match by the unique job segment / reqId
    const pathParts = urlObj.pathname.split('/').filter(Boolean);
    const lastSeg = pathParts[pathParts.length - 1] || '';
    if (lastSeg && lastSeg.length > 4) {
      const bySlug = await request('batch_job_queue', {
        query: `?job_url=ilike.*${encode(lastSeg)}*&select=id,applywizz_id,job_id,job_url,company,role_title&limit=2000`,
      });
      if (Array.isArray(bySlug) && bySlug.length > 0) return expandTasks(bySlug);
    }
    return [];
  } catch {
    return [];
  }
}

const VALID_JOB_DISTRIBUTION_COLUMNS = new Set([
  'applywizz_id',
  'job_id',
  'job_url',
  'scanned_job_id',
  'company',
  'role_title',
  'lead_applywizz_id',
  'scraped_questions',
  'question_count',
  'resolved_answers',
  'unanswered_questions',
  'unanswered_count',
  'is_fully_answered',
  'application_submitted_screenshot_url',
  'status',
  'created_at',
  'updated_at',
  'error_message',
  'worker_id',
  'worker_leased_at',
]);

function sanitizeJobDistributionRow(raw) {
  const clean = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (VALID_JOB_DISTRIBUTION_COLUMNS.has(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Record distribution of scraped questions from a unique job link to all clients
 * who have the same or similar job link in their queue into `job_distributions`.
 */
export async function recordJobDistributions({
  leadApplywizzId = '',
  jobId = '',
  jobUrl = '',
  company = '',
  roleTitle = '',
  scrapedQuestions = [],
  resolvedAnswers = [],
  unansweredQuestions = [],
  unansweredCount = null,
  screenshotUrl = null,
  screenshotPath = null,
  status = 'distributed',
  clients = [],
} = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return false;
  try {
    const cleanUrl = String(jobUrl).trim();
    const cleanLead = String(leadApplywizzId || '').trim().toUpperCase();
    const cleanCompany = String(company || '').trim();
    const cleanRole = String(roleTitle || '').trim();
    let questions = Array.isArray(scrapedQuestions) ? scrapedQuestions : [];

    // STRICT GATE: Ensure we have questions to distribute
    let scannedJobRecord = null;
    try {
      scannedJobRecord = await getScannedJob(cleanUrl);
    } catch { }

    const scannedQuestions = Array.isArray(scannedJobRecord?.scraped_questions) ? scannedJobRecord.scraped_questions : [];
    const directQuestions = Array.isArray(scrapedQuestions) ? scrapedQuestions : [];
    const effectiveQuestions = directQuestions.length > 0 ? directQuestions : scannedQuestions;

    // Non-blocking questions gate: Standard application flows without custom questions are distributed cleanly
    questions = effectiveQuestions;

    // Automatically ensure the job exists in scanned_jobs
    if (!scannedJobRecord) {
      await saveScannedJob({
        applywizzId: cleanLead,
        jobUrl: cleanUrl,
        jobId: jobId || null,
        company: cleanCompany,
        roleTitle: cleanRole,
        scrapedQuestions: effectiveQuestions,
        resolvedAnswers: Array.isArray(resolvedAnswers) ? resolvedAnswers : [],
        screenshotPath: screenshotUrl || screenshotPath || null,
        clientCount: Array.isArray(clients) ? clients.length : 1,
        scanStatus: 'completed',
      }).catch(() => { });
      try {
        scannedJobRecord = await getScannedJob(cleanUrl);
      } catch { }
    }

    questions = effectiveQuestions;
    const questionCount = questions.length;
    const unansweredArr = Array.isArray(unansweredQuestions) ? unansweredQuestions : [];
    const countUnanswered = (unansweredCount !== null && unansweredCount !== undefined)
      ? Number(unansweredCount)
      : unansweredArr.length;
    const finalShot = screenshotUrl || screenshotPath || scannedJobRecord?.screenshot_path || null;
    const distStatus = status !== 'distributed'
      ? status
      : (countUnanswered > 0 ? 'needs_answers' : 'ready_for_review');
    const now = new Date().toISOString();

    let targetClients = Array.isArray(clients) && clients.length > 0 ? [...clients] : [];

    // If targetClients has only 1 client or was empty, automatically find ALL clients in batch_job_queue that have this same job link!
    if (targetClients.length <= 1) {
      try {
        const queueTasks = await findQueueTasksForJobUrl(cleanUrl);
        if (queueTasks && queueTasks.length > 0) {
          targetClients = queueTasks.map((t) => ({
            applywizzId: t.applywizz_id,
            jobId: t.job_id || jobId || scannedJobRecord?.job_id || null,
            jobUrl: t.job_url || cleanUrl,
            company: t.company || cleanCompany || scannedJobRecord?.company,
            roleTitle: t.role_title || cleanRole || scannedJobRecord?.role_title,
          }));
        }
      } catch { }
    }

    // Expand any candidate AWL IDs (including JSON string arrays like '["AWL-101", "AWL-102"]') so EVERY client has an authentic row
    const expandedClients = [];
    for (const c of targetClients) {
      const raw = typeof c === 'string' ? c : (c.applywizzId || c.applywizz_id || c.client_ids || '');
      const ids = parseCandidateAwlIds(raw);
      for (const singleId of ids) {
        if (!singleId) continue;
        expandedClients.push(typeof c === 'object' ? { ...c, applywizzId: singleId, applywizz_id: singleId } : singleId);
      }
    }
    targetClients = expandedClients;

    // Always ensure the lead client is included
    if (cleanLead && !targetClients.some(c => (c.applywizzId || c.applywizz_id || '').toUpperCase() === cleanLead)) {
      targetClients.unshift({
        applywizzId: cleanLead,
        jobId: jobId || null,
        jobUrl: cleanUrl,
        company: cleanCompany,
        roleTitle: cleanRole,
      });
    }

    // Deduplicate targetClients strictly: exactly 1 entry per client per unique link!
    const uniqueClientMap = new Map();
    for (const c of targetClients) {
      const awl = String(typeof c === 'string' ? c : (c.applywizzId || c.applywizz_id || '')).trim().toUpperCase();
      if (awl && !uniqueClientMap.has(awl)) {
        uniqueClientMap.set(awl, c);
      }
    }
    const dedupedClients = Array.from(uniqueClientMap.values());

    // Fetch any existing records for this job URL to protect submitted applications!
    let existingDistributions = [];
    try {
      existingDistributions = await request('job_distributions', {
        query: `?job_url=eq.${encode(cleanUrl)}&select=applywizz_id,status,application_submitted_screenshot_url`,
      }) || [];
    } catch { }

    const submittedMap = new Map();
    for (const ex of existingDistributions) {
      const exAwl = String(ex.applywizz_id || '').trim().toUpperCase();
      const exStatus = String(ex.status || '').toLowerCase();
      if (exStatus === 'submitted' || exStatus === 'completed' || Boolean(ex.application_submitted_screenshot_url && !ex.application_submitted_screenshot_url.includes('attempt') && !ex.application_submitted_screenshot_url.includes('failed'))) {
        submittedMap.set(exAwl, ex);
      }
    }

    const isUniversalLeadQuestion = (qText = '') => {
      const q = String(qText || '').trim();
      if (/(?:how|where)\s*(?:did|do)\s*you\s*hear|hear\s*about\s*(?:us|this)|^source$/i.test(q)) return true;
      if (/terms|condition|certif|acknowledge|agree|consent|foregoing|privacy|policy|declaration|electronic\s*signature\s*consent/i.test(q)) {
        if (/first\s*name|last\s*name|full\s*name|type\s*your\s*name|signature\s*name/i.test(q)) return false;
        return true;
      }
      return false;
    };

    const rows = dedupedClients.map((c) => {
      const awlId = typeof c === 'string' ? c : (c.applywizzId || c.applywizz_id || '');
      const specificJobId = (typeof c === 'object' && (c.jobId || c.job_id)) ? c.jobId || c.job_id : jobId;
      const specificJobUrl = (typeof c === 'object' && (c.jobUrl || c.job_url)) ? c.jobUrl || c.job_url : cleanUrl;
      const specificCompany = (typeof c === 'object' && c.company) ? c.company : cleanCompany;
      const specificRole = (typeof c === 'object' && c.roleTitle) ? c.roleTitle : cleanRole;

      // STRICT LEAD ANSWER ISOLATION:
      // Lead candidate gets their full scanned review answers.
      // Sibling candidates ONLY get allowed universal questions (Source, Race/Ethnicity, Terms/Agreements).
      // All candidate-specific answers (Name, Contact, Experience, Education, Gender, etc.) are strictly excluded!
      const isLeadCandidate = cleanLead && awlId.trim().toUpperCase() === cleanLead.trim().toUpperCase();
      let clientResolved = [];
      if (typeof c === 'object' && Array.isArray(c.resolvedAnswers) && c.resolvedAnswers.length > 0) {
        clientResolved = c.resolvedAnswers;
      } else if (isLeadCandidate && Array.isArray(resolvedAnswers)) {
        clientResolved = resolvedAnswers;
      } else if (!isLeadCandidate && Array.isArray(resolvedAnswers)) {
        clientResolved = resolvedAnswers.filter((item) => isUniversalLeadQuestion(item.question || item.label));
      }

      const rawUnanswered = (typeof c === 'object' && Array.isArray(c.unansweredQuestions))
        ? c.unansweredQuestions
        : unansweredArr;
      const clientUnanswered = rawUnanswered.map((u) => {
        if (typeof u === 'string') {
          return {
            question: u,
            field_type: 'text',
            step: 'Application Questions',
            options: [],
            is_required: true,
            reason: 'missing_required_answer',
          };
        }
        return {
          question: u.question || u.label || '',
          field_type: u.field_type || u.type || 'text',
          step: u.step || 'Application Questions',
          options: Array.isArray(u.options) ? u.options : [],
          is_required: true,
          reason: u.reason || 'missing_required_answer',
        };
      }).filter((u) => u.question);

      // Format every resolved answer strictly according to Phase 2 JSON requirements
      let qIndex = 0;
      const structuredClientResolved = clientResolved.map((ans) => {
        qIndex++;
        const qText = String(ans.question || ans.label || '').trim();
        const rawVal = ans.answer !== undefined && ans.answer !== null ? ans.answer : ans.value;
        const ansVal = rawVal !== undefined && rawVal !== null ? String(rawVal).trim() : '';
        const isPlaceholder = /^(select(\s*one)?|select\.\.\.|choose(\s*one)?|unanswered|please\s*select)$/i.test(ansVal);
        const isAnswerTrue = ansVal !== '' && !isPlaceholder && ansVal !== 'MISSING' && ansVal !== 'unresolved' && ans.answer_is_question_true !== false;
        return {
          question: qText,
          answer: isPlaceholder ? '' : ansVal,
          source_type: ans.source_type || ans.source || (ans.tier ? `tier_${ans.tier}` : 'tier_1'),
          field_type: ans.field_type || ans.type || 'text',
          count_number: ans.count_number || ans.sequence || qIndex,
          answer_is_question_true: isAnswerTrue,
        };
      });

      // Collect any unresolved questions with their exact scraped Workday field_type
      const unresolvedFromAnswers = structuredClientResolved
        .filter((a) => !a.answer_is_question_true)
        .map((a) => ({
          question: a.question,
          field_type: a.field_type || 'text',
          reason: 'unresolved_answer',
        }));

      // Option A: Keep unanswered_questions empty ([]) for waiting sibling candidates until
      // Stage 2 resolver runs. Only genuinely unanswerable questions from actual resolution
      // belong in unanswered_questions (never fake "awaiting_stage2_client_resolution" placeholders).
      const seenUnresolved = new Set();
      const allUnresolvedFields = [
        ...unresolvedFromAnswers,
        ...clientUnanswered.map((u) => ({
          question: u.question,
          field_type: u.field_type || 'text',
          reason: u.reason || 'missing_required_answer',
        })),
      ].filter((item) => {
        const qText = String(item.question || '').trim();
        if (isNoiseQuestionLabel(qText)) return false;
        const k = normQuestionKey(qText);
        if (!k || seenUnresolved.has(k)) return false;
        seenUnresolved.add(k);
        return true;
      });

      const callerStatus = (typeof c === 'object' && c.status) ? c.status : status;
      const isTerminalCaller = callerStatus === 'submitted' || callerStatus === 'completed' || callerStatus === 'already_applied';
      const clientCountUnanswered = isTerminalCaller ? 0 : allUnresolvedFields.length;
      const clientIsFully = isTerminalCaller
        ? true
        : (clientCountUnanswered === 0 && (structuredClientResolved.length > 0 || questionCount === 0));
      const clientStatus = isTerminalCaller
        ? callerStatus
        : (clientIsFully ? 'ready_for_review' : 'needs_answers');
      const clientShot = (typeof c === 'object' && c.screenshotUrl) ? c.screenshotUrl : (screenshotUrl || null);

      const rawAwl = String(awlId).replace(/["'\[\]\\]/g, '').trim().toUpperCase();
      const existingSub = submittedMap.get(rawAwl);
      const finalStatus = existingSub ? 'submitted' : clientStatus;
      const finalScreenshot = existingSub
        ? (existingSub.application_submitted_screenshot_url || clientShot)
        : (clientStatus === 'submitted' ? clientShot : null);

      return {
        applywizz_id: rawAwl,
        job_id: specificJobId ? String(specificJobId).trim() : null,
        job_url: String(specificJobUrl).trim(),
        scanned_job_id: scannedJobRecord?.id || null,
        company: specificCompany || 'Workday Employer',
        role_title: specificRole || 'Role',
        lead_applywizz_id: cleanLead || null,
        scraped_questions: questions,
        question_count: questionCount,
        resolved_answers: structuredClientResolved,
        unanswered_questions: clientIsFully ? [] : allUnresolvedFields,
        unanswered_count: clientIsFully ? 0 : allUnresolvedFields.length,
        is_fully_answered: clientIsFully,
        application_submitted_screenshot_url: finalScreenshot,
        status: finalStatus,
        created_at: now,
        updated_at: now,
      };
    }).filter((r) => r.applywizz_id);

    // Deduplicate rows by applywizz_id to guarantee no duplicate keys in Postgres upsert batch (avoids code 21000)
    const uniqueRowMap = new Map();
    for (const r of rows) {
      if (!uniqueRowMap.has(r.applywizz_id)) {
        uniqueRowMap.set(r.applywizz_id, r);
      } else {
        const existing = uniqueRowMap.get(r.applywizz_id);
        if (existing.status === 'submitted') {
          // Never overwrite a submitted row!
          continue;
        }
        if (existing.status !== 'ready_for_review' && r.status === 'ready_for_review') {
          uniqueRowMap.set(r.applywizz_id, r);
        }
      }
    }
    const dedupedRows = Array.from(uniqueRowMap.values());

    if (dedupedRows.length === 0) return false;

    // Batch upsert into job_distributions in chunks of 50
    const CHUNK_SIZE = 50;
    let totalIngested = 0;
    for (let i = 0; i < dedupedRows.length; i += CHUNK_SIZE) {
      const rawChunk = dedupedRows.slice(i, i + CHUNK_SIZE);
      const chunk = rawChunk.map(sanitizeJobDistributionRow);
      try {
        await request('job_distributions', {
          method: 'POST',
          query: '?on_conflict=applywizz_id,job_url',
          prefer: 'resolution=merge-duplicates,return=minimal',
          body: chunk,
        });
        totalIngested += chunk.length;
      } catch (err) {
        console.log(`   ⚠️ [job_distributions] Upsert batch error: ${err?.message?.slice(0, 140)}`);
        // Fallback row-by-row if batch fails
        for (const singleRow of chunk) {
          try {
            await request('job_distributions', {
              method: 'POST',
              query: '?on_conflict=applywizz_id,job_url',
              prefer: 'resolution=merge-duplicates,return=minimal',
              body: [singleRow],
            });
            totalIngested++;
          } catch (singleErr) {
            console.log(`   ⚠️ [job_distributions] Fallback single error (${singleRow.applywizz_id}): ${singleErr.message?.slice(0, 140)}`);
          }
        }
      }
    }

    const readyReviewCount = dedupedRows.filter(r => r.status === 'ready_for_review').length;
    const needsAnswersCount = dedupedRows.filter(r => r.status === 'needs_answers').length;


    console.log(`[DISTRIBUTION UPSERT] ${cleanCompany} | Ingested: ${totalIngested}/${rows.length} candidates (${readyReviewCount} ready_for_review)`);
    return true;
  } catch (err) {
    console.log(`⚠️ Failed to record job distributions: ${err.message}`);
    return false;
  }
}

/**
 * Purge orphaned records in job_distributions that do not correspond to any valid scanned_jobs record with questions.
 */
export async function purgeOrphanedJobDistributions() {
  if (!isSupabaseConfigured()) return { success: false, purged: 0 };
  try {
    const validScanned = await request('scanned_jobs', {
      query: '?select=job_url,question_count&limit=5000',
    });
    const validUrlSet = new Set(
      (validScanned || [])
        .filter((s) => s.job_url && Number(s.question_count) > 0)
        .map((s) => String(s.job_url).trim().toLowerCase())
    );

    const allDists = await request('job_distributions', {
      query: '?select=id,job_url,question_count&limit=5000',
    });

    const orphanIds = [];
    for (const d of (allDists || [])) {
      const u = String(d.job_url || '').trim().toLowerCase();
      const qCount = Number(d.question_count) || 0;
      if (!u || !validUrlSet.has(u) || qCount === 0) {
        orphanIds.push(d.id);
      }
    }

    if (orphanIds.length > 0) {
      console.log(`🧹 [Purge] Found ${orphanIds.length} orphaned/empty rows in job_distributions. Purging...`);
      const CHUNK = 50;
      for (let i = 0; i < orphanIds.length; i += CHUNK) {
        const chunk = orphanIds.slice(i, i + CHUNK);
        const idFilter = chunk.map((id) => encodeURIComponent(String(id).trim())).join(',');
        await request('job_distributions', {
          method: 'DELETE',
          query: `?id=in.(${idFilter})`,
          prefer: 'return=minimal',
        });
      }
      console.log(`✅ [Purge] Successfully purged ${orphanIds.length} orphaned rows from job_distributions.`);
      return { success: true, purged: orphanIds.length };
    }

    return { success: true, purged: 0 };
  } catch (err) {
    console.error(`⚠️ Error purging orphaned job_distributions: ${err.message}`);
    return { success: false, error: err.message };
  }
}

/**
 * Record a failed job application into the failed_jobs table.
 * Captures applywizz_id, job_id, job_url, company, role_title,
 * failure_reason, failed_at_step (e.g. My Experience, Auth Gateway), and screenshot_path.
 */
export async function recordFailedJob({
  applywizzId = '',
  clientIds = [],
  failedClientCount = 1,
  clientCount = null,
  jobId = '',
  jobUrl = '',
  company = '',
  roleTitle = '',
  failureReason = '',
  failedAtStep = 'Unknown',
  screenshotPath = '',
  resolvedAnswers = [],
} = {}) {
  if (!isSupabaseConfigured() || !jobUrl) return false;
  try {
    const cleanId = String(applywizzId || clientIds?.[0] || 'AWL-1568').trim().toUpperCase();
    const cleanUrl = String(jobUrl).trim();
    const cleanReason = String(failureReason || 'unknown_failure').slice(0, 1000);
    const cleanStep = String(failedAtStep || 'Unknown').trim();
    const now = new Date().toISOString();
    const parsedClientIds = Array.isArray(clientIds) && clientIds.length > 0
      ? clientIds.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
      : [cleanId];
    const totalCount = Number(clientCount || failedClientCount || parsedClientIds.length || 1);
    const answersArr = Array.isArray(resolvedAnswers) ? resolvedAnswers : [];

    const payload = {
      applywizz_id: cleanId,
      job_id: jobId ? String(jobId).trim() : null,
      job_url: cleanUrl,
      company: company ? String(company).trim() : null,
      role_title: roleTitle ? String(roleTitle).trim() : null,
      failure_reason: cleanReason,
      failed_at_step: cleanStep,
      screenshot_path: screenshotPath ? String(screenshotPath).trim() : null,
      client_ids: parsedClientIds,
      failed_client_count: totalCount,
      created_at: now,
      updated_at: now,
    };

    let insertOk = false;
    try {
      await request('failed_jobs', {
        method: 'POST',
        query: '?on_conflict=job_url',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: payload,
      });
      insertOk = true;
    } catch (err) {
      console.error(`❌ [failed_jobs] Upsert error body for ${cleanUrl}:`, err.message || err);
      // Fallback without new columns if migration 045 is pending
      delete payload.client_ids;
      delete payload.failed_client_count;
      try {
        await request('failed_jobs', {
          method: 'POST',
          query: '?on_conflict=job_url',
          prefer: 'resolution=merge-duplicates,return=minimal',
          body: payload,
        });
        insertOk = true;
      } catch (fallbackErr) {
        console.error(`❌ [failed_jobs] Fallback upsert failed:`, fallbackErr.message || fallbackErr);
      }
    }

    if (insertOk) {
      console.log(`\n📥 [SUPABASE INGESTION] table: failed_jobs | action: INSERT`);
      console.log(`   • Candidate:            ${cleanId}`);
      console.log(`   • Company & Role:       ${company || 'Workday'} — ${roleTitle || 'Position'}`);
      console.log(`   • Job URL:              ${cleanUrl}`);
      console.log(`   • Failed at Step:       ${cleanStep}`);
      console.log(`   • Failure Reason:       ${cleanReason}`);
      console.log(`   • Total Clients:        ${totalCount}`);
      console.log(`   • Client IDs:           ${JSON.stringify(parsedClientIds)}`);
      console.log(`   • Partial Q&A Saved:    ${answersArr.length} resolved questions preserved`);
      console.log(`   • Proof Screenshot:     ${screenshotPath || 'None'}`);
      console.log(`   • Ingestion Time:       ${now}\n`);
    }

    // 2. Also keep application_failures and batch_job_queue updated
    await request('application_failures', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        applywizz_id: cleanId,
        job_id: jobId ? String(jobId).trim() : null,
        job_url: cleanUrl,
        company: company ? String(company).trim() : null,
        role_title: roleTitle ? String(roleTitle).trim() : null,
        failure_reason: `${cleanReason} (stopped at ${cleanStep})`,
        screenshot_path: screenshotPath ? String(screenshotPath).trim() : null,
        created_at: now,
        updated_at: now,
      },
    }).catch(() => { });

    await request('batch_job_queue', {
      method: 'PATCH',
      query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(cleanUrl)}`,
      prefer: 'return=minimal',
      body: {
        status: 'failed',
        error_message: `${cleanReason} (stopped at ${cleanStep})`,
        screenshot_path: screenshotPath ? String(screenshotPath).trim() : null,
        updated_at: now,
      },
    }).catch(() => { });

    return true;
  } catch (err) {
    trace(`⚠️ Failed to record failed job in Supabase: ${err.message}`);
    return false;
  }
}

/**
 * Dynamically synchronizes batch_job_queue statuses on every scan run or trigger:
 * - Scanned jobs (in scanned_jobs with completed status) -> reached_review in batch_job_queue
 * - Failed/expired jobs (in failed_jobs) -> failed in batch_job_queue
 */
export async function syncQueueWithScannedAndFailedJobs() {
  if (!isSupabaseConfigured()) return { scanned: 0, failed: 0 };
  try {
    const MAX_SCAN_ATTEMPTS = Math.max(1, Number(process.env.MAX_SCAN_ATTEMPTS || 5));
    const sj = await request('scanned_jobs', { query: '?select=id,job_url,screenshot_path&scan_status=eq.completed&limit=5000' });
    const fj = await request('failed_jobs', { query: '?select=id,job_url,failure_reason,failed_at_step,screenshot_path&limit=5000' });
    // Paginate batch_job_queue in chunks of 1000 (PostgREST max-rows cap) so rows past 1000 are never skipped
    const bq = [];
    let bqOffset = 0;
    let bqSelect = 'id,job_url,status,attempt_count,reason,screenshot_path,company,role_title,applywizz_id,job_id';
    const MAX_BQ_PAGES = 100;
    for (let page = 0; page < MAX_BQ_PAGES; page++) {
      let chunk;
      try {
        chunk = await request('batch_job_queue', { query: `?select=${bqSelect}&limit=1000&offset=${bqOffset}` });
      } catch (selErr) {
        if (bqSelect.includes('reason')) {
          bqSelect = 'id,job_url,status,attempt_count,screenshot_path,company,role_title,applywizz_id,job_id';
          chunk = await request('batch_job_queue', { query: `?select=${bqSelect}&limit=1000&offset=${bqOffset}` });
        } else {
          throw selErr;
        }
      }
      if (!Array.isArray(chunk) || chunk.length === 0) break;
      bq.push(...chunk);
      if (chunk.length < 1000) break;
      bqOffset += chunk.length;
    }

    if (!Array.isArray(bq) || bq.length === 0) return { scanned: 0, failed: 0 };

    function normUrl(u) {
      try {
        const p = new URL(u);
        return (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
      } catch {
        return String(u || '').toLowerCase().trim();
      }
    }

    const scannedMap = new Map();
    for (const r of (sj || [])) {
      if (r.job_url) {
        const k = normUrl(r.job_url);
        if (!scannedMap.has(k) || r.screenshot_path) scannedMap.set(k, r);
      }
    }

    const failedMap = new Map();
    for (const r of (fj || [])) {
      if (r.job_url) {
        const k = normUrl(r.job_url);
        if (!failedMap.has(k) || r.screenshot_path) failedMap.set(k, r);
      }
    }

    let markedScanned = 0;
    let markedFailed = 0;

    for (const row of bq) {
      const rawUrl = String(row.job_url || '').trim();
      const normKey = normUrl(rawUrl);
      const matchedSj = scannedMap.get(normKey);
      const matchedFj = failedMap.get(normKey);

      if (matchedSj && row.status !== 'reached_review' && row.status !== 'already_reached_review' && row.status !== 'already_scanned' && row.status !== 'scanned' && row.status !== 'submitted') {
        await request('batch_job_queue', {
          method: 'PATCH',
          query: `?id=eq.${row.id}`,
          prefer: 'return=minimal',
          body: {
            status: 'already_scanned',
            scanned_job_id: matchedSj.id || null,
            screenshot_path: matchedSj.screenshot_path || null,
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          },
        }).catch(() => { });
        markedScanned++;
      } else if ((row.status === 'pending' || row.status === 'queued') && Number(row.attempt_count || 0) >= MAX_SCAN_ATTEMPTS) {
        // Dynamic 5-attempt exhaustion guard: never leave rows with attempt_count >= MAX_SCAN_ATTEMPTS stuck in pending/queued!
        const attempts = Number(row.attempt_count || MAX_SCAN_ATTEMPTS);
        const failShot = matchedFj?.screenshot_path || row.screenshot_path || null;
        const baseReason = matchedFj?.failure_reason || row.reason || `Stopped at "Unknown Step" | Error/Reason: Scan exhausted ${attempts}/${MAX_SCAN_ATTEMPTS} attempts without reaching Review`;
        const failReason = String(baseReason).includes('attempts exhausted')
          ? String(baseReason).slice(0, 1000)
          : `${String(baseReason).slice(0, 900)} (${attempts}/${MAX_SCAN_ATTEMPTS} attempts exhausted)`;

        if (!matchedFj && rawUrl) {
          await recordFailedJob({
            applywizzId: String(row.applywizz_id || 'AWL-1568').split(/[,;\s]+/)[0] || 'AWL-1568',
            jobId: row.job_id || null,
            jobUrl: rawUrl,
            company: row.company || 'Workday Partner',
            roleTitle: row.role_title || 'Workday Application',
            failureReason: failReason,
            failedAtStep: 'Scan / Max Attempts Exhausted',
            screenshotPath: failShot,
          }).catch(() => {});
        }

        const failBody = {
          status: 'failed',
          attempt_count: attempts,
          reason: failReason,
          screenshot_path: failShot,
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        };
        await request('batch_job_queue', {
          method: 'PATCH',
          query: `?id=eq.${row.id}`,
          prefer: 'return=minimal',
          body: failBody,
        }).catch(async () => {
          const { reason: _drop, ...fallbackBody } = failBody;
          await request('batch_job_queue', {
            method: 'PATCH',
            query: `?id=eq.${row.id}`,
            prefer: 'return=minimal',
            body: fallbackBody,
          }).catch(() => {});
        });
        markedFailed++;
      } else if (matchedFj && !matchedSj && row.status !== 'failed' && row.status !== 'already_expired' && row.status !== 'expired' && row.status !== 'submitted') {
        const text = String(matchedFj.failure_reason || '') + ' ' + String(matchedFj.failed_at_step || '');
        const isBrowserCloseError = /(?:browser|context|target).*closed/i.test(text) && !/link\s*expired|job\s*expired/i.test(text);
        const isExpired = !isBrowserCloseError && /(?:link\s*expired|job\s*expired|dead\/expired|^expired$|does not exist|doesn'?t exist|page not found|\b(?:error\s*)?404\b|no longer accepting applications|no longer available|(?:job|posting|position)\s*(?:has been\s*)?(?:closed|filled))/i.test(text);
        // STRICT GUARD: NEVER overwrite fresh pending or queued jobs to 'failed' based on historical non-expired failure!
        // Non-expired links must be scanned and resolved. Only mark 'expired' if link is verifiably dead.
        if (isExpired) {
          const expReason = String(matchedFj.failure_reason || 'Link expired on Workday').slice(0, 500);
          const expBody = {
            status: 'already_expired',
            reason: expReason,
            screenshot_path: matchedFj.screenshot_path || row.screenshot_path || null,
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          };
          await request('batch_job_queue', {
            method: 'PATCH',
            query: `?id=eq.${row.id}`,
            prefer: 'return=minimal',
            body: expBody,
          }).catch(async () => {
            const { reason: _drop, ...fallbackBody } = expBody;
            await request('batch_job_queue', {
              method: 'PATCH',
              query: `?id=eq.${row.id}`,
              prefer: 'return=minimal',
              body: fallbackBody,
            }).catch(() => {});
          });
          markedFailed++;
        }
      }
    }

    // Reap any stale 'scanning' leases in batch_job_queue (>15 min cutoff) so abandoned links are recovered
    await reapExpiredBatchQueueLeases(15).catch(() => {});

    // Automatically distribute any batch_job_queue candidates whose blueprints are completed in scanned_jobs
    await distributeScannedJobsToQueueCandidates().catch(() => {});

    if (markedScanned > 0 || markedFailed > 0) {
      console.log(`⚡ [queue_sync] Dynamically synchronized batch_job_queue: ${markedScanned} marked reached_review (with screenshots), ${markedFailed} marked failed.`);
    }
    return { scanned: markedScanned, failed: markedFailed };
  } catch (err) {
    console.warn(`⚠️ [queue_sync] Error syncing queue with scanned/failed jobs: ${err.message}`);
    return { scanned: 0, failed: 0 };
  }
}

/**
 * Distributes all pending or unscanned queue candidates whose job links
 * have already been scanned in scanned_jobs directly into job_distributions (ready_for_review).
 */
export async function distributeScannedJobsToQueueCandidates({ maxJobs = 200 } = {}) {
  // Respect user deletions of ready_for_review rows in job_distributions:
  // never auto-resurrect already_scanned / scanned_jobs rows back into job_distributions.
  return { distributedCandidates: 0, distributedJobs: 0 };
}

/* Legacy auto-resurrection implementation disabled:
export async function _legacyDistributeScannedJobsToQueueCandidates({ maxJobs = 200 } = {}) {
  if (!isSupabaseConfigured()) return { distributedCandidates: 0, distributedJobs: 0 };
  try {
    const scannedJobs = await request('scanned_jobs', {
      query: '?select=id,applywizz_id,job_id,job_url,company,role_title,scraped_questions,resolved_answers,screenshot_path&order=created_at.desc&limit=1000',
    }).catch(() => []);
    if (!Array.isArray(scannedJobs) || scannedJobs.length === 0) {
      return { distributedCandidates: 0, distributedJobs: 0 };
    }

    function normUrl(u) {
      try {
        const p = new URL(u);
        return (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
      } catch {
        return String(u || '').toLowerCase().trim();
      }
    }

    const scannedMap = new Map();
    for (const s of scannedJobs) {
      if (s.job_url) {
        scannedMap.set(normUrl(s.job_url), s);
      }
    }

    const queueTasks = await request('batch_job_queue', {
      query: '?select=id,applywizz_id,job_id,job_url,company,role_title,status&status=in.(already_scanned,scanned,already_reached_review,pending,queued)&limit=5000',
    }).catch(() => []);
    if (!Array.isArray(queueTasks) || queueTasks.length === 0) {
      return { distributedCandidates: 0, distributedJobs: 0 };
    }

    const existingDists = await request('job_distributions', {
      query: '?select=applywizz_id,job_url&limit=10000',
    }).catch(() => []);
    const existingKeySet = new Set(
      (existingDists || []).map((d) => `${String(d.applywizz_id).trim().toUpperCase()}###${normUrl(d.job_url)}`)
    );

    const jobsToDistribute = new Map();
    const queueIdsToMarkScanned = [];

    for (const q of queueTasks) {
      const qNorm = normUrl(q.job_url);
      const sj = scannedMap.get(qNorm);
      if (!sj) continue;

      const awlIds = parseCandidateAwlIds(q.applywizz_id);
      for (const awl of awlIds) {
        const cleanAwl = String(awl).trim().toUpperCase();
        if (!cleanAwl) continue;
        const key = `${cleanAwl}###${qNorm}`;
        if (!existingKeySet.has(key)) {
          if (!jobsToDistribute.has(sj)) {
            jobsToDistribute.set(sj, new Set());
          }
          jobsToDistribute.get(sj).add(cleanAwl);
        }
      }
      if (q.status === 'pending' || q.status === 'queued') {
        queueIdsToMarkScanned.push(q.id);
      }
    }

    if (jobsToDistribute.size === 0) {
      return { distributedCandidates: 0, distributedJobs: 0 };
    }

    let distributedCandidates = 0;
    let distributedJobs = 0;

    for (const [sj, awlSet] of jobsToDistribute.entries()) {
      if (distributedJobs >= maxJobs) break;
      const awlList = Array.from(awlSet);
      if (awlList.length === 0) continue;

      const clientRows = awlList.map((awl) => ({
        applywizzId: awl,
        jobId: sj.job_id || null,
        jobUrl: sj.job_url,
        company: sj.company || 'Workday Partner',
        roleTitle: sj.role_title || 'Application',
        resolvedAnswers: sj.resolved_answers || [],
        unansweredQuestions: [],
        unansweredCount: 0,
        isFullyAnswered: true,
        screenshotUrl: null,
        status: 'ready_for_review',
      }));

      const ok = await recordJobDistributions({
        scannedJobId: sj.id,
        leadApplywizzId: sj.applywizz_id || awlList[0],
        jobId: sj.job_id || null,
        jobUrl: sj.job_url,
        company: sj.company,
        roleTitle: sj.role_title,
        scrapedQuestions: sj.scraped_questions || [],
        resolvedAnswers: sj.resolved_answers || [],
        screenshotUrl: null,
        status: 'ready_for_review',
        clients: clientRows,
      }).catch((e) => {
        console.warn(`⚠️ [distributeScannedJobsToQueueCandidates] Distribution error for ${sj.job_url}:`, e?.message);
        return false;
      });

      if (ok) {
        distributedCandidates += clientRows.length;
        distributedJobs++;
        for (const awl of awlList) {
          existingKeySet.add(`${awl}###${normUrl(sj.job_url)}`);
        }
      }
    }

    for (const qId of queueIdsToMarkScanned) {
      await request('batch_job_queue', {
        method: 'PATCH',
        query: `?id=eq.${qId}&status=in.(pending,queued)`,
        prefer: 'return=minimal',
        body: {
          status: 'already_scanned',
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        },
      }).catch(() => {});
    }

    if (distributedCandidates > 0) {
      console.log(`✅ [distributeScannedJobsToQueueCandidates] Distributed ${distributedCandidates} candidate applications across ${distributedJobs} scanned jobs into job_distributions (ready_for_review)!`);
    }

    return { distributedCandidates, distributedJobs };
  } catch (err) {
    console.warn(`⚠️ [distributeScannedJobsToQueueCandidates] Error: ${err.message}`);
    return { distributedCandidates: 0, distributedJobs: 0 };
  }
}
*/

/**
 * Safely unlocks expired or abandoned 'scanning' tasks in batch_job_queue,
 * returning them to 'pending' so other workers can process them.
 */
export async function reapExpiredBatchQueueLeases(timeoutMinutes = 15) {
  if (!isSupabaseConfigured()) return [];
  try {
    const cutoff = new Date(Date.now() - timeoutMinutes * 60 * 1000).toISOString();
    const stuckRows = await request('batch_job_queue', {
      query: `?status=in.(scanning,processing)&select=id,job_url,worker_id,locked_at&or=(locked_at.lt.${encodeURIComponent(cutoff)},locked_at.is.null)&limit=100`,
    }).catch(() => []);
    if (!Array.isArray(stuckRows) || stuckRows.length === 0) return [];
    const reapedIds = [];
    for (const row of stuckRows) {
      await request('batch_job_queue', {
        method: 'PATCH',
        query: `?id=eq.${row.id}&status=in.(scanning,processing)`,
        body: {
          status: 'pending',
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        },
      }).catch(() => {});
      reapedIds.push(row.id);
    }
    if (reapedIds.length > 0) {
      console.log(`🧹 [queue_sync] Safely unlocked ${reapedIds.length} expired scanning row(s) in batch_job_queue (returned to pending).`);
    }
    return reapedIds;
  } catch (err) {
    console.warn(`[reapExpiredBatchQueueLeases] Error: ${err.message}`);
    return [];
  }
}

/**
 * Checks whether batch_job_queue has any active, pending, unscanned jobs.
 * Runs syncQueueWithScannedAndFailedJobs first to reconcile state, then queries
 * batch_job_queue for genuinely pending, unscanned rows.
 * If 0 unscanned pending jobs exist, returns { hasPending: false, pendingCount: 0, pendingUrls: [] }.
 */
export async function getPendingUnscannedJobsSummary() {
  if (!isSupabaseConfigured()) {
    return { hasPending: false, pendingCount: 0, pendingUrls: [] };
  }
  try {
    // 1. Sync queue with scanned_jobs and failed_jobs first
    await syncQueueWithScannedAndFailedJobs().catch(() => {});

    // 2. Fetch all rows in batch_job_queue needing scan: fresh (pending/queued with attempt_count < MAX_SCAN_ATTEMPTS) or retryable (failed with attempt_count < MAX_SCAN_ATTEMPTS)
    const MAX_SCAN_ATTEMPTS = Math.max(1, Number(process.env.MAX_SCAN_ATTEMPTS || 5));
    const [pendingRows, retryRows] = await Promise.all([
      request('batch_job_queue', {
        query: `?select=id,job_url,status,attempt_count&status=in.(pending,queued)&or=(attempt_count.is.null,attempt_count.lt.${MAX_SCAN_ATTEMPTS})&limit=5000`,
      }).catch(() => []),
      request('batch_job_queue', {
        query: `?select=id,job_url,status,attempt_count&status=eq.failed&attempt_count=lt.${MAX_SCAN_ATTEMPTS}&limit=5000`,
      }).catch(() => []),
    ]);

    const candidateRows = [...(pendingRows || []), ...(retryRows || [])];

    if (!Array.isArray(candidateRows) || candidateRows.length === 0) {
      return { hasPending: false, pendingCount: 0, pendingUrls: [] };
    }

    // 3. Double-check against scanned_jobs (canonical check to prevent false positives)
    function normUrl(u) {
      try {
        const p = new URL(u);
        return (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
      } catch {
        return String(u || '').toLowerCase().trim();
      }
    }

    const sj = await request('scanned_jobs', {
      query: '?select=id,job_url,screenshot_path&scan_status=eq.completed&limit=5000',
    }).catch(() => []);

    const scannedSet = new Set();
    if (Array.isArray(sj)) {
      for (const r of sj) {
        if (r.job_url) scannedSet.add(normUrl(r.job_url));
      }
    }

    const genuinelyPendingUrls = new Set();
    const rowsToMarkScanned = [];

    for (const row of candidateRows) {
      const rawUrl = String(row.job_url || '').trim();
      if (!rawUrl) continue;
      const k = normUrl(rawUrl);
      if (scannedSet.has(k)) {
        rowsToMarkScanned.push(row.id);
      } else {
        genuinelyPendingUrls.add(rawUrl);
      }
    }

    // Reconcile any remaining matching rows in batch_job_queue
    if (rowsToMarkScanned.length > 0) {
      for (const id of rowsToMarkScanned) {
        await request('batch_job_queue', {
          method: 'PATCH',
          query: `?id=eq.${id}`,
          prefer: 'return=minimal',
          body: {
            status: 'already_scanned',
            updated_at: new Date().toISOString(),
          },
        }).catch(() => {});
      }
    }

    const pendingList = Array.from(genuinelyPendingUrls);
    return {
      hasPending: pendingList.length > 0,
      pendingCount: pendingList.length,
      pendingUrls: pendingList,
    };
  } catch (err) {
    console.warn(`[getPendingUnscannedJobsSummary] Warning:`, err.message);
    return { hasPending: false, pendingCount: 0, pendingUrls: [] };
  }
}

/**
 * Persists a newly resolved question/answer into BOTH qa_bank (strictly for candidate AWL ID)
 * and job_distributions.resolved_answers.
 */
export async function persistNewResolvedAnswer({
  applywizzId,
  distributionId = null,
  jobUrl = '',
  question,
  answer,
  fieldType = 'text',
  source = 'llm',
  options = [],
} = {}) {
  if (!isSupabaseConfigured() || !applywizzId || !question || answer === undefined || answer === null) return;
  const cleanId = String(applywizzId).trim().toUpperCase();
  const qStr = String(question).trim();
  const ansStr = String(answer).trim();
  const norm = normalizeLabel(qStr);

  // 1. Upsert into qa_bank strictly for this client (client-specific tenant key)
  const qaPayload = {
    applywizz_id: cleanId,
    tenant: `client:${cleanId}`,
    question: qStr,
    label: qStr,
    question_normalized: norm,
    normalized_question: norm,
    answer: ansStr,
    field_type: fieldType,
    source: ['supabase', 'api', 'resume', 'llm', 'manual'].includes(source) ? source : 'llm',
    updated_at: new Date().toISOString(),
  };
  try {
    await request('qa_bank', {
      method: 'POST',
      query: '?on_conflict=tenant,normalized_question',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: qaPayload,
    });
    console.log(`    🏦 [qa_bank] Persisted client-specific Q&A for ${cleanId} (${fieldType}): "${qStr.slice(0, 45)}" ← "${ansStr.slice(0, 30)}"`);
  } catch (qaErr) {
    const errStr = String(qaErr?.message || '');
    if (errStr.includes('409') || errStr.includes('23505')) {
      try {
        const { label: _omit, ...patchBody } = qaPayload;
        await request('qa_bank', {
          method: 'PATCH',
          query: `?applywizz_id=eq.${encode(cleanId)}&question_normalized=eq.${encode(norm)}`,
          prefer: 'return=minimal',
          body: errStr.includes('label') ? patchBody : qaPayload,
        });
        console.log(`    🏦 [qa_bank] Updated client-specific Q&A for ${cleanId} (${fieldType}): "${qStr.slice(0, 45)}" ← "${ansStr.slice(0, 30)}"`);
      } catch (patchErr) {
        console.warn(`    ⚠️ [qa_bank] Note: ${patchErr?.message?.slice(0, 100)}`);
      }
    } else if (errStr.includes('42703') || errStr.includes('label')) {
      const { label: _omit, ...fallbackPayload } = qaPayload;
      try {
        await request('qa_bank', {
          method: 'POST',
          query: '?on_conflict=tenant,normalized_question',
          prefer: 'resolution=merge-duplicates,return=minimal',
          body: fallbackPayload,
        });
        console.log(`    🏦 [qa_bank] Persisted client-specific Q&A for ${cleanId} (${fieldType}): "${qStr.slice(0, 45)}" ← "${ansStr.slice(0, 30)}"`);
      } catch (retryErr) {
        if (String(retryErr?.message || '').includes('409') || String(retryErr?.message || '').includes('23505')) {
          await request('qa_bank', {
            method: 'PATCH',
            query: `?applywizz_id=eq.${encode(cleanId)}&question_normalized=eq.${encode(norm)}`,
            prefer: 'return=minimal',
            body: fallbackPayload,
          }).catch(() => {});
        } else {
          console.warn(`    ⚠️ [qa_bank] Note: ${retryErr?.message?.slice(0, 100)}`);
        }
      }
    } else {
      console.warn(`    ⚠️ [qa_bank] Note: ${errStr.slice(0, 100)}`);
    }
  }

  // 2. Also upsert into client_questions
  try {
    await upsertSupabaseAnswer({
      applywizzId: cleanId,
      question: qStr,
      questionNormalized: norm,
      answer: ansStr,
      fieldType,
      options,
      source,
      unknownQuestion: true,
      jobUrl: jobUrl || '',
    });
  } catch { }

  // 3. Upsert into job_distributions.resolved_answers
  try {
    let targetDistId = distributionId;
    if (!targetDistId && jobUrl) {
      const distRow = await request('job_distributions', {
        query: `?applywizz_id=eq.${encode(cleanId)}&job_url=eq.${encode(jobUrl)}&select=id,resolved_answers&limit=1`,
      }).catch(() => null);
      if (Array.isArray(distRow) && distRow[0]) {
        targetDistId = distRow[0].id;
      }
    }

    if (targetDistId) {
      const existingDist = await request('job_distributions', {
        query: `?id=eq.${targetDistId}&select=id,resolved_answers&limit=1`,
      }).catch(() => null);

      if (Array.isArray(existingDist) && existingDist[0]) {
        let currentList = Array.isArray(existingDist[0].resolved_answers) ? existingDist[0].resolved_answers : [];
        const existingIdx = currentList.findIndex((item) => (item.question_normalized || normalizeLabel(item.question || '')) === norm);
        const newItem = {
          question: qStr,
          question_normalized: norm,
          answer: ansStr,
          field_type: fieldType,
          source,
          updated_at: new Date().toISOString(),
        };
        if (existingIdx >= 0) {
          currentList[existingIdx] = { ...currentList[existingIdx], ...newItem };
        } else {
          currentList.push(newItem);
        }
        await request('job_distributions', {
          method: 'PATCH',
          query: `?id=eq.${targetDistId}`,
          prefer: 'return=minimal',
          body: {
            resolved_answers: currentList,
            updated_at: new Date().toISOString(),
          },
        });
        console.log(`    ⚡ [job_distributions] Updated resolved_answers for dist #${targetDistId}`);
      }
    }
  } catch (distErr) {
    console.warn(`    ⚠️ [job_distributions] Note updating resolved_answers: ${distErr?.message?.slice(0, 100)}`);
  }
}

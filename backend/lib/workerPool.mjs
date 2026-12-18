/**
 * workerPool.mjs — 3-Worker Parallel Execution Engine
 *
 * Runs up to N (default 3) workers concurrently:
 * - Each worker processes an (applywizz_id, job_url) task.
 * - Isolated browser context & client profile per worker.
 * - Form schema caching in Supabase:
 *   - Unique links: scans & persists form schema to Supabase (job_form_schemas).
 *   - Repeat links: loads cached schema & pre-resolves candidate answers prior to filling.
 * - Updates batch_job_queue and applications tables in Supabase in real-time.
 */

import { chromium } from './stealthBrowser.mjs';
import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { scanForm, slugify } from './scanner.mjs';
import { normalizeWorkdayLocaleUrl } from './applicationHistory.mjs';
import { fillForm } from './engine.mjs';
import { loadProfile, generatePlan, pickResume } from './planner.mjs';
import { extractJDText, detectATS, validateWorkdayUrl, extractWorkdayCompanyName, extractJobRoleFromDom, isWorkdayWizardVisible, isWorkdayAlreadyApplied } from './discovery.mjs';
import { inferStandardOptions } from './workdayScanHarvest.mjs';
import { resolveCompanyEmail, stripWorkdayQuestionLabel, parseAddress } from './applyWizzClient.mjs';
import { normalizeLabel } from './qaStore.mjs';
import { checkAndPreResolveJobForClient, recordDiscoveredJobForm, bulkPreResolveForJobUrl } from './jobFormCache.mjs';
import { upsertSupabaseApplication, updateQueueTaskStatus, leaseNextQueueTask, leaseSpecificQueueTask, fetchPendingTasksForActiveCAs, getBatchQueueStats, updateWorkerStatus, getActiveCaCandidateIds, getTotalApplicationCountForCandidates, uploadStorageScreenshot, getActiveOperators, logAutomationTrace } from './supabaseClient.mjs';
import { isGlobalStopRequested, isSubmitStopRequested, isScanStopRequested, setGlobalStop, registerActiveBrowser, unregisterActiveBrowser, registerWorkerContext, unregisterWorkerContext, acquireBrowserSlot, releaseBrowserSlot, acquireBrowserLaunchLock, cleanupOrphanChromeProcesses, markBrowserReachedReview, hasBrowserReachedReview, triggerScannerCrashFallback, LEAN_CHROMIUM_ARGS } from './browserLifecycle.mjs';
import { acquireSharedTab } from './sharedBrowserPool.mjs';
import { isSkippableUnimportantLabel, hasRequiredSignal } from './scanFieldFilter.mjs';
import { canExecuteWorkers } from '../config/envConfig.mjs';
import { createClient } from '@supabase/supabase-js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

const MAX_DEAD_URLS = 500;
const MAX_TASK_ATTEMPTS = 500;
const DEAD_JOB_URLS = new Set();
const TASK_ATTEMPTS = new Map();

function addBoundedDeadUrl(url) {
  DEAD_JOB_URLS.add(url);
  while (DEAD_JOB_URLS.size > MAX_DEAD_URLS) {
    const oldest = DEAD_JOB_URLS.values().next().value;
    DEAD_JOB_URLS.delete(oldest);
  }
}

function setBoundedTaskAttempt(key, val) {
  if (TASK_ATTEMPTS.has(key)) TASK_ATTEMPTS.delete(key);
  TASK_ATTEMPTS.set(key, val);
  while (TASK_ATTEMPTS.size > MAX_TASK_ATTEMPTS) {
    const oldest = TASK_ATTEMPTS.keys().next().value;
    TASK_ATTEMPTS.delete(oldest);
  }
}

async function purgeDeadJobUrlAcrossQueue(jobUrl, workerId, screenshotUrl = null) {
  addBoundedDeadUrl(jobUrl);
  console.log(`   🚫 [${workerId}] Purging dead job URL from queue for ALL clients: "${jobUrl}"`);
  try {
    const { purgeDeadJobUrlFromQueue } = await import('./supabaseClient.mjs');
    const expiredReason = `Link Expired: The page you are looking for doesn't exist [step: Link Expired]${screenshotUrl ? ` [screenshot: ${screenshotUrl}]` : ''}`;
    await purgeDeadJobUrlFromQueue(jobUrl, { expiredReason, screenshotUrl });
  } catch (err) {
    console.log(`   ⚠️ [${workerId}] Queue purge notice: ${err.message}`);
  }
}

function findFilePath(relPath) {
  const candidates = [
    resolve(process.cwd(), relPath),
    resolve(__dirname, '..', relPath),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

let workerPoolStopRequested = false;
export function setWorkerPoolStop(val) {
  workerPoolStopRequested = Boolean(val);
  if (!val) {
    setGlobalStop(false);
  }
}
export function getWorkerPoolStop(workerId = '') {
  if (isGlobalStopRequested() || workerPoolStopRequested) return true;
  const w = String(workerId).toLowerCase();
  if (w.startsWith('submitting')) {
    return isSubmitStopRequested();
  }
  if (w.startsWith('scanning') || w.startsWith('resolving')) {
    return isScanStopRequested();
  }
  return isSubmitStopRequested() && isScanStopRequested();
}

export async function isWorkerPoolStopRequested(workerId = '') {
  if (getWorkerPoolStop(workerId)) return true;
  if (String(process.env.IGNORE_CLOUD_SIGNALS || '').trim().toLowerCase() === 'true') {
    return false;
  }
  try {
    const { getBotControl } = await import('./supabaseClient.mjs');
    const bc = await getBotControl().catch(() => null);
    if (bc?.stop_requested || bc?.last_action_requested === 'stop' || bc?.last_action_requested === 'stop_all' || bc?.last_action_requested === 'stop_pipeline') return true;
    const w = String(workerId).toLowerCase();
    if (w.startsWith('submitting')) {
      if (bc?.submit_stop_requested || bc?.last_action_requested === 'stop_submit' || bc?.submit_status === 'stopping') return true;
    } else if (w.startsWith('scanning') || w.startsWith('resolving')) {
      if (bc?.scan_stop_requested || bc?.last_action_requested === 'stop_scan' || bc?.scan_status === 'stopping') return true;
    }
  } catch {}
  return false;
}

/**
 * Index pre-resolved answers from job_distributions into profile for direct Tier 0 filling.
 */
export function indexResolvedAnswers(profile, rawAnswersList) {
  if (!profile || !rawAnswersList) return 0;
  profile._resolvedAnswersJson = Array.isArray(rawAnswersList) ? rawAnswersList : [];
  profile._resolvedAnswersMap = profile._resolvedAnswersMap || new Map();
  profile._supabaseQa = profile._supabaseQa || {};
  profile._answerCache = profile._answerCache || new Map();

  let count = 0;
  if (Array.isArray(rawAnswersList)) {
    for (const item of rawAnswersList) {
      if (!item) continue;
      const ans = item.answer ?? item.value;
      if (ans === undefined || ans === null) continue;
      const rawQ = String(item.question || item.label || item.question_label || '').trim();
      const normQ = item.question_normalized || normalizeLabel(rawQ);
      const strippedQ = normalizeLabel(stripWorkdayQuestionLabel(rawQ));

      const entry = {
        answer: ans,
        item,
        rawQ,
        normQ,
        strippedQ,
      };

      if (rawQ) {
        profile._resolvedAnswersMap.set(rawQ, entry);
        profile._resolvedAnswersMap.set(rawQ.toLowerCase(), entry);
        profile._supabaseQa[rawQ] = ans;
        profile._answerCache.set(rawQ, ans);
      }
      if (normQ) {
        profile._resolvedAnswersMap.set(normQ, entry);
        profile._supabaseQa[normQ] = ans;
        profile._answerCache.set(normQ, ans);
      }
      if (strippedQ) {
        profile._resolvedAnswersMap.set(strippedQ, entry);
        profile._supabaseQa[strippedQ] = ans;
        profile._answerCache.set(strippedQ, ans);
      }
      count++;
    }
  } else if (typeof rawAnswersList === 'object') {
    for (const [q, a] of Object.entries(rawAnswersList)) {
      if (a === undefined || a === null) continue;
      const rawQ = String(q).trim();
      const normQ = normalizeLabel(rawQ);
      const strippedQ = normalizeLabel(stripWorkdayQuestionLabel(rawQ));
      const entry = { answer: a, rawQ, normQ, strippedQ };
      profile._resolvedAnswersMap.set(rawQ, entry);
      profile._resolvedAnswersMap.set(rawQ.toLowerCase(), entry);
      profile._resolvedAnswersMap.set(normQ, entry);
      profile._resolvedAnswersMap.set(strippedQ, entry);
      profile._supabaseQa[rawQ] = a;
      profile._supabaseQa[normQ] = a;
      profile._supabaseQa[strippedQ] = a;
      profile._answerCache.set(rawQ, a);
      profile._answerCache.set(normQ, a);
      profile._answerCache.set(strippedQ, a);
      count++;
    }
  }
  // Hydrate profile.personal identity facts if missing
  profile.personal = profile.personal || {};
  const entries = Array.isArray(rawAnswersList)
    ? rawAnswersList.map((item) => ({ q: item?.question || item?.label || item?.question_label || '', a: item?.answer ?? item?.value }))
    : Object.entries(rawAnswersList || {}).map(([q, a]) => ({ q, a }));

  for (const { q, a } of entries) {
    if (!a) continue;
    const cleanQ = String(q).trim();
    const strVal = String(a).trim();
    if (/^first\s*name/i.test(cleanQ) && !profile.personal.first_name) {
      profile.personal.first_name = strVal;
    }
    if (/^last\s*name/i.test(cleanQ) && !profile.personal.last_name) {
      profile.personal.last_name = strVal;
    }
    if (/^email\b/i.test(cleanQ) && !profile.personal.email) {
      profile.personal.email = strVal;
    }
    if (/^(phone|mobile|cell)\b/i.test(cleanQ) && !profile.personal.phone) {
      const digits = strVal.replace(/\D/g, '');
      if (digits.length >= 7) {
        profile.personal.phone = strVal;
      }
    }
    if (/^address\s*(line\s*1)?/i.test(cleanQ)) {
      if (!profile.personal.address_line_1) profile.personal.address_line_1 = strVal;
      if (!profile.personal.address_line1) profile.personal.address_line1 = strVal;
    }
    if (/^city\b/i.test(cleanQ) && !profile.personal.city) {
      profile.personal.city = strVal;
    }
    if (/^state\b/i.test(cleanQ) && !profile.personal.state) {
      profile.personal.state = strVal;
    }
    if (/^(postal|zip)\s*code/i.test(cleanQ) && !profile.personal.postal_code) {
      profile.personal.postal_code = strVal;
    }

    // Hydrate profile.experience facts from pre-resolved answers
    profile.experience = profile.experience || {};
    if (/job\s*title/i.test(cleanQ) && !profile.experience.current_title) {
      profile.experience.current_title = strVal;
      profile.experience.role = strVal;
    }
    if (/^company/i.test(cleanQ) && !profile.experience.current_company) {
      profile.experience.current_company = strVal;
      profile.experience.company = strVal;
    }
    if (/^location\b/i.test(cleanQ) && !profile.experience.location) {
      profile.experience.location = strVal;
    }

    // Hydrate profile.education facts from pre-resolved answers
    profile.education = profile.education || {};
    if (/school\s*or\s*university|^school$/i.test(cleanQ) && !profile.education.university) {
      profile.education.university = strVal;
    }
    if (/^degree\b/i.test(cleanQ) && !profile.education.degree) {
      profile.education.degree = strVal;
    }
    if (/field\s*of\s*study|^major$/i.test(cleanQ) && !profile.education.major) {
      profile.education.major = strVal;
      profile.education.field_of_study_hierarchy = [strVal];
    }

    // Hydrate profile.eeo facts from pre-resolved answers
    profile.eeo = profile.eeo || {};
    if (/\bgender\b/i.test(cleanQ) && !profile.eeo.gender) {
      profile.eeo.gender = strVal;
    }
    if (/\b(race|ethnicity)\b/i.test(cleanQ) && !profile.eeo.race) {
      profile.eeo.race = strVal;
    }
    if (/\bveteran\b/i.test(cleanQ) && !profile.eeo.veteran_status) {
      profile.eeo.veteran_status = strVal;
    }
    if (/hispanic|latino/i.test(cleanQ) && !profile.eeo.hispanic_latino) {
      profile.eeo.hispanic_latino = strVal;
    }
    if (/disability/i.test(cleanQ) && !profile.eeo.disability) {
      profile.eeo.disability = strVal;
    }
  }

  return count;
}

/**
 * Execute a single job application task within an isolated worker context.
 */
export async function executeWorkerTask({
  task,
  workerId = 'worker_1',
  taskIndex = 1,
  totalTasks = 1,
  options = {},
}) {
  const {
    headless = (process.env.NODE_ENV === 'production' || process.env.RAILWAY_ENVIRONMENT) ? true : (process.env.HEADLESS !== 'false'),
    dryRun = false,
    confirmSubmit = !dryRun,
    defaultPassword = process.env.WORKDAY_PASSWORD || '',
    allowedCandidateIds = null,
  } = options;

  const isScanTask = Boolean(options.isClusterBlueprint || options.isScanOnly || task.isScanOnly || task.isClusterBlueprint);
  const isApprovedForSubmission = !isScanTask && (task.status === 'approved_for_submission' || task.status === 'approved_by_ca' || task.status === 'queued_for_submission');
  const effectiveConfirmSubmit = isScanTask ? false : (isApprovedForSubmission ? true : confirmSubmit);
  const isDirectSubmission = !isScanTask && Boolean(task.isDirectSubmission || options.isDirectSubmission || options.isSubmissionOnly || isApprovedForSubmission);
  const currentAttempt = Number(task.currentAttempt || options.currentAttempt || 1);
  const maxAttempts = Number(task.maxAttempts || options.maxAttempts || 10);
  const isFinalAttempt = Boolean(task.isFinalAttempt ?? options.isFinalAttempt ?? (currentAttempt >= maxAttempts));

  const applywizzId = task.applywizzId || task.applywizz_id || task.candidateId || '';
  const rawJobUrl = task.jobUrl || task.job_url || task.url || '';
  const jobUrl = String(rawJobUrl).replace(/\s+/g, '').trim();
  const taskId = task.taskId || task.task_id || options.taskId || '';
  const queueTaskId = task.queueTaskId || task.queue_task_id || task.id || '';
  const company = task.company || extractWorkdayCompanyName(jobUrl);

  if (process.env.VERBOSE_LOGS === 'true') {
    console.log(`[${workerId}] [${taskIndex}/${totalTasks}] Task for ${applywizzId} @ ${company}`);
  }

  if (!canExecuteWorkers()) {
    console.warn(`   🛑 [${workerId}] Local execution blocked: Railway is running in production. (Set RUN_LOCAL_WORKERS=true in .env.development to enable).`);
    return { status: 'skipped', error: 'Local execution blocked to protect Railway workers' };
  }

  if (await isWorkerPoolStopRequested(workerId)) {
    console.log(`   🛑 [${workerId}] Stop requested! Aborting task execution.`);
    return { status: 'stopped', error: 'Stopped by user' };
  }

  // Ensure application record exists in Supabase so trace events are linked to the application ID
  let liveApplicationId = null;
  try {
    const initApp = await upsertSupabaseApplication({
      applywizzId,
      jobUrl,
      company,
      roleTitle: 'Workday Application',
      status: isApprovedForSubmission ? 'in_progress' : 'in_progress',
    });
    if (initApp?.id) liveApplicationId = initApp.id;
  } catch {}

  const appLog = (stepIndex, msg) => {
    logAutomationTrace({
      applicationId: liveApplicationId,
      applywizzId,
      stepIndex,
      message: `[${workerId}] ${msg}`
    }).catch(() => {});
  };

  appLog(1, `Supabase: Fetched queue task ${queueTaskId ? `(${queueTaskId.slice(0, 8)})` : ''} for candidate ${applywizzId}. Initializing worker session.`);

  // 1. Validate Workday URL
  const check = validateWorkdayUrl(jobUrl);
  if (!check.valid) {
    console.error(`   ❌ [${workerId}] Invalid Workday URL: ${check.reason}`);
    appLog(1, `Validation Error: Invalid Workday URL: ${check.reason}`);
    if (queueTaskId) await updateQueueTaskStatus(queueTaskId, { status: 'failed', errorMessage: check.reason });
    return { status: 'invalid_url', error: check.reason };
  }

  if (DEAD_JOB_URLS.has(jobUrl)) {
    console.log(`   ⚡ [${workerId}] Skipping ${applywizzId} for "${jobUrl}" — URL verified dead/expired for all clients.`);
    const expiredReason = 'Link Expired: The page you are looking for doesn\'t exist [step: Link Expired]';
    appLog(1, `Job URL Expired: "${jobUrl.slice(0, 60)}" confirmed dead across all candidates.`);
    if (queueTaskId) {
      await updateQueueTaskStatus(queueTaskId, { status: 'failed', errorMessage: expiredReason });
    }
    await upsertSupabaseApplication({
      applywizzId,
      jobUrl,
      company,
      roleTitle: 'Workday Application',
      status: 'failed',
      failureReason: expiredReason,
      stoppedAtStep: 'Link Expired',
    }).catch(() => {});
    return { status: 'failed', reason: 'Link Expired' };
  }

  // 2. Load isolated Client Profile for this applywizzId
  let profile;
  try {
    const profilePath = findFilePath('config/profile.yml');
    profile = await loadProfile(existsSync(profilePath) ? profilePath : null, { applywizzId });
    profile._applyWizzId = applywizzId;
    profile._canonicalJobUrl = jobUrl;
    profile._jobUrl = jobUrl;
    profile._isScanOnly = isScanTask;
    profile._isClusterBlueprint = Boolean(options.isClusterBlueprint || task.isClusterBlueprint);
    profile._stage = isScanTask ? 'scanning' : (isDirectSubmission ? 'submitting' : 'resolving');
    profile._isDirectSubmission = isDirectSubmission;
    profile._applicationId = liveApplicationId;
    profile._onLog = (stepIndex, msg) => appLog(stepIndex, msg);
    if (company) profile._company = company;
  } catch (err) {
    console.error(`   ❌ [${workerId}] Failed to load profile for ${applywizzId}: ${err.message}`);
    appLog(1, `Supabase Profile Error: Failed loading profile for ${applywizzId}: ${err.message}`);
    if (queueTaskId) await updateQueueTaskStatus(queueTaskId, { status: 'failed', errorMessage: err.message });
    return { status: 'profile_load_failed', error: err.message };
  }

  // 3. Resolve Workday credentials STRICTLY from clients table for this candidate's AWL ID
  const cleanCandidateAwlId = String(applywizzId || '').replace(/["'\\[\]]/g, '').trim().toUpperCase();
  const { getClientRecordByAwlId, loadSupabaseClientSnapshot } = await import('./supabaseClient.mjs');
  let candidateDbClient = task?.dbClient || (await getClientRecordByAwlId(cleanCandidateAwlId));

  if (!candidateDbClient?.company_email || !String(candidateDbClient.company_email).trim()) {
    const strictAuthErr = `[STRICT AUTH GUARD] Failed submission: No company_email found in clients table for candidate "${applywizzId}" (${cleanCandidateAwlId}). Refusing to authenticate with unverified/mock credentials.`;
    console.error(`   ❌ [${workerId}] ${strictAuthErr}`);
    throw new Error(strictAuthErr);
  }

  const workdayEmail = String(candidateDbClient.company_email).trim().toLowerCase();

  // Enforce candidate's company_email on all profile contact fields
  profile._dbClient = candidateDbClient;
  profile.personal = profile.personal || {};
  profile.personal.email = workdayEmail;
  profile.personal.company_email = workdayEmail;
  profile.email = workdayEmail;
  if (candidateDbClient.first_name) profile.personal.first_name = candidateDbClient.first_name;
  if (candidateDbClient.last_name) profile.personal.last_name = candidateDbClient.last_name;
  const rawCandidateMobile = candidateDbClient.mobile_number || candidateDbClient.phone || '';
  let cleanCandidateDigits = String(rawCandidateMobile).replace(/\D/g, '').slice(-10);
  if (!cleanCandidateDigits || cleanCandidateDigits.length < 7 || cleanCandidateDigits === '5102662606') {
    try {
      const { ensureClientResumeFromApplyWizz } = await import('./applyWizzResume.mjs');
      const rPath = profile._resumePath || await ensureClientResumeFromApplyWizz(profile);
      if (rPath) {
        const { loadResumeText } = await import('./resumeParser.mjs');
        const text = profile._resumeText || await loadResumeText(rPath);
        if (text) {
          const { extractContactFromResumeText } = await import('./clientContact.mjs');
          const contact = extractContactFromResumeText(text);
          const digits = String(contact?.phone || '').replace(/\D/g, '').slice(-10);
          if (digits.length >= 7 && digits !== '5102662606') {
            cleanCandidateDigits = digits;
            console.log(`  📞 [Phone Recovery] Extracted missing phone for candidate ${candidateDbClient.applywizz_id || profile._applyWizzId} from resume: ${cleanCandidateDigits}`);
            if (supabase && (candidateDbClient.applywizz_id || profile._applyWizzId)) {
              const awl = candidateDbClient.applywizz_id || profile._applyWizzId;
              await supabase.from('clients').update({
                mobile_number: cleanCandidateDigits,
                phone: cleanCandidateDigits,
              }).eq('applywizz_id', awl);
              console.log(`  💾 [Phone Recovery] Persisted extracted phone ${cleanCandidateDigits} into Supabase clients table for ${awl}`);
            }
          }
        }
      }
    } catch (phoneErr) {
      console.warn(`  ⚠️ Phone recovery notice: ${phoneErr.message}`);
    }
  }
  if (cleanCandidateDigits.length >= 7) {
    profile.personal.phone = cleanCandidateDigits;
    profile.personal.mobile_number = cleanCandidateDigits;
    profile.phone = cleanCandidateDigits;
  }
  if (candidateDbClient.client_name) {
    profile.name = candidateDbClient.client_name;
    profile.personal.full_name = candidateDbClient.client_name;
  }

  // Hydrate candidate's genuine Address, Experience, Education, and EEO from Supabase clients table
  const rawInfo = candidateDbClient?.raw_profile_json?.additional_information || {};
  const rawClient = candidateDbClient?.raw_profile_json?.client || {};

  const fullAddr = String(rawInfo.full_address || candidateDbClient.full_address || '').trim();
  if (fullAddr) {
    profile.personal.full_address = fullAddr;
    try {
      const parsed = parseAddress(fullAddr);
      if (parsed.address_line1) profile.personal.address_line1 = parsed.address_line1;
      if (parsed.city) profile.personal.city = parsed.city;
      if (parsed.state) profile.personal.state = parsed.state;
      if (parsed.postal_code) profile.personal.postal_code = parsed.postal_code;
      if (parsed.country) profile.personal.country = parsed.country;
    } catch {}
    if (!profile.personal.address_line1) profile.personal.address_line1 = fullAddr;
  }
  if (rawInfo.state_of_residence) profile.personal.state = rawInfo.state_of_residence;
  if (candidateDbClient.state) profile.personal.state = profile.personal.state || candidateDbClient.state;
  if (candidateDbClient.city) profile.personal.city = profile.personal.city || candidateDbClient.city;
  if (candidateDbClient.country) profile.personal.country = profile.personal.country || candidateDbClient.country;

  const rawZipOrCountry = String(rawInfo.zip_or_country || '').trim();
  if (rawZipOrCountry) {
    if (/^\d{5}/.test(rawZipOrCountry)) {
      profile.personal.postal_code = rawZipOrCountry;
    } else if (/united states|usa|india|canada|mexico|kingdom|uk/i.test(rawZipOrCountry)) {
      profile.personal.country = rawZipOrCountry;
    }
  }
  if (rawInfo.date_of_birth) profile.personal.date_of_birth = rawInfo.date_of_birth;

  // Work Experience — Strictly from authenticated candidate's record
  profile.experience = profile.experience || {};
  if (candidateDbClient.latest_company) profile.experience.current_company = candidateDbClient.latest_company;
  if (candidateDbClient.latest_job_title) profile.experience.current_title = candidateDbClient.latest_job_title;
  if (candidateDbClient.latest_job_location) profile.experience.location = candidateDbClient.latest_job_location;
  if (candidateDbClient.currently_working !== undefined && candidateDbClient.currently_working !== null) {
    profile.experience.currently_working = Boolean(candidateDbClient.currently_working);
  }
  if (candidateDbClient.work_from) profile.experience.from_date = candidateDbClient.work_from;
  if (candidateDbClient.work_to) profile.experience.to_date = candidateDbClient.work_to;

  // Education — Strictly from authenticated candidate's record
  profile.education = profile.education || {};
  if (candidateDbClient.university_or_school) profile.education.university = candidateDbClient.university_or_school;
  if (candidateDbClient.degree) profile.education.degree = candidateDbClient.degree;
  if (candidateDbClient.field_of_study) profile.education.major = candidateDbClient.field_of_study;
  if (candidateDbClient.graduation_year) profile.education.to_year = candidateDbClient.graduation_year;
  if (candidateDbClient.gpa) profile.education.gpa = candidateDbClient.gpa;

  // EEO & Voluntary Disclosures — Strictly from authenticated candidate's record
  profile.eeo = profile.eeo || {};
  const candGender = rawInfo.gender || rawClient.gender || candidateDbClient.gender || '';
  if (candGender) {
    profile.eeo.gender = candGender;
    profile.gender = candGender;
  }
  if (rawInfo.race_ethnicity) profile.eeo.race = rawInfo.race_ethnicity;
  if (rawInfo.veteran_status) profile.eeo.veteran_status = rawInfo.veteran_status;
  if (rawInfo.disability_status) profile.eeo.disability_status = rawInfo.disability_status;
  if (rawInfo.is_hispanic_latino) profile.eeo.hispanic_latino = rawInfo.is_hispanic_latino;

  // Wire authentic client resume URL & context from Supabase clients table
  const authenticResumeUrl = candidateDbClient.resume_url
    || rawInfo.resume_url
    || rawInfo.resume_path
    || rawClient.resume_url
    || rawClient.resume_path
    || '';
  if (authenticResumeUrl) {
    profile._resumeUrl = authenticResumeUrl;
    profile.resume_url = authenticResumeUrl;
  }
  profile._applyWizzId = applywizzId;
  profile.applywizz_id = applywizzId;
  profile._applyWizzClientContext = candidateDbClient.raw_profile_json || { additional_information: rawInfo, client: rawClient };

  // Mobile number fallback across raw profile JSON
  if (!cleanCandidateDigits || cleanCandidateDigits.length < 7) {
    const rawMobile = rawInfo.phone_number || rawInfo.mobile_number || rawInfo.primary_phone || rawClient.phone_number || rawClient.mobile_number || rawClient.callable_phone || '';
    const extraDigits = String(rawMobile).replace(/\D/g, '').slice(-10);
    if (extraDigits.length >= 7) {
      profile.personal.phone = extraDigits;
      profile.personal.mobile_number = extraDigits;
      profile.phone = extraDigits;
    }
  }

  // Pre-fetch/cache candidate authentic resume PDF immediately for Stage 1 scanning and Stage 3 submission
  if (profile._resumeUrl || candidateDbClient.resume_url) {
    try {
      const { getResumePathForApply } = await import('./resumeParser.mjs');
      const cachedResume = await getResumePathForApply(profile, {});
      if (cachedResume) {
        profile._resumePath = cachedResume;
        const { buildDocumentFileName } = await import('./fileNameUtils.mjs');
        profile._resumeFileName = buildDocumentFileName(profile, cachedResume, true);
        console.log(`   📎 [${workerId}] Loaded authentic candidate resume: "${profile._resumeFileName}" (cached: ${basename(cachedResume)})`);
      }
    } catch {}
  }

  const workdayPassword = defaultPassword || process.env.WORKDAY_PASSWORD || 'Applywizz@2026789';

  const expCount = profile.experience?.length || profile.work_experience?.length || 0;
  const skillsCount = profile.skills?.length || 0;
  appLog(2, `Supabase Profile: Loaded candidate record for ${applywizzId} (${workdayEmail}). Indexed ${expCount} job experiences, ${skillsCount} verified skills.`);

  console.log(`   📧 [${workerId}] Using candidate credentials: ${workdayEmail} (Universal Password: ${workdayPassword}) for ${applywizzId}`);

  // Immediately notify Supabase & Frontend dashboard of Active / In-Progress status
  await updateWorkerStatus(workerId, { state: 'in_flight' }).catch(() => {});
  if (queueTaskId) {
    await updateQueueTaskStatus(queueTaskId, { status: 'scanning', workerId }).catch(() => {});
  }
  await upsertSupabaseApplication({
    applywizzId,
    jobUrl,
    company,
    roleTitle: profile._roleTitle || profile._jobTitle || 'Workday Application',
    status: 'in_progress',
  }).catch(() => {});

  // Update status in job_distributions to 'applying' (ONLY for genuine submission workers, never for scan blueprints)
  if (!options.isClusterBlueprint && !options.isScanOnly && isApprovedForSubmission) {
    try {
      const { markJobDistributionApplying } = await import('./supabaseClient.mjs');
      await markJobDistributionApplying({ applywizzId, jobUrl, workerId });
    } catch {}
  }

  // 4. Check Job Form Cache in Supabase (Duplicate Link Detection & Pre-Resolved Cell)
  // 4. Check Job Form Cache & Pre-Resolved JSON from job_distributions
  let cacheHit = false;
  let cacheResult = null;
  const queuePreResolved = task.resolved_answers || task.resolvedAnswers || task.pre_resolved_answers || task.preResolvedAnswers;
  if (queuePreResolved && (Array.isArray(queuePreResolved) ? queuePreResolved.length > 0 : (typeof queuePreResolved === 'object' && Object.keys(queuePreResolved).length > 0))) {
    cacheHit = true;
    const loadedCount = indexResolvedAnswers(profile, queuePreResolved);
    appLog(3, `Pre-Resolved JSON HIT: Loaded ${loadedCount} answers from job_distributions for instant fill.`);
    console.log(`   ⚡ [${workerId}] Pre-Resolved JSON Hit: ${loadedCount} answers loaded from job_distributions for instant fill.`);
  } else {
    // Also load pre-resolved answers from job_distributions table
    try {
      const { getResolvedAnswers, getResolvedAnswersById } = await import('./supabaseClient.mjs');
      let distData = null;
      if (task.distributionId || task.distribution_id || task.id) {
        distData = await getResolvedAnswersById(task.distributionId || task.distribution_id || task.id);
      }
      if (!distData && applywizzId && jobUrl) {
        distData = await getResolvedAnswers(applywizzId, jobUrl);
      }
      const rawList = distData?.resolved_answers || distData?.resolved_answers_json;
      if (rawList && (Array.isArray(rawList) ? rawList.length > 0 : (typeof rawList === 'object' && Object.keys(rawList).length > 0))) {
        cacheHit = true;
        const loadedCount = indexResolvedAnswers(profile, rawList);
        console.log(`   ⚡ [Worker ${workerId}] Loaded ${loadedCount} pre-resolved answers from job_distributions for ${applywizzId}!`);
      }
    } catch (err) {
      console.warn(`   ⚠️ [Worker ${workerId}] Warning loading pre-resolved answers: ${err.message}`);
    }

    try {
      cacheResult = await checkAndPreResolveJobForClient({ jobUrl, profile });
      cacheHit = cacheResult.hit;
      if (cacheHit) {
        appLog(3, `Supabase Cache HIT: Stored form structure loaded for ${company || 'Workday'}. Pre-resolved answers mapped.`);
        console.log(`   ⚡ [${workerId}] Cache Hit: Stored form structure loaded from Supabase.`);
      } else {
        appLog(3, `Supabase Cache: First encounter for ${company || 'Workday'}. Form fields will be scanned & cached.`);
        console.log(`   🔍 [${workerId}] Cache Miss: First time encountering this job. Form will be scanned & cached.`);
      }
    } catch (err) {
      console.log(`   ⚠️ [${workerId}] Form cache check skipped: ${err.message}`);
    }
  }

  // 5. Launch isolated Playwright browser context (dynamically sized to match active workers and env)
  cleanupOrphanChromeProcesses();
  await acquireBrowserSlot(workerId);
  let browser = null;
  let context = null;
  let page = null;
  let sharedTabLease = null;
  let roleTitle = profile._roleTitle || profile._jobTitle || 'Workday Application';
  let taskStatus = null;

  const releaseWorkerBrowserOrTab = async () => {
    if (sharedTabLease) {
      await sharedTabLease.release().catch(() => {});
      sharedTabLease = null;
      return;
    }
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      const childProc = typeof browser.process === 'function' ? browser.process() : null;
      unregisterActiveBrowser(browser, workerId);
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      if (childProc && !childProc.killed && typeof childProc.kill === 'function') {
        try { childProc.kill('SIGKILL'); } catch {}
      }
      browser = null;
    }
  };

  try {
    const launchJitterMs = Math.floor(Math.random() * 50) + 10;
    await new Promise((r) => setTimeout(r, launchJitterMs));
    const useSharedPool = process.env.SHARED_BROWSER_POOL !== 'false';
    const workerRole = (options?.isDirectSubmission || task?.isDirectSubmission || String(workerId).includes('submit')) ? 'submit' : 'scan';

    if (useSharedPool) {
      appLog(4, `Playwright: Acquiring shared Chromium tab (1280x900) for ${workdayEmail} (${headless ? 'headless stealth' : 'headed'}).`);
      sharedTabLease = await acquireSharedTab(workerId, {
        headless: Boolean(headless),
        role: workerRole,
        viewport: { width: 1280, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'en-US',
        timezoneId: 'America/New_York',
      });
      browser = sharedTabLease.browser;
      context = sharedTabLease.context;
      page = sharedTabLease.page;
      registerWorkerContext(workerId, {
        browser,
        context,
        page,
        isShared: true,
        release: releaseWorkerBrowserOrTab,
        taskId,
        applywizzId,
      });
    } else {
      appLog(4, `Playwright: Initialized isolated browser context (1280x900) for ${workdayEmail}. Launching ${headless ? 'headless stealth' : 'headed'} Chrome.`);

      for (let launchAttempt = 1; launchAttempt <= 2; launchAttempt++) {
        const releaseLaunchLock = await acquireBrowserLaunchLock(workerId);
        try {
          browser = await chromium.launch({
            headless: Boolean(headless),
            channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || 'chromium',
            args: LEAN_CHROMIUM_ARGS,
          });
          break;
        } catch (launchErr) {
          const isHostResourceError = /EAGAIN|spawn.*EAGAIN|pthread_create|Resource temporarily unavailable|Failed to launch|Target page, context or browser has been closed|Target page|closed|ENOMEM/i.test(launchErr?.message || '');
          console.warn(`⚠️ [${workerId}] Browser launch attempt ${launchAttempt}/2 failed: ${launchErr.message}`);
          if (isHostResourceError) {
            triggerScannerCrashFallback(launchErr.message);
          }
          // Safe cleanup: only reap orphan Chrome if zero active browsers are running
          cleanupOrphanChromeProcesses();
          if (launchAttempt < 2) {
            const retryDelay = isHostResourceError ? (5000 * launchAttempt) + Math.floor(Math.random() * 2000) : 1500;
            await new Promise((r) => setTimeout(r, retryDelay));
          } else {
            throw new Error(`[HOST_RESOURCE_EXHAUSTION] ${launchErr.message}`);
          }
        } finally {
          try { releaseLaunchLock(); } catch {}
        }
      }
      registerActiveBrowser(browser, {
        role: workerRole,
        workerId,
      });
      context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'en-US',
        timezoneId: 'America/New_York',
      });
      await context.clearCookies().catch(() => {});
      await context.clearPermissions().catch(() => {});
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      }).catch(() => {});
      page = await context.newPage();
      registerWorkerContext(workerId, { browser, context, page, taskId, applywizzId });
    }

    // Direct submission is strictly forbidden during scan / blueprint tasks (Stage 1)
    const directSubmit = isDirectSubmission && !isScanTask;
    let status;
    let reviewRecoveryPayload = null;
    let passwordResetPayload = null;
    let scan = null;
    let completionShotUrl = profile?._submissionScreenshotUrl || null;
    if (Array.isArray(task._forcedRequiredSections) && task._forcedRequiredSections.length > 0) {
      profile._forcedRequiredSections = new Set(task._forcedRequiredSections);
    }
    if (task._workRecoveryCompanyRoleOnly) {
      profile._workRecoveryCompanyRoleOnly = true;
    }
    if (Array.isArray(task._reviewValidationErrors) && task._reviewValidationErrors.length > 0) {
      profile._reviewValidationErrors = task._reviewValidationErrors;
    }

    if (directSubmit) {
      appLog(5, `Stage 3 Submission: Direct execution for ${applywizzId} using pre-resolved answers. Skipping Stage 1 scan and Stage 2 plan.`);
      console.log(`   ⚡ [${workerId}] Direct Submission Mode: Skipping scanForm & generatePlan. Filling directly from pre-resolved answers.`);

      const resetReqTime = task.passwordResetRequestedAt || null;
      if (resetReqTime && (Date.now() - resetReqTime < 2 * 60 * 60 * 1000)) {
        console.log(`   🔑 [${workerId}] Application previously requested password reset at ${new Date(resetReqTime).toLocaleTimeString()}. Checking Zoho Mail for delayed email arrival...`);
        try {
          const { checkAndResumeDelayedPasswordReset } = await import('./workdayVerification.mjs');
          const resumeRes = await checkAndResumeDelayedPasswordReset(page, {
            email: workdayEmail,
            password: workdayPassword,
            company,
            jobUrl,
            requestedAt: resetReqTime,
            applywizzId,
            distributionId: task.distribution_id || task.distributionId || task.id,
            taskId: queueTaskId,
          });
          if (resumeRes?.success) {
            console.log(`   🎉 [${workerId}] Successfully resumed and completed password reset via Zoho Mail! Proceeding directly to application.`);
          }
        } catch (resumeErr) {
          console.warn(`   ⚠️ [${workerId}] Note on checking delayed password reset: ${resumeErr.message}`);
        }
      }

      // Pick authentic candidate resume (clients.resume_url -> cached PDF)
      console.log(`   [${workerId}] Preparing authentic candidate resume...`);
      let resumePath = profile._resumePath || null;
      if (!resumePath) {
        const { getResumePathForApply } = await import('./resumeParser.mjs');
        resumePath = await getResumePathForApply(profile, {}).catch(() => null);
      }
      if (!resumePath) {
        const resumesYml = findFilePath('config/resumes.yml');
        if (existsSync(resumesYml)) {
          resumePath = await pickResume('', resumesYml);
        }
      }
      if (resumePath) {
        profile._resumePath = resumePath;
        const { buildDocumentFileName } = await import('./fileNameUtils.mjs');
        profile._resumeFileName = buildDocumentFileName(profile, resumePath, true);
        console.log(`   📎 [${workerId}] Authentic resume file name resolved: "${profile._resumeFileName}"`);
      }

      const plan = {
        company: company || profile._company || 'Workday',
        role: roleTitle || profile._roleTitle || 'Workday Application',
        url: jobUrl,
        answers: profile._resolvedAnswersMap ? Object.fromEntries(profile._resolvedAnswersMap.entries()) : {},
      };

      profile._workerId = workerId;
      profile._onStepChange = (iteration, stepName) => {
        appLog(7 + iteration, `Workday Wizard: Step ${iteration} -> "${stepName}". Auto-filling fields & dispatching form events.`);
        updateWorkerStatus(workerId, {
          state: 'in_flight',
          current_application_id: `${applywizzId} [Step ${iteration}: ${stepName}]`,
          stage: 'submitting',
        }).catch(() => {});
      };

      profile._isScanOnly = false;
      profile._isClusterBlueprint = false;

      // Step D: Fill & Submit directly
      appLog(8, `Workday Wizard: Auto-filling application form steps 1–4 (${company || 'Workday'})...`);
      console.log(`   [${workerId}] Step 4: Filling application...`);
      status = await fillForm(jobUrl, plan, {
        browser,
        context,
        page,
        profile,
        workdayEmail,
        workdayPassword,
        mode: 'signin',
        confirmSubmit: effectiveConfirmSubmit,
        dryRun,
        isBatch: true,
        isScanOnly: false,
        isClusterBlueprint: false,
      });

      if (status && typeof status === 'object') {
        if (status.screenshotUrl) completionShotUrl = status.screenshotUrl;
        if (status.status === 'review_validation_error') {
          reviewRecoveryPayload = status;
        }
        status = status.status || 'unknown';
      }
    } else {
      // Check if password reset was previously requested for this application (< 2 hours ago)
      const resetReqTime = task.passwordResetRequestedAt || null;
      if (resetReqTime && (Date.now() - resetReqTime < 2 * 60 * 60 * 1000)) {
        console.log(`   🔑 [${workerId}] Application previously requested password reset at ${new Date(resetReqTime).toLocaleTimeString()}. Checking Zoho Mail for delayed email arrival...`);
        try {
          const { checkAndResumeDelayedPasswordReset } = await import('./workdayVerification.mjs');
          const resumeRes = await checkAndResumeDelayedPasswordReset(page, {
            email: workdayEmail,
            password: workdayPassword,
            company,
            jobUrl,
            requestedAt: resetReqTime,
            applywizzId,
            distributionId: task.distribution_id || task.distributionId || task.id,
            taskId: queueTaskId,
          });
          if (resumeRes?.success) {
            console.log(`   🎉 [${workerId}] Successfully resumed and completed password reset via Zoho Mail! Proceeding directly to application.`);
          }
        } catch (resumeErr) {
          console.warn(`   ⚠️ [${workerId}] Note on checking delayed password reset: ${resumeErr.message}`);
        }
      }

      // Step A: Scan Form
      appLog(5, `Playwright: Navigated to ${jobUrl.slice(0, 60)}... Scanning DOM inputs, questions, and auth state.`);
      console.log(`   [${workerId}] Step 1: Scanning form fields...`);
      scan = await scanForm(jobUrl, {
        browser,
        context,
        page,
        keepOpen: true,
        workdayEmail,
        workdayPassword,
        mode: 'signin',
        profile,
      });

    // Pre-wizard check: detect if candidate has already applied to this position
    const isAlreadyApplied = Boolean(
      scan.alreadyApplied ||
      scan.reason === 'already_applied' ||
      await isWorkdayAlreadyApplied(page)
    );

    if (isAlreadyApplied) {
      console.log(`   ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED to this job (${company || 'Workday'}). Capturing proof screenshot...`);
      let alreadyShotUrl = null;
      try {
        if (page && !page.isClosed()) {
          await page.evaluate(() => {
            const el = document.querySelector('[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"]') ||
              Array.from(document.querySelectorAll('button, a, div, h1, h2, h3, p')).find(e => /^\s*applied\s*$/i.test(e.textContent || '') || /already applied|application submitted/i.test(e.textContent || ''));
            if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
          }).catch(() => {});
          await page.waitForTimeout(300).catch(() => {});
          const buf = await page.screenshot({ type: 'jpeg', quality: 85 }).catch(() => null);
          if (buf) {
            alreadyShotUrl = await uploadStorageScreenshot('submitted-applications', `${applywizzId}_${Date.now()}_already_applied.jpg`, buf);
          }
        }
      } catch {}

      await releaseWorkerBrowserOrTab();

      if (queueTaskId) {
        await updateQueueTaskStatus(queueTaskId, {
          status: 'already_applied',
          errorMessage: null,
          screenshotPath: alreadyShotUrl,
        });
      }

      const now = new Date().toISOString();
      const distId = task.distribution_id || task.distributionId;
      const { supabase } = await import('./supabaseClient.mjs');
      if (supabase) {
        const distPatch = {
          status: 'already_applied',
          error_message: null,
          application_submitted_screenshot_url: alreadyShotUrl,
          updated_at: now,
        };
        if (distId) {
          try {
            await supabase.from('job_distributions').update(distPatch).eq('id', distId).neq('status', 'submitted').neq('status', 'completed');
          } catch {}
        }
        if (applywizzId && jobUrl) {
          try {
            await supabase.from('job_distributions').update(distPatch).eq('applywizz_id', applywizzId).eq('job_url', jobUrl).neq('status', 'submitted').neq('status', 'completed');
          } catch {}
        }
      }

      await upsertSupabaseApplication({
        applywizzId,
        jobUrl,
        company,
        roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
        status: 'already_applied',
        failureReason: alreadyShotUrl ? `[screenshot: ${alreadyShotUrl}]` : null,
        failureScreenshotUrl: alreadyShotUrl,
        stoppedAtStep: 'Job Discovery / Already Applied',
      }).catch(() => {});

      console.log(`ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED @ ${company || 'Workday'} | Proof Screenshot: ${alreadyShotUrl || 'Uploaded to Supabase Storage'}`);

      return {
        status: 'already_applied',
        reason: 'already_applied',
        screenshotUrl: alreadyShotUrl,
        stoppedAtStep: 'Job Discovery / Already Applied',
      };
    }

    if (scan.jobMissing || scan.jobExpired || scan.reason === 'job_expired_or_not_found' || scan.reason === 'no_apply_button' || scan.reason === 'job_expired' || scan.reason === 'empty_page') {
      // Patiently verify if the page actually displays an Apply button or is still loading!
      try {
        await page.waitForSelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i]', { state: 'detached', timeout: 10000 });
      } catch {}

      const hasApplyNow = await page.evaluate(() => {
        return Boolean(
          document.querySelector('a[data-automation-id*="apply" i], button[data-automation-id*="apply" i], a[data-automation-id="adventureButton"], a[data-automation-id="continueApplication"], button[data-automation-id="continueApplication"], [data-automation-id="jobPostingApplyButton"]') ||
          Array.from(document.querySelectorAll('a, button')).some(el => /^\s*(apply|apply now|apply for this job|continue application)\s*$/i.test((el.textContent || '').trim()))
        );
      }).catch(() => false);

      if (hasApplyNow) {
        console.log(`   🔎 [${workerId}] Page actually displays Apply button — NOT expired! Entering application wizard...`);
        const { ensureWorkdayApplicationWizard } = await import('./discovery.mjs');
        await ensureWorkdayApplicationWizard(page, { mode: 'signin', profile });
        scan.jobMissing = false;
        scan.jobExpired = false;
        delete scan.reason;
      } else {
        // Re-check already applied before treating as dead/expired
        const recheckAlreadyApplied = await isWorkdayAlreadyApplied(page);
        if (recheckAlreadyApplied) {
          console.log(`   ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED to this job (${company || 'Workday'}). Capturing proof screenshot...`);
          let alreadyShotUrl = null;
          try {
            if (page && !page.isClosed()) {
              const buf = await page.screenshot({ type: 'jpeg', quality: 85 }).catch(() => null);
              if (buf) {
                alreadyShotUrl = await uploadStorageScreenshot('submitted-applications', `${applywizzId}_${Date.now()}_already_applied.jpg`, buf);
              }
            }
          } catch {}

          await releaseWorkerBrowserOrTab();
          if (queueTaskId) {
            await updateQueueTaskStatus(queueTaskId, { status: 'already_applied', errorMessage: null, screenshotPath: alreadyShotUrl });
          }
          const now = new Date().toISOString();
          const distId = task.distribution_id || task.distributionId;
          if (distId) {
            const { supabase } = await import('./supabaseClient.mjs');
            if (supabase) {
              try {
                await supabase.from('job_distributions').update({
                  status: 'already_applied',
                  error_message: null,
                  application_submitted_screenshot_url: alreadyShotUrl,
                  updated_at: now,
                }).eq('id', distId).neq('status', 'submitted').neq('status', 'completed');
              } catch {}
            }
          }

          await upsertSupabaseApplication({
            applywizzId,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            status: 'already_applied',
            failureReason: alreadyShotUrl ? `[screenshot: ${alreadyShotUrl}]` : null,
            failureScreenshotUrl: alreadyShotUrl,
            stoppedAtStep: 'Job Discovery / Already Applied',
          }).catch(() => {});

          console.log(`ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED @ ${company || 'Workday'} | Proof Screenshot: ${alreadyShotUrl || 'Uploaded to Supabase Storage'}`);

          return { status: 'already_applied', reason: 'already_applied', screenshotUrl: alreadyShotUrl, stoppedAtStep: 'Job Discovery / Already Applied' };
        }

        const genuineExpired = await page.evaluate(() => {
          const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
          return /(?:the page you are looking (?:for )?)?(?:doesn'?t|does not) exist|job (?:posting )?(?:has (?:been )?)?(?:filled|closed|expired|removed|inactive)|no longer accepting applications|\b(?:error\s*)?404\b/i.test(text);
        }).catch(() => false);

        console.log(`   ❌ [${workerId}] Dead / expired job posting confirmed in DOM ("The page you are looking for doesn't exist" / "Job Expired").`);
        let expiredShotUrl = null;
        try {
          if (page && !page.isClosed()) {
            // Scroll to the error message so the screenshot captures exact proof of problem
            await page.evaluate(() => {
              const headings = Array.from(document.querySelectorAll('h1, h2, h3, p, [role="alert"], [data-automation-id*="error" i]'));
              const match = headings.find(h => /(?:doesn'?t|does not) exist|expired|closed|filled|404/i.test(h.textContent || ''));
              if (match) match.scrollIntoView({ behavior: 'instant', block: 'center' });
            }).catch(() => {});
            await page.waitForTimeout(300).catch(() => {});
            const buf = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
            if (buf) {
              expiredShotUrl = await uploadStorageScreenshot('failed-applications', `${applywizzId}_${Date.now()}_job_expired.jpg`, buf);
            }
          }
        } catch {}

        if (genuineExpired) {
          await purgeDeadJobUrlAcrossQueue(jobUrl, workerId, expiredShotUrl);
        }

        await releaseWorkerBrowserOrTab();
        if (queueTaskId) {
          await updateQueueTaskStatus(queueTaskId, { status: 'expired', errorMessage: 'job_expired_or_not_found', screenshotPath: expiredShotUrl });
        }
        if (!options.isClusterBlueprint) {
        await upsertSupabaseApplication({
          applywizzId,
          jobUrl,
          company,
          roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
          status: 'failed',
          failureReason: 'Job page does not exist (dead/expired URL)',
          failureScreenshotUrl: expiredShotUrl,
        }).catch(() => {});

        try {
          const { recordFailedJob, recordApplicationFailure } = await import('./supabaseClient.mjs');
          await recordFailedJob({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: 'Job page does not exist (dead/expired URL or no Apply button)',
            failedAtStep: 'Job Discovery / Link Expired',
            screenshotPath: expiredShotUrl,
          });
          await recordApplicationFailure({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: 'Job page does not exist (dead/expired URL or no Apply button)',
            screenshotPath: expiredShotUrl,
          });
        } catch {}
        }

        return { status: 'job_expired', reason: 'job_expired_or_not_found', screenshotUrl: expiredShotUrl, stoppedAtStep: 'Job Discovery / Link Expired' };
      }
    }

    const extractedRole = await extractJobRoleFromDom(page, jobUrl);
    if (extractedRole) {
      roleTitle = extractedRole;
      profile._jobTitle = roleTitle;
      profile._roleTitle = roleTitle;
      console.log(`   [${workerId}] 💼 Role: ${roleTitle}`);
    }

    if (scan.authFailed || (scan.field_count === 0 && !await isWorkdayWizardVisible(page))) {
      // Patiently wait for dynamic page hydration before jumping to auth recovery or declaring failure
      try {
        const { waitForWorkdayFormRender } = await import('./stateDetector.mjs');
        await waitForWorkdayFormRender(page, { timeoutMs: 12000 });
      } catch {}
      let wizardNow = await isWorkdayWizardVisible(page).catch(() => false);

      // Check if the page is still displaying an Apply button before jumping to auth failed!
      if (!wizardNow) {
        const stillHasApply = await page.$([
          'a[data-automation-id="adventureButton"]:visible',
          'button[data-automation-id="adventureButton"]:visible',
          'a[data-automation-id="applyButton"]:visible',
          'button[data-automation-id="applyButton"]:visible',
          '[data-automation-id="jobPostingApplyButton"]:visible',
          'button:has-text("Apply"):visible',
          'a:has-text("Apply"):visible',
        ].join(', ')).catch(() => null);

        if (stillHasApply) {
          console.log(`   🔎 [${workerId}] Page still displays Apply button — clicking Apply to enter application wizard...`);
          const { ensureWorkdayApplicationWizard } = await import('./discovery.mjs');
          await ensureWorkdayApplicationWizard(page, { mode: 'signin', profile });
          await page.waitForTimeout(1500).catch(() => {});
          wizardNow = await isWorkdayWizardVisible(page).catch(() => false);
        }
      }

      // Check if on login form or modal
      if (!wizardNow) {
        const isAuthScreen = await page.$('input[type="password"]:visible, input[data-automation-id="password"]:visible, button[data-automation-id="signInSubmitButton"]:visible').catch(() => null);
        if (isAuthScreen) {
          console.log(`   🔑 [${workerId}] Login screen detected — submitting credentials for ${workdayEmail}...`);
          const { handleWorkday } = await import('./workday.mjs');
          const authRes = await handleWorkday(page, { email: workdayEmail, password: workdayPassword, mode: 'signin', profile });
          page._lastAuthRes = authRes;
          if (authRes === 'mailbox_not_connected' || authRes?.isZohoNotConnected || authRes?.status === 'zoho_not_connected' || authRes?.reason === 'zoho mail not connected') {
            scan.authFailed = true;
            scan.reason = 'zoho mail not connected';
            scan.isZohoNotConnected = true;
          }

          // STRICT PASSWORD RESET PENDING HANDLER:
          if (authRes?.passwordResetPending || authRes?.status === 'ready_for_review' || authRes?.reason === 'password_reset_pending') {
            console.log(`   ⏳ [${workerId}] Password reset instructions submitted for ${applywizzId} — awaiting Zoho Mail delivery. Closing browser cleanly to protect memory.`);
            await releaseWorkerBrowserOrTab();
            return {
              status: 'ready_for_review',
              reason: 'password_reset_pending',
              passwordResetPending: true,
              error: authRes.error_message || authRes.error || `[password_reset_requested:${authRes.requestedAt || Date.now()}] Password reset requested on Workday — awaiting Zoho Mail delivery`,
              screenshotUrl: authRes.screenshotUrl || null,
              stoppedAtStep: 'Authentication',
            };
          }
          await page.waitForTimeout(1500).catch(() => {});
          if (authRes === 'already_applied' || await isWorkdayAlreadyApplied(page)) {
            console.log(`   ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED to this job after credentials check.`);
            scan.alreadyApplied = true;
            scan.reason = 'already_applied';
            wizardNow = false;
          } else {
            wizardNow = await isWorkdayWizardVisible(page).catch(() => false);
          }
        }
      }

      if (scan.alreadyApplied || scan.reason === 'already_applied' || await isWorkdayAlreadyApplied(page)) {
        console.log(`   ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED to this job (${company || 'Workday'}). Capturing mandatory proof screenshot...`);
        let alreadyShotUrl = null;
        try {
          if (page && !page.isClosed()) {
            await page.evaluate(() => {
              const el = document.querySelector('[data-automation-id="appliedButton"], [data-automation-id="alreadyApplied"], [data-automation-id="previouslyApplied"]') ||
                Array.from(document.querySelectorAll('button, a, div, h1, h2, h3, p')).find(e => /^\s*applied\s*$/i.test(e.textContent || '') || /already applied|application submitted/i.test(e.textContent || ''));
              if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
            }).catch(() => {});
            await page.waitForTimeout(300).catch(() => {});
            const buf = await page.screenshot({ type: 'jpeg', quality: 85 }).catch(() => null);
            if (buf) {
              alreadyShotUrl = await uploadStorageScreenshot('submitted-applications', `${applywizzId}_${Date.now()}_already_applied.jpg`, buf);
            }
          }
        } catch {}

        await releaseWorkerBrowserOrTab();

        if (queueTaskId) {
          await updateQueueTaskStatus(queueTaskId, {
            status: 'already_applied',
            errorMessage: null,
            screenshotPath: alreadyShotUrl,
          });
        }

        const now = new Date().toISOString();
        const distId = task.distribution_id || task.distributionId || task.id;
        if (distId) {
          const { supabase } = await import('./supabaseClient.mjs');
          if (supabase) {
            try {
              await supabase.from('job_distributions').update({
                status: 'already_applied',
                error_message: 'Application already submitted on Workday',
                application_submitted_screenshot_url: alreadyShotUrl,
                updated_at: now,
              }).eq('id', distId).neq('status', 'submitted').neq('status', 'completed');
            } catch {}
          }
        }

        await upsertSupabaseApplication({
          applywizzId,
          jobUrl,
          company,
          roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
          status: 'already_applied',
          failureReason: alreadyShotUrl ? `[screenshot: ${alreadyShotUrl}]` : null,
          failureScreenshotUrl: alreadyShotUrl,
          stoppedAtStep: 'Job Discovery / Already Applied',
        }).catch(() => {});

        console.log(`ℹ️ [${workerId}] Candidate ${applywizzId} ALREADY APPLIED @ ${company || 'Workday'} | Proof Screenshot: ${alreadyShotUrl || 'Uploaded to Supabase Storage'}`);

        return {
          status: 'already_applied',
          reason: 'already_applied',
          screenshotUrl: alreadyShotUrl,
          stoppedAtStep: 'Job Discovery / Already Applied',
        };
      }

      // Check if still loading
      if (!wizardNow) {
        try {
          await page.waitForSelector('[data-automation-id="loadingSpinner"], [role="progressbar"], .loading-spinner, div[class*="loading" i], div[class*="spinner" i]', { state: 'detached', timeout: 10000 });
        } catch {}
        await page.waitForTimeout(1000).catch(() => {});
        wizardNow = await isWorkdayWizardVisible(page).catch(() => false);
      }

      // Mandatory Post-Login Hydration Recovery: If fields/wizard are not displaying, refresh page
      if (!wizardNow) {
        console.log(`   🔄 [${workerId}] Fields/wizard not displaying post-login — refreshing page to trigger Workday client hydration...`);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(3000).catch(() => {});
        wizardNow = await isWorkdayWizardVisible(page).catch(() => false);

        // If redirected to home page (e.g. /External or tenant landing without /job/), navigate to exact canonical jobUrl
        if (!wizardNow) {
          const currentUrl = page.url();
          if (!currentUrl.includes('/job/') && jobUrl.includes('/job/')) {
            const navJobUrl = normalizeWorkdayLocaleUrl(jobUrl);
            console.log(`   🔄 [${workerId}] Landed on home page (${currentUrl}) instead of job page — re-navigating to canonical job URL: ${navJobUrl}...`);
            await page.goto(navJobUrl, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
            await page.waitForTimeout(3000).catch(() => {});
            const { ensureWorkdayApplicationWizard } = await import('./discovery.mjs');
            await ensureWorkdayApplicationWizard(page, { mode: 'signin', profile }).catch(() => {});
            await page.waitForTimeout(2000).catch(() => {});
            wizardNow = await isWorkdayWizardVisible(page).catch(() => false);
          }
        }
      }

      if (wizardNow) {
        // Application wizard reached! Refresh fields so we don't treat this as 0 fields
        const { discoverFields } = await import('./scanner.mjs');
        const freshFields = await discoverFields(page);
        scan.fields = freshFields;
        scan.field_count = freshFields.length;
        scan.authFailed = false;
        console.log(`   ✅ [${workerId}] Application wizard active — DOM scan discovered ${scan.field_count} fields.`);
      } else {
        // Attempt Zoho Mail email verification and password reset recovery
        console.log(`   🔐 [${workerId}] Auth gateway requires verification or password setup. Invoking Zoho Mail recovery...`);
        let recovered = false;
        let vRes = null;
        try {
          const { resolveWorkdayVerification } = await import('./workdayVerification.mjs');
          vRes = await resolveWorkdayVerification(page, {
            email: workdayEmail,
            password: workdayPassword,
            company,
            startTime: Date.now() - 600000,
            timeoutMs: 90000,
            applywizzId,
            jobUrl,
            taskId: queueTaskId,
            distributionId: task.distribution_id || task.distributionId || task.id,
          });
          if (vRes?.success && (vRes?.onWizard || await isWorkdayWizardVisible(page))) {
            const freshWizard = await isWorkdayWizardVisible(page).catch(() => false);
            if (freshWizard) {
              recovered = true;
              console.log(`   🎉 [${workerId}] Successfully verified and authenticated via Zoho Mail! Continuing form fill.`);
              scan = await scanForm(jobUrl, { browser, context, page, workdayEmail, workdayPassword, isBatch: true, candidateId: applywizzId });
              if (scan.authFailed) {
                recovered = false;
              }
            } else {
              recovered = false;
            }
          }
        } catch (zErr) {
          console.warn(`   ⚠️ [${workerId}] Zoho verification attempt notice: ${zErr.message}`);
        }

        if (!recovered) {
          const { getWorkdayAuthErrorMessage, isWorkdayJobPageMissing } = await import('./discovery.mjs');
          let authErrorMsg = await getWorkdayAuthErrorMessage(page);

          // Deep DOM error inspection for validation errors, alerts, and field blockers
          let domSpecificReason = null;
          let isPageDead = false;
          try {
            isPageDead = await isWorkdayJobPageMissing(page);
            domSpecificReason = await page.evaluate(() => {
              const alertEl = document.querySelector('[data-automation-id="errorMessage"], [role="alert"], [data-automation-id="formError"]');
              if (alertEl && alertEl.textContent?.trim()) {
                return alertEl.textContent.trim().replace(/\s+/g, ' ');
              }
              const invalidInput = document.querySelector('[aria-invalid="true"]');
              if (invalidInput) {
                const labelEl = invalidInput.closest('div')?.querySelector('label') || document.querySelector(`label[for="${invalidInput.id}"]`);
                const name = labelEl?.textContent?.trim() || invalidInput.getAttribute('aria-label') || invalidInput.name || 'field';
                return `Validation Error: Required ${name} is invalid or missing`;
              }
              const pageText = document.body ? document.body.innerText : '';
              if (/job (?:is no longer|has expired|not found|does not exist)/i.test(pageText) || /(?:doesn'?t|does not) exist/i.test(pageText) || /page not found/i.test(pageText) || /\b(?:error\s*)?404\b/i.test(pageText)) {
                return 'Link Expired: Job no longer available on Workday';
              }
              return null;
            }).catch(() => null);
          } catch {}

          const isZohoNotConnected = Boolean(
            scan?.isZohoNotConnected ||
            vRes?.reason === 'zoho mail not connected' ||
            vRes?.reason === 'mailbox_not_connected' ||
            page?._lastAuthRes === 'mailbox_not_connected' ||
            page?._lastAuthRes?.isZohoNotConnected ||
            page?._lastAuthRes?.status === 'zoho_not_connected' ||
            scan?.reason === 'zoho mail not connected'
          );
          const zohoReason = `zoho mail not connected (AWL-ID: ${applywizzId}, mail: ${workdayEmail})`;

          const isLinkExpired = isPageDead || Boolean(domSpecificReason?.includes('Link Expired') || /expired|does not exist|doesn't exist|404/i.test(authErrorMsg || ''));
          const effectiveReason = isZohoNotConnected
            ? zohoReason
            : (isLinkExpired
              ? (domSpecificReason || 'Link Expired: The page you are looking for does not exist on Workday')
              : (domSpecificReason || authErrorMsg || 'Authentication failed: Unable to access application wizard after credentials check'));

          const failReasonText = isZohoNotConnected
            ? zohoReason
            : (isLinkExpired ? effectiveReason : `Authentication / Gateway check: ${effectiveReason}`);
          const failedStepName = isZohoNotConnected
            ? 'Auth Gateway / Zoho Mail Verification'
            : (isLinkExpired ? 'Job Discovery / Link Expired' : 'Auth Gateway (Sign In / Sign Up)');
          const shotPrefix = isZohoNotConnected ? 'zoho_disconnected' : (isLinkExpired ? 'job_expired' : 'gateway_fail');
          console.log(`   ❌ [${workerId}] ${failReasonText}`);

          let authShotUrl = null;
          try {
            if (page && !page.isClosed()) {
              await page.evaluate(() => {
                const err = document.querySelector('[data-automation-id="errorMessage"], [role="alert"], .error-message, div[class*="error" i], [aria-invalid="true"]');
                if (err) err.scrollIntoView({ behavior: 'instant', block: 'center' });
                else window.scrollTo(0, 0);
              }).catch(() => {});
              await page.waitForTimeout(400).catch(() => {});
              const buf = await page.screenshot({ type: 'png', fullPage: true, timeout: 8000 })
                .catch(() => page.screenshot({ type: 'jpeg', quality: 90, timeout: 5000 }).catch(() => null));
              if (buf) {
                const attemptSuffix = currentAttempt ? `_attempt${currentAttempt}` : '';
                authShotUrl = await uploadStorageScreenshot('failed-applications', `${applywizzId}_${task.id || Date.now()}${attemptSuffix}_${shotPrefix}.png`, buf, 'image/png');
              }
            }
          } catch {}

          if (headless || isLinkExpired) {
            await releaseWorkerBrowserOrTab();
          } else {
            console.log(`🛡️ [BROWSER GUARD] [${workerId}] Auth not completed yet — keeping headed browser open instead of closing.`);
          }
          if (queueTaskId) await updateQueueTaskStatus(queueTaskId, { status: 'failed', errorMessage: failReasonText, screenshotPath: authShotUrl });

          const distId = task.distribution_id || task.distributionId || task.id;
          if (distId && !isDirectSubmission) {
            const { supabase } = await import('./supabaseClient.mjs');
            if (supabase) {
              try {
                const shouldFail = isFinalAttempt || isLinkExpired;
                await supabase.from('job_distributions').update({
                  status: shouldFail ? 'failed' : 'ready_for_review',
                  error_message: failReasonText,
                  application_submitted_screenshot_url: authShotUrl,
                  updated_at: new Date().toISOString(),
                }).eq('id', distId).neq('status', 'submitted').neq('status', 'completed');
              } catch {}
            }
          }
          if (isZohoNotConnected && workdayEmail) {
            const { updateClientZohoStatus } = await import('./supabaseClient.mjs');
            await updateClientZohoStatus(workdayEmail, { status: 'not_connected', connected: false }).catch(() => {});
          }

          // Only write single-row application and failed_jobs if NOT running in cluster blueprint mode and is final attempt
          if (!options.isClusterBlueprint && !isDirectSubmission && (isFinalAttempt || isLinkExpired)) {
            await upsertSupabaseApplication({
              applywizzId,
              jobUrl,
              company,
              roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
              status: 'failed',
              failureReason: failReasonText,
              failureScreenshotUrl: authShotUrl,
              stoppedAtStep: failedStepName,
            }).catch(() => {});

            try {
              const { recordFailedJob, recordApplicationFailure } = await import('./supabaseClient.mjs');
              await recordFailedJob({
                applywizzId,
                jobId: task.job_id || task.jobId || null,
                jobUrl,
                company,
                roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
                failureReason: failReasonText,
                failedAtStep: failedStepName,
                screenshotPath: authShotUrl,
              });
              await recordApplicationFailure({
                applywizzId,
                jobId: task.job_id || task.jobId || null,
                jobUrl,
                company,
                roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
                failureReason: failReasonText,
                screenshotPath: authShotUrl,
              });
            } catch {}
          }

          return {
            status: isZohoNotConnected ? 'zoho_not_connected' : (isLinkExpired ? 'job_expired' : 'auth_failed'),
            reason: isZohoNotConnected ? 'zoho mail not connected' : (isLinkExpired ? 'job_expired' : 'auth_failed'),
            isZohoNotConnected: Boolean(isZohoNotConnected),
            screenshotUrl: authShotUrl,
            stoppedAtStep: failedStepName,
            failureReason: failReasonText
          };
        }
    }
  }

    // Step B: Pick authentic candidate resume (clients.resume_url -> cached PDF)
    console.log(`   [${workerId}] Step 2: Preparing authentic candidate resume...`);
    let jdText = '';
    try { jdText = await extractJDText(page); } catch {}
    const jdWords = jdText ? jdText.split(/\s+/).filter(Boolean).length : 0;
    let resumePath = profile._resumePath || null;
    if (!resumePath) {
      const { getResumePathForApply } = await import('./resumeParser.mjs');
      resumePath = await getResumePathForApply(profile, { jdText }).catch(() => null);
    }
    if (!resumePath) {
      const resumesYml = findFilePath('config/resumes.yml');
      if (existsSync(resumesYml)) {
        resumePath = await pickResume(jdText, resumesYml);
      }
    }
    if (resumePath) profile._resumePath = resumePath;
    const resumeFile = resumePath ? basename(resumePath) : 'Candidate_ATS_Resume.pdf';
    appLog(6, `Job Description: Parsed ${jdText.length} characters (~${jdWords} words). Selected resume: "${resumeFile}" tailored to JD.`);

    // Step C: Generate fill plan
    console.log(`   [${workerId}] Step 3: Generating plan...`);
    const plan = await generatePlan(scan, profile, { resumePath, jdText, url: jobUrl });
    if (company) plan.company = company;
    if (roleTitle) plan.role = roleTitle;
    const questionsCount = plan.answers ? Object.keys(plan.answers).length : (scan.field_count || 12);
    appLog(7, `LLM Reasoning: Generating structured answers for ${questionsCount} form fields using candidate knowledge and JD context.`);

    // Hook wizard step changes for live frontend execution trace
    profile._workerId = workerId;
    profile._onStepChange = (iteration, stepName) => {
      appLog(7 + iteration, `Workday Wizard: Step ${iteration} -> "${stepName}". Auto-filling fields & dispatching form events.`);
      updateWorkerStatus(workerId, {
        state: 'in_flight',
        current_application_id: `${applywizzId} [Step ${iteration}: ${stepName}]`,
        stage: 'scanning',
      }).catch(() => {});
    };

    // Save local plan backup
    try {
      const slug = slugify(jobUrl);
      const planOut = resolve(process.cwd(), 'forms', `${slug}-${applywizzId}-plan.json`);
      await writeFile(planOut, JSON.stringify(plan, null, 2));
    } catch {}

    profile._isScanOnly = directSubmit ? false : isScanTask;
    profile._isClusterBlueprint = directSubmit ? false : Boolean(options.isClusterBlueprint || task.isClusterBlueprint);
    profile._stage = directSubmit ? 'submitting' : (isScanTask ? 'scanning' : 'resolving');

      // Step D: Fill & Submit
      appLog(8, `Workday Wizard: Auto-filling application form steps 1–4 (${company || 'Workday'})...`);
      console.log(`   [${workerId}] Step 4: Filling application...`);
      status = await fillForm(jobUrl, plan, {
        browser,
        context,
        page,
        profile,
        workdayEmail,
        workdayPassword,
        mode: 'signin',
        confirmSubmit: directSubmit ? true : (isScanTask ? false : effectiveConfirmSubmit),
        dryRun: directSubmit ? false : (isScanTask ? true : dryRun),
        isBatch: true,
        isScanOnly: directSubmit ? false : isScanTask,
        isClusterBlueprint: directSubmit ? false : Boolean(options.isClusterBlueprint || task.isClusterBlueprint),
      });
      if (status && typeof status === 'object') {
        if (status.screenshotUrl) completionShotUrl = status.screenshotUrl;
        if (status.status === 'review_validation_error') {
          reviewRecoveryPayload = status;
        }
        if (status.passwordResetPending || status.reason === 'password_reset_pending') {
          passwordResetPayload = status;
          profile._currentStep = 'Authentication';
        }
        status = status.status || 'unknown';
      }
    }

    // Stage 3 Review Validation Error handling:
    // - On Attempt 1: Do NOT force-fill in-place. Capture failure screenshot, record genuine error + [recovery_sections: ...] so Attempt 2 performs targeted recovery.
    // - On Attempt 2+: Attempt targeted recovery, and if it still fails, capture failure screenshot.
    if (status === 'review_validation_error' && !isScanTask && (directSubmit || effectiveConfirmSubmit)) {
      const reviewErrors = reviewRecoveryPayload?.reviewErrors || [];
      const forcedList = (Array.isArray(reviewRecoveryPayload?.forcedSections) && reviewRecoveryPayload.forcedSections.length > 0)
        ? reviewRecoveryPayload.forcedSections
        : ['work'];
      const genuineErrText = reviewErrors.join('; ') || 'Review page validation error';
      const recoveryTag = `[recovery_sections: ${forcedList.join(',')}]`;

      if (!completionShotUrl && page && !page.isClosed()) {
        try {
          const buf = await page.screenshot({ type: 'png', fullPage: true, timeout: 8000 })
            .catch(() => page.screenshot({ type: 'png', timeout: 5000 }).catch(() => null));
          if (buf) {
            const cleanAwl = String(applywizzId || '').replace(/["'\\]/g, '').trim().toUpperCase();
            const cleanTaskId = String(taskId || task.id || Date.now()).replace(/["'\\]/g, '').trim();
            const shotPath = `${cleanAwl}_${cleanTaskId}_attempt${attemptNum || 1}_failed_${Date.now()}.png`;
            const uploadedUrl = await uploadStorageScreenshot('failed-applications', shotPath, buf, 'image/png').catch(() => null);
            if (uploadedUrl) completionShotUrl = uploadedUrl;
          }
        } catch {}
      }

      if (attemptNum <= 1) {
        console.log(`   🚨 [${workerId}] [ATTEMPT 1 REVIEW ERROR] Recording genuine error & section(s) [${forcedList.join(', ')}] for Attempt 2 recovery: ${genuineErrText}`);
        appLog(10, `Attempt 1 Review Submit raised error (${genuineErrText}). Recorded ${recoveryTag} for Attempt 2 targeted recovery.`);
        fullFailureReason = `${genuineErrText} ${recoveryTag}`;
        stoppedBlock = 'Review & Submit';
        status = 'failed';
      } else {
        console.log(`   🔄 [${workerId}] [REVIEW RECOVERY] Attempt ${attemptNum} re-opening form for error field(s): [${forcedList.join(', ')}] (errors: ${JSON.stringify(reviewErrors)})`);
        appLog(10, `Review Submit raised error (${genuineErrText}). Keeping browser open and recovering required field(s) in-place...`);

        profile._forcedRequiredSections = new Set(forcedList);
        if (forcedList.includes('work')) profile._workRecoveryCompanyRoleOnly = true;
        profile._reviewValidationErrors = reviewErrors;
        task._forcedRequiredSections = [...forcedList];
        task._reviewValidationErrors = [...reviewErrors];

        await page.waitForTimeout(800).catch(() => {});

        const recoveryPlan = {
          company: company || profile._company || 'Workday',
          role: roleTitle || profile._roleTitle || 'Workday Application',
          url: jobUrl,
          answers: profile._resolvedAnswersMap ? Object.fromEntries(profile._resolvedAnswersMap.entries()) : {},
        };

        status = await fillForm(jobUrl, recoveryPlan, {
          browser,
          context,
          page,
          profile,
          workdayEmail,
          workdayPassword,
          mode: 'signin',
          confirmSubmit: true,
          dryRun: false,
          isBatch: true,
          isScanOnly: false,
          isClusterBlueprint: false,
        });

        if (status && typeof status === 'object') {
          if (status.screenshotUrl) completionShotUrl = status.screenshotUrl;
          status = status.status || 'unknown';
        }
        if (status === 'review_validation_error') {
          fullFailureReason = `${genuineErrText} ${recoveryTag}`;
          stoppedBlock = 'Review & Submit';
          status = 'failed';
        }
      }
    }

    if (status === 'job_not_found') {
      console.log(`   ❌ [${workerId}] Job page does not exist (dead/expired URL) — capturing screenshot & purging queue for all clients.`);
      let expiredShotUrl = null;
      try {
        if (page && !page.isClosed()) {
          const buf = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
          if (buf) {
            expiredShotUrl = await uploadStorageScreenshot('failed-applications', `${applywizzId}_${Date.now()}_link_expired.jpg`, buf);
          }
        }
      } catch {}

      await purgeDeadJobUrlAcrossQueue(jobUrl, workerId, expiredShotUrl);

      const expiredReason = `Link Expired: The page you are looking for doesn't exist [step: Link Expired]${expiredShotUrl ? ` [screenshot: ${expiredShotUrl}]` : ''}`;
      if (queueTaskId) {
        await updateQueueTaskStatus(queueTaskId, {
          status: 'failed',
          errorMessage: expiredReason,
          screenshotPath: expiredShotUrl,
        });
      }
      await upsertSupabaseApplication({
        applywizzId,
        jobUrl,
        company,
        roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
        status: 'failed',
        failureReason: expiredReason,
        failureScreenshotUrl: expiredShotUrl,
        stoppedAtStep: 'Link Expired',
      }).catch(() => {});

      if (!options.isClusterBlueprint) {
        try {
          const { recordFailedJob, recordApplicationFailure } = await import('./supabaseClient.mjs');
          await recordFailedJob({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: expiredReason,
            failedAtStep: 'Job Discovery / Link Expired',
            screenshotPath: expiredShotUrl,
          });
          await recordApplicationFailure({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: expiredReason,
            screenshotPath: expiredShotUrl,
          });
        } catch {}
      }

      return { status: 'job_expired', reason: 'Link Expired', screenshotUrl: expiredShotUrl, stoppedAtStep: 'Job Discovery / Link Expired' };
    }

    let combinedFields = [];
    // Step E: Save newly discovered form schema to Supabase if unique link (only in scanning mode)
    if (!directSubmit) {
      combinedFields = [
        ...(Array.isArray(scan?.fields) ? scan.fields : []),
        ...(Array.isArray(profile._harvestedFields) ? profile._harvestedFields : []),
      ].filter((f) => f && f.type !== 'password' && !/password/i.test(f.name || '') && !/password/i.test(f.label || ''));

      const existingCount = cacheResult?.schema?.fields_schema?.length || 0;
      const existingSteps = cacheResult?.schema?.step_names || [];
      const isPartialCache = existingCount < 20 || existingSteps.length <= 1;
      const hasMoreFields = combinedFields.length > existingCount;

      if ((!cacheHit || isPartialCache || hasMoreFields) && combinedFields.length > 0) {
        try {
          const saved = await recordDiscoveredJobForm({
            jobUrl,
            profile,
            fields: combinedFields,
            stepNames: profile._discoveredSteps ? [...profile._discoveredSteps] : ['Application'],
            company,
            roleTitle,
          });

          // Immediately bulk-pre-resolve for all other pending clients sharing this URL (skipped in cluster mode where Phase 3 resolves in parallel)
          if (saved && !options.isClusterBlueprint) {
            const { loadJobFormSchema: getSchema } = await import('./supabaseClient.mjs');
            const savedSchema = await getSchema(jobUrl).catch(() => null);
            if (savedSchema?.fields_schema?.length) {
              const profilePath = findFilePath('config/profile.yml');
              bulkPreResolveForJobUrl({
                jobUrl,
                schema: savedSchema,
                allowedCandidateIds,
                loadProfileFn: async (awlId) => {
                  const p = await loadProfile(existsSync(profilePath) ? profilePath : null, { applywizzId: awlId });
                  p._applyWizzId = awlId;
                  p._canonicalJobUrl = jobUrl;
                  p._jobUrl = jobUrl;
                  if (company) p._company = company;
                  return p;
                },
              }).catch((err) => {
                console.log(`   ⚠️ [${workerId}] Bulk pre-resolve error (non-fatal): ${err.message}`);
              });
            }
          }
        } catch (err) {
          console.log(`   ⚠️ [${workerId}] Could not record job form schema to Supabase: ${err.message}`);
        }
      }
    }

    // Step F: Record status to Supabase
    const cleanAwl = String(applywizzId || profile?._applyWizzId || profile?.personal?.awlId || 'AWL-UNKNOWN').replace(/["'\[\]\\]/g, '').trim().toUpperCase();
    if (!completionShotUrl) completionShotUrl = profile?._submissionScreenshotUrl || null;
    const isStage3Submit = Boolean(isDirectSubmission || effectiveConfirmSubmit);
    let detectedStep = null;
    let onReviewPage = String(profile?._currentStep || '').toLowerCase().includes('review');
    let isSuccessStatus = isStage3Submit
      ? (status === 'submitted' || status === 'already_applied')
      : (
          status === 'submitted' ||
          status === 'already_applied' ||
          status === 'reached-review' ||
          status === 'reached_review' ||
          status === 'ready_for_review' ||
          (status === 'human-required' && onReviewPage) ||
          onReviewPage
        );
    let pageVisibleErrors = [];
    try {
      if (page && !page.isClosed()) {
        pageVisibleErrors = await page.locator('[data-automation-id="error"], [data-automation-id="errorBanner"], [role="alert"]')
          .allInnerTexts()
          .then((arr) => arr.map((t) => String(t || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length > 3).slice(0, 3))
          .catch(() => []);
      }
      if (!completionShotUrl) {
        let buf = profile?._submissionScreenshotBuffer || null;
        if (profile && '_submissionScreenshotBuffer' in profile) {
          profile._submissionScreenshotBuffer = null;
        }
        if (!buf && page && !page.isClosed()) {
          const { detectWorkdayStep, isPageBlankOrHydrating, waitForWorkdayFormRender } = await import('./stateDetector.mjs');
          if (!isSuccessStatus && await isPageBlankOrHydrating(page).catch(() => false)) {
            console.log(`   ⏳ [${workerId}] Page shell mounted but content still blank / hydrating. Waiting dynamically up to 35s before screenshot...`);
            await waitForWorkdayFormRender(page, { timeoutMs: 35000 }).catch(() => {});
          }
          detectedStep = await detectWorkdayStep(page).catch(() => null);
          onReviewPage = String(detectedStep || profile?._currentStep || '').toLowerCase().includes('review');
          isSuccessStatus = isStage3Submit
            ? (status === 'submitted' || status === 'already_applied')
            : (
                status === 'submitted' ||
                status === 'already_applied' ||
                status === 'reached-review' ||
                status === 'reached_review' ||
                status === 'ready_for_review' ||
                (status === 'human-required' && onReviewPage) ||
                onReviewPage
              );
          if (status !== 'submitted' && status !== 'reached-review' && status !== 'reached_review') {
            await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
            await page.waitForTimeout(500).catch(() => {});
          }
          // High-resolution full-page screenshot capture (lossless PNG for sharp text & diagnostics)
          buf = await page.screenshot({ type: 'png', fullPage: true, timeout: 10000 }).catch(() => null);
          if (!buf) {
            buf = await page.screenshot({ type: 'jpeg', quality: 90, fullPage: true, timeout: 8000 }).catch(() => null);
          }
          if (!buf) {
            buf = await page.screenshot({ type: 'jpeg', quality: 90, timeout: 5000 }).catch(() => null);
          }
        }
          let storagePath = null;
          let bucket = null;
          let filename = null;
          const cleanTaskId = String(taskId || task.id || Date.now()).replace(/["'\[\]\\]/g, '').trim();
          const cleanComp = String(company || profile?._company || '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
          const compPrefix = cleanComp ? `${cleanAwl}_${cleanComp}` : cleanAwl;
          if (status === 'submitted') {
            bucket = 'submitted-applications';
            // Strictly flat filename directly in root of submitted-applications (zero nested folders)
            filename = `${compPrefix}_${cleanTaskId}_submitted.png`;
            storagePath = filename;
          } else if (status === 'already_applied') {
            bucket = 'submitted-applications';
            filename = `${compPrefix}_${cleanTaskId}_already_applied.jpg`;
            storagePath = filename;
          } else if (!isStage3Submit && (status === 'reached-review' || status === 'reached_review' || status === 'ready_for_review' || isSuccessStatus || onReviewPage)) {
            // Upload full-page Review & Submit blueprint screenshot to submitted-applications bucket for scanned_jobs
            bucket = 'submitted-applications';
            filename = `${compPrefix}_${cleanTaskId}_review_blueprint.jpg`;
            storagePath = filename;
          } else {
            // Upload failure screenshot to failed-applications (strictly flat, zero nested folders)
            // MANDATORY ON ALL ATTEMPTS: Always upload failure screenshot on Attempt 1, Attempt 2, and Attempt 3!
            bucket = 'failed-applications';
            const isAuthFailure = status === 'auth-failed' || status === 'mailbox_not_connected' || status === 'zoho_not_connected' || /auth|login|zoho|mailbox/i.test(status || '');
            const effectiveStep = isAuthFailure
              ? 'authentication'
              : (detectedStep && detectedStep !== 'Unknown' ? detectedStep : (profile._currentStep || 'failure')).replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
            const attemptSuffix = currentAttempt ? `_attempt${currentAttempt}` : '';
            filename = `${compPrefix}_${cleanTaskId}${attemptSuffix}_failed_${effectiveStep}_${Date.now()}.png`;
            storagePath = filename;
          }

          if (bucket && filename && buf) {
            completionShotUrl = await uploadStorageScreenshot(bucket, filename, buf, bucket === 'failed-applications' ? 'image/png' : 'image/jpeg');
            if (completionShotUrl) {
              console.log(`[${workerId}] screenshot uploaded to ${bucket}: ${filename}`);
            }
          }
        }
      } catch (shotErr) {
        console.warn(`[${workerId}] Screenshot upload error in Step F:`, shotErr.message);
      }

    if (status === 'submitted') {
      console.log(`[${cleanAwl}] submission_completed | Screenshot: ${completionShotUrl || 'Uploaded to Supabase Storage'}`);
    } else if (status === 'already_applied') {
      console.log(`[${cleanAwl}] already_applied | Screenshot: ${completionShotUrl || 'Uploaded to Supabase Storage'}`);
    } else if (status === 'reached-review' || status === 'reached_review') {
      console.log(`[${cleanAwl}] scanned_completed | Status: ready_for_review`);
    }

    onReviewPage = String(detectedStep || profile?._currentStep || '').toLowerCase().includes('review');
    isSuccessStatus = isStage3Submit
      ? (status === 'submitted' || status === 'already_applied')
      : (
          status === 'submitted' ||
          status === 'already_applied' ||
          status === 'reached-review' ||
          status === 'reached_review' ||
          status === 'ready_for_review' ||
          (status === 'human-required' && onReviewPage) ||
          onReviewPage
        );
    const isAuthFailure = status === 'auth-failed' || status === 'mailbox_not_connected' || status === 'zoho_not_connected' || /auth|login|zoho|mailbox/i.test(status || '');
    const stoppedBlock = (status === 'already_applied')
      ? 'Already Applied'
      : isSuccessStatus
        ? 'Step 5: Review & Submit'
        : isAuthFailure
          ? 'Authentication'
          : (detectedStep && detectedStep !== 'Unknown' ? detectedStep : (profile._currentStep || 'Step 1: My Information'));

    if (status === 'stopped' || isGlobalStopRequested() || ((options?.isDirectSubmission || task?.isDirectSubmission || String(workerId).includes('submit')) ? isSubmitStopRequested() : isScanStopRequested())) {
      console.log(`🛑 [${workerId}] Task #${taskId || task.id} concluded with status 'stopped' (user requested).`);
      return { status: 'stopped', error: 'Stopped by user', stoppedAtStep: stoppedBlock };
    }

    const detailedDiagnostic = pageVisibleErrors.length > 0
      ? pageVisibleErrors.join(' | ').slice(0, 500)
      : (profile?._lastFailureReason || null);

    let fullFailureReason = null;
    if (status === 'already_applied') {
      fullFailureReason = completionShotUrl ? `[screenshot: ${completionShotUrl}]` : null;
    } else if (!isSuccessStatus) {
      const combinedReason = (pageVisibleErrors.length > 0 && profile?._lastFailureReason && !pageVisibleErrors.join(' ').includes(profile._lastFailureReason.slice(0, 30)))
        ? `${pageVisibleErrors.join(' | ')} (Cause: ${profile._lastFailureReason})`.slice(0, 700)
        : detailedDiagnostic;
      fullFailureReason = combinedReason
        ? `Stopped at "${stoppedBlock}" | Error/Reason: ${combinedReason}`
        : `Stopped at "${stoppedBlock}" | Error/Reason: wizard_did_not_reach_review`;
      if (completionShotUrl) {
        fullFailureReason += ` [screenshot: ${completionShotUrl}]`;
      }
    } else if (completionShotUrl) {
      fullFailureReason = `[screenshot: ${completionShotUrl}]`;
    }

    const appStatus = (status === 'submitted')
      ? 'submitted'
      : (status === 'already_applied')
        ? 'already_applied'
        : (status === 'reached-review' || status === 'reached_review' || isSuccessStatus)
          ? 'ready_for_review'
          : status;

    const taskKey = `${applywizzId}:${jobUrl}`;
    const isExpired = (
      status === 'job_not_found' ||
      /expired|no longer available|page you are looking for doesn't exist|job_expired|dead\/expired/i.test(fullFailureReason || '')
    );

    let attemptNum = 1;
    if (isSuccessStatus) {
      TASK_ATTEMPTS.delete(taskKey);
    } else {
      attemptNum = (TASK_ATTEMPTS.get(taskKey) || 0) + 1;
      setBoundedTaskAttempt(taskKey, attemptNum);
    }

    const MAX_ATTEMPTS = Math.max(1, Number(process.env.MAX_SCAN_ATTEMPTS || 5));
    const isMiddleStepFailure = !isSuccessStatus && !isExpired;
    const shouldRetryMiddleStep = isMiddleStepFailure && attemptNum < MAX_ATTEMPTS;

    if (!isDirectSubmission) {
      await upsertSupabaseApplication({
        applywizzId,
        jobUrl,
        company,
        roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
        status: shouldRetryMiddleStep ? 'ready_for_review' : appStatus,
        failureReason: fullFailureReason,
        failureScreenshotUrl: completionShotUrl,
        stoppedAtStep: isSuccessStatus ? 'Step 5: Review & Submit' : stoppedBlock,
        isFinalAttempt: !shouldRetryMiddleStep,
        isDirectSubmission: false,
      }).catch(() => {});
    }

    if (queueTaskId && !options.isClusterBlueprint) {
      const finalStatus = (status === 'submitted')
        ? 'submitted'
        : (status === 'already_applied')
          ? 'already_applied'
          : (status === 'reached-review' || status === 'reached_review' || status === 'ready_for_review' || isSuccessStatus || onReviewPage)
            ? 'scanned'
            : (status === 'skipped' ? 'skipped' : (shouldRetryMiddleStep ? 'queued' : 'failed'));
      const answersMap = {
        ...(profile._scrapedReviewMap || {}),
        ...(profile._supabaseQa || {}),
        ...(profile._answerCache ? Object.fromEntries(profile._answerCache) : {})
      };
      await updateQueueTaskStatus(queueTaskId, {
        status: finalStatus,
        errorMessage: shouldRetryMiddleStep ? `Retrying (attempt ${attemptNum}/${MAX_ATTEMPTS}): stopped at ${stoppedBlock}` : fullFailureReason,
        preResolvedAnswers: answersMap,
        screenshotPath: completionShotUrl,
      });
    }

    if (!isSuccessStatus && !options.isClusterBlueprint && !isDirectSubmission) {
      if (shouldRetryMiddleStep) {
        console.log(`\n🔄 [${workerId}] Application halted at middle step "${stoppedBlock}" (attempt ${attemptNum}/${MAX_ATTEMPTS}). Retrying — will NOT record to failed_jobs until ${MAX_ATTEMPTS} attempts are exhausted.`);
      } else {
        console.log(`\n❌ [${workerId}] Recording permanently failed job for ${applywizzId} (expired=${isExpired}, attempt=${attemptNum}/${MAX_ATTEMPTS}). Recording to failed_jobs.`);
        const answeredSoFar = [];
        if (profile?._filledValues) {
          for (const [qLabel, qVal] of Object.entries(profile._filledValues)) {
            if (qLabel && qVal != null) {
              answeredSoFar.push({
                question: qLabel,
                answer: String(qVal),
                step: profile?._currentStep || stoppedBlock || 'Application',
                is_answered: true,
              });
            }
          }
        }
        if (profile?._answerCache && answeredSoFar.length === 0) {
          for (const [qLabel, qVal] of profile._answerCache.entries()) {
            if (qLabel && qVal != null) {
              answeredSoFar.push({
                question: qLabel,
                answer: String(qVal),
                step: profile?._currentStep || stoppedBlock || 'Application',
                is_answered: true,
              });
            }
          }
        }

        try {
          const { recordFailedJob, recordApplicationFailure } = await import('./supabaseClient.mjs');
          await recordFailedJob({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: fullFailureReason || `Form stalled on "${stoppedBlock}" for >30s without moving forward`,
            failedAtStep: stoppedBlock,
            screenshotPath: completionShotUrl,
            resolvedAnswers: answeredSoFar,
          });
          await recordApplicationFailure({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            failureReason: fullFailureReason || `Form stalled on "${stoppedBlock}" for >30s without moving forward`,
            screenshotPath: completionShotUrl,
          });
        } catch {}
      }
    }

    // Helper to infer clean field type and options for JSONB storage and dashboard rendering
    function inferQuestionTypeAndOptions(label = '', value = '', meta = {}) {
      const norm = String(label || '').toLowerCase();
      const valStr = String(value || '').trim();
      let fieldType = meta.fieldType || meta.field_type || meta.type || '';
      let options = Array.isArray(meta.options) && meta.options.length ? [...meta.options] : [];

      if (!fieldType || fieldType === 'review_question' || fieldType === 'unknown' || fieldType === 'wizard_question') {
        if (/^(yes|no)$/i.test(valStr) || /\b(yes\s*\/\s*no|authorized|sponsorship|require|consent|agree|over\s*18|felony)\b/i.test(norm)) {
          fieldType = 'radio';
          if (!options.length) options = ['Yes', 'No'];
        } else if (/\b(date|dob|birth|start\s*date|graduation)\b/i.test(norm) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(valStr)) {
          fieldType = 'date';
        } else if (/\b(phone|mobile|cell)\b/i.test(norm)) {
          fieldType = 'phone';
        } else if (/\b(describe|explain|why|tell\s*us|summary|cover\s*letter|comments?|bio)\b/i.test(norm) || valStr.length > 120) {
          fieldType = 'textarea';
        } else if (/\b(country|state|province|gender|ethnicity|race|veteran|disability|degree|level\s*of\s*education|hear\s*about|device\s*type)\b/i.test(norm)) {
          fieldType = 'dropdown';
          if (valStr && !options.includes(valStr)) options.push(valStr);
        } else {
          fieldType = 'text';
        }
      }

      return { fieldType, options };
    }

    // Format all scraped questions across ALL wizard steps and Review & Submit with precise types & options
    const questionMap = new Map();
    const getQKey = (label) => String(label || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();

    // 1. Ingest wizard fields discovered across all pages (My Information, My Experience, Application Questions, Voluntary Disclosures)
    const allWizardFields = [
      ...(Array.isArray(profile?._scrapedQuestions) ? profile._scrapedQuestions : []),
      ...(profile?._scrapedWizardQuestions instanceof Map ? Array.from(profile._scrapedWizardQuestions.values()) : []),
      ...(Array.isArray(combinedFields) ? combinedFields : []),
      ...(Array.isArray(profile?._harvestedFields) ? profile._harvestedFields : []),
      ...(Array.isArray(scan?.fields) ? scan.fields : []),
      ...(Array.isArray(cacheResult?.schema?.fields_schema) ? cacheResult.schema.fields_schema : []),
    ];

    for (const f of allWizardFields) {
      if (!f || !(f.label || f.question)) continue;
      const lbl = f.label || f.question;
      // STRICT FILTER: Only scrape required and genuine application questions in Stage 1!
      // Skip optional chrome, social media, middle names, address line 2, cover letters, certifications, etc.
      if (isSkippableUnimportantLabel(lbl, f, f.step)) continue;
      const qKey = getQKey(lbl);
      if (!qKey || qKey.length < 2) continue;

      const { fieldType, options } = inferQuestionTypeAndOptions(lbl, f.value || '', f);
      const val = (f.value != null && f.value !== '')
        ? String(f.value)
        : (profile?._filledValues?.[lbl] != null ? String(profile._filledValues[lbl]) : '');

      const isReq = hasRequiredSignal(lbl, f) || Boolean(f.is_required || f.required);

      if (!questionMap.has(qKey)) {
        questionMap.set(qKey, {
          label: lbl,
          question: lbl,
          question_normalized: qKey,
          value: val,
          field_type: fieldType,
          type: fieldType,
          options: Array.isArray(options) && options.length ? options : (Array.isArray(f.options) ? f.options : []),
          required: isReq,
          is_required: isReq,
          important: true,
          step: (f.step && f.step !== 'Application' && f.step !== 'Review & Submit') ? f.step : (f.step || 'Application'),
        });
      } else {
        const existing = questionMap.get(qKey);
        if (!existing.value && val) existing.value = val;
        if ((!existing.options || !existing.options.length) && Array.isArray(options) && options.length) {
          existing.options = options;
        }
        if (f.step && (!existing.step || existing.step === 'Application' || existing.step === 'Review & Submit')) {
          existing.step = f.step;
        }
        if (isReq) {
          existing.required = true;
          existing.is_required = true;
        }
      }
    }

    // 2. Ingest / merge questions answered during wizard steps (profile._filledValues)
    if (profile?._filledValues) {
      for (const [lbl, val] of Object.entries(profile._filledValues)) {
        if (!lbl || val == null) continue;
        if (isSkippableUnimportantLabel(lbl, {}, profile?._currentStep)) continue;
        const qKey = getQKey(lbl);
        if (!qKey || qKey.length < 2) continue;

        const isReq = hasRequiredSignal(lbl);
        if (questionMap.has(qKey)) {
          const existing = questionMap.get(qKey);
          if (!existing.value) existing.value = String(val);
        } else {
          const { fieldType, options } = inferQuestionTypeAndOptions(lbl, val);
          questionMap.set(qKey, {
            label: lbl,
            question: lbl,
            question_normalized: qKey,
            value: String(val),
            field_type: fieldType,
            type: fieldType,
            options,
            required: isReq,
            is_required: isReq,
            important: true,
            step: profile?._currentStep || 'Application',
          });
        }
      }
    }

    // 3. Ingest / merge questions from Review & Submit DOM (profile._scrapedReviewMap)
    if (profile?._scrapedReviewMap) {
      for (const [lbl, val] of Object.entries(profile._scrapedReviewMap)) {
        if (!lbl) continue;
        if (isSkippableUnimportantLabel(lbl, {}, 'Review & Submit')) continue;
        const qKey = getQKey(lbl);
        if (!qKey || qKey.length < 2) continue;

        const isReq = hasRequiredSignal(lbl);
        if (questionMap.has(qKey)) {
          const existing = questionMap.get(qKey);
          if (!existing.value && val) existing.value = String(val);
        } else {
          const { fieldType, options } = inferQuestionTypeAndOptions(lbl, val);
          questionMap.set(qKey, {
            label: lbl,
            question: lbl,
            question_normalized: qKey,
            value: String(val || ''),
            field_type: fieldType,
            type: fieldType,
            options,
            required: isReq,
            is_required: isReq,
            important: true,
            step: 'Review & Submit',
          });
        }
      }
    }

    // Strictly filter to mandatory/required questions only and ensure options are filled
    const allQuestions = Array.from(questionMap.values());
    const requiredQuestions = allQuestions.filter((q) => (q.is_required || q.required || hasRequiredSignal(q.label || q.question, q)) && !isSkippableUnimportantLabel(q.label || q.question, q, q.step));
    const finalScrapedQuestions = (requiredQuestions.length > 0 ? requiredQuestions : allQuestions)
      .filter((q) => !isSkippableUnimportantLabel(q.label || q.question, q, q.step))
      .map((q) => {
        if ((!q.options || !q.options.length) && /dropdown|select|radio|combobox/i.test(q.field_type)) {
          const inferred = inferStandardOptions(q.label || q.question, q.field_type);
          if (inferred.length) q.options = inferred;
        }
        return q;
      });

    if (status === 'submitted') {
      try {
        const completionTimestamp = new Date().toISOString();
        const distUpdate = {
          status: 'submitted',
          application_submitted_screenshot_url: completionShotUrl,
          worker_id: workerId,
          updated_at: completionTimestamp,
        };
        const distId = task.distribution_id || task.distributionId || task.id;
        try {
          const { updateJobDistributionWithCheck } = await import('./submissionWorkerPool.mjs');
          await updateJobDistributionWithCheck({
            distributionId: distId,
            applywizzId,
            jobUrl,
            workerId,
            patch: distUpdate,
          });
        } catch {
          if (distId) {
            try {
              await supabase.from('job_distributions').update(distUpdate).eq('id', distId);
            } catch {}
          }
          if (applywizzId && jobUrl) {
            try {
              await supabase.from('job_distributions').update(distUpdate).eq('applywizz_id', applywizzId).eq('job_url', jobUrl);
            } catch {}
          }
        }
        console.log(`   ✅ [${workerId}] job_distributions marked 'submitted' with proof screenshot.`);
      } catch (err) {
        console.warn(`   ⚠️ [${workerId}] Error writing submitted status to tables:`, err.message);
      }
      appLog(16, `Playwright: Application submitted successfully! Verified confirmation screen ('Alright... Application Submitted'). Screenshot proof saved to Supabase Storage: ${completionShotUrl || 'Supabase'}`);
    } else if (status === 'already_applied') {
      try {
        const completionTimestamp = new Date().toISOString();
        const distUpdate = {
          status: 'already_applied',
          application_submitted_screenshot_url: completionShotUrl,
          worker_id: workerId,
          error_message: 'Application already submitted on Workday',
          updated_at: completionTimestamp,
        };
        const distId = task.distribution_id || task.distributionId || task.id;
        try {
          const { updateJobDistributionWithCheck } = await import('./submissionWorkerPool.mjs');
          await updateJobDistributionWithCheck({
            distributionId: distId,
            applywizzId,
            jobUrl,
            workerId,
            patch: distUpdate,
          });
        } catch {
          if (distId) {
            try {
              await supabase.from('job_distributions').update(distUpdate).eq('id', distId);
            } catch {}
          }
          if (applywizzId && jobUrl) {
            try {
              await supabase.from('job_distributions').update(distUpdate).eq('applywizz_id', applywizzId).eq('job_url', jobUrl);
            } catch {}
          }
        }
        console.log(`   ℹ️ [${workerId}] job_distributions marked 'already_applied' with proof screenshot.`);
      } catch (err) {
        console.warn(`   ⚠️ [${workerId}] Error writing already_applied status to tables:`, err.message);
      }
      appLog(16, `Playwright: Candidate has already applied to this job on Workday. Screenshot proof saved to Supabase Storage: ${completionShotUrl || 'Supabase'}`);
    } else if (status === 'needs_assessment') {
      if (!completionShotUrl && page && !page.isClosed()) {
        try {
          const buf = await page.screenshot({ type: 'png', fullPage: true, timeout: 10000 })
            .catch(() => page.screenshot({ type: 'jpeg', quality: 90, fullPage: true, timeout: 8000 }).catch(() => null));
          if (buf) {
            const cleanAwl = String(applywizzId || '').replace(/["'\\]/g, '').trim().toUpperCase();
            const assessPath = `${cleanAwl}_${Date.now()}_needs_assessment.png`;
            completionShotUrl = await uploadStorageScreenshot('failed-applications', assessPath, buf, 'image/png');
          }
        } catch {}
      }
      taskStatus = 'needs_assessment';
      return {
        status: 'needs_assessment',
        reason: 'Take Assessment step requires candidate/operator completion',
        screenshotUrl: completionShotUrl || null,
        stoppedAtStep: 'Take Assessment',
      };
    } else if (status === 'reached-review' || status === 'reached_review') {
      const isClusterBlueprint = Boolean(options.isClusterBlueprint || options.skipJobDistribution);
      if (!isClusterBlueprint) {
        try {
          const { saveResolvedAnswers, saveScannedJob, recordJobDistributions } = await import('./supabaseClient.mjs');

          const savedScanned = await saveScannedJob({
            applywizzId,
            jobId: task.job_id || task.jobId || null,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            scrapedQuestions: finalScrapedQuestions,
            resolvedAnswers: profile._scrapedReviewFields || [],
            stepNames: profile._discoveredSteps ? [...profile._discoveredSteps] : ['Application'],
            screenshotPath: completionShotUrl,
            scanStatus: 'completed',
          });
          const { preResolveClientAnswersDetailed } = await import('./jobFormCache.mjs');

          const candidateUnanswered = [];

          // Collect review questions that have empty / incomplete scraped values
          for (const q of finalScrapedQuestions) {
            const val = String(q.value ?? q.answer ?? '').trim();
            if (!val || /^(select(\s*one)?|select\.\.\.|choose(\s*one)?|unanswered|please\s*select)$/i.test(val)) {
              candidateUnanswered.push({
                label: q.label || q.question,
                question: q.label || q.question,
                field_type: q.field_type || q.type || 'text',
                step: q.step || 'Review & Submit',
                options: q.options || [],
                is_required: true,
                required: true,
              });
            }
          }

          // Collect wizard steps blocked or unanswered required questions
          if (profile._stepBlocked) {
            for (const [step, items] of Object.entries(profile._stepBlocked)) {
              for (const item of (Array.isArray(items) ? items : [])) {
                const qText = typeof item === 'string' ? item : (item.label || item.id || item.question);
                if (qText && !candidateUnanswered.some(u => u.question.toLowerCase() === qText.toLowerCase())) {
                  candidateUnanswered.push({
                    label: qText,
                    question: qText,
                    field_type: item.type || item.controlType || 'unknown',
                    step,
                    options: item.options || [],
                    is_required: true,
                    required: true,
                  });
                }
              }
            }
          }

          if (Array.isArray(profile._unansweredQuestions)) {
            for (const item of profile._unansweredQuestions) {
              const qText = typeof item === 'string' ? item : (item.label || item.id || item.question);
              if (qText && !candidateUnanswered.some(u => u.question.toLowerCase() === qText.toLowerCase())) {
                candidateUnanswered.push({
                  label: qText,
                  question: qText,
                  field_type: item.type || item.controlType || 'unknown',
                  step: item.step || 'Application',
                  options: item.options || [],
                  is_required: true,
                  required: true,
                });
              }
            }
          }

          // Run 5-tier resolution on any candidateUnanswered so standard/profile/EEO/universal
          // questions (e.g. How did you hear, Terms & Conditions, Disability, Race) are NEVER
          // falsely stored in unanswered_questions.
          let unansweredQuestions = [];
          const resolvedFallbackMap = new Map();
          if (candidateUnanswered.length > 0) {
            const verifyRes = await preResolveClientAnswersDetailed({
              jobUrl,
              schema: { fields_schema: candidateUnanswered, company, role_title: roleTitle || profile._roleTitle },
              profile,
              options: { stage: 'stage1' },
            }).catch(() => null);
            if (verifyRes) {
              unansweredQuestions = Array.isArray(verifyRes.unansweredQuestions) ? verifyRes.unansweredQuestions : [];
              for (const sa of (verifyRes.structuredAnswers || [])) {
                if (sa.is_answered && sa.answer) {
                  resolvedFallbackMap.set(String(sa.question || '').toLowerCase().trim(), sa.answer);
                }
              }
            } else {
              unansweredQuestions = candidateUnanswered.map(u => ({
                question: u.question,
                field_type: u.field_type,
                step: u.step,
                options: u.options,
              }));
            }
          }

          const normalizedResolvedFields = (profile._scrapedReviewFields || []).map((f) => {
            const qText = String(f.question || f.label || '').trim();
            const existingVal = String(f.answer ?? f.value ?? '').trim();
            const isPlaceholder = !existingVal || /^(select(\s*one)?|select\.\.\.|choose(\s*one)?|unanswered|please\s*select)$/i.test(existingVal);
            const fallbackVal = isPlaceholder ? resolvedFallbackMap.get(qText.toLowerCase()) : null;
            const finalVal = fallbackVal || (isPlaceholder ? '' : existingVal);
            return {
              ...f,
              answer: finalVal,
              value: finalVal,
            };
          });

          const unansweredCount = unansweredQuestions.length;

          if (finalScrapedQuestions.length > 0) {
            await recordJobDistributions({
              scannedJobId: savedScanned?.id || null,
              leadApplywizzId: applywizzId,
              jobId: task.job_id || task.jobId || null,
              jobUrl,
              company,
              roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
              scrapedQuestions: finalScrapedQuestions,
              resolvedAnswers: normalizedResolvedFields,
              unansweredQuestions,
              unansweredCount,
              screenshotUrl: completionShotUrl,
              status: unansweredCount > 0 ? 'needs_answers' : 'ready_for_review',
              clients: [{ applywizzId, jobId: task.job_id || task.jobId || null, jobUrl }],
            }).catch(() => {});
          }

          await saveResolvedAnswers({
            applywizzId,
            jobUrl,
            company,
            roleTitle: roleTitle || profile._roleTitle || 'Workday Application',
            resolvedAnswersJson: normalizedResolvedFields,
            unansweredQuestions,
            isFullyAnswered: unansweredCount === 0,
            unansweredCount,
            status: unansweredCount === 0 ? 'ready_for_review' : 'needs_answers',
            screenshotUrl: completionShotUrl,
          });
        } catch {}
      }
      appLog(15, `Playwright: Reached Step 5 (Review & Submit). Form paused for CA review. High-res verification screenshot saved: ${completionShotUrl || 'Supabase'}`);
    }

    taskStatus = status;
    const blueprintReachedReview = Boolean(
      profile?._reachedReviewOrSubmit ||
      hasBrowserReachedReview(browser) ||
      status === 'submitted' ||
      status === 'already_applied' ||
      status === 'reached-review' ||
      status === 'reached_review' ||
      status === 'ready_for_review' ||
      isGlobalStopRequested() ||
      isScanStopRequested()
    );
    if ((options.isClusterBlueprint || options.isScanOnly) && (headless || blueprintReachedReview)) {
      console.log(`   🔒 [${workerId}] Blueprint scan completed — releasing tab/browser cleanly.`);
      await releaseWorkerBrowserOrTab();
    }

    console.log(`   ✅ [${workerId}] Finished task for ${applywizzId} with status: "${status}"`);
    return {
      status,
      ...(passwordResetPayload ? {
        passwordResetPending: true,
        reason: 'password_reset_pending',
        requestedAt: passwordResetPayload.requestedAt,
      } : {}),
      error: !isSuccessStatus ? (detailedDiagnostic || fullFailureReason || status) : undefined,
      failureReason: !isSuccessStatus ? (detailedDiagnostic || fullFailureReason || status) : undefined,
      cacheHit,
      screenshotUrl: completionShotUrl || profile._submissionScreenshotUrl || null,
      reviewScreenshotUrl: completionShotUrl || profile._submissionScreenshotUrl || null,
      stoppedAtStep: stoppedBlock,
      answersMap: {
        ...(profile._scrapedReviewMap || {}),
        ...(profile._filledValues || {}),
        ...(profile._answers || {}),
        ...(profile._resolvedAnswersMap || {}),
      },
      resolvedAnswers: finalScrapedQuestions.filter(q => q.value).map(q => ({
        question: q.label || q.question,
        answer: String(q.value),
        field_type: q.field_type || q.type || 'text',
        step: q.step || 'Application',
        is_answered: true,
      })),
      harvestedFields: finalScrapedQuestions,
      scrapedQuestionsCount: finalScrapedQuestions.length,
      scrapedQuestions: finalScrapedQuestions,
    };
  } catch (err) {
    const isStopFlagActive = Boolean(
      isGlobalStopRequested() ||
      ((options?.isDirectSubmission || task?.isDirectSubmission || String(workerId).includes('submit')) ? isSubmitStopRequested() : isScanStopRequested()) ||
      getWorkerPoolStop(workerId)
    );
    const isUserExplicitStop = Boolean(
      isStopFlagActive ||
      /aborted:\s*global stop requested|stopped by user|stop requested/i.test(err?.message || '')
    );

    if (isUserExplicitStop) {
      console.log(`🛑 [${workerId}] Task #${taskId || task.id} aborted cleanly due to user stop signal.`);
      return { status: 'stopped', error: 'Stopped by user', stoppedAtStep: profile?._currentStep || 'User Stop' };
    }

    console.error(`   ❌ [${workerId}] Error executing task: ${err.message}`);
    if (/target crashed|target page, context or browser has been closed|browser has been closed|target closed|pthread_create|eagain/i.test(String(err?.message || ''))) {
      try {
        const { triggerScannerCrashFallback } = await import('./browserLifecycle.mjs');
        triggerScannerCrashFallback(err.message);
      } catch {}
    }
    // Failed job: skipped saving schema to scanned_jobs
    let errShotUrl = null;
    let errStep = profile?._currentStep || 'Runtime Exception';
    try {
      if (page && !page.isClosed()) {
        const { detectWorkdayStep } = await import('./stateDetector.mjs');
        const liveStep = await detectWorkdayStep(page).catch(() => null);
        if (liveStep && liveStep !== 'Unknown') errStep = liveStep;
        if (/auth|login|sign[- ]?in|create.*account|verification|zoho/i.test(err?.message || '')) errStep = 'Authentication';
        // MANDATORY: Full-page high-resolution screenshot on ANY failure across Attempt 1, Attempt 2, and Attempt 3!
        const buf = await page.screenshot({ type: 'png', fullPage: true, timeout: 10000 })
          .catch(() => page.screenshot({ type: 'jpeg', quality: 90, fullPage: true, timeout: 8000 }).catch(() => null))
          .catch(() => page.screenshot({ type: 'jpeg', quality: 90, timeout: 5000 }).catch(() => null));
        if (buf) {
          const timestamp = Date.now();
          const cleanAwl = String(applywizzId || '').replace(/["'\\]/g, '').trim().toUpperCase();
          const cleanTaskId = String(taskId || task.id || timestamp).replace(/["'\\]/g, '').trim();
          const attemptSuffix = currentAttempt ? `_attempt${currentAttempt}` : '';
          const failStoragePath = `${cleanAwl}_${cleanTaskId}${attemptSuffix}_failed_${timestamp}.png`;
          errShotUrl = await uploadStorageScreenshot('failed-applications', failStoragePath, buf, 'image/png');
          if (errShotUrl) {
            console.log(`[${workerId}] Attempt ${currentAttempt} failure screenshot uploaded: ${failStoragePath}`);
          }
        }
      }
    } catch (shotErr) {
      console.warn(`[${workerId}] Screenshot error in catch block:`, shotErr.message);
    }

    let fullErrReason = `${err.message} (stopped at ${errStep}) [step: ${errStep}]`;
    if (errShotUrl) fullErrReason += ` [screenshot: ${errShotUrl}]`;

    appLog(99, `Task halted: ${fullErrReason}`);

    if (queueTaskId && !options.isClusterBlueprint) {
      await updateQueueTaskStatus(queueTaskId, { status: 'failed', errorMessage: fullErrReason, screenshotPath: errShotUrl });
    }
    await upsertSupabaseApplication({
      applywizzId,
      jobUrl,
      company,
      roleTitle: roleTitle || profile?._roleTitle || 'Workday Application',
      status: 'failed',
      failureReason: fullErrReason,
      failureScreenshotUrl: errShotUrl,
      stoppedAtStep: errStep,
    }).catch(() => {});

    const answeredSoFar = [];
    if (profile?._filledValues) {
      for (const [qLabel, qVal] of Object.entries(profile._filledValues)) {
        if (qLabel && qVal != null) {
          answeredSoFar.push({
            question: qLabel,
            answer: String(qVal),
            step: profile?._currentStep || errStep || 'Application',
            is_answered: true,
          });
        }
      }
    }
    if (profile?._answerCache && answeredSoFar.length === 0) {
      for (const [qLabel, qVal] of profile._answerCache.entries()) {
        if (qLabel && qVal != null) {
          answeredSoFar.push({
            question: qLabel,
            answer: String(qVal),
            step: profile?._currentStep || errStep || 'Application',
            is_answered: true,
          });
        }
      }
    }

    const isAtReview = String(errStep).toLowerCase().includes('review') || String(profile?._currentStep).toLowerCase().includes('review');

    if (isAtReview) {
      console.log(`ℹ️ [${workerId}] Exception occurred after reaching Review step ("${errStep}"). Will NOT record to failed_jobs.`);
      if (options.isClusterBlueprint || options.isScanOnly) {
        return {
          status: 'reached-review',
          stoppedAtStep: 'Step 5: Review & Submit',
          screenshotUrl: errShotUrl || profile?._submissionScreenshotUrl || null,
          answersMap: {
            ...(profile?._scrapedReviewMap || {}),
            ...(profile?._filledValues || {}),
            ...(profile?._answers || {}),
          },
          harvestedFields: profile?._scrapedQuestions || [],
          scrapedQuestions: profile?._scrapedQuestions || [],
        };
      }
    } else if (!options.isClusterBlueprint && !options.isScanOnly && isFinalAttempt) {
      try {
        const { recordFailedJob, recordApplicationFailure } = await import('./supabaseClient.mjs');
        await recordFailedJob({
          applywizzId,
          jobId: task.job_id || task.jobId || null,
          jobUrl,
          company,
          roleTitle: roleTitle || profile?._roleTitle || 'Workday Application',
          failureReason: fullErrReason,
          failedAtStep: errStep,
          screenshotPath: errShotUrl,
          resolvedAnswers: answeredSoFar,
        });
        await recordApplicationFailure({
          applywizzId,
          jobId: task.job_id || task.jobId || null,
          jobUrl,
          company,
          roleTitle: roleTitle || profile?._roleTitle || 'Workday Application',
          failureReason: fullErrReason,
          screenshotPath: errShotUrl,
        });
      } catch {}
    }

    taskStatus = 'error';
    return { status: 'error', error: err.message, cacheHit, screenshotUrl: errShotUrl, stoppedAtStep: errStep };
  } finally {
    try { unregisterWorkerContext(workerId); } catch {}
    try { await updateWorkerStatus(workerId, { state: 'idle', current_application_id: null }); } catch {}
    try { await releaseWorkerBrowserOrTab(); } catch {}
    try { releaseBrowserSlot(workerId); } catch {}
    try { cleanupOrphanChromeProcesses(); } catch {}
    if (typeof global.gc === 'function' && Math.random() < 0.2) {
      try { global.gc(); } catch {}
    }
  }
}

/**
 * Run tasks using a pool of N concurrent workers (dynamically from env).
 */
export async function runWorkerPool(tasks = [], {
  concurrency = (Number(process.env.WORKER_COUNT) || Number(process.env.WORKERS) || 2),
  headless = true,
  confirmSubmit = false,
  dryRun = false,
  defaultPassword = '',
} = {}) {
  const total = tasks.length;
  console.log(`⚡ ${concurrency}-WORKER BATCH CONTROLLER: Running ${total} tasks with ${concurrency} parallel workers`);

  const results = [];
  let currentIndex = 0;

  async function workerLoop(workerNumber) {
    const workerId = `Worker-${workerNumber}`;
    while (true) {
      const index = currentIndex++;
      if (index >= total) break;

      const task = tasks[index];
      const result = await executeWorkerTask({
        task,
        workerId,
        taskIndex: index + 1,
        totalTasks: total,
        options: {
          headless,
          confirmSubmit,
          dryRun,
          defaultPassword,
        },
      });

      results.push({
        applywizzId: task.applywizzId || task.applywizz_id,
        jobUrl: task.jobUrl || task.job_url,
        company: task.company,
        status: result.status,
        cacheHit: result.cacheHit || false,
        error: result.error,
      });
    }
  }

  // Launch parallel workers
  const workerPromises = [];
  for (let w = 1; w <= concurrency; w++) {
    workerPromises.push(workerLoop(w));
  }

  await Promise.all(workerPromises);

  // Print Summary
  console.log(`📊 ${concurrency}-WORKER EXECUTION SUMMARY`);
  const submitted = results.filter((r) => r.status === 'submitted').length;
  const reachedReview = results.filter((r) => r.status === 'reached-review').length;
  const cacheHits = results.filter((r) => r.cacheHit).length;
  const failed = results.filter((r) => ['error', 'auth_failed', 'invalid_url', 'profile_load_failed', 'auth_missing'].includes(r.status)).length;
  const incomplete = results.length - (submitted + reachedReview + failed);

  console.log(`  Total Tasks Processed: ${results.length} | ✅ Submitted: ${submitted} | 🎯 Reached Review: ${reachedReview} | ⚡ Cache Hits: ${cacheHits} | ❌ Failed: ${failed}${incomplete > 0 ? ` | ⚠️ Incomplete: ${incomplete}` : ''}`);

  return results;
}

/**
 * Run workers directly against Supabase batch_job_queue.
 * ─────────────────────────────────────────────────────
 * Link-Clustered Fair-Share Scheduler
 * ─────────────────────────────────────────────────────
 * Strategy:
 *   1. Fetch ALL pending tasks for active CAs in one query.
 *   2. Group tasks by job_url (cluster).
 *   3. Sort into fair-share round-robin order across CA emails.
 *   4. Within each URL cluster: first task = "Blueprint Worker"
 *      (scans form, writes schema to Supabase job_form_schemas).
 *      Subsequent tasks = "Cache-Fill Workers" (wait for blueprint
 *      to populate cache, then fill instantly in 3-5s).
 *   5. Workers atomically claim their pre-assigned task by ID.
 */
export async function runQueueWorkerPool({
  concurrency = 1,
  headless = true,
  dryRun = false,
  confirmSubmit = !dryRun,
  defaultPassword = '',
  maxTasks = Infinity,
  activeCaOnly = false,
  caEmails = null,
} = {}) {
  setWorkerPoolStop(false);
  if (await isWorkerPoolStopRequested()) {
    console.log('🛑 [WORKER POOL] STOPPED: Active stop flag detected before pool start. Bot will NOT trigger.');
    return [];
  }

  // ── 1. Resolve active CA candidate scope ───────────────────────────
  let allowedCandidateIds = null;
  let activeEmails = [];
  let clientToCaMap = {};
  if (activeCaOnly || caEmails) {
    const caScope = await getActiveCaCandidateIds({ caEmails });
    allowedCandidateIds = caScope.candidateIds;
    activeEmails = caScope.activeEmails;
    clientToCaMap = caScope.clientToCaMap || {};
    console.log(`\n🔒 ACTIVE CA LEASING SCOPE:`);
    console.log(`   Active CA(s): ${activeEmails.length ? activeEmails.join(', ') : 'None'}`);
    console.log(`   Assigned Clients (${allowedCandidateIds.length}): ${allowedCandidateIds.join(', ') || 'None'}`);
    if (allowedCandidateIds.length === 0) {
      console.log('   🛑 [WORKER POOL] No candidates found for active CA(s). Bot will NOT trigger.');
      return [];
    }

    const totalApps = await getTotalApplicationCountForCandidates(allowedCandidateIds);
    if (totalApps === 0) {
      console.log('   🛑 [WORKER POOL] STOPPED: Application count is 0 for all clients of active CA(s). Bot will NOT trigger.');
      return [];
    }
  }

  // ── 2. Bulk-fetch all pending tasks for cluster analysis ────────────
  const allTasks = await fetchPendingTasksForActiveCAs(allowedCandidateIds);
  const pendingCount = allTasks.length;

  console.log(`⚡ ${concurrency}-WORKER LINK-CLUSTERED FAIR-SHARE QUEUE CONTROLLER | Mode: ${headless ? 'Headless' : 'Headed'} | Pending Tasks: ${pendingCount}`);

  if (pendingCount === 0) {
    console.log('🛑 [WORKER POOL] STOPPED: 0 pending tasks found. Bot will NOT trigger.');
    return [];
  }

  // ── 3. Build Link-Cluster Map ───────────────────────────────────────
  // urlClusterMap: normalizedUrl → [task, ...]  (first is blueprint)
  const urlClusterMap = new Map();
  for (const t of allTasks) {
    const url = String(t.job_url || '').replace(/\s+/g, '').trim();
    if (!urlClusterMap.has(url)) urlClusterMap.set(url, []);
    urlClusterMap.get(url).push(t);
  }

  const uniqueUrls = urlClusterMap.size;
  const repeatedUrls = [...urlClusterMap.values()].filter((g) => g.length > 1).length;
  console.log(`📊 Link-Cluster Analysis:`);
  console.log(`   Unique Job URLs: ${uniqueUrls}  |  Repeated URLs (cache-fill eligible): ${repeatedUrls}`);

  // ── 4. Fair-Share Round-Robin ordering across CAs AND Clients ───────
  // First group by CA email -> then round-robin across clients within each CA
  const caClientBuckets = new Map();
  for (const t of allTasks) {
    const awlId = String(t.applywizz_id || '').trim();
    const caEmail = (t.ca_email || clientToCaMap[awlId] || '').toLowerCase().trim() || 'unassigned';
    if (!caClientBuckets.has(caEmail)) caClientBuckets.set(caEmail, new Map());
    const clientMap = caClientBuckets.get(caEmail);
    if (!clientMap.has(awlId)) clientMap.set(awlId, []);
    clientMap.get(awlId).push(t);
  }

  // Within each CA, interleave across assigned clients so workers don't collide on the same client
  const caTaskBuckets = new Map();
  for (const [caEmail, clientMap] of caClientBuckets.entries()) {
    const interleavedClientTasks = [];
    const clientIters = [...clientMap.values()].map((arr) => arr[Symbol.iterator]());
    let hasMore = true;
    while (hasMore) {
      hasMore = false;
      for (const it of clientIters) {
        const nxt = it.next();
        if (!nxt.done) {
          interleavedClientTasks.push(nxt.value);
          hasMore = true;
        }
      }
    }
    caTaskBuckets.set(caEmail, interleavedClientTasks);
  }

  // Interleave across CAs in round-robin order
  const orderedTasks = [];
  const caIterators = [...caTaskBuckets.values()].map((b) => b[Symbol.iterator]());
  let progress = true;
  while (progress) {
    progress = false;
    for (const iter of caIterators) {
      const next = iter.next();
      if (!next.done) {
        orderedTasks.push(next.value);
        progress = true;
      }
    }
  }

  // Preserve round-robin order while placing each URL's blueprint task before its cache-fill tasks.
  // CRITICAL: Tasks that have been approved by CA ('approved_for_submission') receive top priority
  // so final submission triggers immediately when CA clicks Submit in the review modal!
  const approvedTasks = orderedTasks.filter((t) => t.status === 'approved_for_submission' || t.status === 'approved_by_ca' || t.status === 'queued_for_submission');
  const regularTasks = orderedTasks.filter((t) => t.status !== 'approved_for_submission' && t.status !== 'approved_by_ca' && t.status !== 'queued_for_submission');

  const urlOrder = new Map();
  const blueprintTasks = [];
  const cacheFillTasks = [];
  for (const t of regularTasks) {
    const url = String(t.job_url || '').replace(/\s+/g, '').trim();
    if (!urlOrder.has(url)) {
      urlOrder.set(url, 'blueprint');
      blueprintTasks.push(t);
    } else {
      cacheFillTasks.push(t);
    }
  }
  const fairTasks = [...approvedTasks, ...blueprintTasks, ...cacheFillTasks];

  console.log(`   Fair-Share Order Built: ${fairTasks.length} tasks (${approvedTasks.length} CA-approved for instant submit) across ${caTaskBuckets.size} active CA(s)\n`);

  // ── 5. Cluster Synchronization Primitives ──────────────────────────
  // urlCluster: URL → { state: 'scanning'|'cached'|'failed', resolve: fn }
  const urlCluster = new Map();

  function markUrlScanning(url) {
    if (!urlCluster.has(url)) {
      let resolveFn;
      const waitPromise = new Promise((res) => { resolveFn = res; });
      urlCluster.set(url, { state: 'scanning', waitPromise, resolveFn });
    }
  }

  function markUrlCached(url) {
    const entry = urlCluster.get(url);
    if (entry) {
      entry.state = 'cached';
      entry.resolveFn?.(); // release any waiting workers
    } else {
      urlCluster.set(url, { state: 'cached', waitPromise: Promise.resolve(), resolveFn: () => {} });
    }
  }

  async function waitForUrlCache(url, timeoutMs = 120_000) {
    const entry = urlCluster.get(url);
    if (!entry || entry.state === 'cached') return true;
    let timerId;
    const timeout = new Promise((res) => { timerId = setTimeout(() => res(false), timeoutMs); });
    const cached = entry.waitPromise.then(() => true);
    try {
      return await Promise.race([cached, timeout]);
    } finally {
      clearTimeout(timerId);
    }
  }

  // ── 6. Shared Task Queue (index pointer, atomic via closure) ────────
  const results = [];
  let taskPointer = 0;
  const taskLimit = Math.min(fairTasks.length, maxTasks);

  // ── 7. Worker Loop ──────────────────────────────────────────────────
  async function queueWorkerLoop(workerNumber) {
    const workerId = `worker_${workerNumber}`;

    while (taskPointer < taskLimit) {
      if (await isWorkerPoolStopRequested()) {
        console.log(`   🛑 [${workerId}] Stop requested! Halting worker loop.`);
        await updateWorkerStatus(workerId, {
          state: 'idle',
          current_application_id: null,
          stage: 'submitting',
          bot_name: `Worker ${workerNumber}`,
        }).catch(() => {});
        break;
      }

      // ── CA Session Lifecycle Watchdog (Immediate stop on Logout; 2-min grace on browser disconnect) ──
      if (activeCaOnly && caEmails?.length) {
        try {
          const ops = await getActiveOperators().catch(() => []);
          const ca = ops.find((o) => caEmails.some((e) => e.toLowerCase() === (o.email || '').toLowerCase().trim()));
          if (!ca || (ca.status || '').toLowerCase() === 'logged_out' || (ca.status || '').toLowerCase() === 'inactive') {
            console.log(`   ⏹ [${workerId}] CA has logged out or is inactive. Terminating worker pool.`);
            break;
          }
          const lastActivity = new Date(ca.updated_at || ca.last_sign_in || 0).getTime();
          if (Date.now() - lastActivity > 2 * 60 * 1000) {
            console.log(`   ⏹ [${workerId}] CA browser session disconnected for > 2 minutes. Terminating worker pool.`);
            break;
          }
        } catch {}
      }

      // Atomically grab next task index
      const myIndex = taskPointer++;
      if (myIndex >= taskLimit) break;

      const taskMeta = fairTasks[myIndex];
      if (!taskMeta) break;

      const url = String(taskMeta.job_url || '').replace(/\s+/g, '').trim();
      const clusterEntry = urlCluster.get(url);
      const isBlueprint = !clusterEntry; // first time we see this URL → blueprint role

      if (isBlueprint) {
        // Mark this URL as being scanned by this worker
        markUrlScanning(url);
        console.log(`   🔍 [${workerId}] BLUEPRINT  → ${taskMeta.applywizz_id} @ ${url.slice(0, 60)}`);
      } else {
        // Cache-fill: wait for blueprint to finish scanning
        console.log(`   ⏳ [${workerId}] CACHE-FILL → ${taskMeta.applywizz_id} @ ${url.slice(0, 60)} (waiting for blueprint...)`);
        const cacheReady = await waitForUrlCache(url, 120_000);
        if (cacheReady) {
          console.log(`   ⚡ [${workerId}] Cache ready! Proceeding with instant pre-resolved fill.`);
        } else {
          console.log(`   ⚠️  [${workerId}] Cache wait timeout for URL. Proceeding anyway (will scan independently).`);
        }
      }

      // Atomically claim this specific task by ID from Supabase
      const claimedTask = await leaseSpecificQueueTask(taskMeta.id, workerId);
      if (!claimedTask) {
        // Already claimed by another worker (race condition on restart, skip)
        console.log(`   ↩️  [${workerId}] Task ${taskMeta.id} already claimed by another worker. Skipping.`);
        if (isBlueprint) markUrlCached(url); // don't block cache-fill workers
        continue;
      }

      if (await isWorkerPoolStopRequested()) {
        console.log(`   🛑 [${workerId}] Stop requested before executing claimed task ${claimedTask.id}. Halting.`);
        await updateWorkerStatus(workerId, { state: 'idle', current_application_id: null }).catch(() => {});
        break;
      }

      const result = await executeWorkerTask({
        task: {
          ...claimedTask,
          queueTaskId: claimedTask.id,
          applywizzId: claimedTask.applywizz_id,
          jobUrl: claimedTask.job_url,
        },
        workerId,
        taskIndex: myIndex + 1,
        totalTasks: taskLimit,
        options: {
          headless,
          confirmSubmit,
          dryRun,
          defaultPassword,
          allowedCandidateIds,
        },
      });

      // After blueprint finishes (success or failure), release cache-fill workers
      if (isBlueprint) {
        markUrlCached(url);
        if (result.status === 'submitted' || result.cacheHit === false) {
          console.log(`   ✅ [${workerId}] Blueprint DONE for ${url.slice(0, 60)} — cache-fill workers unblocked.`);
        }
      }

      results.push({
        applywizzId: claimedTask.applywizz_id,
        jobUrl: claimedTask.job_url,
        company: claimedTask.company,
        status: result.status,
        cacheHit: result.cacheHit || false,
        isBlueprint,
        error: result.error,
      });
    }

    await updateWorkerStatus(workerId, { state: 'idle', current_application_id: null }).catch(() => {});
  }

  // ── 8. Launch Workers ───────────────────────────────────────────────
  const workerPromises = [];
  for (let w = 1; w <= concurrency; w++) {
    workerPromises.push(queueWorkerLoop(w));
  }
  await Promise.all(workerPromises);

  for (let w = 1; w <= concurrency; w++) {
    await updateWorkerStatus(`worker_${w}`, {
      state: 'idle',
      current_application_id: null,
      stage: 'submitting',
      bot_name: `Worker ${w}`,
    }).catch(() => {});
  }

  // ── 9. Summary ──────────────────────────────────────────────────────
  console.log(`📊 ${concurrency}-WORKER LINK-CLUSTERED FAIR-SHARE SUMMARY`);
  const submitted = results.filter((r) => r.status === 'submitted').length;
  const reachedReview = results.filter((r) => r.status === 'reached_review' || r.status === 'reached-review').length;
  const cacheHits = results.filter((r) => r.cacheHit).length;
  const blueprints = results.filter((r) => r.isBlueprint).length;
  const cacheFills = results.filter((r) => !r.isBlueprint && r.cacheHit).length;
  const failed = results.filter((r) => ['error', 'auth_failed', 'invalid_url', 'profile_load_failed', 'auth_missing'].includes(r.status)).length;

  console.log(`  Processed: ${results.length} | ✅ Submitted: ${submitted} | 🎯 Reached Review: ${reachedReview} | 🔍 Blueprints: ${blueprints} | ⚡ Cache-Fills: ${cacheFills} | ❌ Failed: ${failed} | 🏆 Cache Eff: ${results.length > 0 ? Math.round((cacheHits / results.length) * 100) : 0}%`);

  return results;
}

/**
 * Execute a single targeted application submission directly for a specific candidate.
 * Dispatched on-demand when a Career Associate clicks "Review & Submit" in the Slide Drawer.
 *
 * Guarantees:
 * 1. Runs strictly on an assigned submitting worker (submitting_worker_1, 2, or 3).
 * 2. Does NOT trigger the global batch runner; logs remain isolated to this single application.
 * 3. Immediately marks job_distributions.status = 'applying'.
 * 4. Navigates via Playwright, applies 4-tier resolved answers, handles Zoho Mail verification/reset if prompted.
 * 5. On submission success: captures final confirmation screenshot, uploads to Supabase Storage,
 *    saves to job_distributions.application_submitted_screenshot_url, and marks status = 'submitted'.
 * 6. On failure: captures failure screenshot, records to failed_jobs with resolved_answers,
 *    and marks job_distributions.status = 'failed'.
 */
export async function executeSingleTargetedSubmission({
  distributionId = null,
  applywizzId = '',
  jobUrl = '',
  workerId = 'worker_1',
  headless = true,
  defaultPassword = process.env.WORKDAY_PASSWORD || 'Applywizz@2026789',
} = {}) {
  const cleanId = String(applywizzId || '').trim().toUpperCase();
  const cleanUrl = String(jobUrl || '').trim();
  const now = new Date().toISOString();

  console.log(`🎯 [TARGETED SUBMISSION TRIGGERED] Worker: ${workerId} | Candidate: ${cleanId} | URL: ${cleanUrl} | Dist: ${distributionId || 'Lookup'}`);

  // 1. Fetch task details from job_distributions (reuse module-level Supabase client when available)
  let sb = supabase;
  if (!sb) {
    const { createClient } = await import('@supabase/supabase-js');
    const { loadLocalEnvOnce } = await import('./supabaseClient.mjs');
    loadLocalEnvOnce();
    sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  }

  let distRow = null;
  try {
    if (distributionId) {
      const { data } = await sb.from('job_distributions').select('*').eq('id', distributionId).maybeSingle();
      distRow = data;
    }
    if (!distRow && cleanId && cleanUrl) {
      const { data } = await sb.from('job_distributions').select('*').eq('applywizz_id', cleanId).eq('job_url', cleanUrl).maybeSingle();
      distRow = data;
    }
  } catch (err) {
    console.warn(`   ⚠️ [${workerId}] Warning fetching distribution record: ${err?.message}`);
  }

  const finalApplywizzId = cleanId || distRow?.applywizz_id || '';
  const finalJobUrl = cleanUrl || distRow?.job_url || '';
  const company = distRow?.company || extractWorkdayCompanyName(finalJobUrl);
  const roleTitle = distRow?.role_title || 'Workday Application';

  if (!finalApplywizzId || !finalJobUrl) {
    throw new Error(`Targeted submission requires both applywizzId and jobUrl (received: ${finalApplywizzId}, ${finalJobUrl})`);
  }

  // 2. Set worker status & job_distributions to applying
  await updateWorkerStatus(workerId, {
    state: 'in_flight',
    stage: 'submitting',
    current_application_id: distributionId || `${finalApplywizzId}:${finalJobUrl}`,
    bot_name: `Submitting Worker ${workerId.slice(-1)}`,
  }).catch(() => {});

  try {
    if (distributionId) {
      await sb.from('job_distributions').update({
        status: 'applying',
        worker_id: workerId,
        reviewed_by: 'Career Associate',
        reviewed_at: now,
        updated_at: now,
      }).eq('id', distributionId);
    } else {
      await sb.from('job_distributions').update({
        status: 'applying',
        worker_id: workerId,
        reviewed_by: 'Career Associate',
        reviewed_at: now,
        updated_at: now,
      }).eq('applywizz_id', finalApplywizzId).eq('job_url', finalJobUrl);
    }
  } catch {}

  // 3. Execute submission task via Playwright
  let result = null;
  try {
    result = await executeWorkerTask({
      task: {
        id: distributionId,
        applywizzId: finalApplywizzId,
        jobUrl: finalJobUrl,
        company,
        roleTitle,
        status: 'approved_for_submission',
        pre_resolved_answers: distRow?.resolved_answers || [],
      },
      workerId,
      taskIndex: 1,
      totalTasks: 1,
      options: {
        headless: Boolean(headless),
        confirmSubmit: true,
        dryRun: false,
        defaultPassword,
      },
    });
  } catch (err) {
    result = {
      status: 'failed',
      error: err?.message || 'Execution error',
      failureReason: err?.message || 'Execution error',
    };
  }

  const isSubmitted = result?.status === 'submitted';
  const finalProofShot = result?.screenshotUrl || result?.proof_screenshot_url || null;

  // 4. Update job_distributions with final status and proof screenshot
  const completionTimestamp = new Date().toISOString();
  if (isSubmitted) {
    console.log(`\n🎉 [${workerId}] TARGETED SUBMISSION SUCCEEDED! Verified Workday confirmation proof saved: ${finalProofShot || 'Uploaded'}`);
    const updateBody = {
      status: 'submitted',
      application_submitted_screenshot_url: finalProofShot,
      worker_id: workerId,
      updated_at: completionTimestamp,
    };
    if (distributionId) {
      const { error: dErr } = await sb.from('job_distributions').update(updateBody).eq('id', distributionId);
      if (dErr) console.warn(`   ⚠️ [${workerId}] Warning updating job_distributions:`, dErr.message);
      else console.log(`   ✅ [${workerId}] job_distributions record #${distributionId} updated to 'submitted' with proof: ${finalProofShot || 'saved'}`);
    } else {
      const { error: dErr } = await sb.from('job_distributions').update(updateBody).eq('applywizz_id', finalApplywizzId).eq('job_url', finalJobUrl);
      if (dErr) console.warn(`   ⚠️ [${workerId}] Warning updating job_distributions:`, dErr.message);
      else console.log(`   ✅ [${workerId}] job_distributions record updated to 'submitted' with proof: ${finalProofShot || 'saved'}`);
    }
  } else {
    console.log(`\n❌ [${workerId}] Targeted submission stopped (${result?.failureReason || result?.status || 'Failed'}).`);
    const isAlreadyApplied = result?.status === 'already_applied';
    const currentAttempt = Number(distRow?.attempt_count || 1);
    const nextAttempt = currentAttempt + 1;
    const isFatal = isAlreadyApplied || currentAttempt >= 3;
    const targetStatus = isAlreadyApplied ? 'already_applied' : (isFatal ? 'failed' : 'ready_for_review');
    const attemptPrefix = isAlreadyApplied ? '' : `[Attempt ${currentAttempt}/3] `;
    const rawReason = result?.failureReason || result?.error || (isAlreadyApplied ? 'Application already submitted on Workday' : 'Submission halted');
    const updateBody = {
      status: targetStatus,
      attempt_count: nextAttempt,
      error_message: `${attemptPrefix}${rawReason}`,
      application_submitted_screenshot_url: finalProofShot,
      worker_id: isFatal ? workerId : null,
      worker_leased_at: null,
      updated_at: completionTimestamp,
    };
    if (distributionId) {
      try {
        await sb.from('job_distributions').update(updateBody).eq('id', distributionId).neq('status', 'submitted').neq('status', 'completed');
      } catch {}
    }
    if (finalApplywizzId && finalJobUrl) {
      try {
        await sb.from('job_distributions').update(updateBody).eq('applywizz_id', finalApplywizzId).eq('job_url', finalJobUrl).neq('status', 'submitted').neq('status', 'completed');
      } catch {}
    }
  }

  // 5. Release worker back to idle
  await updateWorkerStatus(workerId, {
    state: 'idle',
    stage: 'submitting',
    current_application_id: null,
    bot_name: `Submitting Worker ${workerId.slice(-1)}`,
  }).catch(() => {});

  // 6. FIFO Next-in-Queue Auto Dispatcher: Pick next queued task
  try {
    const { data: nextQueue } = await sb
      .from('job_distributions')
      .select('*')
      .eq('status', 'queued')
      .order('created_at', { ascending: true })
      .limit(1);

    if (nextQueue && nextQueue.length > 0) {
      const nextItem = nextQueue[0];
      console.log(`\n⚡ [FIFO QUEUE] Next queued application #${nextItem.id} found! Triggering ${workerId}...`);
      executeSingleTargetedSubmission({
        distributionId: nextItem.id,
        applywizzId: nextItem.applywizz_id,
        jobUrl: nextItem.job_url,
        workerId,
        headless,
      }).catch((qErr) => {
        console.error(`❌ [FIFO QUEUE ERROR]:`, qErr?.message);
      });
    }
  } catch {}

  return {
    success: isSubmitted,
    status: result?.status || (isSubmitted ? 'submitted' : 'failed'),
    screenshotUrl: finalProofShot,
    workerId,
    applywizzId: finalApplywizzId,
    jobUrl: finalJobUrl,
  };
}



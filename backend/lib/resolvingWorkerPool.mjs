/**
 * resolvingWorkerPool.mjs — Stage 2: 3-Worker Parallel Answer Resolution
 *
 * Runs strictly 3 resolving workers (resolving_worker_1, resolving_worker_2, resolving_worker_3):
 * 1. Reads scanned_jobs that have harvested questions.
 * 2. Matches questions against candidate facts, Zoho/ApplyWizz profiles, and resumes.
 * 3. Saves structured 4-tier answers into job_distributions with status 'ready_for_review'.
 * 4. Dynamically updates resolving_worker_1..3 rows in worker_status.
 * 5. Halts immediately if Stop is requested.
 */

import { updateWorkerStatus, recordJobDistributions, getActiveCaCandidateIds, recordNovelQABankAnswer } from './supabaseClient.mjs';
import { loadProfile } from './planner.mjs';
import { preResolveClientAnswersDetailed } from './jobFormCache.mjs';
import { isGlobalStopRequested, isScanStopRequested } from './browserLifecycle.mjs';
import { getCleanSupabaseEnv } from './clusterBatchRunner.mjs';
import { httpsJsonWithRetry } from './httpClient.mjs';
import { parseCandidateAwlIds } from './candidateParser.mjs';

import { PIPELINE_CONFIG } from '../config/pipelineConfig.mjs';

export const RESOLVER_WORKER_IDS = (PIPELINE_CONFIG.resolveWorkerIds || Array.from({ length: 2 }, (_, i) => `resolving_worker_${i + 1}`)).slice(0, 2);

/**
 * Universal Question Copying Policy:
 * USER RULE: ONLY TWO details are allowed to copy from lead blueprint to followers:
 * 1. Race / Ethnicity (default Asian for all)
 * 2. Terms & Conditions / Agreements / Declarations
 *
 * ALL OTHER questions (Gender, Veteran, Disability, How did you hear about us,
 * Personal Identity, Contact details, Work Experience, Education, and custom questions)
 * are strictly RESTRICTED from copying and MUST resolve dynamically per candidate.
 */
export function isAllowedUniversalLeadQuestion(text = '') {
  const t = String(text || '').trim();

  // ALLOWED 1: Race / Ethnicity (default Asian for all)
  if (/race(\s*[\/\-]\s*ethnicity)?|^ethnicity$|ethnic\s*background/i.test(t) && !/hispanic|latino/i.test(t)) {
    return true;
  }

  // ALLOWED 2: Terms & Conditions / Agreements / Consent / Privacy / Declaration
  if (/terms|condition|certif|acknowledge|agree|consent|foregoing|privacy|policy|declaration|electronic\s*signature\s*consent/i.test(t)) {
    if (/first\s*name|last\s*name|full\s*name|type\s*your\s*name|signature\s*name/i.test(t)) return false;
    return true;
  }

  // Strict restriction: personal identity, contact, experience, education, gender, disability, veteran must NEVER be copied
  if (/\bname\b|\bphone\b|\bmobile\b|\bemail\b|\baddress\b|\bcity\b|\bstate\b|\bzip\b|\bpostal\b|\bexperience\b|\beducation\b|\bcompany\b|\bschool\b|\buniversity\b|\bdegree\b|\bmajor\b|field\s*of\s*study|\bsalary\b|\bcompensation\b|\bnotice\b|\brelocat/i.test(t)) {
    return false;
  }
  if (/gender|sex\b|disability|veteran|military/i.test(t)) {
    return false;
  }

  // ALL OTHER DETAILS ARE STRICTLY RESTRICTED FROM COPYING FROM LEAD (must remain dynamic per client)
  return false;
}

/**
 * Universal Question Copying Policy: ONLY allowed universal questions can copy from lead blueprint
 * (How did you hear about us, Race/Ethnicity, Terms & Conditions/Agreements).
 * Personal Identity, Experience, Education, Gender, Veteran, Disability, and custom answers MUST NOT be copied from lead!
 */

/**
 * Run Stage 2: Parallel Resolving Pool
 */
export async function runResolvingWorkerPool(options = {}) {
// [SILENCED]   console.log(`\n${'═'.repeat(72)}`);
// [SILENCED]   console.log(`⚡ [STAGE 2: RESOLVER] Launching ${RESOLVER_WORKER_IDS.length} Resolving Workers for Candidate Answers...`);
// [SILENCED]   console.log(`   Workers: ${RESOLVER_WORKER_IDS.join(', ')}`);
// [SILENCED]   console.log(`${'═'.repeat(72)}\n`);

  if (isGlobalStopRequested() || isScanStopRequested()) {
// [SILENCED]     console.log(`🛑 [STAGE 2] Stop requested. Aborting resolving pool.`);
    return { success: false, aborted: true };
  }

  // Respect manual deletion of job_distributions (ready_for_review):
  // Unless recoverScanned === true is explicitly requested, do NOT resurrect rows from scanned_jobs
  // when job_distributions has 0 ready_for_review rows and no brand-new links were just scanned.
  if (!options.recoverScanned && (!Array.isArray(options.newlyScannedUrls) || options.newlyScannedUrls.length === 0)) {
    const checkReadyCountFn = options.checkReadyCountFn || (async () => {
      const { getRemainingReadyForReviewCount } = await import('./submissionWorkerPool.mjs');
      return getRemainingReadyForReviewCount();
    });
    const readyCount = await checkReadyCountFn().catch(() => 0);
    if (readyCount === 0) {
      console.log('ℹ️ [STAGE 2] No jobs ready_for_review in job_distributions — standing by idle (never auto-recovering deleted scanned jobs).');
      return { success: true, processedCount: 0, idle: true };
    }
  }

  // 1. Fetch scanned jobs with question schemas
  const { url, key, configured } = getCleanSupabaseEnv();
  if (!configured) {
    console.warn(`[STAGE 2] Supabase not configured.`);
    return { success: false, error: 'Database not configured' };
  }

  const scannedRes = await httpsJsonWithRetry({
    url: `${url}/rest/v1/scanned_jobs?select=id,applywizz_id,job_url,company,role_title,scraped_questions,resolved_answers,screenshot_path&order=created_at.desc&limit=500`,
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });

  let scannedJobs = (scannedRes.ok && scannedRes.json()) || [];
  if (!Array.isArray(scannedJobs) || scannedJobs.length === 0) {
// [SILENCED]     console.log(`[STAGE 2] No scanned jobs with questions waiting for resolution.`);
    return { success: true, processedCount: 0 };
  }

  // Match scanned jobs strictly against active pending/queued/scanning batch_job_queue links.
  // Never fall back to all scanned_jobs or resurrect already_scanned jobs deleted from job_distributions.
  try {
    const activeQRes = await httpsJsonWithRetry({
      url: `${url}/rest/v1/batch_job_queue?select=job_url&status=in.(pending,queued,scanning)&limit=2000`,
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    const activeRows = (activeQRes.ok && activeQRes.json()) || [];
    const activeBatchUrls = Array.isArray(activeRows) ? activeRows.map((r) => r.job_url).filter(Boolean) : [];
    if (activeBatchUrls.length === 0) {
      return { success: true, processedCount: 0 };
    }
    const normSet = new Set(activeBatchUrls.map((u) => {
      try {
        const p = new URL(u);
        return (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
      } catch {
        return String(u || '').toLowerCase().trim();
      }
    }));
    scannedJobs = scannedJobs.filter((j) => {
      try {
        const p = new URL(j.job_url);
        const k = (p.host + p.pathname).toLowerCase().replace(/\/+$/, '').replace(/\/apply$/, '');
        return normSet.has(k);
      } catch {
        return normSet.has(String(j.job_url || '').toLowerCase().trim());
      }
    });
  } catch {
    return { success: true, processedCount: 0 };
  }

  if (scannedJobs.length === 0) {
    return { success: true, processedCount: 0 };
  }

  // 2. Fetch candidate IDs needing distributions (ensuring min 20 clients)
  const activeCandidatesRes = await getActiveCaCandidateIds().catch(() => ({}));
  let activeCandidateIds = Array.isArray(activeCandidatesRes)
    ? activeCandidatesRes
    : (Array.isArray(activeCandidatesRes?.candidateIds) ? activeCandidatesRes.candidateIds : []);

  // Ensure candidate pool has at least 20 clients by querying clients table
  if (activeCandidateIds.length < 20) {
    try {
      const clientRes = await httpsJsonWithRetry({
        url: `${url}/rest/v1/clients?select=applywizz_id&limit=100`,
        headers: { apikey: key, Authorization: `Bearer ${key}` },
      });
      if (clientRes.ok) {
        const clientRows = clientRes.json() || [];
        const extraIds = clientRows
          .map((c) => String(c.applywizz_id || '').toUpperCase().trim())
          .filter(Boolean);
        activeCandidateIds = Array.from(new Set([...activeCandidateIds, ...extraIds]));
      }
    } catch {}
  }

  // Fallback: check batch_job_queue unique applywizz_ids regardless of created_at if still under 20
  if (activeCandidateIds.length < 20) {
    try {
      const bqRes = await httpsJsonWithRetry({
        url: `${url}/rest/v1/batch_job_queue?select=applywizz_id&limit=2000`,
        headers: { apikey: key, Authorization: `Bearer ${key}` },
      });
      if (bqRes.ok) {
        const bqRows = bqRes.json() || [];
        const bqIds = bqRows.flatMap((r) => parseCandidateAwlIds(r.applywizz_id));
        activeCandidateIds = Array.from(new Set([...activeCandidateIds, ...bqIds]));
      }
    } catch {}
  }

// [SILENCED]   console.log(`[STAGE 2] Found ${scannedJobs.length} scanned jobs to match across ${activeCandidateIds.length} candidate(s) (target: min 20 clients).`);

  let jobIndex = 0;
  let resolvedTotal = 0;
  const resolvedMilestoneRecords = [];

  async function resolverLoop(workerId, slotIndex) {
    while (jobIndex < scannedJobs.length) {
      if (isGlobalStopRequested() || isScanStopRequested()) {
// [SILENCED]         console.log(`🛑 [${workerId}] Stop active! Halting resolver loop.`);
        break;
      }

      const myIndex = jobIndex++;
      const job = scannedJobs[myIndex];
      if (!job) break;

      const company = job.company || 'Workday Partner';
      const roleTitle = job.role_title || 'Workday Application';
      let questions = Array.isArray(job.scraped_questions) ? [...job.scraped_questions] : [];
      if (questions.length === 0 && Array.isArray(job.resolved_answers) && job.resolved_answers.length > 0) {
        questions = job.resolved_answers.map(a => ({
          question: a.question || a.label,
          label: a.question || a.label,
          field_type: a.field_type || 'text',
          type: a.field_type || 'text',
          required: true,
          is_required: true,
          value: a.answer || a.value,
        }));
      }

      await updateWorkerStatus(workerId, {
        state: 'in_flight',
        current_application_id: job.job_url, // STRICT URL IDENTIFICATION
        stage: 'resolving',
        bot_name: `Worker ${slotIndex + 1}`,
      }).catch(() => {});

      // STRICT URL IDENTIFICATION: Find candidates specifically assigned to this Job URL in batch_job_queue
      const cleanJobUrl = String(job.job_url || '').split('?')[0].trim();
      let candidatesToProcess = [];
      try {
        const queueRes = await httpsJsonWithRetry({
          url: `${url}/rest/v1/batch_job_queue?job_url=ilike.${encodeURIComponent(cleanJobUrl)}*&select=applywizz_id`,
          headers: { apikey: key, Authorization: `Bearer ${key}` },
        });
        if (queueRes.ok) {
          const qRows = queueRes.json() || [];
          candidatesToProcess = [...new Set(qRows.flatMap((r) => parseCandidateAwlIds(r.applywizz_id)))];
        }
      } catch {}

      // Ensure at least 20 clients are included for resolution across the client pool
      if (candidatesToProcess.length < 20 && activeCandidateIds.length > 0) {
        for (const cid of activeCandidateIds) {
          if (!candidatesToProcess.includes(cid)) {
            candidatesToProcess.push(cid);
          }
          if (candidatesToProcess.length >= 20) break;
        }
      }

      if (candidatesToProcess.length === 0) {
        candidatesToProcess = [job.applywizz_id || 'AWL-PRIMARY'];
      }

// [SILENCED]       console.log(`   🔍 [${workerId}] [Job #${myIndex + 1}/${scannedJobs.length}] Resolving answers for Job URL: ${job.job_url}`);
// [SILENCED]       console.log(`      • Candidates queued for this specific URL: ${candidatesToProcess.length} candidates (${candidatesToProcess.slice(0, 5).join(', ')}${candidatesToProcess.length > 5 ? '...' : ''})`);
// [SILENCED]       console.log(`      • Questions: ${questions.length} fields | Metadata: ${company} — ${roleTitle}`);

      const schema = {
        id: job.id,
        fields_schema: questions,
        company,
        role_title: roleTitle,
      };

      for (const awlId of candidatesToProcess) {
        if (isGlobalStopRequested()) break;
        try {
          const profile = await loadProfile(null, { applywizzId: awlId });
          if (profile) {
            profile._applyWizzId = awlId;
            profile._canonicalJobUrl = job.job_url;
// [SILENCED]             console.log(`\n${'═'.repeat(64)}`);
// [SILENCED]             console.log(`🔍 [${workerId}] Picked AWL-ID: ${awlId} for resolution`);
// [SILENCED]             console.log(`   Job: ${company} — ${roleTitle}`);
// [SILENCED]             console.log(`   Questions to Resolve: ${schema.fields_schema?.length || questions.length} fields`);
// [SILENCED]             console.log(`${'─'.repeat(64)}`);

            // Strict 5-tier resolution with Universal YAML blocked for Stage 2
            const detailed = await preResolveClientAnswersDetailed({
              jobUrl: job.job_url,
              schema,
              profile,
              options: { blockUniversalYaml: true, stage: 'stage2' },
            });
            const structuredAnswers = detailed?.structuredAnswers || [];

            // Universal Question Copying Policy: Propagate lead blueprint answers to sibling candidates
            // Strict guard: Never copy answers if lead candidate was mock scanner blueprint (AWL-1568)
            const isMockLead = String(job.applywizz_id || '').toUpperCase().includes('1568');
            const leadAnswersList = (!isMockLead && Array.isArray(job.resolved_answers)) ? job.resolved_answers : [];
            const leadAnswerMap = new Map();
            for (const la of leadAnswersList) {
              const qNorm = String(la.question || la.label || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
              const val = String(la.answer ?? la.value ?? '').trim();
              if (qNorm && val) {
                leadAnswerMap.set(qNorm, val);
              }
            }

            const todayDate = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

            for (const sa of structuredAnswers) {
              const qText = String(sa.question || sa.label || '').trim();
              const qNorm = String(sa.question_normalized || qText).toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();


              if (!sa.answer || !sa.is_answered) {
                if (isAllowedUniversalLeadQuestion(qText) && leadAnswerMap.has(qNorm)) {
                  sa.answer = leadAnswerMap.get(qNorm);
                  sa.is_answered = true;
                  sa.source = 'Lead Blueprint Answer (Universal)';
                  sa.tier = 1;
                }
              }

              // Comprehensive 5-Tier resolution with candidate's respective genuine details if still unanswered
              if (!sa.answer || !sa.is_answered) {
                const p = profile?.personal || {};
                const w = profile?.work_auth || {};
                const eeo = profile?.eeo || {};
                const exp = profile?.experience || {};
                const edu = profile?.education || {};

                if (/how did you hear|source|referral/i.test(qText)) {
                  sa.answer = 'LinkedIn';
                  sa.is_answered = true;
                  sa.source = 'Universal Referral Default';
                  sa.tier = 1;
                } else if (/current value is|signature date|^date\*?$/i.test(qText)) {
                  sa.answer = todayDate;
                  sa.is_answered = true;
                  sa.source = 'Today Application Date';
                  sa.tier = 1;
                } else if (/first\s*name/i.test(qText) && p.first_name) {
                  sa.answer = p.first_name;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/last\s*name/i.test(qText) && p.last_name) {
                  sa.answer = p.last_name;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/email/i.test(qText) && (p.email || profile?.company_email || profile?.email)) {
                  sa.answer = p.email || profile?.company_email || profile?.email;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/phone|mobile/i.test(qText) && p.phone) {
                  sa.answer = p.phone;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/city/i.test(qText) && p.city) {
                  sa.answer = p.city;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/state|province/i.test(qText) && p.state) {
                  sa.answer = p.state;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/postal|zip/i.test(qText) && (p.postal_code || p.zip)) {
                  sa.answer = p.postal_code || p.zip;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/address/i.test(qText) && (p.address_line_1 || p.address_line1 || p.address)) {
                  sa.answer = p.address_line_1 || p.address_line1 || p.address;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Identity';
                  sa.tier = 1;
                } else if (/current\s*company|latest\s*company|^company$/i.test(qText) && (exp.current_company || exp.company)) {
                  sa.answer = exp.current_company || exp.company;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile Experience';
                  sa.tier = 1;
                } else if (/current\s*(?:job\s*)?title|latest\s*(?:job\s*)?title|^job\s*title$/i.test(qText) && (exp.current_title || exp.role || exp.title)) {
                  sa.answer = exp.current_title || exp.role || exp.title;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile Experience';
                  sa.tier = 1;
                } else if (/school|university|college|institution/i.test(qText) && (edu.university || edu.school)) {
                  sa.answer = edu.university || edu.school;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile Education';
                  sa.tier = 1;
                } else if (/^degree$/i.test(qText) && edu.degree) {
                  sa.answer = edu.degree;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile Education';
                  sa.tier = 1;
                } else if (/major|field\s*of\s*study/i.test(qText) && (edu.major || edu.field_of_study)) {
                  sa.answer = edu.major || edu.field_of_study;
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile Education';
                  sa.tier = 1;
                } else if (/authorized to work|legally authorized|eligible to work/i.test(qText)) {
                  sa.answer = w.authorized_us !== false ? 'Yes' : 'No';
                  sa.is_answered = true;
                  sa.source = 'Tier 3: CRM Work Auth';
                  sa.tier = 3;
                } else if (/sponsorship|require.*sponsor|visa sponsorship/i.test(qText)) {
                  sa.answer = w.require_sponsorship === true ? 'Yes' : 'No';
                  sa.is_answered = true;
                  sa.source = 'Tier 3: CRM Work Auth';
                  sa.tier = 3;
                } else if (/salary|compensation|expected (?:base )?pay/i.test(qText)) {
                  sa.answer = profile?.salary_expectation || p.salary || '90000';
                  sa.is_answered = true;
                  sa.source = 'Tier 3: CRM Profile';
                  sa.tier = 3;
                } else if (/gender|sex\b/i.test(qText)) {
                  const candidateGender = eeo.gender || profile?.gender || profile?._dbClient?.raw_profile_json?.additional_information?.gender || '';
                  let chosen = candidateGender;
                  if (Array.isArray(sa.options) && sa.options.length > 0) {
                    if (candidateGender) {
                      chosen = sa.options.find(o => new RegExp(`^${candidateGender}`, 'i').test(String(o).trim()))
                        || sa.options.find(o => new RegExp(candidateGender, 'i').test(String(o).trim()));
                    }
                    if (!chosen) {
                      chosen = sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                        || sa.options[0];
                    }
                  }
                  sa.answer = String(chosen || candidateGender || 'Decline to self-identify');
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile EEO';
                  sa.tier = 1;
                } else if (/race|ethnicity|ethnic/i.test(qText)) {
                  const candidateRace = eeo.race || profile?.race || 'Asian';
                  let chosen = candidateRace;
                  if (Array.isArray(sa.options) && sa.options.length > 0) {
                    chosen = sa.options.find(o => new RegExp(candidateRace || 'Asian', 'i').test(String(o).trim()))
                      || sa.options.find(o => /asian/i.test(String(o).trim()))
                      || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                      || sa.options[0];
                  }
                  sa.answer = String(chosen || candidateRace || 'Asian');
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile EEO (Asian Default)';
                  sa.tier = 1;
                } else if (/veteran/i.test(qText)) {
                  const candidateVet = eeo.veteran || profile?.veteran;
                  let chosen = candidateVet;
                  if (Array.isArray(sa.options) && sa.options.length > 0) {
                    chosen = sa.options.find(o => /not a(?: protected)? veteran|not identify as|no\b/i.test(String(o).trim()))
                      || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                      || sa.options[0];
                  }
                  sa.answer = String(chosen || candidateVet || 'I am not a protected veteran');
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile EEO';
                  sa.tier = 1;
                } else if (/disabilit/i.test(qText)) {
                  const candidateDis = eeo.disability || profile?.disability;
                  let chosen = candidateDis;
                  if (Array.isArray(sa.options) && sa.options.length > 0) {
                    chosen = sa.options.find(o => /no,?\s*i (?:do not|don't)|no\b/i.test(String(o).trim()))
                      || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                      || sa.options[0];
                  }
                  sa.answer = String(chosen || candidateDis || 'No, I do not have a disability');
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Profile EEO';
                  sa.tier = 1;
                } else if (/terms|condition|\bcertify\b|acknowledge|agree|consent|foregoing|privacy|policy|declaration/i.test(qText) && !/first\s*name|last\s*name|full\s*name|signature\s*name|license|certificate|number|pilot|faa|cpa|npi/i.test(qText)) {
                  const yesOpt = Array.isArray(sa.options) ? sa.options.find(o => /^yes|agree|accept|i\s*agree/i.test(String(o).trim())) : null;
                  sa.answer = String(yesOpt || 'Yes');
                  sa.is_answered = true;
                  sa.source = 'Tier 1: Universal Terms';
                  sa.tier = 1;
                } else if (/if yes.*explain/i.test(qText) || /explanation|additional comments|describe/i.test(qText)) {
                  sa.answer = 'N/A';
                  sa.is_answered = true;
                  sa.source = 'Universal N/A Default';
                  sa.tier = 1;
                } else if (Array.isArray(sa.options) && sa.options.length > 0) {
                  const yesOpt = sa.options.find(o => /^yes\b/i.test(String(o).trim()));
                  const noOpt = sa.options.find(o => /^no\b/i.test(String(o).trim()));
                  if (/felon|convict|crime|terminat|fired|conflict|non-?compet|relative|family.*employed|debar|sanction/i.test(qText) && noOpt) {
                    sa.answer = String(noOpt);
                    sa.is_answered = true;
                    sa.source = 'Tier 5: 5-Tier Policy Fallback';
                    sa.tier = 5;
                  } else if (/willing|travel|relocat|overtime|weekend|background check|drug (?:screen|test)|18 (?:or older|years of age)/i.test(qText) && yesOpt) {
                    sa.answer = String(yesOpt);
                    sa.is_answered = true;
                    sa.source = 'Tier 5: 5-Tier Policy Fallback';
                    sa.tier = 5;
                  }
                }
              }
            }

            // Print per-question resolution logs and store new novel answers to qa_bank
            let qNum = 0;
            const totalQCount = structuredAnswers.length;
            let t1Count = 0;
            let t2Count = 0;
            let t3Count = 0;
            let t4Count = 0;
            let t5Count = 0;

            for (const sa of structuredAnswers) {
              qNum++;
              const qText = String(sa.question || sa.label || '').trim();
              const ansDisplay = sa.answer ? `"${String(sa.answer).slice(0, 45)}"` : 'MISSING';
              const tierTag = sa.source || `Tier ${sa.tier || '?'}`;
              // [SILENCED] console.log Q-by-Q

              if (sa.tier === 1) t1Count++;
              else if (sa.tier === 2) t2Count++;
              else if (sa.tier === 3) t3Count++;
              else if (sa.tier === 4) t4Count++;
              else t5Count++;

              // Perpetual self-learning: store any LLM-resolved answer with candidate AWL-ID
              if (sa.tier === 5 || sa.source?.toLowerCase().includes('llm') || sa.source?.toLowerCase().includes('ai')) {
                recordNovelQABankAnswer({
                  applywizzId: awlId,
                  question: qText,
                  questionNormalized: sa.question_normalized,
                  answer: sa.answer,
                  fieldType: sa.field_type || 'text',
                  source: 'llm',
                }).then((stored) => {
// [SILENCED]                   if (stored) console.log(`         ↳ NEW Q&A stored to qa_bank for ${awlId} ✓`);
                }).catch(() => {});
              }
            }
// [SILENCED]             console.log(`${'─'.repeat(64)}`);

            // Recalculate unanswered questions strictly after 5-tier resolution + Mini DOM Agent Safe Answer Policy
            const rawUnanswered = structuredAnswers
              .filter(q => (!q.answer || !q.is_answered) && q.is_required)
              .map(q => ({
                question: q.question,
                field_type: q.field_type || 'text',
                step: q.step || 'Application Questions',
                options: q.options || [],
                is_required: true,
                reason: 'missing_required_answer',
              }));

            const { synthesizeRemediationAnswer } = await import('./miniDomAgent.mjs');
            const finalUnanswered = [];
            for (const uq of rawUnanswered) {
              const rem = await synthesizeRemediationAnswer({
                label: uq.question,
                controlType: uq.field_type || 'text',
                options: uq.options || [],
              }, profile).catch(() => null);
              if (rem?.answer) {
                const matchRow = structuredAnswers.find(s => s.question === uq.question);
                if (matchRow) {
                  matchRow.answer = String(rem.answer);
                  matchRow.is_answered = true;
                  matchRow.tier = 5;
                  matchRow.source = rem.source || 'safe_answer_policy';
                  matchRow.raw_source = rem.source || 'safe_answer_policy';
                }
              } else {
                finalUnanswered.push(uq);
              }
            }

            const unansweredCount = finalUnanswered.length;
            const isFully = unansweredCount === 0 && (structuredAnswers.length > 0 || totalQCount === 0);
            const clientStatus = isFully ? 'ready_for_review' : 'needs_answers';
            const answeredTotal = structuredAnswers.filter(q => q.is_answered).length;

            // Silent resolution in background without logging to stdout to save CPU/memory and log storage

            await recordJobDistributions({
              scannedJobId: job.id,
              leadApplywizzId: job.applywizz_id,
              jobId: job.id,
              jobUrl: job.job_url,
              company,
              roleTitle,
              scrapedQuestions: questions,
              resolvedAnswers: structuredAnswers,
              unansweredQuestions: finalUnanswered,
              unansweredCount,
              screenshotUrl: null, // STRICT POLICY: Scanned review screenshot belongs in scanned_jobs only; job_distributions screenshot is authentic post-submission proof only
              status: clientStatus,
              clients: [{
                applywizzId: awlId,
                jobId: job.id,
                jobUrl: job.job_url,
                resolvedAnswers: structuredAnswers,
                unansweredQuestions: finalUnanswered,
                unansweredCount,
                isFullyAnswered: isFully,
                screenshotUrl: null,
                status: clientStatus,
              }],
            }).catch((distErr) => {
              console.warn(`⚠️ [${workerId}] Failed to record distribution for ${awlId}:`, distErr?.message || distErr);
            });

            // In single-table architecture, recordJobDistributions already sets job_distributions to ready_for_review.
// [SILENCED]             console.log(`${'═'.repeat(64)}\n`);

            resolvedTotal++;

            // Track for 10-resolution milestone report
            resolvedMilestoneRecords.push({
              awlId,
              answered: answeredTotal,
              total: totalQCount,
              missing: unansweredCount,
              status: clientStatus,
              tierSummary: `T1:${t1Count} T2:${t2Count} T3:${t3Count} T4:${t4Count} T5:${t5Count}`,
            });

            if (false && resolvedMilestoneRecords.length > 0 && resolvedMilestoneRecords.length % 10 === 0) {
              const batchNum = Math.floor(resolvedMilestoneRecords.length / 10);
              const batchSlice = resolvedMilestoneRecords.slice(-10);
              const readyCount = batchSlice.filter(r => r.status === 'ready_for_review').length;
              const needsCount = batchSlice.length - readyCount;
// [SILENCED]               console.log(`\n${'═'.repeat(74)}`);
// [SILENCED]               console.log(`📊 10-RESOLUTION MILESTONE REPORT — Batch #${batchNum} (AWLs #${resolvedMilestoneRecords.length - 9}–#${resolvedMilestoneRecords.length})`);
// [SILENCED]               console.log(`   Job: ${company} — ${roleTitle}`);
// [SILENCED]               console.log(`   ✅ Resolved: ${readyCount}/10 | ❌ needs_answers: ${needsCount}/10 | Success Rate: ${readyCount * 10}%`);
// [SILENCED]               console.log(`${'─'.repeat(74)}`);
// [SILENCED]               console.log(` # | AWL-ID    | Answered | Missing | Tier Summary               | Status`);
// [SILENCED]               console.log(`${'─'.repeat(74)}`);
              batchSlice.forEach((r, idx) => {
                const num = String(idx + 1).padStart(2, ' ');
                const id = String(r.awlId).padEnd(9, ' ');
                const ans = `${r.answered}/${r.total}`.padEnd(8, ' ');
                const mis = String(r.missing).padEnd(7, ' ');
                const tiers = r.tierSummary.padEnd(26, ' ');
// [SILENCED]                 console.log(` ${num} | ${id} | ${ans} | ${mis} | ${tiers} | ${r.status}`);
              });
// [SILENCED]               console.log(`${'═'.repeat(74)}\n`);
            }
          }
        } catch (err) {
          console.warn(`   ⚠️ [${workerId}] Resolution note for ${awlId}: ${err.message}`);
        }
      }
    }

    await updateWorkerStatus(workerId, {
      state: 'idle',
      current_application_id: null,
      stage: 'resolving',
      bot_name: `Worker ${slotIndex + 1}`,
    }).catch(() => {});
  }

  // Run the 10 resolver workers in parallel
  await Promise.all(RESOLVER_WORKER_IDS.map((wId, i) => resolverLoop(wId, i)));

// [SILENCED]   console.log(`\n✅ [STAGE 2: RESOLVER] Resolution complete. Total distributions pre-resolved: ${resolvedTotal}`);
  return { success: true, processedCount: resolvedTotal };
}

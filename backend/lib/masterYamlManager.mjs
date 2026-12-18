/**
 * masterYamlManager.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Manages the Universal Question & Answer Reference Bank & Template
 * (backed persistently by Supabase table `qa_bank` and cached in
 * backend/config/master_scan_template.yml).
 *
 * Requirements:
 * 1. Persistent store in Supabase table `qa_bank` so restarts/redeploys never lose data.
 * 2. Uses UPSERT on (tenant, normalized_question) so parallel workers never collide.
 * 3. Keeps master_scan_template.yml updated as an exported local snapshot.
 * 4. Guards scan_placeholder entries: they are NEVER used at submission for
 *    identity, work auth, visa/sponsorship, EEO, veteran, disability, or salary fields.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { resolve, dirname } from 'path';
import YAML from 'yaml';
import { isSupabaseConfigured, request } from './supabaseClient.mjs';

const YAML_PATH = resolve(process.cwd(), 'backend', 'config', 'master_scan_template.yml');

// In-memory lookup cache to prevent redundant DB calls (LRU-bounded)
const MAX_QA_BANK_CACHE = 500;
const QA_BANK_CACHE = new Map();

function setBoundedQaBankCache(key, value) {
  if (QA_BANK_CACHE.has(key)) QA_BANK_CACHE.delete(key);
  QA_BANK_CACHE.set(key, value);
  while (QA_BANK_CACHE.size > MAX_QA_BANK_CACHE) {
    const oldestKey = QA_BANK_CACHE.keys().next().value;
    QA_BANK_CACHE.delete(oldestKey);
  }
}

let cachedYamlMtimeMs = -1;
let cachedYamlQuestions = null;

/**
 * Normalizes question strings to a canonical key for strict deduplication
 */
export function normalizeQuestionKey(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[*#?:!.,;'"()\[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLocalYamlDisabled() {
  return process.env.NODE_ENV === 'production' ||
    Boolean(process.env.RAILWAY_ENVIRONMENT) ||
    process.env.DISABLE_LOCAL_YAML === 'true';
}

/**
 * Loads the existing questions map from the local YAML cache
 */
export function getMasterYamlQuestions() {
  if (isLocalYamlDisabled()) {
    cachedYamlMtimeMs = -1;
    cachedYamlQuestions = null;
    return {};
  }
  try {
    if (!existsSync(YAML_PATH)) {
      cachedYamlMtimeMs = -1;
      cachedYamlQuestions = null;
      return {};
    }
    const mtimeMs = statSync(YAML_PATH).mtimeMs;
    if (cachedYamlQuestions && cachedYamlMtimeMs === mtimeMs) {
      return cachedYamlQuestions;
    }
    const raw = readFileSync(YAML_PATH, 'utf8');
    const doc = YAML.parse(raw) || {};
    cachedYamlQuestions = doc.questions || {};
    cachedYamlMtimeMs = mtimeMs;
    return cachedYamlQuestions;
  } catch (err) {
    console.warn(`[masterYamlManager] Warning reading YAML: ${err.message}`);
    return {};
  }
}

/**
 * Saves or merges harvested questions from a blueprint scan into Supabase `qa_bank`
 * and updates the Master YAML local snapshot.
 *
 * @param {Array<object>} harvestedQuestions - Array of { question, field_type, step, options, value, source }
 * @param {object} metadata - { company, roleTitle, mockAwlId, jobUrl, tenant }
 */
export async function saveMasterYamlTemplate(harvestedQuestions = [], metadata = {}) {
  if (!Array.isArray(harvestedQuestions) || harvestedQuestions.length === 0) {
    return { added: 0, total: 0 };
  }

  const existingQuestions = getMasterYamlQuestions();
  let addedCount = 0;
  let updatedCount = 0;

  const tenant = String(metadata.tenant || 'global').trim().toLowerCase();
  const dbRows = [];
  const now = new Date().toISOString();

  for (const item of harvestedQuestions) {
    const rawLabel = item.question || item.label || '';
    if (!rawLabel || typeof rawLabel !== 'string') continue;

    // Reject non-question UI/DOM navigation artifacts (buttons, menus, search bars)
    const lowerLabel = rawLabel.toLowerCase().trim();
    if (
      lowerLabel.includes('language selector') ||
      lowerLabel.includes('selector button') ||
      lowerLabel.includes('utilitymenubutton') ||
      lowerLabel.includes('menubutton') ||
      lowerLabel.includes('search for jobs') ||
      lowerLabel.includes('candidate home') ||
      lowerLabel.includes('sign out') ||
      lowerLabel.includes('sign in') ||
      lowerLabel.includes('back to job posting') ||
      lowerLabel.includes('terms and conditions') ||
      lowerLabel.includes('click here') ||
      lowerLabel === 'close' ||
      lowerLabel === 'button'
    ) {
      continue;
    }

    const normKey = normalizeQuestionKey(rawLabel);
    if (!normKey) continue;

    const sampleVal = item.value ?? item.answer ?? item.default_answer ?? null;
    const cleanOptions = Array.isArray(item.options)
      ? Array.from(new Set(item.options.map((o) => String(o).trim()).filter(Boolean)))
      : [];
    const source = ['supabase', 'api', 'resume', 'llm', 'manual'].includes(item.source) ? item.source : 'manual';
    const fieldType = item.field_type || item.type || 'text';
    const stepName = item.step || 'Application Questions';
    const mockAwl = String(metadata.mockAwlId || 'AWL-1568').trim().toUpperCase();
    const effectiveAnswer = sampleVal ? String(sampleVal).trim() : '';

    // Prepare DB row for qa_bank matching NOT NULL schema constraints
    if (effectiveAnswer) {
      dbRows.push({
        applywizz_id: mockAwl,
        question: rawLabel.trim(),
        question_normalized: normKey,
        normalized_question: normKey,
        field_type: fieldType,
        options: cleanOptions,
        answer: effectiveAnswer,
        source,
        step_name: stepName,
        tenant,
        updated_at: now,
      });
    }

    // Update in-memory lookup cache
    setBoundedQaBankCache(`${tenant}:${normKey}`, {
      answer: effectiveAnswer || null,
      source,
      options: cleanOptions,
      fieldType,
    });

    if (!existingQuestions[normKey]) {
      existingQuestions[normKey] = {
        question: rawLabel.trim(),
        field_type: fieldType,
        step: stepName,
        options: cleanOptions,
        sample_answer: effectiveAnswer || null,
        source,
        tenant,
        first_seen_company: metadata.company || 'Workday Partner',
        first_seen_role: metadata.roleTitle || 'Application',
        mock_client_id: mockAwl,
        created_at: now,
      };
      addedCount++;
    } else {
      const entry = existingQuestions[normKey];
      if (cleanOptions.length > (entry.options?.length || 0)) {
        entry.options = cleanOptions;
        updatedCount++;
      }
      if (!entry.sample_answer && effectiveAnswer) {
        entry.sample_answer = effectiveAnswer;
        updatedCount++;
      }
    }
  }

  // 1. Persist to Supabase qa_bank table via UPSERT (deduplicated by applywizz_id + question_normalized)
  if (isSupabaseConfigured() && dbRows.length > 0) {
    const dedupedDbRows = Array.from(
      dbRows.reduce((map, r) => {
        const awlKey = String(r.applywizz_id || 'AWL-1568').trim().toUpperCase();
        const normKey = String(r.question_normalized || r.normalized_question || '').trim().toLowerCase();
        const k = `${awlKey}:${normKey}`;
        if (!map.has(k)) map.set(k, r);
        return map;
      }, new Map()).values()
    );

    try {
      await request('qa_bank', {
        method: 'POST',
        query: '?on_conflict=applywizz_id,question_normalized',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: dedupedDbRows,
      });
      console.log(`🏦 [qa_bank] Persisted ${dedupedDbRows.length} questions to Supabase qa_bank table.`);
    } catch (dbErr) {
      // Row-by-row fallback with dual-constraint support (applywizz_id,question_normalized & tenant,normalized_question)
      let individualSuccess = 0;
      for (const row of dedupedDbRows) {
        try {
          await request('qa_bank', {
            method: 'POST',
            query: '?on_conflict=applywizz_id,question_normalized',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: row,
          });
          individualSuccess++;
        } catch {
          try {
            await request('qa_bank', {
              method: 'POST',
              query: '?on_conflict=tenant,normalized_question',
              prefer: 'resolution=merge-duplicates,return=minimal',
              body: row,
            });
            individualSuccess++;
          } catch {
            // ignore individual conflict
          }
        }
      }
      if (individualSuccess > 0) {
        console.log(`🏦 [qa_bank] Recovered and persisted ${individualSuccess}/${dedupedDbRows.length} questions to qa_bank.`);
      } else {
        console.warn(`⚠️ [qa_bank] Note on saving to qa_bank table: ${dbErr?.message?.slice(0, 140)}`);
      }
    }
  }

  // 2. Export / update local YAML file snapshot (skipped in production/Railway where Supabase qa_bank is canonical)
  if (!isLocalYamlDisabled()) {
    const outputDoc = {
      title: 'Workday Auto Master Question & Answer Reference Bank',
      description: 'Consolidated, deduplicated form questions, types, and sample answers captured by Blueprint Workers',
      version: '1.0.0',
      last_updated: now,
      total_unique_questions: Object.keys(existingQuestions).length,
      questions: existingQuestions,
    };

    try {
      const parentDir = dirname(YAML_PATH);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true });
      }
      const yamlString = YAML.stringify(outputDoc, { indent: 2 });
      writeFileSync(YAML_PATH, yamlString, 'utf8');
      console.log(`💾 [masterYamlManager] Master YAML template updated: +${addedCount} new, ${updatedCount} updated (Total: ${outputDoc.total_unique_questions} unique questions) -> ${YAML_PATH}`);
    } catch (err) {
      console.error(`❌ [masterYamlManager] Error writing YAML: ${err.message}`);
    }
  }

  return {
    added: addedCount,
    updated: updatedCount,
    total: Object.keys(existingQuestions).length,
    path: YAML_PATH,
  };
}

export function isCandidatePersonalFact(label = '') {
  const t = String(label || '').toLowerCase();
  // Allow universal non-personal questions
  if (/(?:how|where)\s*(?:did|do)\s*you\s*hear|hear\s*about\s*(?:us|this)|^source$/i.test(t)) return false;
  if (/terms|condition|certif|acknowledge|agree|consent|foregoing|privacy|policy|declaration|electronic\s*signature\s*consent/i.test(t)) {
    if (/first\s*name|last\s*name|full\s*name|signature/i.test(t)) return true;
    return false;
  }
  return (
    /first\s*name|last\s*name|full\s*name|middle\s*name|legal\s*name|signature/i.test(t) ||
    /address|street|city|state|province|region|postal|zip\s*code/i.test(t) ||
    /phone|mobile|cell/i.test(t) ||
    /email/i.test(t) ||
    /company|employer|job\s*title|role\s*title|position/i.test(t) ||
    /school|university|college|degree|major|field\s*of\s*study|gpa|graduation|diploma|ged|bachelor|master|phd/i.test(t) ||
    /gender|sex|veteran|disability|race|ethnic|hispanic|latino|date\s*of\s*birth|\bdob\b/i.test(t) ||
    /authorized\s*to\s*work|authori[sz]ed|work\s*auth|sponsor|visa|citizen|permanent\s*resident|green\s*card/i.test(t) ||
    /salary|compensation|desired\s*pay|expected\s*pay|hourly\s*rate/i.test(t) ||
    /years?\s+of\s+experience|how\s+many\s+years/i.test(t) ||
    /earliest.*start|when\s+can\s+you\s+start|available\s+to\s+start|start\s+date|notice\s+period/i.test(t) ||
    /linkedin|github|portfolio|website/i.test(t)
  );
}

/**
 * Tier 4: Searches Supabase qa_bank table and memory cache
 */
export async function findAnswerFromQaBankTable({
  questionLabel = '',
  options = [],
  tenant = 'global',
  isSubmission = false,
  blockUniversalYaml = false,
  applywizzId = '',
} = {}) {
  if (!questionLabel) return null;
  // STRICT DATA ISOLATION: Candidate personal facts, contact, experience, education, and demographics
  // MUST NEVER be resolved from generic shared qa_bank table!
  if (isCandidatePersonalFact(questionLabel)) return null;

  const cleanAwl = String(applywizzId || '').replace(/["'\\[\]]/g, '').trim().toUpperCase();
  // Stage 2 & Stage 3 strict client isolation: never use shared/cross-client qa_bank without a matching client applywizz_id
  if ((isSubmission || blockUniversalYaml) && !cleanAwl) return null;

  const normKey = normalizeQuestionKey(questionLabel);
  if (!normKey) return null;

  const cleanTenant = String(tenant || 'global').trim().toLowerCase();
  const isGuardedField = /authorized to work|authori[sz]ed|work auth|visa|sponsor|veteran|disability|gender|sex|race|ethnicity|hispanic|latino|eeo|salary|compensation|first name|last name|email|phone|social security|ssn/i.test(questionLabel);

  // 1. Check in-memory cache first (keyed by client when in Stage 2/3)
  const cachePrefix = (isSubmission || blockUniversalYaml) ? `${cleanAwl}:` : '';
  let cached = QA_BANK_CACHE.get(`${cachePrefix}${cleanTenant}:${normKey}`) || QA_BANK_CACHE.get(`${cachePrefix}global:${normKey}`);
  if (cached) {
    if ((isSubmission || blockUniversalYaml) && String(cached.applywizz_id || '').toUpperCase() !== cleanAwl) {
      cached = null;
    }
  }
  if (cached) {
    if (blockUniversalYaml && (cached.applywizz_id === 'AWL-1568' || cached.source === 'scan_placeholder')) {
      return null;
    }
    if (isSubmission && isGuardedField && cached.source === 'scan_placeholder') {
      return null;
    }
    if (cached.answer != null) {
      return matchOptionIfPresent(cached.answer, options);
    }
  }

  // 2. Query Supabase qa_bank (strictly client-scoped in Stage 2/3)
  if (isSupabaseConfigured()) {
    try {
      const awlFilter = (isSubmission || blockUniversalYaml) ? `&applywizz_id=eq.${encodeURIComponent(cleanAwl)}` : '';
      const rows = await request('qa_bank', {
        query: `?normalized_question=eq.${encodeURIComponent(normKey)}${awlFilter}&select=tenant,answer,source,options,applywizz_id&limit=5`,
      });
      if (Array.isArray(rows) && rows.length > 0) {
        let validRows = rows;
        if (isSubmission || blockUniversalYaml) {
          validRows = rows.filter((r) => String(r.applywizz_id || '').toUpperCase() === cleanAwl && r.source !== 'scan_placeholder');
        }
        const hit = validRows.find((r) => r.tenant === cleanTenant) || validRows[0];
        if (hit) {
          setBoundedQaBankCache(`${cachePrefix}${hit.tenant}:${normKey}`, hit);
          if (isSubmission && isGuardedField && hit.source === 'scan_placeholder') {
            return null;
          }
          if (hit.answer != null) {
            return matchOptionIfPresent(hit.answer, options);
          }
        }
      }
    } catch {}
  }

  return null;
}

/**
 * Tier 6: Searches local master YAML file (backend/config/master_scan_template.yml)
 */
export function findAnswerFromLocalYaml({
  questionLabel = '',
  options = [],
  isSubmission = false,
  isScanOnly = false,
} = {}) {
  // Master YAML is strictly and exclusively confined to Stage 1 Blueprint Scanning
  if (isSubmission || !isScanOnly) return null;
  if (!questionLabel) return null;
  const normKey = normalizeQuestionKey(questionLabel);
  if (!normKey) return null;

  const localQuestions = getMasterYamlQuestions();
  const yamlMatch = localQuestions[normKey];
  if (yamlMatch && yamlMatch.sample_answer != null) {
    return matchOptionIfPresent(yamlMatch.sample_answer, options);
  }
  return null;
}

/**
 * Tier 5 helper: Fuzzy semantic matching in QA Bank / Master YAML
 */
export function findSemanticMatchInQaBank({
  questionLabel = '',
  options = [],
  threshold = 0.80,
  isSubmission = false,
  isScanOnly = false,
} = {}) {
  // Local master_scan_template.yml is strictly restricted to Stage 1 scanning only
  if (isSubmission || !isScanOnly) return null;
  if (!questionLabel) return null;
  const targetNorm = normalizeQuestionKey(questionLabel);
  if (!targetNorm || targetNorm.length < 4) return null;

  const targetTokens = new Set(targetNorm.split(/\s+/).filter((w) => w.length > 2));
  if (!targetTokens.size) return null;

  const localQuestions = getMasterYamlQuestions();
  let best = null;
  let bestScore = 0;

  for (const [key, item] of Object.entries(localQuestions)) {
    if (!item?.sample_answer) continue;
    const keyTokens = new Set(key.split(/\s+/).filter((w) => w.length > 2));
    if (!keyTokens.size) continue;

    let matchCount = 0;
    for (const t of targetTokens) {
      if (keyTokens.has(t)) matchCount++;
    }
    const union = new Set([...targetTokens, ...keyTokens]).size;
    const jaccard = union > 0 ? matchCount / union : 0;
    const subMatch = (key.includes(targetNorm) || targetNorm.includes(key))
      && (Math.min(key.length, targetNorm.length) / Math.max(key.length, targetNorm.length) > 0.60);

    const score = Math.max(jaccard, subMatch ? 0.86 : 0);
    if (score > bestScore && score >= threshold) {
      bestScore = score;
      best = item.sample_answer;
    }
  }

  if (best) {
    return matchOptionIfPresent(best, options);
  }
  return null;
}

/**
 * Searches qa_bank / master YAML for an answer matching a question label.
 * Enforces Rule A guard: scan_placeholder is NEVER used at submission for protected fields.
 */
export async function findAnswerFromQaBank({
  questionLabel = '',
  options = [],
  tenant = 'global',
  isSubmission = false,
  isScanOnly = false,
  blockUniversalYaml = false,
} = {}) {
  const fromTable = await findAnswerFromQaBankTable({ questionLabel, options, tenant, isSubmission, blockUniversalYaml });
  if (fromTable) return fromTable;

  // Master YAML is strictly and exclusively for Stage 1 Blueprint Scanning (NEVER in Stage 2/Stage 3)
  if (isScanOnly && !isSubmission && !blockUniversalYaml) {
    const fromYaml = findAnswerFromLocalYaml({ questionLabel, options, isSubmission: false, isScanOnly: true });
    if (fromYaml) return fromYaml;
  }

  return null;
}

function matchOptionIfPresent(answer, options = []) {
  if (!answer) return null;
  if (Array.isArray(options) && options.length > 0) {
    const found = options.find((o) =>
      String(o).trim().toLowerCase() === String(answer).trim().toLowerCase()
    );
    if (found) return found;
    // Partial/prefix match
    const prefixMatch = options.find((o) =>
      String(o).trim().toLowerCase().startsWith(String(answer).trim().toLowerCase())
    );
    if (prefixMatch) return prefixMatch;
  }
  return answer;
}

export function findAnswerFromMasterYaml(questionLabel = '', options = []) {
  return findAnswerFromQaBank({ questionLabel, options, isSubmission: false });
}

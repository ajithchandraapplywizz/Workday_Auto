/**
 * Isolated 3-Stage Workday Adapters (Additive Module)
 * Stage 1: Scan / URL & Blueprint Normalization (Workday-only)
 * Stage 2: Resolve / Shadow Resolution Comparison
 * Stage 3: Submit / Pre-check & Immutability Guard
 */

const WORKDAY_HOST_REGEX = /(^|\.)myworkdayjobs\.com$/i;
const TERMINAL_IMMUTABLE_STATUSES = new Set(['submitted', 'completed']);

/**
 * Validates that a URL belongs strictly to a Workday ATS domain (*.myworkdayjobs.com).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isWorkdayUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && WORKDAY_HOST_REGEX.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Stage 1 Adapter: Validates and normalizes Workday job URLs and scanned field blueprints.
 */
export const WorkdayScanAdapter = {
  stage: 1,
  name: 'WorkdayScanAdapter',

  validateTarget(jobUrl) {
    if (!isWorkdayUrl(jobUrl)) {
      return { valid: false, reason: 'non_workday_url', normalizedUrl: '' };
    }
    const parsed = new URL(jobUrl.trim());
    const normalizedUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    return { valid: true, reason: null, normalizedUrl };
  },

  normalizeScannedFields(rawFields = []) {
    return rawFields.map((field, index) => ({
      index,
      label: String(field?.label || field?.question || '').trim(),
      type: String(field?.type || 'text').toLowerCase(),
      required: Boolean(field?.required || field?.ariaRequired),
      options: Array.isArray(field?.options) ? field.options.map((o) => String(o).trim()).filter(Boolean) : [],
    }));
  },
};

/**
 * Stage 2 Adapter: Runs shadow resolution comparisons without mutating DB or live answers.
 */
export const WorkdayResolveAdapter = {
  stage: 2,
  name: 'WorkdayResolveAdapter',

  runShadowResolution(questions = [], baselineAnswers = {}, candidateResolverFn) {
    const diffs = [];
    let matchedCount = 0;

    for (const q of questions) {
      const key = q?.label || q?.question_text || '';
      if (!key) continue;
      const baseline = baselineAnswers[key] ?? null;
      const candidate = typeof candidateResolverFn === 'function' ? candidateResolverFn(q) : null;

      if (baseline === candidate) {
        matchedCount += 1;
      } else {
        diffs.push({ question: key, baseline, candidate });
      }
    }

    return {
      total: questions.length,
      matchedCount,
      diffCount: diffs.length,
      diffs,
    };
  },
};

/**
 * Stage 3 Adapter: Enforces Workday-only URLs and permanent immutability of submitted rows.
 */
export const WorkdaySubmitPrecheckAdapter = {
  stage: 3,
  name: 'WorkdaySubmitPrecheckAdapter',

  canTransitionDistributionStatus(existingRow = {}, nextStatus = '') {
    const currentStatus = String(existingRow?.status || '').toLowerCase();
    const hasProof = Boolean(existingRow?.application_submitted_screenshot_url);
    const target = String(nextStatus || '').toLowerCase();

    if (TERMINAL_IMMUTABLE_STATUSES.has(currentStatus) || hasProof) {
      if (target !== currentStatus) {
        return {
          allowed: false,
          reason: `immutable_terminal_record:${currentStatus || 'has_proof'}`,
        };
      }
    }
    return { allowed: true, reason: null };
  },

  validateSubmissionEnvelope({ jobUrl, applywizzId, existingRow }) {
    if (!isWorkdayUrl(jobUrl)) {
      return { ok: false, reason: 'non_workday_url' };
    }
    if (!applywizzId || String(applywizzId).trim() === '') {
      return { ok: false, reason: 'missing_applywizz_id' };
    }
    const transition = this.canTransitionDistributionStatus(existingRow, 'applying');
    if (!transition.allowed) {
      return { ok: false, reason: transition.reason };
    }
    return { ok: true, reason: null };
  },
};

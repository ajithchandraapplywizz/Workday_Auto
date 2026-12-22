/**
 * Isolated Workday Realtime Remediation Adapter (Additive Module)
 * Classifies Workday DOM validation errors and proposes deterministic,
 * profile-backed repair plans without modifying workdayErrorRepair.mjs.
 */

const ERROR_PATTERNS = [
  { code: 'date_spinbutton_uncommitted', regex: /field date is required|invalid date/i, strategy: 'recommit_spinbuttons_with_blur_tab' },
  { code: 'postal_code_invalid', regex: /postal code|zip code/i, strategy: 'evict_and_query_state_postal_code' },
  { code: 'phone_missing', regex: /phone number|phone device type/i, strategy: 'expand_phone_section_and_commit' },
  { code: 'resume_missing', regex: /resume|cv is required/i, strategy: 'reupload_resume_from_profile' },
  { code: 'dropdown_unselected', regex: /select one|is required and must have a value/i, strategy: 'open_and_match_live_options' },
];

/**
 * Classifies a Workday validation error message into a known remediation code.
 * @param {string} errorText
 */
export function classifyWorkdayError(errorText = '') {
  const text = String(errorText || '').trim();
  for (const rule of ERROR_PATTERNS) {
    if (rule.regex.test(text)) {
      return { code: rule.code, strategy: rule.strategy, matched: true };
    }
  }
  return { code: 'unknown_validation_error', strategy: 'flag_for_review', matched: false };
}

/**
 * Produces an ordered remediation plan for a list of live Workday DOM errors.
 * Never fabricates compliance answers.
 *
 * @param {Array<{ label?: string, errorText?: string, type?: string }>} errors
 * @param {Record<string, any>} adaptedProfile
 */
export function planWorkdayRemediation(errors = [], adaptedProfile = {}) {
  const actions = [];
  const unresolved = [];

  for (const err of errors) {
    const classification = classifyWorkdayError(err?.errorText);
    const entry = {
      label: String(err?.label || 'unknown_field'),
      errorText: String(err?.errorText || ''),
      ...classification,
    };

    if (classification.code === 'resume_missing' && !adaptedProfile?.experience?.resume_url) {
      unresolved.push({ ...entry, reason: 'missing_profile_resume_url' });
      continue;
    }

    if (classification.matched) {
      actions.push(entry);
    } else {
      unresolved.push({ ...entry, reason: 'unclassified_error' });
    }
  }

  return {
    totalErrors: errors.length,
    actionableCount: actions.length,
    unresolvedCount: unresolved.length,
    actions,
    unresolved,
  };
}

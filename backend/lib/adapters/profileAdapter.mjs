/**
 * Isolated Workday Profile Adapter (Additive Module)
 * Normalizes raw Supabase / Apply Wizz CRM candidate payloads into structured
 * Workday domain buckets without mutating existing resolution logic.
 */

function pickFirst(sources, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of keys) {
      const val = src[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return val;
      }
    }
  }
  return null;
}

/**
 * Normalizes a Workday candidate record into structured domain buckets.
 * Strictly preserves null for missing compliance/EEO fields (no hallucinated defaults).
 *
 * @param {Record<string, any>} candidate
 * @returns {{
 *   applywizz_id: string | null,
 *   personal: Record<string, any>,
 *   work_authorization: Record<string, any>,
 *   compensation: Record<string, any>,
 *   preferences: Record<string, any>,
 *   education: Record<string, any>,
 *   experience: Record<string, any>,
 *   eeoc: Record<string, any>,
 *   other: Record<string, any>
 * }}
 */
export function adaptWorkdayCandidateProfile(candidate = {}) {
  const additional = candidate.client_additional_information || candidate.additional_info || {};
  const raw = candidate.raw_api_payload || {};
  const sources = [candidate, additional, raw];

  return {
    applywizz_id: pickFirst(sources, ['applywizz_id', 'applywizzId', 'client_id', 'id']),
    personal: {
      first_name: pickFirst(sources, ['first_name', 'firstName']),
      last_name: pickFirst(sources, ['last_name', 'lastName']),
      full_name: pickFirst(sources, ['full_name', 'fullName', 'name']),
      email: pickFirst(sources, ['email', 'candidate_email']),
      phone: pickFirst(sources, ['phone', 'phone_number', 'mobile']),
      address_line_1: pickFirst(sources, ['address_line_1', 'address', 'street']),
      city: pickFirst(sources, ['city']),
      state: pickFirst(sources, ['state', 'province']),
      postal_code: pickFirst(sources, ['postal_code', 'zip', 'zipcode']),
      country: pickFirst(sources, ['country']),
      linkedin_url: pickFirst(sources, ['linkedin_url', 'linkedin']),
    },
    work_authorization: {
      authorized_to_work: pickFirst(sources, ['authorized_to_work', 'work_authorization', 'us_work_authorized']),
      requires_sponsorship: pickFirst(sources, ['requires_sponsorship', 'visa_sponsorship_required', 'sponsorship']),
      visa_status: pickFirst(sources, ['visa_status', 'immigration_status']),
    },
    compensation: {
      desired_salary: pickFirst(sources, ['desired_salary', 'expected_salary', 'salary_expectation']),
      currency: pickFirst(sources, ['salary_currency', 'currency']),
    },
    preferences: {
      willing_to_relocate: pickFirst(sources, ['willing_to_relocate', 'relocate']),
      notice_period: pickFirst(sources, ['notice_period', 'availability']),
      referral_source: pickFirst(sources, ['referral_source', 'how_did_you_hear']),
    },
    education: {
      university: pickFirst(sources, ['university', 'school', 'college']),
      degree: pickFirst(sources, ['degree', 'highest_degree']),
      field_of_study: pickFirst(sources, ['field_of_study', 'major']),
      graduation_year: pickFirst(sources, ['graduation_year', 'grad_year']),
    },
    experience: {
      current_title: pickFirst(sources, ['current_title', 'job_title', 'title']),
      current_company: pickFirst(sources, ['current_company', 'company']),
      years_of_experience: pickFirst(sources, ['years_of_experience', 'total_experience_years']),
      resume_url: pickFirst(sources, ['resume_url', 'resume_storage_path']),
    },
    eeoc: {
      gender: pickFirst(sources, ['gender']),
      race_ethnicity: pickFirst(sources, ['race_ethnicity', 'ethnicity', 'race']),
      veteran_status: pickFirst(sources, ['veteran_status', 'veteran']),
      disability_status: pickFirst(sources, ['disability_status', 'disability']),
    },
    other: {
      resolved_answers: candidate.resolved_answers || {},
      qa_answers: candidate.qa_answers || {},
    },
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESUMES_DIR = path.resolve(__dirname, '../../../data/client-resumes');
const APPLYWIZZ_DETAILS_API = 'https://www.apply-wizz.me/api/get-client-details';

/**
 * Parse raw phone string (e.g. "+14695923899") into a clean 10-digit US number ("4695923899").
 */
export function parseAdpPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function capitalize(s) {
  const clean = String(s || '').trim();
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/**
 * Parse first and last name from full_name, falling back to email local-part if single-word.
 */
export function parseFirstLastName(fullName, email) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
  }
  const firstName = parts[0] || '';
  const local = String(email || '').split('@')[0] || '';
  const emailParts = local.split(/[._-]+/).filter(Boolean);
  const lastName = emailParts.length >= 2 ? capitalize(emailParts[emailParts.length - 1]) : (firstName || 'Candidate');
  return { firstName: firstName || capitalize(emailParts[0] || 'Candidate'), lastName };
}

/**
 * Parse address fields from ApplyWizz full_address + state_of_residence.
 */
function parseAddress(fullAddress, stateOfResidence) {
  const parts = String(fullAddress || '').split(',').map((p) => p.trim()).filter(Boolean);
  const resParts = String(stateOfResidence || '').split(',').map((p) => p.trim()).filter(Boolean);
  const zips = Array.from(String(fullAddress || '').matchAll(/\b(\d{5})(?:-\d{4})?\b/g));
  const postalCode = zips.length > 0 ? zips[zips.length - 1][1] : '33613';
  return {
    line1: parts[0] || '14216 Cyber Place',
    city: resParts[0] || parts[2] || 'Tampa',
    state: parts[3] || resParts[1] || 'Florida',
    stateCode: resParts[1] || 'FL',
    postalCode,
    country: parts[parts.length - 1] || 'United States',
  };
}

/**
 * Fetch live candidate details from ApplyWizz API strictly for ADP-only automation.
 */
export async function fetchAdpClientProfile(applywizzId = 'AWL-43949') {
  const url = `${APPLYWIZZ_DETAILS_API}?applywizz_id=${encodeURIComponent(applywizzId)}`;
  let data = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`ApplyWizz API failed (${res.status}) for ${applywizzId}`);
      data = await res.json();
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  const c = data?.client || {};
  const info = data?.additional_information || {};

  const email = c.company_email || c.personal_email || '';
  const { firstName, lastName } = parseFirstLastName(c.full_name, email);
  const phone = parseAdpPhone(c.callable_phone || info.primary_phone || c.whatsapp_number);
  const address = parseAddress(info.full_address, info.state_of_residence);

  return {
    scope: 'adp_only',
    applywizzId: c.applywizz_id || applywizzId,
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim(),
    email,
    personalEmail: c.personal_email || '',
    phone,
    rawPhone: c.callable_phone || info.primary_phone || '',
    countryPhoneCode: 'United States (+1)',
    preferredContact: 'Email',
    salary: '115000',
    address,
    education: {
      highestEducation: info.highest_education || '',
      university: info.university_name || '',
      major: info.main_subject || '',
      gpa: info.cumulative_gpa || '',
      graduationYear: info.graduation_year || '',
    },
    workAuthorization: {
      over18: info.is_over_18 ? 'Yes' : 'No',
      authorizedInUs: info.eligible_to_work_in_us ? 'Yes' : 'No',
      requiresSponsorship: info.require_future_sponsorship ? 'Yes' : 'No',
    },
    eeo: {
      gender: info.gender || 'Male',
      hispanicLatino: info.is_hispanic_latino || 'No',
      race: info.race_ethnicity || 'Asian',
      veteran: info.veteran_status || 'I am not a protected veteran',
      disability: info.disability_status || 'No, I do not have a disability',
    },
    resumeUrl: info.resume_url || info.resume_path || null,
    resumePath: resolveSampleResumePath(),
  };
}

/**
 * Download remote resume PDF strictly into an in-memory Buffer for Playwright upload.
 */
export async function fetchResumeBuffer(resumeUrl, fallbackLocalPath = null) {
  if (resumeUrl) {
    try {
      const res = await fetch(resumeUrl);
      if (res.ok) {
        const arr = await res.arrayBuffer();
        const fileName = path.basename(new URL(resumeUrl).pathname) || 'resume.pdf';
        return { name: fileName, mimeType: 'application/pdf', buffer: Buffer.from(arr) };
      }
    } catch {}
  }
  if (fallbackLocalPath && fs.existsSync(fallbackLocalPath)) {
    return {
      name: path.basename(fallbackLocalPath),
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(fallbackLocalPath),
    };
  }
  return null;
}

export function resolveSampleResumePath() {
  if (!fs.existsSync(RESUMES_DIR)) return null;
  const files = fs.readdirSync(RESUMES_DIR).filter((f) => /\.pdf$/i.test(f));
  if (!files.length) return null;
  return path.join(RESUMES_DIR, files[0]);
}

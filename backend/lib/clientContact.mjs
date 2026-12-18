/**
 * clientContact.mjs — US Workday contact fields from Apply Wizz + persisted phone.
 */

import fs from 'fs/promises';
import { resolve } from 'path';
import yaml from 'js-yaml';
import { isApiOnlyAnswerMode } from './apiOnlyProfile.mjs';

export const US_COUNTRY_PHONE_CODE = 'United States of America (+1)';
export const US_COUNTRY_NAME = 'United States of America';
export const IN_COUNTRY_PHONE_CODE = 'India (+91)';
export const IN_COUNTRY_NAME = 'India';

/**
 * Workday country / territory phone code label from a country name.
 * @param {string} country
 * @returns {string}
 */
export const COUNTRY_PHONE_MAP = {
  'united states': 'United States of America (+1)',
  'united states of america': 'United States of America (+1)',
  'usa': 'United States of America (+1)',
  'india': 'India (+91)',
  'canada': 'Canada (+1)',
  'united kingdom': 'United Kingdom (+44)',
  'great britain': 'United Kingdom (+44)',
  'uk': 'United Kingdom (+44)',
  'australia': 'Australia (+61)',
  'germany': 'Germany (+49)',
  'france': 'France (+33)',
  'mexico': 'Mexico (+52)',
  'brazil': 'Brazil (+55)',
  'spain': 'Spain (+34)',
  'italy': 'Italy (+39)',
  'netherlands': 'Netherlands (+31)',
  'singapore': 'Singapore (+65)',
  'ireland': 'Ireland (+353)',
  'philippines': 'Philippines (+63)',
  'pakistan': 'Pakistan (+92)',
  'china': 'China (+86)',
  'japan': 'Japan (+81)',
  'nigeria': 'Nigeria (+234)',
  'south africa': 'South Africa (+27)',
};

export function workdayPhoneCodeForCountry(country = '') {
  const c = String(country || '').toLowerCase().trim();
  if (!c) return '';
  if (/india/.test(c)) return IN_COUNTRY_PHONE_CODE;
  if (/united states|usa|u\.s\.|america/.test(c)) return US_COUNTRY_PHONE_CODE;
  if (/canada/.test(c)) return 'Canada (+1)';
  if (/united kingdom|britain|uk\b/.test(c)) return 'United Kingdom (+44)';
  if (/australia/.test(c)) return 'Australia (+61)';
  if (/germany/.test(c)) return 'Germany (+49)';
  for (const [k, v] of Object.entries(COUNTRY_PHONE_MAP)) {
    if (c.includes(k) || k.includes(c)) return v;
  }
  return '';
}

/**
 * @param {string} raw
 * @param {string} countryHint country name or phone code string
 * @returns {string} digits for Workday tel input
 */
export function normalizePhoneForCountry(raw = '', countryHint = '') {
  const hint = `${countryHint} ${raw}`.toLowerCase();
  let d = digitsOnly(raw);
  if (/india|\+91/.test(hint)) {
    if (d.length >= 12 && d.startsWith('91')) d = d.slice(-10);
    if (d.length > 10) d = d.slice(-10);
    return d.length === 10 ? d : d;
  }
  return formatPlainUsPhone(raw);
}

export function isIndiaCountryProfile(profile = {}) {
  const blob = `${profile?.personal?.country || ''} ${profile?.personal?.country_phone_code || ''}`.toLowerCase();
  return /india|\+91/.test(blob);
}

/**
 * Merge API overlay without wiping YAML values with undefined/empty.
 * @param {object} base
 * @param {object} overlay
 * @returns {object}
 */
export function mergeNonEmpty(base = {}, overlay = {}) {
  const out = { ...base };
  for (const [key, val] of Object.entries(overlay)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    out[key] = val;
  }
  return out;
}

const CONTACT_KEYS = [
  'address_line1',
  'address_line2',
  'city',
  'state',
  'postal_code',
  'country',
  'country_phone_code',
  'phone',
  'email',
];

/**
 * @param {string} raw
 * @returns {string} digits only
 */
export function digitsOnly(raw = '') {
  return String(raw || '').replace(/\D/g, '');
}

/**
 * US mobile for Workday tel inputs — digits only, 10 NANP digits when possible.
 * @param {string} raw
 * @returns {string}
 */
export function formatPlainUsPhone(raw = '') {
  let d = digitsOnly(raw);
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length >= 10) return d.slice(-10);
  return d;
}

export const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri',
  MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
  SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  DC: 'District of Columbia', PR: 'Puerto Rico',
};

export const IN_STATES = new Set([
  'telangana', 'andhra pradesh', 'karnataka', 'tamil nadu', 'maharashtra',
  'delhi', 'uttar pradesh', 'up', 'gujarat', 'kerala', 'punjab', 'haryana',
  'west bengal', 'wb', 'rajasthan', 'madhya pradesh', 'mp', 'bihar', 'odisha',
  'orissa', 'assam', 'jharkhand', 'chhattisgarh', 'uttarakhand',
  'himachal pradesh', 'goa', 'jammu and kashmir', 'chandigarh', 'puducherry',
  'hyderabad', 'bengaluru', 'bangalore', 'mumbai', 'chennai', 'kolkata', 'pune',
]);

export const CA_PROVINCES = {
  ON: 'Ontario', BC: 'British Columbia', AB: 'Alberta', QC: 'Quebec',
  MB: 'Manitoba', SK: 'Saskatchewan', NS: 'Nova Scotia', NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador', PE: 'Prince Edward Island',
};

export function isValidCityName(city = '') {
  const c = String(city || '').trim();
  if (!c || c.length < 2 || c.length > 35) return false;
  if (/experience|supporting|demand|planning|inventory|analyst|engineer|developer|management|summary|professional|skills|duties|working|present|fulltime|contract|responsible|project|candidate|applicant|logistics|operations|procurement|supply\s*chain/i.test(c)) {
    return false;
  }
  if (/[0-9•*+~=!@#$%^&*()_{}[\]:;"<>?/\\]/.test(c)) return false;
  return true;
}

export function isValidStateName(state = '') {
  const s = String(state || '').trim();
  if (!s || s.length < 2 || s.length > 30) return false;
  if (US_STATES[s.toUpperCase()]) return true;
  const sLower = s.toLowerCase();
  for (const name of Object.values(US_STATES)) {
    if (sLower === name.toLowerCase()) return true;
  }
  if (IN_STATES.has(sLower)) return true;
  if (CA_PROVINCES[s.toUpperCase()]) return true;
  for (const name of Object.values(CA_PROVINCES)) {
    if (sLower === name.toLowerCase()) return true;
  }
  return false;
}

/**
 * Given a state or region, determine the country and matching country phone code.
 */
export function resolveLocationAndCountry(stateOrLoc = '', city = '', contextBlob = '') {
  const s = String(stateOrLoc || '').trim();
  const sUpper = s.toUpperCase();
  const sLower = s.toLowerCase();
  const validCity = isValidCityName(city) ? city.trim() : '';
  const blobLower = String(contextBlob || '').toLowerCase();

  // 1. Check US States by 2-letter abbreviation
  if (US_STATES[sUpper]) {
    return {
      state: US_STATES[sUpper],
      stateCode: sUpper,
      city: validCity,
      country: US_COUNTRY_NAME,
      country_phone_code: US_COUNTRY_PHONE_CODE,
    };
  }

  // 1b. Check US States by full name
  for (const [code, name] of Object.entries(US_STATES)) {
    if (sLower === name.toLowerCase() || (sLower.length >= 4 && name.toLowerCase().includes(sLower))) {
      return {
        state: name,
        stateCode: code,
        city: validCity,
        country: US_COUNTRY_NAME,
        country_phone_code: US_COUNTRY_PHONE_CODE,
      };
    }
  }

  // 2. Check Indian States / Metros (e.g. Telangana, Karnataka, Hyderabad, etc.)
  if (IN_STATES.has(sLower) || (validCity && IN_STATES.has(validCity.toLowerCase()))) {
    const capitalizedState = s ? (s.charAt(0).toUpperCase() + s.slice(1)) : '';
    return {
      state: capitalizedState,
      stateCode: sUpper,
      city: validCity,
      country: IN_COUNTRY_NAME,
      country_phone_code: IN_COUNTRY_PHONE_CODE,
    };
  }

  // 3. Check Canadian Provinces
  if (CA_PROVINCES[sUpper]) {
    return {
      state: CA_PROVINCES[sUpper],
      stateCode: sUpper,
      city: validCity,
      country: 'Canada',
      country_phone_code: 'Canada (+1)',
    };
  }
  for (const [code, name] of Object.entries(CA_PROVINCES)) {
    if (sLower === name.toLowerCase()) {
      return {
        state: name,
        stateCode: code,
        city: validCity,
        country: 'Canada',
        country_phone_code: 'Canada (+1)',
      };
    }
  }

  // 4. Check context blob hints (only if state itself is valid or empty)
  if (/united states|usa|\bu\.s\.\b|\bamerica\b/i.test(blobLower)) {
    return {
      state: isValidStateName(s) ? s : '',
      stateCode: isValidStateName(s) ? sUpper : '',
      city: validCity,
      country: US_COUNTRY_NAME,
      country_phone_code: US_COUNTRY_PHONE_CODE,
    };
  }
  if (/india|\b\+91\b/i.test(blobLower)) {
    return {
      state: isValidStateName(s) ? s : '',
      stateCode: isValidStateName(s) ? sUpper : '',
      city: validCity,
      country: IN_COUNTRY_NAME,
      country_phone_code: IN_COUNTRY_PHONE_CODE,
    };
  }

  return {
    state: isValidStateName(s) ? s : '',
    stateCode: isValidStateName(s) ? sUpper : '',
    city: validCity,
    country: US_COUNTRY_NAME,
    country_phone_code: US_COUNTRY_PHONE_CODE,
  };
}

/**
 * AI-powered fallback when location is ambiguous.
 */
export async function analyzeLocationWithAi(locationStr = '', contextText = '') {
  try {
    const { openRouterChat, isOpenRouterEnabled } = await import('./claudeLlm.mjs');
    if (!isOpenRouterEnabled() || !locationStr.trim()) return null;
    const res = await openRouterChat({
      messages: [
        {
          role: 'system',
          content: 'You are an address analyzer. Analyze the given location and return JSON with keys: city, state, country, country_phone_code.',
        },
        {
          role: 'user',
          content: `Location: "${locationStr}". Context: "${String(contextText || '').slice(0, 200)}"`,
        },
      ],
      temperature: 0.1,
      max_tokens: 150,
    });
    const content = res?.choices?.[0]?.message?.content?.trim() || '';
    const clean = content.replace(/^```json/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(clean);
    if (parsed && parsed.country) {
      if (/united states|usa/i.test(parsed.country)) {
        parsed.country = US_COUNTRY_NAME;
        parsed.country_phone_code = US_COUNTRY_PHONE_CODE;
      } else if (/india/i.test(parsed.country)) {
        parsed.country = IN_COUNTRY_NAME;
        parsed.country_phone_code = IN_COUNTRY_PHONE_CODE;
      }
      return parsed;
    }
  } catch {}
  return null;
}

/**
 * Pull phone, country, and address hints from resume plain text (no invention).
 * Analyzes City, State (e.g. "Boston, MA", "St. Louis, MO", "Hyderabad, Telangana")
 * and resolves matching Country and Country Phone Code.
 * @param {string} text
 * @returns {{ phone?: string, country?: string, country_phone_code?: string, address_line1?: string, city?: string, state?: string, postal_code?: string }}
 */
export function extractContactFromResumeText(text = '') {
  const blob = String(text || '');
  if (!blob.trim()) return {};
  const out = {};

  const labeledPhone = blob.match(
    /(?:phone|mobile|cell|tel(?:ephone)?)\s*[:\-]?\s*([+\d\s().-]{10,24})/i,
  );
  const barePhone = blob.match(
    /(?:^|[^\d+])(?:\+?1[\s.-]*)?(?:\(\s*[2-9]\d{2}\s*\)|[2-9]\d{2})[\s.-]?\d{3}[\s.-]?\d{4}\b/,
  );
  const phoneRaw = labeledPhone?.[1] || barePhone?.[0] || '';
  const plain = formatPlainUsPhone(phoneRaw);
  if (plain.length === 10 && isUsTenDigitPhone(plain)) {
    out.phone = plain;
  }

  const street = blob.match(
    /\b(\d+\s+[A-Za-z0-9][\w\s.'#-]{2,60}(?:\s+(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Boulevard|Blvd|Way|Court|Ct)\.?))(?:\s*,|\s+)/i,
  );
  if (street?.[1]) out.address_line1 = street[1].replace(/\s+/g, ' ').trim().slice(0, 120);

  const header = blob.slice(0, 1500);

  // 1. Header Match City, State Zip: e.g. "Austin, TX 78701" or "St. Louis, MO 63108"
  const cityStateZip = header.match(/([A-Za-z][A-Za-z .'-]{1,40}),[ \t]*([A-Z]{2})[ \t]+(\d{5})(?:-\d{4})?/);
  if (cityStateZip && isValidCityName(cityStateZip[1]) && US_STATES[cityStateZip[2].toUpperCase()]) {
    const resolved = resolveLocationAndCountry(cityStateZip[2], cityStateZip[1].trim(), blob);
    out.city = resolved.city;
    out.state = cityStateZip[2];
    out.state_full = resolved.state;
    out.country = resolved.country;
    out.country_phone_code = resolved.country_phone_code;
    out.postal_code = cityStateZip[3];
  } else {
    // 2. Header Match City, 2-letter State: e.g. "Boston, MA" or "St. Louis, MO" or "Toronto, ON"
    const cityState2 = header.match(/\b([A-Za-z][A-Za-z .'-]{1,40}),[ \t]*([A-Z]{2})\b/);
    if (cityState2 && isValidCityName(cityState2[1]) && (US_STATES[cityState2[2]] || CA_PROVINCES[cityState2[2]])) {
      const resolved = resolveLocationAndCountry(cityState2[2], cityState2[1].trim(), blob);
      out.city = resolved.city;
      out.state = cityState2[2];
      out.state_full = resolved.state;
      out.country = resolved.country;
      out.country_phone_code = resolved.country_phone_code;
    } else {
      // 3. Header Match City, Full State: e.g. "Hyderabad, Telangana" or "St. Louis, Missouri"
      const cityStateFull = header.match(/\b([A-Za-z][A-Za-z .'-]{1,40}),[ \t]*([A-Za-z][A-Za-z ]{1,25})\b/);
      if (cityStateFull && isValidCityName(cityStateFull[1]) && isValidStateName(cityStateFull[2])) {
        const resolved = resolveLocationAndCountry(cityStateFull[2].trim(), cityStateFull[1].trim(), blob);
        out.city = resolved.city;
        out.state = resolved.state;
        out.state_full = resolved.state;
        out.country = resolved.country;
        out.country_phone_code = resolved.country_phone_code;
      }
    }
  }

  // 4. Experience Fallback: If no city found in header, scan resume experience entries for "Company | City, ST"
  if (!out.city) {
    const expLocations = [...blob.matchAll(/(?:\||\bat\b)\s*([A-Za-z][A-Za-z .'-]{1,30}),\s*([A-Z]{2})\b/g)];
    for (const match of expLocations) {
      const candidateCity = match[1]?.trim();
      const candidateSt = match[2]?.toUpperCase();
      if (isValidCityName(candidateCity) && US_STATES[candidateSt]) {
        out.city = candidateCity;
        out.state = candidateSt;
        out.state_full = US_STATES[candidateSt];
        out.country = US_COUNTRY_NAME;
        out.country_phone_code = US_COUNTRY_PHONE_CODE;
        break;
      }
    }
  }

  // 5. General Document Scan: First valid City, ST in document
  if (!out.city) {
    const docLocations = [...blob.matchAll(/\b([A-Za-z][A-Za-z .'-]{1,30}),\s*([A-Z]{2})\b/g)];
    for (const match of docLocations) {
      const candidateCity = match[1]?.trim();
      const candidateSt = match[2]?.toUpperCase();
      if (isValidCityName(candidateCity) && US_STATES[candidateSt]) {
        out.city = candidateCity;
        out.state = candidateSt;
        out.state_full = US_STATES[candidateSt];
        out.country = US_COUNTRY_NAME;
        out.country_phone_code = US_COUNTRY_PHONE_CODE;
        break;
      }
    }
  }

  // Ensure Country & Country Phone Code are filled if still unset
  if (!out.country) {
    if (/\bunited states of america\b|\bunited states\b|\bUSA\b|\bU\.S\.A\b|\bU\.S\.\b/i.test(header)) {
      out.country = US_COUNTRY_NAME;
      out.country_phone_code = US_COUNTRY_PHONE_CODE;
    } else if (/\b(india|\+91)\b/i.test(header)) {
      out.country = IN_COUNTRY_NAME;
      out.country_phone_code = IN_COUNTRY_PHONE_CODE;
    }
  } else if (!out.country_phone_code) {
    out.country_phone_code = workdayPhoneCodeForCountry(out.country) || '';
  }

  return out;
}

/**
 * Persist client contact/address information to Supabase permanently for future use.
 * @param {object} profile
 */
export async function persistClientAddressToSupabase(profile = {}) {
  const applywizzId = profile?._applyWizzId;
  if (!applywizzId) return false;

  try {
    const { isSupabaseConfigured, upsertSupabaseAnswers, upsertSupabaseClient } = await import('./supabaseClient.mjs');
    if (!isSupabaseConfigured()) return false;

    const p = profile.personal || {};
    const entries = [];
    if (p.country) entries.push({ questionNormalized: 'country', question: 'Country', answer: p.country });
    if (p.country_phone_code) entries.push({ questionNormalized: 'country phone code', question: 'Country / Territory Phone Code', answer: p.country_phone_code });
    if (p.state) entries.push({ questionNormalized: 'state', question: 'State', answer: p.state });
    if (p.city) entries.push({ questionNormalized: 'city', question: 'City', answer: p.city });
    if (p.postal_code) entries.push({ questionNormalized: 'postal code', question: 'Postal Code', answer: p.postal_code });
    if (p.address_line1) entries.push({ questionNormalized: 'address line 1', question: 'Address Line 1', answer: p.address_line1 });
    if (p.phone) entries.push({ questionNormalized: 'phone number', question: 'Phone Number', answer: p.phone });

    if (entries.length > 0) {
      await upsertSupabaseAnswers(applywizzId, entries).catch(() => {});
      if (process.env.VERBOSE_LOGS === 'true') {
        console.log(`    💾 Saved ${entries.length} address/contact field(s) to Supabase for ${applywizzId}`);
      }
    }

    const loc = [p.city, p.state, p.country].filter(Boolean).join(', ');
    const clientPayload = { applywizzId };
    if (loc) clientPayload.latestJobLocation = loc;
    if (p.phone) clientPayload.mobileNumber = p.phone;
    if (Object.keys(clientPayload).length > 1) {
      await upsertSupabaseClient(clientPayload).catch(() => {});
    }
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Merge resume contact facts onto profile.personal (does not overwrite non-empty API values).
 * @param {object} profile
 */
export function mergeResumeContactIntoProfile(profile = {}) {
  const text = profile._resumeText || '';
  if (!text.trim()) return profile;
  profile.personal = profile.personal || {};
  const fromResume = extractContactFromResumeText(text);
  profile.personal = mergeNonEmpty(profile.personal, fromResume);
  if (fromResume.phone) {
    profile.personal.phone = formatPlainUsPhone(fromResume.phone);
  }
  // Guarantee both Country and Country Phone Code are identical/matching
  if (profile.personal.country && !profile.personal.country_phone_code) {
    profile.personal.country_phone_code = workdayPhoneCodeForCountry(profile.personal.country);
  }
  if (profile._applyWizzId) {
    persistClientAddressToSupabase(profile).catch(() => {});
  }
  return profile;
}

/**
 * @param {string} raw
 * @returns {boolean}
 */
export function isUsTenDigitPhone(raw = '') {
  const d = digitsOnly(raw);
  if (d.length === 11 && d.startsWith('1')) return /^[2-9]\d{9}$/.test(d.slice(1));
  return d.length === 10 && /^[2-9]\d{9}$/.test(d);
}

/**
 * Stable pseudo-random US mobile (10 digits, valid NANP area code).
 * @param {string} [seed]
 * @returns {string}
 */
export function generateUsPhoneNumber(seed = '') {
  const base = digitsOnly(seed) || String(Date.now());
  let h = 0;
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0;
  const area = 200 + (h % 799);
  const exchange = 200 + ((h >>> 8) % 799);
  const line = String(1000 + ((h >>> 16) % 9000)).padStart(4, '0');
  return `${area}${exchange}${line}`.slice(0, 10);
}

/**
 * Merge Apply Wizz contact/address onto profile (API wins over local YAML for those keys).
 * @param {object} profile
 * @param {object} [apiPersonal]
 */
export function mergeApplyWizzContact(profile = {}, apiPersonal = {}) {
  if (!apiPersonal || typeof apiPersonal !== 'object') return profile;
  profile.personal = profile.personal || {};
  profile.personal = { ...profile.personal, ...apiPersonal };
  for (const key of CONTACT_KEYS) {
    const v = apiPersonal[key];
    if (v != null && String(v).trim() !== '') {
      profile.personal[key] = String(v).trim();
    }
  }
  const qa = profile._applyWizzQa || {};
  if (qa.state && !profile.personal.state) profile.personal.state = qa.state;
  if (qa['address line 1'] && !profile.personal.address_line1) {
    profile.personal.address_line1 = qa['address line 1'];
  }
  if (qa.city && !profile.personal.city) profile.personal.city = qa.city;
  if (qa['postal code'] && !profile.personal.postal_code) {
    profile.personal.postal_code = qa['postal code'];
  }
  return profile;
}

/**
 * @param {object} partial
 * @param {string} [profilePath]
 */
export async function savePersonalFieldsToYaml(partial = {}, profilePath) {
  // Local profile.yml writing completely disabled in API/DB mode
  return;
}

/**
 * US phone code + number for Workday My Information; persist generated numbers.
 * @param {object} profile
 * @returns {Promise<object>} profile
 */
export function normalizeCountryForWorkday(countryStr = '') {
  const c = String(countryStr || '').trim();
  if (!c) return US_COUNTRY_NAME;
  if (/united states|usa|\bu\.s\.\b|\bamerica\b/i.test(c)) return US_COUNTRY_NAME;
  if (/^india$/i.test(c)) return IN_COUNTRY_NAME;
  if (/^canada$/i.test(c)) return 'Canada';
  if (/united kingdom|great britain|\buk\b/i.test(c)) return 'United Kingdom';
  return c;
}

/**
 * Align phone + country + country phone code with Apply Wizz API / resume (no forced US override).
 * @param {object} profile
 */
export async function ensureWorkdayContactFromClient(profile = {}) {
  profile.personal = profile.personal || {};
  const qa = profile._applyWizzQa || {};

  // 1. Supabase / CRM is primary source of truth:
  const rawCountry = profile.personal.country || qa.country || qa['country / territory'] || qa['country territory'] || profile._applyWizzClientContext?.additional_information?.zip_or_country || '';
  if (rawCountry) {
    profile.personal.country = normalizeCountryForWorkday(rawCountry);
  }
  const rawPhoneCode = profile.personal.country_phone_code || qa['country phone code'] || qa['country territory phone code'] || qa['country / territory phone code'] || '';
  if (rawPhoneCode) {
    profile.personal.country_phone_code = rawPhoneCode;
  }
  if (!profile.personal.state && qa.state) profile.personal.state = qa.state;
  if (!profile.personal.city && qa.city) profile.personal.city = qa.city;
  if (!profile.personal.postal_code && qa['postal code']) profile.personal.postal_code = qa['postal code'];

  // 2. Merge missing contact facts from resume without overwriting Supabase/CRM values
  mergeResumeContactIntoProfile(profile);
  const p = profile.personal;

  if (p.country) {
    p.country = normalizeCountryForWorkday(p.country);
  } else {
    p.country = US_COUNTRY_NAME;
  }

  if (!p.country_phone_code) {
    p.country_phone_code = workdayPhoneCodeForCountry(p.country) || US_COUNTRY_PHONE_CODE;
  }
  if (/united states|usa|\bu\.s\.\b|\bamerica\b/i.test(p.country_phone_code)) {
    p.country_phone_code = US_COUNTRY_PHONE_CODE;
  }

  // Ensure Phone Device Type is set
  p.phone_device_type = p.phone_device_type || qa['phone device type'] || qa['device type'] || 'Mobile';

  const countryHint = `${p.country} ${p.country_phone_code}`;
  const rawPhone = (p.phone && digitsOnly(p.phone).length >= 7 ? p.phone : '')
    || (p.mobile_number && digitsOnly(p.mobile_number).length >= 7 ? p.mobile_number : '')
    || (profile._dbClient?.mobile_number && digitsOnly(profile._dbClient.mobile_number).length >= 7 ? profile._dbClient.mobile_number : '')
    || (profile._dbClient?.phone && digitsOnly(profile._dbClient.phone).length >= 7 ? profile._dbClient.phone : '')
    || profile._applyWizzClientContext?.additional_information?.primary_phone
    || profile._applyWizzClientContext?.client?.callable_phone
    || profile._applyWizzClientContext?.client?.phone
    || (qa['phone number'] && digitsOnly(qa['phone number']).length >= 7 ? qa['phone number'] : '')
    || (qa.phone && digitsOnly(qa.phone).length >= 7 ? qa.phone : '')
    || '';
  const fromApi = normalizePhoneForCountry(rawPhone, countryHint);
  if (fromApi && digitsOnly(fromApi).length >= 7) {
    p.phone = digitsOnly(fromApi).slice(-10);
    p.mobile_number = p.phone;
  }

  let phone = normalizePhoneForCountry(p.phone || '', countryHint);
  const usJob = /united states|usa|\+\s*1\b/i.test(countryHint);
  if (!phone || digitsOnly(phone).length < 10) {
    if (usJob && isUsTenDigitPhone(formatPlainUsPhone(phone))) {
      phone = formatPlainUsPhone(phone);
    } else if (usJob) {
      const seed = profile._applyWizzId || p.email || p.first_name || '';
      phone = generateUsPhoneNumber(seed);
      profile._generatedPhone = true;
      console.log(`  📞 Generated US phone (API/resume had none): ${phone}`);
      await savePersonalFieldsToYaml({
        phone,
        country_phone_code: p.country_phone_code,
        country: p.country,
        phone_device_type: p.phone_device_type,
      });
    }
  }
  if (phone) {
    const cleanDigits = digitsOnly(phone).slice(-10);
    p.phone = cleanDigits;
    p.mobile_number = cleanDigits;
    profile.phone = cleanDigits;
  }

  if (p.phone_extension == null || p.phone_extension === '') {
    p.phone_extension = '';
  }

  return profile;
}

/** @deprecated Use ensureWorkdayContactFromClient */
export async function ensureUsWorkdayContact(profile = {}) {
  return ensureWorkdayContactFromClient(profile);
}

/**
 * US 5-digit ZIP from Apply Wizz/profile, else India 6-digit fallback.
 * @param {object} profile
 * @param {(p: object) => string} indiaFallback
 * @returns {string}
 */
export function resolvePostalForWorkday(profile = {}, indiaFallback) {
  const hint = `${profile?.personal?.country_phone_code || ''} ${profile?.personal?.country || ''}`;
  const isUs = /united states|\+1/i.test(hint) || /^(us|usa)$/i.test(String(profile?.personal?.country || '').trim());
  const usZip = String(profile?.personal?.postal_code || '').trim();

  if (isUs) {
    const state = String(profile?.personal?.state || profile?.qa_answers?.state || '').toLowerCase();
    const city = String(profile?.personal?.city || profile?.qa_answers?.city || '').toLowerCase();

    if (state.includes('pa') || state.includes('pennsylvania') || city.includes('york') || city.includes('pittsburgh')) {
      if (!/^(15|16|17|18|19)\d{3}$/.test(usZip)) return '17401';
    }

    if (/^\d{5}(-\d{4})?$/.test(usZip)) {
      return usZip.slice(0, 5);
    }

    // Accurate city-to-zip mappings
    if (city.includes('dallas')) return '75201';
    if (city.includes('austin')) return '78701';
    if (city.includes('houston')) return '77002';
    if (city.includes('irving')) return '75038';
    if (city.includes('san antonio')) return '78201';
    if (city.includes('fort worth')) return '76102';
    if (city.includes('boston')) return '02108';
    if (city.includes('san francisco')) return '94102';
    if (city.includes('los angeles')) return '90012';
    if (city.includes('san jose')) return '95113';
    if (city.includes('new york') || city.includes('brooklyn') || city.includes('manhattan')) return '10001';
    if (city.includes('seattle')) return '98101';
    if (city.includes('chicago')) return '60601';
    if (city.includes('atlanta')) return '30303';
    if (city.includes('denver')) return '80202';
    if (city.includes('detroit')) return '48226';
    if (city.includes('nashville')) return '37201';
    if (city.includes('charlotte')) return '28202';
    if (city.includes('portland')) return '97201';
    if (city.includes('philadelphia')) return '19102';
    if (city.includes('phoenix')) return '85001';
    if (city.includes('york')) return '17401';
    if (city.includes('pittsburgh')) return '15201';

    if (state.includes('pa') || state.includes('pennsylvania')) return '17401';
    if (state.includes('tx') || state.includes('texas')) return '75201';
    if (state.includes('ma') || state.includes('massachusetts')) return '02108';
    if (state.includes('ca') || state.includes('california')) return '94102';
    if (state.includes('ny') || state.includes('new york')) return '10001';
    if (state.includes('wa') || state.includes('washington')) return '98101';
    if (state.includes('il') || state.includes('illinois')) return '60601';
    if (state.includes('fl') || state.includes('florida')) return '33101';
    if (state.includes('tn') || state.includes('tennessee')) return '37201';
    if (state.includes('nc') || state.includes('north carolina')) return '28202';
    if (state.includes('or') || state.includes('oregon')) return '97201';
    return '75201';
  }

  if (typeof indiaFallback === 'function') return indiaFallback(profile);
  return usZip || '500001';
}

export const US_STATE_ZIP_PREFIXES = {
  MA: ['01', '02'],
  RI: ['02'],
  NH: ['03'],
  ME: ['03', '04'],
  VT: ['05'],
  CT: ['06'],
  NJ: ['07', '08'],
  NY: ['10', '11', '12', '13', '14'],
  PA: ['15', '16', '17', '18', '19'],
  DE: ['19'],
  DC: ['20'],
  MD: ['20', '21'],
  VA: ['22', '23', '24'],
  WV: ['24', '25', '26'],
  NC: ['27', '28'],
  SC: ['29'],
  GA: ['30', '31', '39'],
  FL: ['32', '33', '34'],
  AL: ['35', '36'],
  TN: ['37', '38'],
  MS: ['38', '39'],
  KY: ['40', '41', '42'],
  OH: ['43', '44', '45'],
  IN: ['46', '47'],
  MI: ['48', '49'],
  IA: ['50', '51', '52'],
  WI: ['53', '54'],
  MN: ['55', '56'],
  SD: ['57'],
  ND: ['58'],
  MT: ['59'],
  IL: ['60', '61', '62'],
  MO: ['63', '64', '65'],
  KS: ['66', '67'],
  NE: ['68', '69'],
  LA: ['70', '71'],
  AR: ['71', '72'],
  OK: ['73', '74'],
  TX: ['75', '76', '77', '78', '79', '88'],
  CO: ['80', '81'],
  WY: ['82', '83'],
  ID: ['83'],
  UT: ['84'],
  AZ: ['85', '86'],
  NM: ['87', '88'],
  NV: ['88', '89'],
  CA: ['90', '91', '92', '93', '94', '95', '96'],
  HI: ['96'],
  OR: ['97'],
  WA: ['98', '99'],
  AK: ['99'],
};

export const US_STATE_DEFAULT_ZIPS = {
  AL: '36104', AK: '99801', AZ: '85001', AR: '72201', CA: '94203',
  CO: '80202', CT: '06103', DE: '19901', FL: '32301', GA: '30303',
  HI: '96813', ID: '83702', IL: '62701', IN: '46204', IA: '50309',
  KS: '66603', KY: '40601', LA: '70802', ME: '04330', MD: '21401',
  MA: '02108', MI: '48933', MN: '55102', MS: '39201', MO: '65101',
  MT: '59601', NE: '68502', NV: '89701', NH: '03301', NJ: '08608',
  NM: '87501', NY: '12207', NC: '27601', ND: '58501', OH: '43215',
  OK: '73102', OR: '97301', PA: '17101', RI: '02903', SC: '29201',
  SD: '57501', TN: '37243', TX: '78701', UT: '84114', VT: '05602',
  VA: '23219', WA: '98501', WV: '25301', WI: '53702', WY: '82001',
  DC: '20001', PR: '00901',
};

export function getUsStateCode(stateName = '') {
  const s = String(stateName || '').trim().toUpperCase();
  if (US_STATES[s]) return s;
  for (const [code, name] of Object.entries(US_STATES)) {
    if (s.toLowerCase() === name.toLowerCase() || (s.length >= 4 && name.toLowerCase().includes(s.toLowerCase()))) {
      return code;
    }
  }
  return null;
}

export function isPostalMatchingState(zip = '', state = '') {
  if (!state) return true;
  const d = String(zip || '').trim().replace(/\D/g, '').slice(0, 5);
  if (d.length !== 5) return false;
  const code = getUsStateCode(state);
  if (!code || !US_STATE_ZIP_PREFIXES[code]) return true; // not US or unknown
  const prefix2 = d.slice(0, 2);
  return US_STATE_ZIP_PREFIXES[code].includes(prefix2);
}

export function getUsStateDefaultZip(state = '') {
  const code = getUsStateCode(state);
  return (code && US_STATE_DEFAULT_ZIPS[code]) || '75201';
}

/**
 * Contextual postal code resolution using Country, State, and City.
 * If candidate profile information is corrupted, mismatched, or rejected by Workday,
 * asks the LLM for a valid postal code given the exact location context, updates the profile,
 * and records it into qa_bank and Supabase for future use.
 */
export async function resolvePostalCodeWithContext({
  country = '',
  state = '',
  city = '',
  profile = {},
  forceLlm = false,
  invalidPostal = '',
  excludePostalCodes = [],
} = {}) {
  const targetCountry = String(country || profile?.personal?.country || 'United States').trim();
  const targetState = String(state || profile?.personal?.state || '').trim();
  const targetCity = String(city || profile?.personal?.city || '').trim();
  const isUs = /united states|\+1/i.test(targetCountry) || /^(us|usa)$/i.test(targetCountry);
  const cleanInvalid = String(invalidPostal || '').trim();
  const excludedSet = new Set(
    [cleanInvalid, ...(Array.isArray(excludePostalCodes) ? excludePostalCodes : [])]
      .map((z) => String(z || '').trim())
      .filter(Boolean)
  );

  // 1. Check in-memory cached QA (ONLY if not forced to LLM and not in excludedSet)
  if (!forceLlm) {
    const cachedQa = profile?._supabaseQa?.['postal code'] || profile?.qa_answers?.['postal code'];
    if (cachedQa && isUs && /^\d{5}$/.test(String(cachedQa).trim())) {
      const pinCandidate = String(cachedQa).trim();
      if (!excludedSet.has(pinCandidate)) {
        if (!targetState || isPostalMatchingState(pinCandidate, targetState)) {
          return pinCandidate;
        }
      }
    }
  }

  // 2. Query LLM with explicit location context and excluded codes
  try {
    const { claudeChat } = await import('./claudeLlm.mjs');
    const excludeNote = excludedSet.size > 0
      ? `\nDo NOT return any of these invalid/rejected postal codes: ${Array.from(excludedSet).join(', ')}. Pick a different valid postal code for that state.`
      : '';
    const prompt = `Context:
Country: "${targetCountry}"
State/Province: "${targetState}"
City: "${targetCity}"

What is a valid standard ${isUs ? '5-digit US ZIP code' : 'postal code'} for this city, state, and country?${excludeNote}
Return ONLY the ${isUs ? '5-digit numeric ZIP code' : 'postal code'} as plain text (e.g. 02108), with NO explanation, no punctuation, and no other words.`;

    const res = await claudeChat({
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 30,
    });

    const raw = String(res?.rawText || res?.choices?.[0]?.message?.content || res || '').trim();
    const zipMatch = isUs ? raw.match(/\b\d{5}\b/) : raw.match(/\b\w{3,10}\b/);
    let pin = zipMatch && !excludedSet.has(zipMatch[0]) ? zipMatch[0] : null;

    if (!pin && isUs && targetState) {
      const stateDefault = getUsStateDefaultZip(targetState);
      if (stateDefault && !excludedSet.has(stateDefault)) {
        pin = stateDefault;
      }
    }

    if (pin) {
      console.log(`    📮 [LLM Postal Code Recovery] Context: (${targetCity}, ${targetState}, ${targetCountry}) → "${pin}"`);

      // Update in profile
      profile.personal = profile.personal || {};
      profile.personal.postal_code = pin;
      if (!profile.qa_answers) profile.qa_answers = {};
      profile.qa_answers['postal code'] = pin;
      profile.qa_answers['Postal Code'] = pin;
      if (!profile._supabaseQa) profile._supabaseQa = {};
      profile._supabaseQa['postal code'] = pin;
      profile._supabaseQa['Postal Code'] = pin;
      profile._supabaseQa['Postal Code*'] = pin;

      // Persist to qa_bank and Supabase for future use
      const applywizzId = profile?._applyWizzId || profile?.applywizz_id || profile?.client_id || profile?._dbClient?.applywizz_id;
      if (applywizzId) {
        try {
          const { persistNewResolvedAnswer } = await import('./supabaseClient.mjs');
          await persistNewResolvedAnswer({
            applywizzId,
            question: 'Postal Code',
            answer: pin,
            fieldType: 'text',
            source: 'llm',
          });
        } catch (e) {
          console.warn(`    ⚠️ [Postal qa_bank] could not persist: ${e.message}`);
        }
      }
      return pin;
    }
  } catch (err) {
    console.warn(`    ⚠️ [LLM Postal Code Recovery Error] ${err.message}`);
  }

  if (isUs && targetState) {
    const fallbackPin = getUsStateDefaultZip(targetState);
    profile.personal = profile.personal || {};
    profile.personal.postal_code = fallbackPin;
    return fallbackPin;
  }

  return resolvePostalForWorkday(profile);
}

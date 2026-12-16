import { claudeChat, isClaudeEnabled } from '../../claudeLlm.mjs';

/**
 * Resolve an ADP text/input/select field deterministically from the ADP-only profile.
 */
export function resolveAdpFieldDeterministic(field, profile) {
  const key = `${field.label || ''} ${field.ariaLabel || ''} ${field.placeholder || ''} ${field.name || ''} ${field.id || ''}`.toLowerCase();

  if (/first\s*name|fname/i.test(key)) return profile.firstName;
  if (/last\s*name|lname|surname/i.test(key)) return profile.lastName;
  if (/full\s*name|signature/i.test(key)) return profile.fullName;
  if (/email/i.test(key)) return profile.email;
  if (/phone|mobile/i.test(key)) return profile.phone;
  if (/country/i.test(key)) return profile.address.country;
  if (/address.*1|street|address_line1/i.test(key)) return profile.address.line1;
  if (/city/i.test(key)) return profile.address.city;
  if (/state|territory/i.test(key)) return profile.address.state;
  if (/zip|postal/i.test(key)) return profile.address.postalCode;
  if (/prefer.*contact|contact\s*you/i.test(key)) return profile.preferredContact || 'Email';
  if (/desired\s*salary|salary/i.test(key)) return profile.salary || '115000';
  if (/pronoun/i.test(key)) return /female/i.test(profile.eeo?.gender) ? 'She/Her' : 'He/Him';
  if (/university|school|college/i.test(key)) return profile.education?.university || '';
  if (/gpa/i.test(key)) return profile.education?.gpa || '';
  if (/graduat.*year/i.test(key)) return profile.education?.graduationYear || '';
  if (/major|field\s*of\s*study|degree/i.test(key)) return profile.education?.major || profile.education?.highestEducation || '';
  if (/how\s*did\s*you\s*hear|referral|source/i.test(key)) return 'Indeed';
  return null;
}

/**
 * Resolve an ADP radiogroup / yes-no question deterministically from the ADP-only profile.
 */
export function resolveAdpRadioDeterministic(questionText, options = [], profile) {
  const q = String(questionText || '').toLowerCase();
  if (/desired\s*salary|pay\s*(period|frequency|rate)|annual|yearly|hourly/i.test(q)) {
    const match = (options || []).find((o) => /annual|year|salaried/i.test(o));
    return match || (options && options[0]) || 'Yearly';
  }
  if (/sponsor|visa|h-?1b|immigration/i.test(q)) return profile.workAuthorization.requiresSponsorship;
  if (/authoriz|eligib|legally.*work|over\s*18|at\s*least\s*18|essential\s*functions/i.test(q)) return profile.workAuthorization.authorizedInUs;
  if (/relocat|commut|on-?site|in\s*office|hybrid/i.test(q)) return 'Yes';
  if (/background\s*check|drug\s*screen/i.test(q)) return 'Yes';
  if (/worked.*before|former.*employee|relatives|convicted|felony|discharged|pending\s*investigation|noncompetition|non-?compete|restrict.*ability|agreement.*former/i.test(q)) return 'No';
  if (/disability/i.test(q)) return profile.eeo?.disability || 'No, I do not have a disability';
  if (/veteran/i.test(q)) return profile.eeo?.veteran || 'I am not a protected veteran';
  if (/hispanic|latino/i.test(q)) return profile.eeo?.hispanicLatino || 'No';
  if (/gender|sex\b/i.test(q)) return profile.eeo?.gender || 'Male';
  if (/race|ethnic/i.test(q)) return profile.eeo?.race || 'Asian';
  return null;
}

/**
 * Fallback to Claude (via claudeChat) ONLY for unknown non-compliance ADP screening questions.
 */
export async function resolveAdpQuestionWithLlm(questionText, options = [], profile) {
  if (!isClaudeEnabled()) return null;
  if (/gender|race|ethnic|veteran|disability|hispanic/i.test(questionText)) return null;

  const optsText = options.length ? `\nAvailable options: ${JSON.stringify(options)}` : '';
  const prompt = `Candidate profile (ADP application):
- Name: ${profile.fullName}
- Location: ${profile.address.city}, ${profile.address.stateCode}
- Education: ${profile.education?.highestEducation} in ${profile.education?.major} (${profile.education?.university}, ${profile.education?.graduationYear})
- Work Auth: Over 18=${profile.workAuthorization.over18}, Eligible in US=${profile.workAuthorization.authorizedInUs}, Needs Sponsorship=${profile.workAuthorization.requiresSponsorship}
- Desired Salary: ${profile.salary}
- Preferred Contact: ${profile.preferredContact}

Question: "${questionText}"${optsText}
Return ONLY the exact concise answer value (or exact matching option string if options are listed). No explanation.`;

  try {
    const raw = await claudeChat({
      system: 'You fill job application form fields concisely and accurately using only the provided candidate profile. Never invent protected EEO/compliance attributes.',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 120,
    });
    const cleaned = String(raw || '').trim().replace(/^["']|["']$/g, '');
    return cleaned || null;
  } catch {
    return null;
  }
}

/**
 * platformClassifier.mjs — URL + DOM ATS platform detection & exclusion filter.
 * Additive isolated module for multi-platform dry-run testing.
 */

const EXCLUDED_PATTERNS = [
  /greenhouse\.io/i,
  /grnh\.se/i,
  /lever\.co/i,
  /ashbyhq\.com/i,
];

const URL_PLATFORM_RULES = [
  { platform: 'workday', re: /myworkdayjobs\.com|myworkdaysite\.com/i },
  { platform: 'oracle_cloud', re: /oraclecloud\.com/i },
  { platform: 'taleo', re: /taleo\.net/i },
  { platform: 'adp', re: /(?:workforcenow|recruiting)\.adp\.com/i },
  { platform: 'smartrecruiters', re: /smartrecruiters\.com/i },
  { platform: 'icims', re: /icims\.com/i },
  { platform: 'workable', re: /workable\.com/i },
  { platform: 'paylocity', re: /recruiting\.paylocity\.com/i },
  { platform: 'paycom', re: /paycomonline\.net/i },
  { platform: 'ukg_ultipro', re: /recruiting\d*\.ultipro\.com/i },
  { platform: 'rippling', re: /ats\.rippling\.com/i },
  { platform: 'successfactors', re: /successfactors|jobs\.sap\.com/i },
  { platform: 'dayforce', re: /dayforcehcm\.com/i },
  { platform: 'jobvite', re: /jobvite\.com/i },
  { platform: 'clearcompany', re: /clearcompany\.com/i },
  { platform: 'ripplehire', re: /ripplehire\.com/i },
];

export function isExcludedUrl(url = '') {
  const s = String(url || '').trim();
  return EXCLUDED_PATTERNS.some((rx) => rx.test(s));
}

export function classifyUrlPlatform(url = '') {
  const s = String(url || '').trim();
  if (!s) return 'unknown';
  if (isExcludedUrl(s)) return 'excluded_ats';
  for (const rule of URL_PLATFORM_RULES) {
    if (rule.re.test(s)) return rule.platform;
  }
  return 'custom';
}

/**
 * Inspect final URL + DOM hints to refine platform classification (e.g., after redirects).
 */
export async function detectPlatformFromPage(page, initialUrl = '') {
  const finalUrl = page?.url?.() || initialUrl;
  if (isExcludedUrl(finalUrl)) return 'excluded_ats';

  const byUrl = classifyUrlPlatform(finalUrl);
  if (byUrl !== 'custom' && byUrl !== 'unknown') return byUrl;

  try {
    const domHints = await page.evaluate(() => {
      const html = (document.documentElement?.innerHTML || '').slice(0, 60000).toLowerCase();
      const iframes = Array.from(document.querySelectorAll('iframe')).map((f) => (f.src || '').toLowerCase());
      return { html, iframes };
    });

    for (const src of domHints.iframes) {
      if (isExcludedUrl(src)) return 'excluded_ats';
      const p = classifyUrlPlatform(src);
      if (p !== 'custom' && p !== 'unknown') return p;
    }

    if (/oraclecloud|cx_hcm|oj-/.test(domHints.html)) return 'oracle_cloud';
    if (/icims/i.test(domHints.html)) return 'icims';
    if (/workday|myworkday/i.test(domHints.html)) return 'workday';
    if (/smartrecruiters/i.test(domHints.html)) return 'smartrecruiters';
    if (/workforcenow\.adp|adp\.com/i.test(domHints.html)) return 'adp';
    if (/taleo/i.test(domHints.html)) return 'taleo';
  } catch {
    // ignore DOM evaluation errors during navigation
  }

  return byUrl;
}

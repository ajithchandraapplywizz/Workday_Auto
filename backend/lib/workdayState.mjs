/**
 * workdayState.mjs — Mandatory State / Province field on My Information
 */

export const STATE_LABEL = 'State';
export const WORKDAY_DEFAULT_STATE = 'California';

/**
 * Resolve state/province value from profile or default.
 * @param {object} profile
 * @param {string} [tenant]
 * @returns {string}
 */
export function resolveStateValue(profile = {}, tenant = '') {
  let fromTenantPersonal = profile?.personal?.state
    || profile?.personal?.State
    || profile?.personal?.province
    || profile?._dbClient?.raw_profile_json?.additional_information?.state_of_residence
    || profile?._dbClient?.state
    || profile?._supabaseQa?.['State*']
    || profile?._supabaseQa?.['State California']
    || profile?._supabaseQa?.['State']
    || profile?._supabaseQa?.['state']
    || profile?._resolvedAnswersMap?.get?.('state*')?.answer
    || profile?._resolvedAnswersMap?.get?.('state')?.answer
    || (profile?.personal?.location ? (profile.personal.location.split(',')[1] || '').trim() : '')
    || profile?.qa_answers?.state
    || profile?.qa_answers?.['state / province']
    || profile?.qa_answers?.province;

  // Extract from candidate full address if not found
  if (!fromTenantPersonal && profile?.personal?.full_address) {
    const parts = String(profile.personal.full_address).split(',').map((p) => p.trim());
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (US_STATE_MAP[lower]) {
        fromTenantPersonal = US_STATE_MAP[lower];
        break;
      }
      for (const [code, name] of Object.entries(US_STATE_MAP)) {
        if (lower === name) {
          fromTenantPersonal = name;
          break;
        }
      }
    }
  }

  const raw = String(fromTenantPersonal || WORKDAY_DEFAULT_STATE).trim();
  const lower = raw.toLowerCase();
  for (const [code, full] of Object.entries(US_STATE_MAP)) {
    if (lower === code || lower === full) {
      return full.charAt(0).toUpperCase() + full.slice(1);
    }
  }
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw;
}

const US_STATE_MAP = {
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california',
  co: 'colorado', ct: 'connecticut', de: 'delaware', fl: 'florida', ga: 'georgia',
  hi: 'hawaii', id: 'idaho', il: 'illinois', in: 'indiana', ia: 'iowa',
  ks: 'kansas', ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland',
  ma: 'massachusetts', mi: 'michigan', mn: 'minnesota', ms: 'mississippi', mo: 'missouri',
  mt: 'montana', ne: 'nebraska', nv: 'nevada', nh: 'new hampshire', nj: 'new jersey',
  nm: 'new mexico', ny: 'new york', nc: 'north carolina', nd: 'north dakota', oh: 'ohio',
  ok: 'oklahoma', or: 'oregon', pa: 'pennsylvania', ri: 'rhode island', sc: 'south carolina',
  sd: 'south dakota', tn: 'tennessee', tx: 'texas', ut: 'utah', vt: 'vermont',
  va: 'virginia', wa: 'washington', wv: 'west virginia', wi: 'wisconsin', wy: 'wyoming',
};

/**
 * Read live State/Province control text from the DOM.
 * @param {import('playwright').Page} page
 * @returns {Promise<string>}
 */
export async function getStateDomValue(page) {
  return await page.evaluate(() => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const isGuid = (s) => /^[0-9a-f]{16,}$/i.test(s);
    const selectors = [
      '#address--countryRegion',
      '#address--countryRegion--countryRegion',
      '[data-automation-id="address--countryRegion"]',
      '[data-automation-id*="countryRegion" i]',
      'button[id*="countryRegion" i]',
      'input[id*="countryRegion" i]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const text = norm(el.textContent || el.getAttribute('aria-label') || '');
      if (text && !/^select/i.test(text) && text !== '–' && text !== '-' && !isGuid(text)) return text;
      const v = norm(el.value || el.getAttribute('value') || '');
      if (v && !/^select/i.test(v) && v !== '–' && v !== '-' && !isGuid(v)) return v;
    }
    for (const labelEl of document.querySelectorAll('label, legend, [data-automation-id*="label"]')) {
      const labelText = norm(labelEl.textContent).replace(/\*+$/, '');
      if (!/^(state|province|state\/province|state \/ province)$/i.test(labelText)) continue;
      const field = labelEl.closest('[data-automation-id*="formField"]') || labelEl.parentElement;
      if (!field) continue;
      const button = field.querySelector('[data-automation-id="selectOneWidget"], button, [role="combobox"]');
      if (button) {
        const v = norm(button.textContent || button.getAttribute('aria-label') || '');
        if (v && !/^select/i.test(v) && !isGuid(v)) return v;
      }
      const input = field.querySelector('input:not([type="hidden"])');
      if (input) {
        const v = norm(input.value);
        if (v && !isGuid(v)) return v;
      }
    }
    return '';
  });
}

/**
 * @param {string} actual
 * @param {string} expected
 * @returns {boolean}
 */
export function stateValueMatches(actual, expected) {
  const a = String(actual || '').trim().toLowerCase();
  const e = String(expected || '').trim().toLowerCase();
  if (!a || !e) return false;
  if (a === e || a.includes(e) || e.includes(a)) return true;
  const aFull = US_STATE_MAP[a] || a;
  const eFull = US_STATE_MAP[e] || e;
  if (aFull === eFull || aFull.includes(eFull) || eFull.includes(aFull)) return true;
  return false;
}

/**
 * Fill State/Province via DOM (dropdown or text) and verify.
 * @param {import('playwright').Page} page
 * @param {object} profile
 * @returns {Promise<{ success: boolean, value?: string, domValue?: string }>}
 */
async function selectStateOptionFromOpenListbox(page, state, optionRegex) {
  await page.waitForSelector('[role="option"], [data-automation-id="promptOption"]', { timeout: 2500 }).catch(() => {});
  const opt = page.locator('[role="option"], [data-automation-id="promptOption"]').filter({ hasText: optionRegex }).first();
  if (await opt.count().catch(() => 0) > 0) {
    await opt.scrollIntoViewIfNeeded().catch(() => {});
    if (await opt.isVisible({ timeout: 1000 }).catch(() => false)) {
      await opt.click({ force: true });
      return true;
    }
  }
  // Scroll listbox in steps for virtualized Workday state lists
  const listbox = page.locator('[role="listbox"]').last();
  if (await listbox.isVisible({ timeout: 500 }).catch(() => false)) {
    for (let step = 0; step < 8; step++) {
      await listbox.evaluate((el) => { el.scrollTop += 260; }).catch(() => {});
      await page.waitForTimeout(150).catch(() => {});
      if (await opt.isVisible({ timeout: 400 }).catch(() => false)) {
        await opt.click({ force: true });
        return true;
      }
    }
  }
  // Fallback: type to filter if searchable
  await page.keyboard.type(state, { delay: 35 }).catch(() => {});
  await page.waitForTimeout(350).catch(() => {});
  if (await opt.isVisible({ timeout: 1000 }).catch(() => false)) {
    await opt.scrollIntoViewIfNeeded().catch(() => {});
    await opt.click({ force: true });
    return true;
  }
  await page.keyboard.press('Enter').catch(() => {});
  return false;
}

export async function fillStateFromDom(page, profile = {}) {
  const state = resolveStateValue(profile, profile?._tenant);
  if (!state) {
    console.log('    ⚠️  No state value in profile or defaults.');
    return { success: false };
  }

  const current = await getStateDomValue(page);
  if (stateValueMatches(current, state)) {
    console.log(`    ✓ State already set in DOM: "${current}"`);
    return { success: true, value: current, domValue: current };
  }

  // Try Playwright label-based dropdown / text fill
  try {
    const escaped = state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const optionRegex = new RegExp(`^${escaped}$|\\b${escaped}\\b`, 'i');

    let picked = false;
    const combobox = page.getByRole('combobox', { name: /state|province/i }).first();
    if (await combobox.isVisible({ timeout: 800 }).catch(() => false)) {
      await combobox.click({ force: true });
      picked = await selectStateOptionFromOpenListbox(page, state, optionRegex);
      await page.waitForTimeout(300);
    }
    if (!picked) {
      const input = page.getByLabel(/^state|province|state \/ province$/i).first();
      if (await input.isVisible({ timeout: 800 }).catch(() => false)) {
        const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => '');
        if (tagName === 'input' || tagName === 'textarea') {
          await input.click({ force: true });
          await input.fill(state);
          await input.press('Enter').catch(() => {});
          await input.press('Tab').catch(() => {});
          picked = true;
        } else {
          await input.click({ force: true });
          picked = await selectStateOptionFromOpenListbox(page, state, optionRegex);
        }
      }
    }
    if (!picked) {
      // data-automation fallbacks
      const locators = [
        page.locator('button[aria-label*="State" i]').first(),
        page.locator('[data-automation-id="addressSection_countryRegion"]'),
        page.locator('[data-automation-id="address--countryRegion"]'),
        page.locator('#address--countryRegion'),
        page.locator('button[data-automation-id*="countryRegion" i]').first(),
        page.locator('button[id*="countryRegion" i]').first(),
        page.locator('[data-automation-id*="countryRegion" i]').first(),
        page.locator('[data-automation-id*="formField"]').filter({ hasText: /^state/i }).locator('button, [role="button"], [role="combobox"]').first(),
      ];
      for (const loc of locators) {
        if (!(await loc.isVisible({ timeout: 500 }).catch(() => false))) continue;
        await loc.click({ force: true });
        picked = await selectStateOptionFromOpenListbox(page, state, optionRegex);
        if (picked) break;
      }
    }
  } catch (err) {
    console.log(`    ⚠️  State fill attempt error: ${String(err.message || err).slice(0, 100)}`);
  }

  await page.waitForTimeout(400);
  const domValue = await getStateDomValue(page);
  if (stateValueMatches(domValue, state)) {
    console.log(`    ✅ State DOM verified: "${domValue}"`);
    profile.personal = profile.personal || {};
    profile.personal.state = state;
    profile.qa_answers = profile.qa_answers || {};
    profile.qa_answers.state = state;
    return { success: true, value: state, domValue };
  }

  console.log(`    ⚠️  State not verified in DOM (wanted "${state}", got "${domValue || '(empty)'}")`);
  return { success: false, value: state, domValue };
}

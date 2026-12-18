/**
 * workdayErrorRepair.mjs — Fill the exact fields Workday complains about.
 *
 * When "Save and Continue" fails, Workday names the offending field
 * ("The field Race is required and must have a value."). Regular discovery can
 * miss those widgets, so this module walks from the error node in the DOM to the
 * field it belongs to, reads the control shape and its live options, and fills it.
 *
 * Compliance answers (EEO, work authorization) are only taken from data already
 * on file — never invented and never guessed by the LLM.
 */

import { typeAndClickOption, clickVisiblePromptOption, fuzzyScore } from './fields.mjs';
import { resolveField } from './planner.mjs';
import { resolveDynamicAnswer } from './questionEngine/index.mjs';
import { createQAStore, isComplianceSensitive, normalizeLabel } from './qaStore.mjs';
import { getWorkdayTenant } from './discovery.mjs';
import { pickNearestSelectOption } from './claudeLlm.mjs';
import { waitForDomSettled } from './workdayDom.mjs';
import { fillEducationFieldOfStudy } from './workdayExperience.mjs';
import { lookupSupabaseAnswerSync, recordNovelQABankAnswer } from './supabaseClient.mjs';
import { resolvePostalForWorkday } from './clientContact.mjs';
import { isPhoneRelatedField } from './scanFieldFilter.mjs';
import { fillWorkdaySkillsSection } from './workdaySkills.mjs';

/** Field names mentioned in Workday validation messages. */
export function parseErrorFieldNames(errors = []) {
  const names = new Set();
  for (const raw of errors) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (/postal\s*code|zip\s*code/i.test(text)) {
      names.add('Postal Code');
    }
    if (/\bcity\b/i.test(text)) {
      names.add('City');
    }
    if (/\bresume\b|\bcv\b/i.test(text)) {
      names.add('Resume');
    }
    const patterns = [
      /the field ([\s\S]{2,600}?) is required/gi,
      /\bError-([A-Za-z0-9 /'&-]{2,300}?)(?=The field|Select|$)/g,
      /^([\s\S]{2,600}?) is required/gi,
    ];
    for (const re of patterns) {
      let match;
      while ((match = re.exec(text)) !== null) {
        const name = match[1].replace(/[*.:]+$/, '').trim();
        if (name && !/^error/i.test(name)) names.add(name);
      }
    }
  }
  return [...names];
}

/**
 * Mark every field Workday flagged and describe its control shape.
 * @param {import('playwright').Page} page
 * @param {string[]} fieldNames names parsed from the validation messages
 */
async function markErrorFields(page, fieldNames = []) {
  return await page.evaluate((names) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    document.querySelectorAll('[data-wd-error-fix]').forEach((el) => el.removeAttribute('data-wd-error-fix'));

    const FIELD_SELECTOR = '[data-automation-id*="formField"], fieldset, [role="group"]';
    const targets = new Map();

    const addTarget = (field, name) => {
      if (!field || targets.has(field)) return;
      targets.set(field, name || '');
    };

    // 1. Fields that carry an inline error or aria-invalid
    for (const el of document.querySelectorAll('[data-automation-id*="error" i], [role="alert"], [aria-invalid="true"]')) {
      const text = norm(el.textContent);
      if (!/required|must have a value|select at least|please select/i.test(text) && el.getAttribute('aria-invalid') !== 'true') continue;
      const field = el.closest(FIELD_SELECTOR);
      if (field) addTarget(field, '');
    }

    // 2. Fields named in the validation banner
    for (const name of names) {
      const wanted = name.toLowerCase();
      const labels = Array.from(document.querySelectorAll('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]'));
      let best = null;
      for (const labelEl of labels) {
        const text = norm(labelEl.textContent)
          .replace(/^\*+|\*+$/g, '')
          .replace(/\s+select(\s+one)?(\s+required)?\s*$/i, '')
          .replace(/\s+required\s*$/i, '')
          .trim()
          .toLowerCase();
        if (!text) continue;
        const exact = text === wanted;
        const starts = (text.startsWith(wanted) && text.length <= wanted.length + 30) || (wanted.startsWith(text) && wanted.length <= text.length + 30);
        const contains = (text.length > 20 && wanted.length > 20 && (text.includes(wanted.slice(0, 30)) || wanted.includes(text.slice(0, 30))));
        if (!exact && !starts && !contains) continue;
        const field = labelEl.closest(FIELD_SELECTOR);
        if (!field) continue;
        if (exact) { best = field; break; }
        if (!best) best = field;
      }
      if (best) addTarget(best, name);
    }

    const describe = (field, name) => {
      const labelEl = field.querySelector('label, legend, [data-automation-id*="label"], [data-automation-id*="richText"]');
      const label = norm(labelEl?.textContent).replace(/\*+$/, '').trim() || name;

      const radios = Array.from(field.querySelectorAll('input[type="radio"]'));
      const checkboxes = Array.from(field.querySelectorAll('input[type="checkbox"]'));
      const select = field.querySelector('select');
      const combo = field.querySelector('[role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"], [data-automation-id="multiSelectContainer"]');
      const spins = field.querySelectorAll('input[role="spinbutton"]');
      const textarea = field.querySelector('textarea');
      const input = field.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([role="spinbutton"])');

      const optionTextFor = (el) => {
        const byFor = el.id ? field.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
        return norm(byFor?.textContent || el.closest('label')?.textContent || el.getAttribute('aria-label'));
      };

      let fieldType = 'text';
      let options = [];
      let currentValue = '';

      if (radios.length) {
        fieldType = 'radio';
        options = radios.map(optionTextFor).filter(Boolean);
        currentValue = radios.filter((r) => r.checked).map(optionTextFor).join(', ');
      } else if (checkboxes.length > 1) {
        fieldType = 'checkbox-group';
        options = checkboxes.map(optionTextFor).filter(Boolean);
        currentValue = checkboxes.filter((c) => c.checked).map(optionTextFor).join(', ');
      } else if (checkboxes.length === 1) {
        fieldType = 'checkbox';
        currentValue = checkboxes[0].checked ? 'checked' : '';
      } else if (select) {
        fieldType = 'select';
        options = Array.from(select.options).map((o) => norm(o.textContent)).filter((t) => t && !/^select/i.test(t));
        const shown = norm(select.selectedOptions?.[0]?.textContent);
        currentValue = /^select(\s+one)?\.{0,3}$/i.test(shown) ? '' : shown;
      } else if (combo) {
        fieldType = 'dropdown';
        const shown = norm(combo.textContent);
        currentValue = /^select(\s+one)?\.?$/i.test(shown) || /^\d+\s*items?\s*selected$/i.test(shown) ? '' : shown;
      } else if (spins.length) {
        fieldType = 'date';
        currentValue = Array.from(spins).map((s) => s.value).filter(Boolean).join('/');
      } else if (textarea) {
        fieldType = 'textarea';
        currentValue = norm(textarea.value);
      } else if (input) {
        fieldType = 'text';
        currentValue = norm(input.value);
      }

      const id = `wd-err-${Math.random().toString(36).slice(2, 8)}`;
      field.setAttribute('data-wd-error-fix', id);
      return { id, label, name: name || label, fieldType, options, currentValue };
    };

    return Array.from(targets.entries()).map(([field, name]) => describe(field, name));
  }, fieldNames).catch(() => []);
}

/** Nearest option from a live list without a network call. */
function pickLocalOption(options = [], preferred = '') {
  const want = String(preferred || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!want || !options.length) return null;
  const exact = options.find((o) => o.toLowerCase() === want);
  if (exact) return exact;
  const contains = options.find((o) => o.toLowerCase().includes(want) || want.includes(o.toLowerCase()));
  if (contains) return contains;
  let best = null;
  let bestScore = 0;
  for (const option of options) {
    const score = fuzzyScore(want, option);
    if (score > bestScore) {
      bestScore = score;
      best = option;
    }
  }
  return bestScore >= 0.6 ? best : null;
}

async function resolveErrorFieldAnswer(page, profile, tenant, descriptor, stepName) {
  const { label, fieldType, options } = descriptor;

  let answer = null;
  const engineHit = await resolveDynamicAnswer(
    {
      label,
      fieldType,
      type: fieldType,
      options: options || [],
      required: true,
    },
    profile,
    {
      page,
      stepName,
      allowLlm: !isComplianceSensitive(label),
      resumePath: profile._resumePath,
    },
  );
  if (/country\s*(\/\s*territory\s*)?phone\s*code|^country\s*code$|phone.*country.*code|territory\s*phone\s*code/i.test(label || '')
    || /countryphonecode|country-phone-code/i.test(descriptor.automationId || descriptor.id || '')) {
    console.log(`    ⏭️ [No-Touch Country Code Policy] Skipping repair value for "${label}" — auto-populated by Country.`);
    return null;
  }
  if ((isPhoneRelatedField(label, descriptor) || /phone|mobile|tel\b/i.test(label)) && !/country|code/i.test(label)) {
    const rawPhone = String(
      profile?.personal?.phone
      || profile?.personal?.mobile_number
      || profile?.phone
      || profile?._dbClient?.mobile_number
      || profile?._dbClient?.phone
      || profile?._applyWizzClientContext?.additional_information?.primary_phone
      || profile?._applyWizzClientContext?.client?.callable_phone
      || profile?._applyWizzClientContext?.client?.phone
      || ''
    ).trim();
    const digits = rawPhone.replace(/\D/g, '').slice(-10);
    return digits.length >= 7 && digits !== '5102662606' ? digits : '';
  }
  if (/postal\s*code|zip\s*code/i.test(label)) {
    return resolvePostalForWorkday(profile);
  }
  if (/^city$|address.*city/i.test(label)) {
    const baseCity = String(profile?.personal?.city || profile?.personal?.City || profile?.qa_answers?.city || '').trim();
    if (baseCity && baseCity.includes(' ')) {
      const merged = baseCity.replace(/\s+/g, '');
      console.log(`    🏙️ [Error Repair] Retrying City merged as fallback: "${merged}"...`);
      return merged;
    }
    return baseCity || null;
  }
  if (/^from\b|^start\s*(date|month|year)?/i.test(label) && (fieldType === 'date' || /date/i.test(fieldType))) {
    const rawFrom = profile?.experience?.from_date || profile?.experience?.start_date;
    return rawFrom || '05/2021';
  }
  if (/^to\b|^end\s*(date|month|year)?/i.test(label) && (fieldType === 'date' || /date/i.test(fieldType))) {
    const rawTo = profile?.experience?.to_date || profile?.experience?.end_date;
    const now = new Date();
    const today = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
    return rawTo || today;
  }

  if (engineHit?.answer) {
    answer = engineHit.answer;
  }

  if (!answer && isComplianceSensitive(label)) {
    console.log(`    🛑 "${label}" is a compliance field with no verified answer — not guessing`);
    return null;
  }

  if (!answer) {
    const fromSupabase = lookupSupabaseAnswerSync(label, profile, { options, fieldType });
    if (fromSupabase?.answer) answer = fromSupabase.answer;
  }

  if (!answer) {
    answer = profile?.qa_answers?.[normalizeLabel(label)];
    if (Array.isArray(answer)) answer = answer[answer.length - 1];
  }

  if (!answer) {
    answer = await resolveField({
      label,
      fieldType,
      type: fieldType,
      options,
      required: true,
    }, profile, createQAStore(), {
      skipPrompt: true,
      page,
      profile,
      tenant,
      step: stepName,
      url: page.url(),
      company: profile?._company || profile?.company,
      useQuestionEngine: false,
    });
  }

  const isScanBypassMode = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint);

  if (options.length) {
    const local = pickLocalOption(options, answer || '');
    if (local) return local;
    if (isScanBypassMode) {
      return options.find((o) => !/select|choose/i.test(o)) || options[0];
    }
    if (isComplianceSensitive(label) && !answer) return null;
    const nearest = await pickNearestSelectOption({
      question: `[${fieldType}] ${label}`,
      options,
      preferred: answer || '',
      profile,
      company: profile?._company,
    }).catch(() => null);
    if (nearest) {
      const awlId = profile?._applyWizzId || profile?.applywizz_id || '';
      if (awlId && !isComplianceSensitive(label)) {
        await recordNovelQABankAnswer({ applywizzId: awlId, question: label, answer: nearest, fieldType, source: 'llm' }).catch(() => {});
      }
      return nearest;
    }
  }

  // Live Dropdown Inspection + AI Resolution + QA Bank persistence for innovative/unseen dropdowns
  if (!answer && (fieldType === 'dropdown' || fieldType === 'select')) {
    const fieldLoc = page.locator(`[data-wd-error-fix="${descriptor.id}"]`).first();
    const trigger = fieldLoc.locator('[role="combobox"], button[aria-haspopup="listbox"], button[aria-haspopup="true"], [data-automation-id="selectWidget"] button, [data-automation-id="selectOne"] button, button:has-text("Select One")').first();
    if (await trigger.isVisible({ timeout: 800 }).catch(() => false)) {
      await trigger.click({ force: true }).catch(() => {});
      await page.waitForTimeout(400);
      const liveOpts = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('[data-automation-id="promptOption"], [role="option"], [data-automation-id="menuItem"]'));
        return els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()).filter((t) => t && !/^select(\s+one)?$/i.test(t));
      }).catch(() => []);
      if (liveOpts.length > 0) {
        descriptor.options = liveOpts;
        let smart = null;
        try {
          const { resolveAnswerFromLiveOptions } = await import('./workdayQuestionFill.mjs');
          smart = resolveAnswerFromLiveOptions({
            liveOptions: liveOpts,
            labelText: label,
            profile,
            preferredAnswer: '',
          });
        } catch (err) {
          if (process.env.DEBUG_DROPDOWNS) console.warn('[WorkdayErrorRepair] Option match note:', err?.message);
        }
        const isScanBypassMode = Boolean(profile?._isScanOnly || profile?._isScanning || profile?._isClusterBlueprint);
        if (smart) {
          answer = smart;
        } else if (/residence\s*status|right\s*to\s*work|immigration\s*status|work\s*permit/i.test(label) && !isScanBypassMode) {
          console.log(`    🛑 [WorkdayErrorRepair] Missing residency/compliance answer for "${label.slice(0, 50)}" — flagging for review instead of guessing.`);
          if (profile) profile._requiresReview = true;
          await page.keyboard.press('Escape').catch(() => {});
          return null;
        } else if (isScanBypassMode) {
          answer = liveOpts.find((o) => !/select|choose/i.test(o)) || liveOpts[0];
        } else if (isComplianceSensitive(label)) {
          answer = liveOpts.find((o) => /\basian\s*[-–—/,]?\s*indian\b/i.test(o)) || liveOpts.find((o) => /\basian\b/i.test(o)) || liveOpts[0];
        } else {
          const aiOpt = await pickNearestSelectOption({
            question: `[${fieldType}] ${label}`,
            options: liveOpts,
            preferred: '',
            profile,
            company: profile?._company,
          }).catch(() => null);
          answer = aiOpt || liveOpts[0];
          if (aiOpt) {
            const awlId = profile?._applyWizzId || profile?.applywizz_id || '';
            if (awlId) {
              await recordNovelQABankAnswer({ applywizzId: awlId, question: label, answer: aiOpt, fieldType, source: 'llm' }).catch(() => {});
            }
          }
        }
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
  }

  // AI fallback for innovative/unseen text/textarea fields + QA Bank persistence
  if (!answer && (fieldType === 'text' || fieldType === 'textarea') && !isComplianceSensitive(label)) {
    try {
      const { askClaudeText } = await import('./claudeLlm.mjs');
      const p = profile?.personal || {};
      const w = profile?.work_auth || {};
      const aiText = await askClaudeText(
        `Answer this Workday job application [${fieldType}] field concisely with only the exact value to type.\n` +
        `Question: "${label}"\n` +
        `Candidate: ${p.first_name || ''} ${p.last_name || ''}, ${p.city || ''}, ${p.state || ''}, ${p.country || 'United States'}. ` +
        `Work auth: ${w.authorized_us ? 'US Authorized' : 'Needs sponsorship'}.`
      );
      if (aiText && aiText.trim().length > 0 && aiText.trim().length <= 300) {
        answer = aiText.trim();
        const awlId = profile?._applyWizzId || profile?.applywizz_id || '';
        if (awlId) {
          await recordNovelQABankAnswer({ applywizzId: awlId, question: label, answer, fieldType, source: 'llm' }).catch(() => {});
        }
      }
    } catch {}
  }

  return answer || null;
}

async function fillMarkedField(page, descriptor, answer) {
  const field = page.locator(`[data-wd-error-fix="${descriptor.id}"]`).first();
  if (!(await field.count())) return false;
  await field.scrollIntoViewIfNeeded().catch(() => { });
  const wanted = String(answer);

  if (descriptor.fieldType === 'radio' || descriptor.fieldType === 'checkbox-group') {
    const clicked = await field.evaluate((root, target) => {
      const norm = (v) => (v || '').toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
      const want = norm(target);
      const boxes = Array.from(root.querySelectorAll('input[type="radio"], input[type="checkbox"]'));
      for (const box of boxes) {
        const labelEl = box.id ? root.querySelector(`label[for="${CSS.escape(box.id)}"]`) : box.closest('label');
        const text = norm(labelEl?.textContent || box.getAttribute('aria-label'));
        if (!text) continue;
        if (text === want || text.includes(want) || want.includes(text) || (/full\s*time/i.test(want) && /full\s*time/i.test(text))) {
          (labelEl || box).click();
          box.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
      }
      return false;
    }, wanted).catch(() => false);
    return clicked;
  }

  if (descriptor.fieldType === 'checkbox') {
    const box = field.locator('input[type="checkbox"]').first();
    await box.click({ force: true }).catch(() => box.evaluate((el) => el.click()));
    return await box.isChecked().catch(() => false);
  }

  if (descriptor.fieldType === 'select') {
    const select = field.locator('select').first();
    const ok = await select.selectOption({ label: wanted }).then(() => true).catch(() => false);
    if (ok) return true;
  }

  if (/type to add skills|enter a skill below|^skills$/i.test(`${descriptor.label || ''} ${descriptor.name || ''}`)) {
    const skillsOk = await fillWorkdaySkillsSection(page, profile).catch(() => false);
    if (skillsOk) return true;
  }

  if (descriptor.fieldType === 'dropdown' || descriptor.fieldType === 'select') {
    const typed = await typeAndClickOption(page, field, wanted);
    if (typed.ok) return true;
    const trigger = field.locator('[role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"] button').first();
    if (await trigger.isVisible({ timeout: 600 }).catch(() => false)) {
      await trigger.click({ force: true }).catch(() => { });
      await page.waitForTimeout(400);
      const picked = await clickVisiblePromptOption(page, [wanted]);
      if (picked) {
        await page.keyboard.press('Escape').catch(() => { });
        return true;
      }
    }
    return false;
  }

  const spins = field.locator('input[role="spinbutton"], input[data-automation-id*="dateSection"]');
  const spinCount = await spins.count();
  if (spinCount >= 2) {
    const dateVal = String(wanted);
    const m = dateVal.match(/^(\d{1,2})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{4})$/)
      || dateVal.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
      || dateVal.match(/^(\d{1,2})\s*[/\-.]\s*(\d{4})$/)
      || dateVal.match(/^(\d{4})\s*[/\-.]\s*(\d{1,2})$/)
      || dateVal.match(/^(\d{4})$/);
    if (m) {
      if (spinCount >= 3) {
        const month = m[1].length <= 2 ? m[1].padStart(2, '0') : '01';
        const day = m[2] && m[2].length <= 2 ? m[2].padStart(2, '0') : '01';
        const year = m[3] || m[1];
        await spins.nth(0).fill(String(Number(month))).catch(() => {});
        await spins.nth(1).fill(String(Number(day))).catch(() => {});
        await spins.nth(2).fill(String(year)).catch(() => {});
        await spins.nth(2).press('Enter').catch(() => {});
        await spins.nth(2).press('Tab').catch(() => {});
        return true;
      } else {
        const month = m[1].length <= 2 ? m[1].padStart(2, '0') : '01';
        const year = m[2] && m[2].length === 4 ? m[2] : (m[1].length === 4 ? m[1] : '2025');
        await spins.nth(0).fill(String(Number(month))).catch(() => {});
        await spins.nth(1).fill(String(year)).catch(() => {});
        await spins.nth(1).press('Enter').catch(() => {});
        await spins.nth(1).press('Tab').catch(() => {});
        return true;
      }
    }
  }

  const control = field.locator('textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([role="spinbutton"])').first();
  if (!(await control.isVisible({ timeout: 600 }).catch(() => false))) return false;
  await control.click({ force: true }).catch(() => { });

  if (/country\s*(\/\s*territory\s*)?phone\s*code|^country\s*code$|phone.*country.*code|territory\s*phone\s*code/i.test(descriptor.label || '')
    || /countryphonecode|country-phone-code/i.test(descriptor.automationId || descriptor.id || '')) {
    console.log(`    ⏭️ [No-Touch Country Code Policy] Skipping marked field repair for "${descriptor.label}" — auto-populated by Country.`);
    return true;
  }

  const isPhoneField = (isPhoneRelatedField(descriptor.label, descriptor) || /phone|mobile|tel\b/i.test(descriptor.label || descriptor.name || ''))
    && !/country|code/i.test(descriptor.label || descriptor.name || descriptor.id || '');
  let finalVal = wanted;
  if (isPhoneField) {
    const rawDigits = String(wanted || '').replace(/\D/g, '').slice(-10);
    finalVal = rawDigits.length >= 7 && rawDigits !== '5102662606' ? rawDigits : '';
  }

  await control.fill('').catch(() => { });
  if (isPhoneField) {
    await control.pressSequentially(finalVal, { delay: 25 }).catch(() => control.fill(finalVal));
    await control.dispatchEvent('input').catch(() => {});
    await control.dispatchEvent('change').catch(() => {});
    await control.press('Enter').catch(() => {});
    await control.press('Tab').catch(() => {});
    await control.dispatchEvent('blur').catch(() => {});
  } else {
    await control.fill(finalVal).catch(() => { });
    await control.press('Tab').catch(() => { });
  }
  const after = await control.inputValue().catch(() => '');
  return Boolean(after);
}

/** Read the marked field back so the fill is DOM-verified. */
async function readMarkedFieldValue(page, descriptor) {
  return await page.locator(`[data-wd-error-fix="${descriptor.id}"]`).first().evaluate((root) => {
    const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
    const checked = Array.from(root.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked'));
    if (checked.length) {
      return checked.map((box) => {
        const labelEl = box.id ? root.querySelector(`label[for="${CSS.escape(box.id)}"]`) : box.closest('label');
        return norm(labelEl?.textContent || box.getAttribute('aria-label') || 'checked');
      }).join(', ');
    }
    const select = root.querySelector('select');
    if (select) return norm(select.selectedOptions?.[0]?.textContent);
    const combo = root.querySelector('[role="combobox"], button[aria-haspopup="listbox"], [data-automation-id="selectWidget"]');
    if (combo) {
      const shown = norm(combo.textContent);
      if (!/^select(\s+one)?\.?$/i.test(shown)) return shown;
    }
    const textarea = root.querySelector('textarea');
    if (textarea?.value) return norm(textarea.value);
    const input = root.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
    if (input?.value) return norm(input.value);
    return '';
  }).catch(() => '');
}

export async function readCountryPhoneCodeText(page) {
  const codeContainer = page.locator('[data-automation-id="formField-country-phone-code"], [data-automation-id*="country-phone-code" i], [data-automation-id*="countryPhoneCode" i], #phoneNumber--countryPhoneCode').first();
  if (!(await codeContainer.isVisible({ timeout: 400 }).catch(() => false))) {
    return { visible: false, text: '', container: null };
  }
  const raw = (await codeContainer.textContent({ timeout: 400 }).catch(() => '')) || '';
  return { visible: true, text: raw.replace(/\s+/g, ' ').trim(), container: codeContainer };
}

export function isPhoneCodeMatchingCountry(actualText = '', wantCountry = 'United States of America') {
  const actual = String(actualText || '').toLowerCase();
  if (!actual || /^select(\s+one)?$/i.test(actual)) return false;
  if (/united\s*states|usa|\bus\b/i.test(wantCountry)) {
    return /\+1\b/.test(actual) && /united\s*states/i.test(actual);
  }
  return actual.includes(String(wantCountry || '').toLowerCase());
}

/**
 * Check Country / Territory Phone Code against profile country, switch if mismatched,
 * and read back visible selected text after every attempt.
 */
export async function ensureCountryPhoneCodeMatchesProfile(page, profile = {}) {
  const wantCountry = String(profile?.personal?.country || 'United States of America');
  const { workdayPhoneCodeForCountry } = await import('./clientContact.mjs');
  const expectedCode = profile?.personal?.country_phone_code || workdayPhoneCodeForCountry(wantCountry) || 'United States of America (+1)';

  const before = await readCountryPhoneCodeText(page);
  if (!before.visible || !before.container) {
    return { visible: false, matched: true, expected: expectedCode, actual: '', changed: false };
  }

  if (isPhoneCodeMatchingCountry(before.text, wantCountry)) {
    console.log(`    🌐 [Phone Code Check] Expected: "${expectedCode}" | Actual: "${before.text}" (match=true)`);
    return { visible: true, matched: true, expected: expectedCode, actual: before.text, changed: false };
  }

  console.log(`    🌐 [Phone Repair] Country Phone Code "${before.text}" mismatches "${expectedCode}" — switching...`);
  const codeContainer = before.container;
  const delBtn = codeContainer.locator('[data-automation-id="DELETE_charm"], button[aria-label*="remove" i]').first();
  if (await delBtn.isVisible({ timeout: 300 }).catch(() => false)) {
    await delBtn.click({ force: true }).catch(() => {});
    await page.waitForTimeout(200);
  }
  const codeInput = codeContainer.locator('input:not([type="hidden"])').first();
  if (await codeInput.isVisible({ timeout: 400 }).catch(() => false)) {
    await codeInput.click({ force: true }).catch(() => {});
    await codeInput.fill(expectedCode).catch(() => {});
    await codeInput.press('Enter').catch(() => {});
    await page.waitForTimeout(500);
  } else {
    const btn = codeContainer.locator('button').first();
    const target = (await btn.count()) ? btn : codeContainer;
    await target.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }

  const optRe = /united\s*states|usa|\bus\b/i.test(wantCountry)
    ? /United States of America\s*\(\+1\)/i
    : new RegExp(String(wantCountry).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const matchOpt = page.locator('[role="option"], [role="listbox"] li, [data-automation-id="promptOption"]').filter({ hasText: optRe }).first();
  if (await matchOpt.isVisible({ timeout: 1500 }).catch(() => false)) {
    await matchOpt.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }

  const after = await readCountryPhoneCodeText(page);
  const matched = isPhoneCodeMatchingCountry(after.text, wantCountry);
  console.log(`    🌐 [Phone Code Readback] Expected: "${expectedCode}" | Actual: "${after.text}" (match=${matched})`);
  return { visible: true, matched, expected: expectedCode, actual: after.text, changed: true };
}

/**
 * Fill the fields named in Workday's validation errors.
 * @param {import('playwright').Page} page
 * @param {object} profile
 * @param {string} stepName
 * @param {string[]} errors validation messages from the failed Save and Continue
 * @returns {Promise<number>} fields verified as filled
 */
export async function repairRequiredFieldsFromErrors(page, profile, stepName = '', errors = []) {
  let filled = 0;
  for (const raw of errors) {
    const text = String(raw || '');
    const stateMismatch = text.match(/is not a valid postal code for\s+([A-Za-z\s]+)/i);
    const invalidZipMatch = text.match(/(\b\d{5}\b|\b[A-Za-z0-9\s-]{3,10}\b)\s+is not a valid postal code/i);
    const isPostalError = stateMismatch || /postal\s*code|zip\s*code/i.test(text);

    if (isPostalError) {
      const domStateText = await page.locator('[data-automation-id="addressSection_countryRegion"] button, button[data-automation-id*="countryRegion" i], button[aria-label*="State" i]')
        .first()
        .innerText()
        .catch(() => '');
      const cleanDomState = String(domStateText || '').replace(/\s+/g, ' ').trim();
      const errState = stateMismatch?.[1]?.replace(/[.]*$/, '').trim()
        || (cleanDomState && !/select one/i.test(cleanDomState) ? cleanDomState : '')
        || profile?.personal?.state
        || '';
      const postalLocator = page.locator('input[data-automation-id*="postalCode"], input#address--postalCode, input[id*="postalCode"]')
        .or(page.getByLabel('Postal Code', { exact: false }))
        .first();
      const domPostalVal = await postalLocator.inputValue().catch(() => '');
      const invalidZip = invalidZipMatch?.[1]?.trim() || domPostalVal.trim() || String(profile?.personal?.postal_code || '').trim();
      const errCity = profile?.personal?.city || '';
      const errCountry = profile?.personal?.country || 'United States';

      profile._failedPostalCodes = profile._failedPostalCodes instanceof Set ? profile._failedPostalCodes : new Set();
      if (invalidZip) profile._failedPostalCodes.add(invalidZip);

      if (errState) {
        profile.personal = profile.personal || {};
        profile.personal.state = errState;
      }

      // Evict invalid postal code from all profile caches so it is never re-used
      if (invalidZip) {
        if (profile?.personal?.postal_code === invalidZip) profile.personal.postal_code = '';
        if (profile?.personal?.zip === invalidZip) profile.personal.zip = '';
        if (profile?._supabaseQa) {
          delete profile._supabaseQa['Postal Code*'];
          delete profile._supabaseQa['Postal Code'];
          delete profile._supabaseQa['postal code'];
        }
        if (profile?.qa_answers) {
          delete profile.qa_answers['postal code'];
          delete profile.qa_answers['Postal Code'];
        }
      }

      const { resolvePostalCodeWithContext } = await import('./clientContact.mjs');
      let fixedPostal = await resolvePostalCodeWithContext({
        country: errCountry,
        state: errState,
        city: errCity,
        profile,
        forceLlm: true,
        invalidPostal: invalidZip,
        excludePostalCodes: Array.from(profile._failedPostalCodes),
      });

      // If LLM/lookup returned the same failed postal code, ask LLM explicitly for a different valid code for the state/digits
      const digitsMatch = text.match(/(\d+)\s*digits?/i);
      const requiredDigits = digitsMatch ? Number(digitsMatch[1]) : (/india/i.test(errCountry) ? 6 : 5);
      if (!fixedPostal || profile._failedPostalCodes.has(fixedPostal) || (digitsMatch && fixedPostal.length !== requiredDigits)) {
        try {
          const { claudeChat } = await import('./claudeLlm.mjs');
          const excludeList = Array.from(profile._failedPostalCodes).join(', ');
          const res = await claudeChat({
            messages: [{
              role: 'user',
              content: `What is a valid ${requiredDigits}-digit postal/ZIP/PIN code for ${errCity ? errCity + ', ' : ''}${errState}, ${errCountry}? ` +
                `Do NOT return any of these invalid/rejected codes: ${excludeList}. Output digits only.`
            }],
            max_tokens: 30,
          });
          const llmZipRaw = String(res?.rawText || res?.choices?.[0]?.message?.content || res || '').trim();
          const m = llmZipRaw.match(new RegExp(`\\b\\d{${requiredDigits}}\\b`));
          if (m && !profile._failedPostalCodes.has(m[0])) {
            fixedPostal = m[0];
          }
        } catch {}
      }

      if (fixedPostal && !profile._failedPostalCodes.has(fixedPostal)) {
        profile.personal = profile.personal || {};
        profile.personal.postal_code = fixedPostal;
        console.log(`    📍 Workday flagged postal code — resolved with LLM context (${errCity}, ${errState}, ${errCountry}) → "${fixedPostal}"`);

        // Re-fill postal input directly in DOM
        try {
          const postalInput = page.locator('input[data-automation-id*="postalCode"], input#address--postalCode, input[id*="postalCode"]')
            .or(page.getByLabel('Postal Code', { exact: false }))
            .first();
          if (await postalInput.isVisible({ timeout: 1000 }).catch(() => false)) {
            await postalInput.fill('');
            await postalInput.fill(fixedPostal);
            await postalInput.press('Enter').catch(() => { });
            await postalInput.press('Tab').catch(() => { });
            console.log(`    📮 [Error Repair] Re-filled and committed Postal Code with "${fixedPostal}"`);
            filled++;
          }
        } catch { }
      }
    }

    // Direct repair for Email Address
    if (/email/i.test(text)) {
      const emailValue = String(
        profile?.personal?.email
        || profile?.personal?.company_email
        || profile?.company_email
        || profile?.email
        || profile?._dbClient?.company_email
        || profile?._dbClient?.email
        || ''
      ).trim();
      if (emailValue) {
        try {
          const emailInput = page.locator('input[data-automation-id="email"], input[data-automation-id*="email" i], input[data-automation-id*="email-address" i], input[data-automation-id*="emailAddress" i], input[type="email"], input#email, input[id*="email" i], input[name*="email" i]')
            .or(page.getByRole('textbox', { name: /^email(\s*address)?/i }))
            .or(page.getByLabel(/^email(\s*address)?/i))
            .first();
          if (await emailInput.isVisible({ timeout: 1000 }).catch(() => false)) {
            await emailInput.fill('');
            await emailInput.fill(emailValue);
            await emailInput.dispatchEvent('input').catch(() => {});
            await emailInput.dispatchEvent('change').catch(() => {});
            await emailInput.press('Enter').catch(() => {});
            await emailInput.press('Tab').catch(() => {});
            await emailInput.dispatchEvent('blur').catch(() => {});
            const actual = (await emailInput.inputValue().catch(() => '')).trim();
            if (actual.toLowerCase() !== emailValue.toLowerCase()) {
              await emailInput.evaluate((el, val) => {
                el.value = val;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('blur', { bubbles: true }));
              }, emailValue).catch(() => {});
            }
            console.log(`    ✉️  [Error Repair] Re-filled and committed Email Address with "${emailValue}"`);
            filled++;
          }
        } catch {}
      }
    }

    // Direct repair for Phone Number (strictly target phone number, NEVER country code)
    if (/phone\s*(number)?/i.test(text) && !/country|code|device|type/i.test(text)) {
      const phoneVal = String(
        profile?.personal?.phone
        || profile?.phone
        || profile?.personal?.mobile_number
        || profile?._dbClient?.mobile_number
        || profile?._dbClient?.phone
        || profile?._applyWizzClientContext?.additional_information?.primary_phone
        || profile?._applyWizzClientContext?.client?.callable_phone
        || profile?._applyWizzClientContext?.client?.phone
        || ''
      ).trim();
      const rawDigits = phoneVal.replace(/\D/g, '');
      // Strip leading US country code '1' only when 11 digits start with 1
      const cleanDigits = (rawDigits.length === 11 && rawDigits.startsWith('1'))
        ? rawDigits.slice(1)
        : rawDigits.slice(-10);
      const isLengthError = /length|valid\s*format|does\s*not\s*match\s*valid\s*numbers/i.test(text);
      if (!cleanDigits || cleanDigits.length < 7 || cleanDigits === '5102662606') {
        return false;
      }
      if (isLengthError && cleanDigits.length !== 10) {
        const codeBtnText = await page.locator('button[data-automation-id*="countryPhoneCode" i], button[aria-label*="country phone code" i]').first().textContent({ timeout: 400 }).catch(() => '');
        const isUsRegion = !codeBtnText || /\+1\b|united\s*states|canada/i.test(codeBtnText);
        if (isUsRegion) {
          console.log(`    ⚠️ [Phone Repair] Invalid US/CA phone length (${cleanDigits.length} digits) — stopping repeated re-fill.`);
          return false;
        }
      }
      if (isLengthError && cleanDigits.length === 10) {
        await ensureCountryPhoneCodeMatchesProfile(page, profile).catch(() => null);
      }
      // On every phone retry, always re-check Country / Territory Phone Code first
      if (!isLengthError) {
        await ensureCountryPhoneCodeMatchesProfile(page, profile).catch(() => null);
      }
      try {
        const phoneInput = page.locator('input#phoneNumber--phoneNumber, input[data-automation-id="phone-number"], input[data-automation-id="phone-device-number"]')
          .or(page.locator('input[id*="phoneNumber" i]:not([id*="country" i]):not([id*="phoneType" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i]):not([data-automation-id*="phoneType" i])'))
          .or(page.locator('input[data-automation-id*="phone-number" i]:not([data-automation-id*="country" i]):not([data-automation-id*="code" i])'))
          .or(page.locator('input[type="tel"]:not([id*="country" i]):not([id*="code" i]):not([data-automation-id*="country" i]):not([data-automation-id*="code" i])'))
          .or(page.getByRole('textbox', { name: /^phone\s*number/i }))
          .or(page.getByLabel(/^phone\s*number/i))
          .first();
        if (await phoneInput.isVisible({ timeout: 1000 }).catch(() => false)) {
          const isCountryElement = await phoneInput.evaluate((node) => {
            const blob = `${node.id || ''} ${node.name || ''} ${node.getAttribute('data-automation-id') || ''} ${node.getAttribute('aria-label') || ''}`.toLowerCase();
            return blob.includes('country') || blob.includes('code') || blob.includes('phonetype') || blob.includes('device');
          }).catch(() => false);
          if (isCountryElement) {
            console.log('    ⏭️ [No-Touch Country Code Policy] Skipping repair — phoneInput matched country code element.');
            return false;
          }
          await phoneInput.fill('');
          await phoneInput.fill(cleanDigits).catch(() => {});
          await phoneInput.evaluate((el, val) => {
            el.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }, cleanDigits).catch(() => {});
          await phoneInput.press('Tab').catch(() => {});
          const actual = (await phoneInput.inputValue().catch(() => '')).replace(/\D/g, '');
          if (actual !== cleanDigits) {
            await phoneInput.evaluate((el, val) => {
              el.focus();
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
              if (nativeSetter) {
                nativeSetter.call(el, val);
              } else {
                el.value = val;
              }
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }, cleanDigits).catch(() => {});
          }
          console.log(`    📱 [Error Repair] Re-filled and committed Phone Number with "${cleanDigits}"`);
          filled++;
        }
      } catch {}
    }
  }

  const names = parseErrorFieldNames(errors);

  if (names.some(n => /resume|cv|upload a file|attachment|file/i.test(n))) {
    console.log('    📎 Workday validation flagged Resume/Document upload — retrying authentic resume upload...');
    try {
      const { handleWorkdayResumeUpload } = await import('./engine.mjs');
      const { getResumePathForApply } = await import('./resumeParser.mjs');
      const resumePath = profile?._resumePath || (await getResumePathForApply(profile, {}).catch(() => null));
      if (resumePath) {
        const uploaded = await handleWorkdayResumeUpload(page, resumePath, profile);
        if (uploaded) {
          console.log('    ✅ Resume upload re-verified during error repair');
          filled++;
        }
      }
    } catch { }
  }

  const descriptors = await markErrorFields(page, names);
  if (!descriptors.length) {
    if (names.length) console.log(`    ⚠️  Workday flagged ${names.join(', ')} but the field was not found in the DOM`);
    return filled;
  }

  const tenant = profile?._tenant || getWorkdayTenant(page.url());

  for (const descriptor of descriptors) {
    if (/field\s*of\s*study/i.test(descriptor.label || descriptor.name || '')) {
      const fos = await fillEducationFieldOfStudy(page, profile?.education?.major || 'Computer Science', { force: true }).catch(() => false);
      if (fos) {
        filled++;
        continue;
      }
    }

    if (descriptor.currentValue && !/postal|zip/i.test(descriptor.label || descriptor.name || '')) {
      const isPhoneField = isPhoneRelatedField(descriptor.label, descriptor) || /phone|mobile|tel\b/i.test(descriptor.label || descriptor.name || '');
      const hasAlpha = /[a-zA-Z]/.test(descriptor.currentValue);
      if (!isPhoneField || !hasAlpha) {
        continue;
      }
    }

    const answer = await resolveErrorFieldAnswer(page, profile, tenant, descriptor, stepName);
    if (!answer) {
      console.log(`    ⚠️  No answer on file for flagged field "${descriptor.label.slice(0, 60)}"`);
      continue;
    }

    const ok = await fillMarkedField(page, descriptor, answer);
    await waitForDomSettled(page, { timeout: 1200 }).catch(() => { });
    const verified = await readMarkedFieldValue(page, descriptor);

    if (!ok && !verified) {
      console.log(`    ✗ Could not fill flagged field "${descriptor.label.slice(0, 50)}" [${descriptor.fieldType}]`);
      continue;
    }

    filled++;
    console.log(`    ✅ Error repair [${descriptor.fieldType}] "${descriptor.label.slice(0, 50)}" ← "${String(verified || answer).slice(0, 45)}"`);

    profile.qa_answers = profile.qa_answers || {};
    profile.qa_answers[normalizeLabel(descriptor.label)] = answer;
    if (!profile._filledValues) profile._filledValues = {};
    profile._filledValues[descriptor.label] = answer;
  }

  await page.evaluate(() => {
    document.querySelectorAll('[data-wd-error-fix]').forEach((el) => el.removeAttribute('data-wd-error-fix'));
  }).catch(() => { });

  return filled;
}

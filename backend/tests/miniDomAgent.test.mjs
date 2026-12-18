/**
 * miniDomAgent.test.mjs
 * Unit tests for Mini DOM Agent (Real-Time In-Browser Remediation Engine)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  synthesizeRemediationAnswer,
  runMiniDomRemediation,
  buildCandidateEvidenceSummary,
  detectWorkdayPageErrors,
  runRecoveryLoop,
  isPlaceholderLabel,
  extractQuestionFromBannerText,
} from '../lib/miniDomAgent.mjs';
import { findAnswerFromQaBankTable, findAnswerFromLocalYaml } from '../lib/masterYamlManager.mjs';

test('Stage 1 Scan Mode: synthesizeRemediationAnswer applies scan bypass policy', async () => {
  const profile = { _isScanOnly: true };

  // Checkbox bypass
  const cbRes = await synthesizeRemediationAnswer({ controlType: 'checkbox', label: 'Random Agreement' }, profile);
  assert.equal(cbRes.answer, 'true');
  assert.equal(cbRes.source, 'scan_bypass');

  // Dropdown bypass picks valid option
  const ddRes = await synthesizeRemediationAnswer({
    controlType: 'combobox',
    label: 'Preferred shift',
    options: ['Select One', 'Shift A', 'Shift B'],
  }, profile);
  assert.equal(ddRes.answer, 'Shift A');
  assert.equal(ddRes.source, 'scan_bypass');

  // Text date bypass
  const dtRes = await synthesizeRemediationAnswer({ controlType: 'text', label: 'Available Date' }, profile);
  assert.equal(dtRes.answer, '01/01/2026');
  assert.equal(dtRes.source, 'scan_bypass');
});

test('Stage 3 Submission Mode: prioritize pre-resolved answers from Stage 2 resolved_answers', async () => {
  const profile = {
    _isScanOnly: false,
    resolved_answers: {
      'Preferred Working Hours': 'Full-time 40hrs',
      'Willing to Relocate': 'Yes',
    },
  };

  const res = await synthesizeRemediationAnswer({
    controlType: 'text',
    label: 'Preferred Working Hours',
  }, profile);

  assert.equal(res.answer, 'Full-time 40hrs');
  assert.equal(res.source, 'stage2_resolved_answers');
});

test('Stage 3 Submission Mode: deterministic policies for agreements, compliance & criminal', async () => {
  const profile = {
    _isScanOnly: false,
    personal: { full_name: 'John Doe' },
  };

  // Terms agreement checkbox
  const agreeRes = await synthesizeRemediationAnswer({
    controlType: 'checkbox',
    label: 'I certify and agree to the terms',
  }, profile);
  assert.equal(agreeRes.answer, 'true');
  assert.equal(agreeRes.source, 'deterministic_policy');

  // Legal name signature
  const sigRes = await synthesizeRemediationAnswer({
    controlType: 'text',
    label: 'Please type your full legal name to sign',
  }, profile);
  assert.equal(sigRes.answer, 'John Doe');
  assert.equal(sigRes.source, 'profile_identity');

  // Sensitive criminal question -> "No"
  const crimRes = await synthesizeRemediationAnswer({
    controlType: 'radio',
    label: 'Have you ever been convicted of a felony?',
    options: ['Yes', 'No'],
  }, profile);
  assert.equal(crimRes.answer, 'No');
  assert.equal(crimRes.source, 'safe_compliance_policy');

  // Work authorization -> "Yes"
  const authRes = await synthesizeRemediationAnswer({
    controlType: 'radio',
    label: 'Are you legally authorized to work in the United States?',
    options: ['Yes', 'No'],
  }, profile);
  assert.equal(authRes.answer, 'Yes');
  assert.equal(authRes.source, 'safe_compliance_policy');

  // EEO / Disability -> Fallback to "No, I do not have a disability" when missing from profile
  const eeoRes = await synthesizeRemediationAnswer({
    controlType: 'combobox',
    label: 'Voluntary Self-Identification of Disability',
    options: ['Yes, I have a disability', 'No, I do not have a disability', 'I do not wish to answer'],
  }, profile);
  assert.equal(eeoRes.answer, 'No, I do not have a disability');
  assert.equal(eeoRes.source, 'profile_eeo');
});

test('runMiniDomRemediation: clean exit when DOM has 0 uncommitted fields', async () => {
  // Mock Playwright page returning 0 uncommitted fields
  const mockPage = {
    evaluate: async () => [],
  };

  const result = await runMiniDomRemediation(mockPage, {}, { currentStep: 'Review' });
  assert.equal(result.success, true);
  assert.equal(result.remediatedCount, 0);
  assert.equal(result.unresolvedCount, 0);
});

test('runMiniDomRemediation: records feedback on profile when remediating a field', async () => {
  const mockInput = {
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    evaluate: async () => {},
    inputValue: async () => 'John Doe',
  };
  const mockContainer = {
    scrollIntoViewIfNeeded: async () => {},
    $: async () => mockInput,
  };
  const mockPage = {
    evaluate: async (fn, arg) => {
      if (arg) return;
      return [{
        remediationId: 'wd-rem-1',
        containerSelector: '[data-mini-dom-id="wd-rem-1"]',
        label: 'Please type your full legal name to sign',
        controlType: 'text',
        currentValue: '',
        options: [],
        isError: true,
      }];
    },
    $: async () => mockContainer,
    waitForTimeout: async () => {},
  };

  const profile = {
    _isScanOnly: false,
    personal: { full_name: 'John Doe' },
  };

  const result = await runMiniDomRemediation(mockPage, profile, { currentStep: 'Application Questions' });
  assert.equal(result.success, true);
  assert.equal(result.remediatedCount, 1);
  assert.equal(profile._filledValues['Please type your full legal name to sign'], 'John Doe');
  assert.equal(profile._domAgentFeedback.length, 1);
  assert.equal(profile._domAgentFeedback[0].step, 'Application Questions');
  assert.equal(profile._domAgentFeedback[0].answer, 'John Doe');
  assert.ok(Array.isArray(result.remediationReport));
  assert.ok(result.remediationReport[0].issueFaced);
  assert.ok(result.remediationReport[0].issueFixed);
});

test('buildCandidateEvidenceSummary assembles identity, work auth, skills, and committed answers', () => {
  const summary = buildCandidateEvidenceSummary({
    personal: { first_name: 'Jane', last_name: 'Doe', city: 'Austin', state: 'TX', email: 'jane@example.com' },
    work_auth: { authorized_us: true, requires_sponsorship: false },
    skills: ['Python', 'Playwright', 'TypeScript'],
    _filledValues: { 'Are you legally authorized?': 'Yes' },
  });
  assert.match(summary, /Jane Doe/);
  assert.match(summary, /Authorized_US=true/);
  assert.match(summary, /Python, Playwright, TypeScript/);
  assert.match(summary, /Already-Committed Answers/);
});

test('Fail-closed: Residence Status (UK&I) missing from profile does not guess first option', async () => {
  const res = await synthesizeRemediationAnswer(
    {
      label: 'Residence Status (UK&I)',
      controlType: 'combobox',
      options: ['United Kingdom', 'Ireland'],
    },
    { _isScanOnly: false, personal: { first_name: 'Jane', last_name: 'Doe' } }
  );
  assert.equal(res.answer, null);
  assert.equal(res.source, 'unresolved');
});

test('Postal Code Error Recovery: evicts failed code, queries state-based N-digit code, and never repeats rejected code', async () => {
  const profile = {
    _isScanOnly: false,
    personal: { postal_code: '12345', state: 'Telangana', country: 'India' },
    _supabaseQa: { 'Postal Code*': '12345' },
  };
  const res = await synthesizeRemediationAnswer(
    {
      label: 'Postal Code*',
      controlType: 'text',
      currentValue: '12345',
      isError: true,
      errorText: 'Enter a postal code in the valid format: Postal code must be 6 digits',
      domState: 'Telangana',
      domCountry: 'India',
    },
    profile,
    {
      postalResolver: async ({ state, requiredDigits, exclude }) => {
        assert.equal(state, 'Telangana');
        assert.equal(requiredDigits, 6);
        assert.ok(exclude.includes('12345'));
        return '500001';
      },
    }
  );
  assert.equal(res.answer, '500001');
  assert.equal(res.source, 'mini_dom_postal_state_lookup');
  assert.ok(profile._failedPostalCodes.has('12345'));
  assert.equal(profile._supabaseQa['Postal Code*'], undefined);
  assert.equal(profile.personal.postal_code, '500001');
});

test('Skills Isolation: never enters Degree/Education into Type to Add Skills', async () => {
  const res = await synthesizeRemediationAnswer(
    {
      label: 'Type to Add Skills*',
      controlType: 'combobox',
      automationId: 'formField-skills',
    },
    {
      _isScanOnly: false,
      skills: ["Master's Degree", 'Bachelor of Science', 'SQL', 'Python'],
    }
  );
  assert.equal(res.answer, 'SQL');
  assert.equal(res.source, 'mini_dom_skills_isolated');
});

test('Work Experience Instant Lookup: resolves Company and Location directly from candidate QA cache without LLM delay', async () => {
  const profile = {
    _isScanOnly: false,
    _supabaseQa: {
      work_experience_company: 'Acme Analytics Corp',
      work_experience_location: 'Austin, TX',
    },
  };
  const compRes = await synthesizeRemediationAnswer({ label: 'Company*', controlType: 'text' }, profile);
  const locRes = await synthesizeRemediationAnswer({ label: 'Location*', controlType: 'text' }, profile);
  assert.equal(compRes.answer, 'Acme Analytics Corp');
  assert.equal(compRes.source, 'qa_bank_or_profile_experience');
  assert.equal(locRes.answer, 'Austin, TX');
  assert.equal(locRes.source, 'qa_bank_or_profile_experience');
});

test('Phase 1 detectWorkdayPageErrors: returns structured error list with fresh DOM scan', async () => {
  let evalCount = 0;
  const mockPage = {
    isClosed: () => false,
    evaluate: async () => {
      evalCount++;
      // Call 1: inspectUncommittedOrErrorFields; Call 2: bannerErrors
      if (evalCount % 2 === 1) {
        return [{
          remediationId: 'wd-rem-1',
          containerSelector: '[data-mini-dom-id="wd-rem-1"]',
          label: 'Postal Code',
          automationId: 'formField-postalCode',
          controlType: 'text',
          currentValue: '',
          options: [],
          isError: true,
          errorText: 'The field Postal Code is required',
        }];
      }
      return [{ text: 'The field Postal Code is required', hasFieldContainer: true }];
    },
  };

  const errors = await detectWorkdayPageErrors(mockPage, 'My Information');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'formField-postalCode');
  assert.equal(errors[0].label, 'Postal Code');
  assert.equal(errors[0].type, 'text');
  assert.equal(errors[0].errorText, 'The field Postal Code is required');
  assert.equal(errors[0].selector, '[data-mini-dom-id="wd-rem-1"]');
  assert.equal(errors[0].step, 'My Information');
});

test('Phase 2 runRecoveryLoop: Stage 3 stops and asks user when no stored answer exists (never guesses)', async () => {
  const mockPage = {
    isClosed: () => false,
    url: () => 'https://example.wd5.myworkdayjobs.com/job/apply',
    evaluate: async (_fn) => {
      const src = _fn.toString();
      if (src.includes('invalid user name or password')) return null;
      if (src.includes('captcha')) return { blocked: false };
      if (src.includes('CONTAINER_SELECTOR')) {
        return [{
          remediationId: 'wd-rem-q1',
          containerSelector: '[data-mini-dom-id="wd-rem-q1"]',
          label: 'What is your desired annual compensation?',
          automationId: 'formField-q1',
          controlType: 'text',
          currentValue: '',
          options: [],
          isError: true,
          errorText: 'Field is required',
        }];
      }
      return [];
    },
  };

  const res = await runRecoveryLoop(mockPage, { personal: { first_name: 'Jane' } }, { currentStep: 'Application Questions' });
  assert.equal(res.success, false);
  assert.equal(res.stopReason, 'ask_user_required');
  assert.equal(res.askedToUser.length, 1);
  assert.equal(res.askedToUser[0].label, 'What is your desired annual compensation?');
});

test('Phase 2 runRecoveryLoop: retries up to 3 different strategies and stops if still failing', async () => {
  const mockInput = {
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    evaluate: async () => {},
    inputValue: async () => '78701',
  };
  const mockContainer = {
    scrollIntoViewIfNeeded: async () => {},
    $: async () => mockInput,
  };
  const mockPage = {
    isClosed: () => false,
    url: () => 'https://example.wd5.myworkdayjobs.com/job/apply',
    $: async () => mockContainer,
    locator: () => ({
      first: () => ({
        isVisible: async () => false,
        scrollIntoViewIfNeeded: async () => {},
        locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      }),
    }),
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    evaluate: async (_fn) => {
      const src = _fn.toString();
      if (src.includes('invalid user name or password')) return null;
      if (src.includes('captcha')) return { blocked: false };
      if (src.includes('CONTAINER_SELECTOR')) {
        return [{
          remediationId: 'wd-rem-p1',
          containerSelector: '[data-mini-dom-id="wd-rem-p1"]',
          label: 'City',
          automationId: 'formField-city',
          controlType: 'text',
          currentValue: '',
          options: [],
          isError: true,
          errorText: 'City is invalid',
        }];
      }
      return [];
    },
  };

  const res = await runRecoveryLoop(mockPage, { personal: { city: 'Austin' } }, { currentStep: 'My Information' });
  assert.equal(res.success, false);
  assert.equal(res.stopReason, 'unresolved_after_3_strategies');
  assert.equal(res.stillFailing.length, 1);
  assert.deepEqual(res.stillFailing[0].strategiesTried, [
    'existing_helper',
    'expand_scroll_and_slow_interact',
    'alternative_commit_and_dispatch',
  ]);
});

test('Placeholder label rejection: rejects Select One / Choose One / empty and keeps real labels', () => {
  assert.equal(isPlaceholderLabel('Select One'), true);
  assert.equal(isPlaceholderLabel('select one'), true);
  assert.equal(isPlaceholderLabel('Choose One'), true);
  assert.equal(isPlaceholderLabel('Please select'), true);
  assert.equal(isPlaceholderLabel(''), true);
  assert.equal(isPlaceholderLabel('Do you now or in the future require visa sponsorship?'), false);
});

test('Banner question extraction: extracts question from "The field <QUESTION> is required and must have a value"', () => {
  const banner = 'The field Do you now or in the future require any immigration filing or visa sponsorship is required and must have a value.';
  const extracted = extractQuestionFromBannerText(banner);
  assert.equal(extracted, 'Do you now or in the future require any immigration filing or visa sponsorship');
});

test('Ask-user gate runs ONLY after tier resolution: resolves from client tier before asking user', async () => {
  let evalCount = 0;
  const mockPage = {
    isClosed: () => false,
    url: () => 'https://workday.wd5.myworkdayjobs.com/en-US/Workday/job/apply',
    $: async () => ({
      scrollIntoViewIfNeeded: async () => {},
      $: async () => null,
    }),
    locator: () => ({
      first: () => ({
        isVisible: async () => false,
        scrollIntoViewIfNeeded: async () => {},
        locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      }),
    }),
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    evaluate: async (_fn) => {
      const src = _fn.toString();
      if (src.includes('invalid user name or password')) return null;
      if (src.includes('captcha')) return { blocked: false };
      if (src.includes('CONTAINER_SELECTOR')) {
        evalCount++;
        // First scan finds the error; second scan (after fill) is clean
        if (evalCount === 1) {
          return [{
            remediationId: 'wd-rem-visa',
            containerSelector: '[data-mini-dom-id="wd-rem-visa"]',
            label: 'Do you now or in the future require visa sponsorship?',
            automationId: 'formField-visa',
            controlType: 'text',
            currentValue: '',
            options: [],
            isError: true,
            errorText: 'The field Do you now or in the future require visa sponsorship? is required and must have a value.',
          }];
        }
        return [];
      }
      return [];
    },
  };

  // Client profile HAS an answer in _supabaseQa (Tier 1) -> resolves without ask_user_required
  const profileWithAnswer = {
    _supabaseQa: { 'do you now or in the future require visa sponsorship': 'No' },
  };
  const resolvedRes = await runRecoveryLoop(mockPage, profileWithAnswer, { currentStep: 'Application Questions' });
  assert.equal(resolvedRes.success, true);
  assert.equal(resolvedRes.askedToUser.length, 0);
  assert.equal(resolvedRes.resolved.length, 1);
  assert.equal(resolvedRes.resolved[0].answerSource, 'supabase_client_questions');
});

test('Stage 2/3 Client Isolation: local YAML and cross-client qa_bank are blocked in submission mode', async () => {
  // Local YAML strictly blocked in Stage 2/3 (isSubmission: true)
  const yamlSub = findAnswerFromLocalYaml({
    questionLabel: 'Are you legally authorized to work in the United States?',
    options: ['Yes', 'No'],
    isSubmission: true,
    isScanOnly: false,
  });
  assert.equal(yamlSub, null);

  // qa_bank table strictly blocked in Stage 2/3 when no client applywizzId is supplied
  const qaNoClient = await findAnswerFromQaBankTable({
    questionLabel: 'Did you have any contracting responsibilities while employed with the government?',
    options: ['Yes', 'No'],
    isSubmission: true,
    blockUniversalYaml: true,
    applywizzId: '',
  });
  assert.equal(qaNoClient, null);
});

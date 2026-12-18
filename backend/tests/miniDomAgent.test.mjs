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
} from '../lib/miniDomAgent.mjs';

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

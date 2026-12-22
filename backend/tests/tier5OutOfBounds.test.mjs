import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveClientAnswer } from '../lib/clientAnswer.mjs';

const minimalProfile = {
  _applyWizzId: 'AWL-TEST-NA',
  personal: { first_name: 'Asha', last_name: 'Rao', email: 'asha@example.com' },
  resolved_answers: {},
  qa_answers: {},
};

test('Out-of-bounds license textarea resolves to NA in submission mode', async () => {
  const res = await resolveClientAnswer(
    'Please provide your license number and the state in which you are licensed:*',
    minimalProfile,
    { fieldType: 'textarea', required: true, isSubmission: true, skipLlm: true }
  );
  assert.equal(res?.answer, 'NA');
});

test('Out-of-bounds unemployment textarea resolves to NA in submission and scan modes', async () => {
  const subRes = await resolveClientAnswer(
    'Please account for all periods of unemployment longer than 3 months:',
    minimalProfile,
    { fieldType: 'textarea', required: true, isSubmission: true, skipLlm: true }
  );
  assert.equal(subRes?.answer, 'NA');

  const scanRes = await resolveClientAnswer(
    'Please account for all periods of unemployment longer than 3 months:',
    minimalProfile,
    { fieldType: 'textarea', isScanOnly: true, skipLlm: true }
  );
  assert.equal(scanRes?.answer, 'NA');
});

test('Family member prompt instructing type "none" resolves to None', async () => {
  const res = await resolveClientAnswer(
    'Do you have a family member that works for PacificSource? If no, type "none". If yes, provide the employee(s) name(s) you are related to.*',
    minimalProfile,
    { fieldType: 'textarea', required: true, isSubmission: true, skipLlm: true }
  );
  assert.equal(res?.answer, 'None');
});

test('Core protected identity fields (SSN) still return null instead of NA when missing', async () => {
  const res = await resolveClientAnswer(
    'Please enter your SSN*',
    minimalProfile,
    { fieldType: 'text', required: true, isSubmission: true, skipLlm: true }
  );
  assert.equal(res, null);
});

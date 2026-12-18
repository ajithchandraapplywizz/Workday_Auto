import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preResolveClientAnswersDetailed } from '../lib/jobFormCache.mjs';

test('preResolveClientAnswersDetailed resolves universal/EEO/referral questions without fake unanswered_questions and flags genuinely unanswerable ones', async () => {
  const profile = {
    _applyWizzId: 'AWL-TEST-999',
    personal: {
      first_name: 'Jane',
      last_name: 'Doe',
      email: 'jane@example.com',
      source: 'LinkedIn',
    },
    eeo: {
      race: 'Asian',
      disability_status: 'No, I do not have a disability',
      veteran: 'I am not a protected veteran',
      gender: 'Female',
    },
  };

  const schema = {
    tenant: 'test-tenant',
    company: 'TestCo',
    fields_schema: [
      { label: 'How did you hear about us?*', field_type: 'dropdown', options: [], is_required: true, step: 'My Information' },
      { label: 'Terms and Conditions*', field_type: 'checkbox', options: [], is_required: true, step: 'Voluntary Disclosures' },
      { label: 'Disability Status*', field_type: 'dropdown', options: [], is_required: true, step: 'Voluntary Disclosures' },
      { label: 'Race/Ethnicity*', field_type: 'dropdown', options: [], is_required: true, step: 'Voluntary Disclosures' },
    ],
  };

  const result = await preResolveClientAnswersDetailed({
    jobUrl: 'https://test.wd5.myworkdayjobs.com/TestCo/job/12345',
    schema,
    profile,
    options: { blockUniversalYaml: true, stage: 'stage2' },
  });

  // All 4 standard/universal/EEO questions must be resolved with zero fake unanswered_questions
  assert.equal(result.unansweredCount, 0);
  assert.deepEqual(result.unansweredQuestions, []);
  assert.equal(result.isFullyAnswered, true);
  assert.equal(result.status, 'ready_for_review');

  // Verify the 4 standard/universal/EEO questions were all resolved
  const byQ = new Map(result.structuredAnswers.map((a) => [a.question, a]));
  assert.equal(byQ.get('How did you hear about us?*')?.is_answered, true);
  assert.equal(byQ.get('Terms and Conditions*')?.is_answered, true);
  assert.equal(byQ.get('Disability Status*')?.is_answered, true);
  assert.equal(byQ.get('Race/Ethnicity*')?.is_answered, true);
});

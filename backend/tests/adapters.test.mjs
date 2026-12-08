import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptWorkdayCandidateProfile,
  isWorkdayUrl,
  WorkdayScanAdapter,
  WorkdayResolveAdapter,
  WorkdaySubmitPrecheckAdapter,
  escapeSelectorId,
  normalizeFieldStrategyType,
  enforceAsianOnlyRacePolicy,
  createWorkdayFieldFillerRegistry,
  classifyWorkdayError,
  planWorkdayRemediation,
  runIsolatedWorkdayPipeline,
} from '../lib/adapters/index.mjs';
import {
  normalizeWorkdayUrl,
  parseSinceWindow,
  summarizeDistributions,
  summarizeFailedJobs,
} from '../../.agents/skills/fada/scripts/fada-engine.mjs';

test('adaptWorkdayCandidateProfile normalizes nested fields without inventing compliance values', () => {
  const adapted = adaptWorkdayCandidateProfile({
    applywizz_id: 'AWL-31424',
    first_name: 'Asha',
    last_name: 'Rao',
    email: 'asha@example.com',
    client_additional_information: {
      desired_salary: '140000',
      willing_to_relocate: 'Yes',
    },
  });

  assert.equal(adapted.applywizz_id, 'AWL-31424');
  assert.equal(adapted.personal.first_name, 'Asha');
  assert.equal(adapted.compensation.desired_salary, '140000');
  assert.equal(adapted.preferences.willing_to_relocate, 'Yes');
  assert.equal(adapted.eeoc.veteran_status, null);
  assert.equal(adapted.work_authorization.requires_sponsorship, null);
});

test('WorkdayScanAdapter enforces *.myworkdayjobs.com only', () => {
  assert.equal(isWorkdayUrl('https://unum.wd1.myworkdayjobs.com/en-US/External/job/123'), true);
  assert.equal(isWorkdayUrl('https://boards.greenhouse.io/acme/jobs/123'), false);

  const valid = WorkdayScanAdapter.validateTarget('https://unum.wd1.myworkdayjobs.com/en-US/External/job/123/?utm_source=x');
  assert.equal(valid.valid, true);
  assert.equal(valid.normalizedUrl, 'https://unum.wd1.myworkdayjobs.com/en-US/External/job/123');

  const invalid = WorkdayScanAdapter.validateTarget('https://jobs.lever.co/acme/123');
  assert.equal(invalid.valid, false);
  assert.equal(invalid.reason, 'non_workday_url');
});

test('WorkdayResolveAdapter.runShadowResolution compares baseline and candidate without side effects', () => {
  const questions = [
    { label: 'Are you legally authorized to work?' },
    { label: 'How did you hear about us?' },
  ];
  const baseline = {
    'Are you legally authorized to work?': 'Yes',
    'How did you hear about us?': 'LinkedIn',
  };

  const result = WorkdayResolveAdapter.runShadowResolution(questions, baseline, (q) =>
    q.label.includes('authorized') ? 'Yes' : 'Job Board'
  );

  assert.equal(result.total, 2);
  assert.equal(result.matchedCount, 1);
  assert.equal(result.diffCount, 1);
  assert.equal(result.diffs[0].question, 'How did you hear about us?');
});

test('WorkdaySubmitPrecheckAdapter protects immutable submitted rows and proof screenshots', () => {
  const blockedByStatus = WorkdaySubmitPrecheckAdapter.canTransitionDistributionStatus(
    { status: 'submitted', application_submitted_screenshot_url: null },
    'ready_for_review'
  );
  assert.equal(blockedByStatus.allowed, false);

  const blockedByProof = WorkdaySubmitPrecheckAdapter.canTransitionDistributionStatus(
    { status: 'applying', application_submitted_screenshot_url: 'https://storage/proof.png' },
    'failed'
  );
  assert.equal(blockedByProof.allowed, false);

  const allowed = WorkdaySubmitPrecheckAdapter.validateSubmissionEnvelope({
    jobUrl: 'https://zillow.wd5.myworkdayjobs.com/Zillow_Group_External/job/1',
    applywizzId: 'AWL-32523',
    existingRow: { status: 'ready_for_review', application_submitted_screenshot_url: null },
  });
  assert.equal(allowed.ok, true);
});

test('FADA pure helpers normalize URLs, parse IST windows, and summarize distributions/failures', () => {
  assert.equal(
    normalizeWorkdayUrl('https://zillow.wd5.myworkdayjobs.com/Jobs/123/?utm_source=linkedin'),
    'https://zillow.wd5.myworkdayjobs.com/jobs/123'
  );

  const win = parseSinceWindow('2026-12-07', new Date('2026-12-08T10:00:00.000Z'));
  assert.equal(win.sinceInput, '2026-12-07');
  assert.ok(win.startIso < win.endIso);

  const distSummary = summarizeDistributions([
    { status: 'submitted', company: 'Unum' },
    { status: 'ready_for_review', company: 'Unum' },
  ]);
  assert.equal(distSummary.total, 2);
  assert.equal(distSummary.byStatus.submitted, 1);
  assert.equal(distSummary.byCompany.Unum.ready_for_review, 1);

  const failSummary = summarizeFailedJobs([
    { applywizz_id: 'AWL-1', company: 'Zillow', failed_at_step: 'Voluntary Disclosures', failure_reason: 'Missing field', screenshot_path: 'failed-applications/1.png' },
  ]);
  assert.equal(failSummary.total, 1);
  assert.equal(failSummary.cloudProofsCount, 1);
});

test('fieldFillerAdapter enforces Asian-only race policy and maps Workday strategies', () => {
  assert.equal(escapeSelectorId('input-1[0].name'), 'input-1\\[0\\]\\.name');
  assert.equal(normalizeFieldStrategyType('combobox'), 'dropdown');
  assert.equal(normalizeFieldStrategyType('spinbutton'), 'date');

  const race = enforceAsianOnlyRacePolicy(['White', 'Asian', 'Black or African American', 'Two or more races']);
  assert.deepEqual(race.selected, ['Asian']);
  assert.equal(race.unselected.length, 3);

  const registry = createWorkdayFieldFillerRegistry();
  const ddPlan = registry.planFill({ label: 'Veteran Status', type: 'dropdown', value: 'I am not a protected veteran' });
  assert.equal(ddPlan.strategy, 'dropdown');
  assert.equal(ddPlan.action, 'open_and_select_option');
  assert.equal(ddPlan.verify, 'buttonText');
});

test('remediationAdapter classifies Workday validation errors and respects missing resume_url', () => {
  assert.equal(classifyWorkdayError('The field Date is required and must have a value').code, 'date_spinbutton_uncommitted');
  assert.equal(classifyWorkdayError('Please select one value').code, 'dropdown_unselected');

  const plan = planWorkdayRemediation(
    [
      { label: 'Date', errorText: 'The field Date is required' },
      { label: 'Resume', errorText: 'Resume is required' },
      { label: 'Custom', errorText: 'Unexpected portal timeout' },
    ],
    { experience: { resume_url: null } }
  );

  assert.equal(plan.totalErrors, 3);
  assert.equal(plan.actionableCount, 1);
  assert.equal(plan.unresolvedCount, 2);
});

test('runIsolatedWorkdayPipeline chains Stage 1, 2, 3 safely and blocks non-Workday or submitted rows', () => {
  const nonWorkday = runIsolatedWorkdayPipeline({
    jobUrl: 'https://boards.greenhouse.io/acme/jobs/1',
    candidate: { applywizz_id: 'AWL-1' },
  });
  assert.equal(nonWorkday.ok, false);
  assert.equal(nonWorkday.haltedAtStage, 1);

  const immutable = runIsolatedWorkdayPipeline({
    jobUrl: 'https://unum.wd1.myworkdayjobs.com/en-US/External/job/123',
    candidate: { applywizz_id: 'AWL-44161' },
    existingDistributionRow: { status: 'submitted', application_submitted_screenshot_url: 'https://storage/proof.png' },
  });
  assert.equal(immutable.ok, false);
  assert.equal(immutable.haltedAtStage, 3);

  const okRun = runIsolatedWorkdayPipeline({
    jobUrl: 'https://unum.wd1.myworkdayjobs.com/en-US/External/job/123',
    candidate: { applywizz_id: 'AWL-44161', first_name: 'Asha', experience: { resume_url: 'https://storage/resume.pdf' } },
    rawFields: [
      { label: 'First Name', type: 'text', required: true },
      { label: 'Race/Ethnicity', type: 'checkbox', options: ['White', 'Asian'] },
    ],
    baselineAnswers: { 'First Name': 'Asha' },
    candidateResolverFn: (f) => (f.label === 'First Name' ? 'Asha' : ''),
    existingDistributionRow: { status: 'ready_for_review' },
    domErrors: [{ label: 'Date', errorText: 'The field Date is required' }],
  });

  assert.equal(okRun.ok, true);
  assert.equal(okRun.haltedAtStage, null);
  assert.equal(okRun.stage2.shadowReport.matchedCount, 1);
  assert.equal(okRun.stage3.fillPlans[1].action, 'enforce_race_checkbox');
  assert.equal(okRun.stage3.remediationPlan.actionableCount, 1);
});

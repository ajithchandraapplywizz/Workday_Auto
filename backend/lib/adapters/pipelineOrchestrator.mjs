/**
 * Isolated 3-Stage Workday Pipeline Orchestrator (Additive Module)
 * Chains Stage 1 (Scan/Profile), Stage 2 (Shadow Resolve), and Stage 3 (Precheck/Fill/Remediation)
 * strictly in-memory with zero mutations to live DB or production workers.
 */

import { adaptWorkdayCandidateProfile } from './profileAdapter.mjs';
import {
  WorkdayScanAdapter,
  WorkdayResolveAdapter,
  WorkdaySubmitPrecheckAdapter,
} from './stageAdapters.mjs';
import { createWorkdayFieldFillerRegistry } from './fieldFillerAdapter.mjs';
import { planWorkdayRemediation } from './remediationAdapter.mjs';

/**
 * Runs an isolated, side-effect-free 3-stage Workday pipeline simulation/shadow pass.
 *
 * @param {{
 *   jobUrl: string,
 *   candidate: Record<string, any>,
 *   rawFields?: Array<Record<string, any>>,
 *   baselineAnswers?: Record<string, any>,
 *   candidateResolverFn?: (field: Record<string, any>) => any,
 *   existingDistributionRow?: Record<string, any>,
 *   domErrors?: Array<{ label?: string, errorText?: string }>
 * }} input
 */
export function runIsolatedWorkdayPipeline(input = {}) {
  const {
    jobUrl = '',
    candidate = {},
    rawFields = [],
    baselineAnswers = {},
    candidateResolverFn = null,
    existingDistributionRow = {},
    domErrors = [],
  } = input;

  // Stage 1: Workday URL validation, field blueprint normalization, and profile adaptation
  const target = WorkdayScanAdapter.validateTarget(jobUrl);
  if (!target.valid) {
    return {
      ok: false,
      haltedAtStage: 1,
      reason: target.reason,
      stage1: { target, normalizedFields: [], adaptedProfile: null },
      stage2: null,
      stage3: null,
    };
  }

  const normalizedFields = WorkdayScanAdapter.normalizeScannedFields(rawFields);
  const adaptedProfile = adaptWorkdayCandidateProfile(candidate);

  // Stage 2: Shadow answer resolution comparison (zero DB writes)
  const shadowReport = WorkdayResolveAdapter.runShadowResolution(
    normalizedFields,
    baselineAnswers,
    candidateResolverFn
  );

  // Stage 3: Precheck immutability guard, field fill planning, and error remediation planning
  const precheck = WorkdaySubmitPrecheckAdapter.validateSubmissionEnvelope({
    jobUrl: target.normalizedUrl,
    applywizzId: adaptedProfile.applywizz_id,
    existingRow: existingDistributionRow,
  });

  const fillerRegistry = createWorkdayFieldFillerRegistry();
  const fillPlans = normalizedFields.map((field) =>
    fillerRegistry.planFill({
      ...field,
      value: baselineAnswers[field.label] ?? '',
    })
  );

  const remediationPlan = planWorkdayRemediation(domErrors, adaptedProfile);

  return {
    ok: precheck.ok,
    haltedAtStage: precheck.ok ? null : 3,
    reason: precheck.reason,
    stage1: { target, normalizedFields, adaptedProfile },
    stage2: { shadowReport },
    stage3: { precheck, fillPlans, remediationPlan },
  };
}

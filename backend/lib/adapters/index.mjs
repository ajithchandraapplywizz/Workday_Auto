/**
 * Barrel export for isolated Workday Auto adapters.
 */
export { adaptWorkdayCandidateProfile } from './profileAdapter.mjs';
export {
  isWorkdayUrl,
  WorkdayScanAdapter,
  WorkdayResolveAdapter,
  WorkdaySubmitPrecheckAdapter,
} from './stageAdapters.mjs';
export {
  escapeSelectorId,
  normalizeFieldStrategyType,
  enforceAsianOnlyRacePolicy,
  createWorkdayFieldFillerRegistry,
} from './fieldFillerAdapter.mjs';
export {
  classifyWorkdayError,
  planWorkdayRemediation,
} from './remediationAdapter.mjs';
export { runIsolatedWorkdayPipeline } from './pipelineOrchestrator.mjs';

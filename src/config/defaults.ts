/**
 * Product-confirmed default timing and safety constants for QoqerRizz.
 * Owners can override burstWindowSec, maxWaitSec, and autoPauseOnOwnerReplyMin
 * in their persisted settings.
 */
export const DEFAULT_TIMING = {
  burstWindowSec: 6,
  maxWaitSec: 45,
  urgentDelaySec: 3,
  autoPauseOnOwnerReplyMin: 30,
  deliveryUnknownReconcileGraceSec: 60,
  outboxMaxAttempts: 10,
  burstMaxAttempts: 5,
  inferenceCommitSafetyMarginMs: 10_000,
  minInferenceStageBudgetMs: 3_000,
  aiPerCallTimeoutMs: 12_000
} as const;

export const DEFAULT_LEARNING = {
  defaultUncertaintyThreshold: 0.65,
  maxBatchSignals: 20,
  maxContextMessages: 30,
  maxJobAttempts: 3,
  debounceSec: 300,
  jobLeaseSec: 60,
  minEvidenceForAutoBoundaryProposal: 3
} as const;

export const DEFAULT_AI = {
  temperature: 0.7
} as const;

export const DEFAULT_ONBOARDING = {
  minExampleMessages: 5,
  maxExampleMessages: 10,
  currentConsentVersion: "v1-synthetic-dev"
} as const;

/**
 * Product-confirmed default timing and safety constants for QoqerRizz.
 * Owners can override burstWindowSec, maxWaitSec, and autoPauseOnOwnerReplyMin
 * in their persisted settings.
 */
export const DEFAULT_TIMING = {
  burstWindowSec: 12,
  maxWaitSec: 45,
  urgentDelaySec: 3,
  autoPauseOnOwnerReplyMin: 30,
  deliveryUnknownReconcileGraceSec: 60,
  outboxMaxAttempts: 10
} as const;

export const DEFAULT_ONBOARDING = {
  minExampleMessages: 5,
  maxExampleMessages: 10,
  currentConsentVersion: "v1-synthetic-dev"
} as const;

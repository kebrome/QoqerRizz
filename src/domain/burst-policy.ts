import { DEFAULT_TIMING } from "../config/defaults.js";

export interface BurstTimingConfig {
  burstWindowSec: number;
  maxWaitSec: number;
  urgentDelaySec: number;
}

export interface BurstScheduleInput {
  nowMs: number;
  existingBurstStartedAtMs: number | null;
  existingScheduledReplyAtMs?: number | null;
  existingBurstIsUrgent?: boolean;
  isUrgent: boolean;
  config?: Partial<BurstTimingConfig>;
}

export interface BurstScheduleResult {
  burstStartedAtMs: number;
  scheduledReplyAtMs: number;
  maxWaitAtMs: number;
  effectiveIsUrgent: boolean;
  cappedByMaxWait: boolean;
}

/**
 * Pure burst scheduling math used by both Durable Object adapters and unit tests.
 * - Normal follow-ups extend the wait window up to `burstStartedAt + maxWaitSec`.
 * - An urgent follow-up shortens an existing non-urgent deadline.
 * - A non-urgent follow-up never extends an already-established urgent deadline.
 * - Expired or already-due urgent deadlines stay due immediately (<= nowMs).
 */
export function computeBurstSchedule(input: BurstScheduleInput): BurstScheduleResult {
  const burstWindowMs =
    (input.config?.burstWindowSec ?? DEFAULT_TIMING.burstWindowSec) * 1000;
  const maxWaitMs =
    (input.config?.maxWaitSec ?? DEFAULT_TIMING.maxWaitSec) * 1000;
  const urgentDelayMs =
    (input.config?.urgentDelaySec ?? DEFAULT_TIMING.urgentDelaySec) * 1000;

  const burstStartedAtMs = input.existingBurstStartedAtMs ?? input.nowMs;
  const maxWaitAtMs = burstStartedAtMs + maxWaitMs;

  const effectiveIsUrgent = Boolean(input.existingBurstIsUrgent) || input.isUrgent;
  const delayMs = input.isUrgent
    ? Math.min(urgentDelayMs, burstWindowMs)
    : burstWindowMs;
  const candidateReplyAtMs = input.nowMs + delayMs;

  let desiredReplyAtMs = candidateReplyAtMs;
  if (input.existingScheduledReplyAtMs != null) {
    if (input.existingBurstIsUrgent && !input.isUrgent) {
      // Never extend an already-established urgent deadline on a non-urgent follow-up
      desiredReplyAtMs = Math.min(input.existingScheduledReplyAtMs, candidateReplyAtMs);
    } else if (input.isUrgent) {
      // Urgent follow-up can shorten an existing non-urgent (or later) deadline
      desiredReplyAtMs = Math.min(input.existingScheduledReplyAtMs, candidateReplyAtMs);
    }
  }

  const scheduledReplyAtMs = Math.min(desiredReplyAtMs, maxWaitAtMs);

  return {
    burstStartedAtMs,
    scheduledReplyAtMs,
    maxWaitAtMs,
    effectiveIsUrgent,
    cappedByMaxWait: desiredReplyAtMs > maxWaitAtMs
  };
}

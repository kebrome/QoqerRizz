import { describe, expect, it } from "vitest";
import { computeBurstSchedule } from "../../src/domain/burst-policy.js";

describe("computeBurstSchedule", () => {
  it("uses 12s burst window and 45s max wait by default", () => {
    const t0 = 1_000_000;
    const res = computeBurstSchedule({
      nowMs: t0,
      existingBurstStartedAtMs: null,
      isUrgent: false
    });

    expect(res.burstStartedAtMs).toBe(t0);
    expect(res.scheduledReplyAtMs).toBe(t0 + 12_000);
    expect(res.maxWaitAtMs).toBe(t0 + 45_000);
    expect(res.effectiveIsUrgent).toBe(false);
    expect(res.cappedByMaxWait).toBe(false);
  });

  it("preserves urgent deadline when followed by a non-urgent message", () => {
    const t0 = 1_000_000;
    const first = computeBurstSchedule({
      nowMs: t0,
      existingBurstStartedAtMs: null,
      isUrgent: true
    });
    expect(first.scheduledReplyAtMs).toBe(t0 + 3_000);

    const followUp = computeBurstSchedule({
      nowMs: t0 + 1_000,
      existingBurstStartedAtMs: first.burstStartedAtMs,
      existingScheduledReplyAtMs: first.scheduledReplyAtMs,
      existingBurstIsUrgent: first.effectiveIsUrgent,
      isUrgent: false
    });

    expect(followUp.burstStartedAtMs).toBe(t0);
    expect(followUp.scheduledReplyAtMs).toBe(t0 + 3_000);
    expect(followUp.effectiveIsUrgent).toBe(true);
  });

  it("shortens an existing non-urgent deadline when an urgent follow-up arrives", () => {
    const t0 = 1_000_000;
    const first = computeBurstSchedule({
      nowMs: t0,
      existingBurstStartedAtMs: null,
      isUrgent: false
    });
    expect(first.scheduledReplyAtMs).toBe(t0 + 12_000);

    const urgentFollowUp = computeBurstSchedule({
      nowMs: t0 + 2_000,
      existingBurstStartedAtMs: first.burstStartedAtMs,
      existingScheduledReplyAtMs: first.scheduledReplyAtMs,
      existingBurstIsUrgent: first.effectiveIsUrgent,
      isUrgent: true
    });

    expect(urgentFollowUp.burstStartedAtMs).toBe(t0);
    expect(urgentFollowUp.scheduledReplyAtMs).toBe(t0 + 5_000);
    expect(urgentFollowUp.effectiveIsUrgent).toBe(true);
  });

  it("handles multiple messages arriving concurrently (same timestamp)", () => {
    const t0 = 1_000_000;
    const msg1 = computeBurstSchedule({
      nowMs: t0,
      existingBurstStartedAtMs: null,
      isUrgent: false
    });
    const msg2 = computeBurstSchedule({
      nowMs: t0,
      existingBurstStartedAtMs: msg1.burstStartedAtMs,
      existingScheduledReplyAtMs: msg1.scheduledReplyAtMs,
      existingBurstIsUrgent: msg1.effectiveIsUrgent,
      isUrgent: false
    });

    expect(msg2.burstStartedAtMs).toBe(t0);
    expect(msg2.scheduledReplyAtMs).toBe(t0 + 12_000);
    expect(msg2.maxWaitAtMs).toBe(t0 + 45_000);
  });

  it("enforces maximum-wait boundary when follow-ups keep arriving", () => {
    const t0 = 1_000_000;
    const followUpAt = t0 + 40_000;
    const res = computeBurstSchedule({
      nowMs: followUpAt,
      existingBurstStartedAtMs: t0,
      existingScheduledReplyAtMs: t0 + 42_000,
      existingBurstIsUrgent: false,
      isUrgent: false
    });

    expect(res.scheduledReplyAtMs).toBe(t0 + 45_000);
    expect(res.cappedByMaxWait).toBe(true);
  });

  it("preserves already-due or expired urgent deadlines without pushing them forward", () => {
    const t0 = 1_000_000;
    const expiredDeadline = t0 + 3_000;
    const lateFollowUpAt = t0 + 5_000;

    const res = computeBurstSchedule({
      nowMs: lateFollowUpAt,
      existingBurstStartedAtMs: t0,
      existingScheduledReplyAtMs: expiredDeadline,
      existingBurstIsUrgent: true,
      isUrgent: false
    });

    expect(res.scheduledReplyAtMs).toBe(expiredDeadline);
    expect(res.scheduledReplyAtMs).toBeLessThanOrEqual(lateFollowUpAt);
  });
});

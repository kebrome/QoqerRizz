import { describe, expect, it } from "vitest";
import { detectUrgency } from "../../src/domain/urgency.js";

describe("detectUrgency", () => {
  it("flags emergency and time-sensitive language", () => {
    const res = detectUrgency("Hey, this is urgent! I am locked out right now.");
    expect(res.isUrgent).toBe(true);
    expect(res.reasons).toContain("emergency_keyword");
    expect(res.reasons).toContain("time_critical");
  });

  it("matches owner-configured keywords case-insensitively", () => {
    const res = detectUrgency("Can we reschedule the VIP shoot?", ["vip shoot", "refund"]);
    expect(res.isUrgent).toBe(true);
    expect(res.matchedKeywords).toEqual(["vip shoot"]);
  });

  it("returns non-urgent for normal casual conversation", () => {
    const res = detectUrgency("Hey! How was your weekend? Let me know when you're free.");
    expect(res.isUrgent).toBe(false);
    expect(res.reasons).toEqual([]);
  });

  it("handles empty or null text safely", () => {
    expect(detectUrgency(null).isUrgent).toBe(false);
    expect(detectUrgency("   ").isUrgent).toBe(false);
  });
});

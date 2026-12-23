import { describe, expect, it } from "vitest";
import {
  canTransitionDeliveryState,
  isAutomaticRetryPermitted,
  transitionDeliveryState
} from "../../src/domain/delivery-state.js";

describe("Outbound delivery state machine", () => {
  it("transitions cleanly through automatic delivery happy path", () => {
    let status = transitionDeliveryState("DRAFT_CREATED", { type: "MARK_READY_AUTO" });
    expect(status).toBe("READY_TO_SEND");

    status = transitionDeliveryState(status, { type: "START_SEND" });
    expect(status).toBe("SENDING");

    status = transitionDeliveryState(status, { type: "SEND_CONFIRMED" });
    expect(status).toBe("SENT");
  });

  it("prohibits automatic retry when outcome is DELIVERY_UNKNOWN", () => {
    const unknown = transitionDeliveryState("SENDING", { type: "SEND_OUTCOME_UNKNOWN" });
    expect(unknown).toBe("DELIVERY_UNKNOWN");
    expect(isAutomaticRetryPermitted(unknown)).toBe(false);

    expect(() =>
      transitionDeliveryState(unknown, { type: "START_SEND" })
    ).toThrow(/Invalid delivery state transition/);
  });

  it("preserves DELIVERY_UNKNOWN when a newer incoming message arrives and reconciles on late Telegram echo", () => {
    const unknown = transitionDeliveryState("SENDING", { type: "SEND_OUTCOME_UNKNOWN" });

    // Newer incoming message must not erase uncertainty
    expect(canTransitionDeliveryState(unknown, "STALE_SUPERSEDED")).toBe(false);
    expect(() =>
      transitionDeliveryState(unknown, { type: "STALE_SUPERSEDED" })
    ).toThrow(/Invalid delivery state transition/);

    // Late Telegram echo still reconciles to SENT
    expect(
      transitionDeliveryState(unknown, { type: "ECHO_RECONCILED" })
    ).toBe("SENT");
  });

  it("allows DELIVERY_UNKNOWN to be resolved via explicit owner confirmation or rejection", () => {
    expect(
      transitionDeliveryState("DELIVERY_UNKNOWN", { type: "OWNER_CONFIRMED_RETRY" })
    ).toBe("READY_TO_SEND");

    expect(
      transitionDeliveryState("DELIVERY_UNKNOWN", { type: "OWNER_REJECT" })
    ).toBe("REJECTED");
  });

  it("transitions FAILED_RETRYABLE via RETRY_DUE to READY_TO_SEND before SENDING", () => {
    expect(() =>
      transitionDeliveryState("FAILED_RETRYABLE", { type: "START_SEND" })
    ).toThrow(/Invalid delivery state transition/);

    const ready = transitionDeliveryState("FAILED_RETRYABLE", {
      type: "RETRY_DUE"
    });
    expect(ready).toBe("READY_TO_SEND");
  });

  it("cancels pending approval or ready drafts when superseded by new message or owner reply", () => {
    expect(
      transitionDeliveryState("PENDING_APPROVAL", { type: "STALE_SUPERSEDED" })
    ).toBe("CANCELLED_STALE");

    expect(
      transitionDeliveryState("READY_TO_SEND", { type: "STALE_SUPERSEDED" })
    ).toBe("CANCELLED_STALE");
  });
});

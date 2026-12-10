import { describe, expect, it, vi } from "vitest";
import { DeferredBurstScheduler } from "../../src/adapters/deferred-burst-scheduler.js";
import { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import type { BurstScheduler } from "../../src/ports/burst-scheduler.js";
import type {
  IngestRepository,
  OutboxEventRecord,
  OutboxRepository
} from "../../src/ports/repositories.js";

function createInMemoryOutboxRepo(
  initial: OutboxEventRecord
): OutboxRepository & { state: OutboxEventRecord } {
  const state: OutboxEventRecord = { ...initial };

  return {
    state,
    claimWithLease: vi.fn(async (id, leaseToken, leaseDurationSec) => {
      if (
        id !== state.id ||
        state.status !== "PENDING" ||
        (state.leaseUntil && state.leaseUntil.getTime() > Date.now())
      ) {
        return null;
      }
      state.leaseToken = leaseToken;
      state.leaseUntil = new Date(Date.now() + leaseDurationSec * 1000);
      return { ...state };
    }),
    markDelivered: vi.fn(async (id, leaseToken) => {
      if (id !== state.id || state.leaseToken !== leaseToken) {
        return false;
      }
      state.status = "DELIVERED";
      state.leaseToken = null;
      state.leaseUntil = null;
      return true;
    }),
    releaseDeferred: vi.fn(async (id, leaseToken) => {
      if (id !== state.id || state.leaseToken !== leaseToken) {
        return false;
      }
      state.leaseToken = null;
      state.leaseUntil = null;
      return true;
    }),
    recordFailure: vi.fn(async (id, leaseToken, _err, maxAttempts) => {
      if (id !== state.id || state.leaseToken !== leaseToken) {
        return { markedPermanent: false };
      }
      state.attempts += 1;
      state.leaseToken = null;
      state.leaseUntil = null;
      const markedPermanent = state.attempts >= maxAttempts;
      if (markedPermanent) {
        state.status = "FAILED_PERMANENT";
      }
      return { markedPermanent };
    }),
    findById: vi.fn(async (id) => (id === state.id ? { ...state } : null)),
    findPendingReady: vi.fn(async () =>
      state.status === "PENDING" ? [{ ...state }] : []
    ),
    processConnectionChangedAtomically: vi.fn(async () => {
      state.status = "DELIVERED";
      return { processed: true, reason: "delivered" };
    }),
    reconcileDlqEvent: vi.fn(async () => ({ action: "REQUEUED_FOR_CRON" as const }))
  };
}

const baseContactMsgEvent: OutboxEventRecord = {
  id: "evt-1",
  ownerId: "owner-1",
  contactId: "contact-1",
  businessConnectionId: "conn-1",
  eventType: "CONTACT_MSG",
  payloadJson: {
    messageId: "msg-1",
    generation: 1,
    receivedAtMs: 1_000_000,
    isUrgent: false
  },
  status: "PENDING",
  attempts: 0,
  leaseToken: null,
  leaseUntil: null
};

describe("OutboxDispatcher", () => {
  it("keeps CONTACT_MSG PENDING with 0 attempts when DeferredBurstScheduler returns DEFERRED_NO_SCHEDULER", async () => {
    const repo = createInMemoryOutboxRepo(baseContactMsgEvent);
    const dispatcher = new OutboxDispatcher(repo, new DeferredBurstScheduler());

    const outcome = await dispatcher.dispatchById("evt-1", "waitUntil");

    expect(outcome).toBe("DEFERRED");
    expect(repo.state.status).toBe("PENDING");
    expect(repo.state.attempts).toBe(0);
    expect(repo.state.leaseToken).toBeNull();
    expect(repo.markDelivered).not.toHaveBeenCalled();
  });

  it("marks event DELIVERED when BurstScheduler returns ACCEPTED", async () => {
    const repo = createInMemoryOutboxRepo(baseContactMsgEvent);
    const acceptedScheduler: BurstScheduler = {
      enqueueContactMessage: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      cancelForOwnerReply: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      recoverOverdueBurst: vi.fn(async () => ({ outcome: "ACCEPTED" as const }))
    };

    const dispatcher = new OutboxDispatcher(repo, acceptedScheduler);
    const outcome = await dispatcher.dispatchById("evt-1", "waitUntil");

    expect(outcome).toBe("DELIVERED");
    expect(repo.state.status).toBe("DELIVERED");
    expect(repo.state.attempts).toBe(0);
  });

  it("increments attempts on real failure, enqueues retry fallback, and marks FAILED_PERMANENT at 10", async () => {
    const repo = createInMemoryOutboxRepo({
      ...baseContactMsgEvent,
      attempts: 9
    });
    const failingScheduler: BurstScheduler = {
      enqueueContactMessage: vi.fn(async () => {
        throw new Error("DO unreachable");
      }),
      cancelForOwnerReply: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      recoverOverdueBurst: vi.fn(async () => ({ outcome: "ACCEPTED" as const }))
    };
    const retryQueue = { send: vi.fn(async () => undefined) };

    const dispatcher = new OutboxDispatcher(repo, failingScheduler, retryQueue);
    const outcome = await dispatcher.dispatchById("evt-1", "queue");

    expect(outcome).toBe("FAILED_PERMANENT");
    expect(repo.state.attempts).toBe(10);
    expect(repo.state.status).toBe("FAILED_PERMANENT");
  });

  it("acks Queue consumer cleanly without error when another worker holds an active lease", async () => {
    const repo = createInMemoryOutboxRepo({
      ...baseContactMsgEvent,
      leaseToken: "active-token",
      leaseUntil: new Date(Date.now() + 20_000)
    });
    const dispatcher = new OutboxDispatcher(repo, new DeferredBurstScheduler());

    const outcome = await dispatcher.dispatchById("evt-1", "queue");
    expect(outcome).toBe("ACTIVE_LEASE_ACK");
    expect(repo.claimWithLease).not.toHaveBeenCalled();
  });

  it("processes CONNECTION_CHANGED atomically and marks DELIVERED", async () => {
    const repo = createInMemoryOutboxRepo({
      ...baseContactMsgEvent,
      contactId: null,
      eventType: "CONNECTION_CHANGED",
      payloadJson: {
        previousState: { status: "ACTIVE", isEnabled: true, canReply: true },
        newState: { status: "DISABLED", isEnabled: false, canReply: true }
      }
    });
    const dispatcher = new OutboxDispatcher(repo, new DeferredBurstScheduler());

    const outcome = await dispatcher.dispatchById("evt-1", "waitUntil");
    expect(outcome).toBe("DELIVERED");
    expect(repo.processConnectionChangedAtomically).toHaveBeenCalledTimes(1);
  });

  it("runs Cron recovery sweep and purges expired staging rows", async () => {
    const repo = createInMemoryOutboxRepo(baseContactMsgEvent);
    const ingestRepo = {
      purgeExpiredStagingRows: vi.fn(async () => ({
        deletedPendingMessages: 3,
        deletedPendingMutations: 1
      }))
    } as unknown as IngestRepository;

    const dispatcher = new OutboxDispatcher(
      repo,
      new DeferredBurstScheduler(),
      undefined,
      ingestRepo
    );

    const summary = await dispatcher.runCronRecoverySweep();
    expect(summary).toEqual({
      scanned: 1,
      delivered: 0,
      deferred: 1,
      purgedPendingMessages: 3,
      purgedPendingMutations: 1
    });
  });
});

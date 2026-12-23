import { describe, expect, it, vi } from "vitest";
import { DeferredBurstScheduler } from "../../src/adapters/deferred-burst-scheduler.js";
import type { DraftSendService } from "../../src/application/draft-send-service.js";
import { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import type { BurstScheduler } from "../../src/ports/burst-scheduler.js";
import type {
  BurstRepository,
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
      return {
        processed: true,
        reason: "delivered",
        notificationId: null,
        haltedBursts: []
      };
    }),
    reconcileDlqEvent: vi.fn(async () => ({ action: "REQUEUED_FOR_CRON" as const }))
  };
}

const baseContactMsgEvent: OutboxEventRecord = {
  id: "evt-1",
  ownerId: "owner-1",
  contactId: "contact-1",
  businessConnectionId: "conn-1",
  replyDraftId: null,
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
        deletedPendingMutations: 1,
        deletedPendingReactivations: 2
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
      purgedPendingMutations: 1,
      purgedPendingReactivations: 2,
      replayedConnections: 0,
      recoveredProcessingBursts: 0,
      recoveredOverdueBursts: 0
    });
  });

  it("routes claimed SEND_DRAFT outbox events to DraftSendService", async () => {
    const draftEvent: OutboxEventRecord = {
      ...baseContactMsgEvent,
      id: "evt-draft-1",
      eventType: "SEND_DRAFT",
      replyDraftId: "draft-123"
    };
    const repo = createInMemoryOutboxRepo(draftEvent);
    const draftSendService = {
      executeAuthorizedDraftSend: vi.fn(async () => "SENT" as const)
    } as unknown as DraftSendService;

    const dispatcher = new OutboxDispatcher(
      repo,
      new DeferredBurstScheduler(),
      undefined,
      undefined,
      undefined,
      undefined,
      draftSendService
    );

    const outcome = await dispatcher.dispatchById("evt-draft-1", "cron");
    expect(outcome).toBe("DELIVERED");
    expect(draftSendService.executeAuthorizedDraftSend).toHaveBeenCalledWith({
      outboxEventId: "evt-draft-1",
      outboxLeaseToken: expect.any(String),
      draftId: "draft-123"
    });
  });

  it("never routes non-SEND_DRAFT events to DraftSendService even if replyDraftId is non-null", async () => {
    const nonDraftEvent: OutboxEventRecord = {
      ...baseContactMsgEvent,
      id: "evt-non-draft",
      eventType: "CONTACT_MSG",
      replyDraftId: "draft-999"
    };
    const repo = createInMemoryOutboxRepo(nonDraftEvent);
    const draftSendService = {
      executeAuthorizedDraftSend: vi.fn(async () => "SENT" as const)
    } as unknown as DraftSendService;

    const dispatcher = new OutboxDispatcher(
      repo,
      new DeferredBurstScheduler(),
      undefined,
      undefined,
      undefined,
      undefined,
      draftSendService
    );

    const outcome = await dispatcher.dispatchById("evt-non-draft", "queue");
    expect(outcome).toBe("DEFERRED");
    expect(draftSendService.executeAuthorizedDraftSend).not.toHaveBeenCalled();
  });

  it("throws rather than silently skipping when a SEND_DRAFT outbox event has no DraftSendService", async () => {
    const draftEvent: OutboxEventRecord = {
      ...baseContactMsgEvent,
      id: "evt-draft-2",
      eventType: "SEND_DRAFT",
      replyDraftId: "draft-456"
    };
    const repo = createInMemoryOutboxRepo(draftEvent);
    const dispatcher = new OutboxDispatcher(repo, new DeferredBurstScheduler());

    const outcome = await dispatcher.dispatchById("evt-draft-2", "queue");
    expect(outcome).toBe("RETRY_SCHEDULED");
    expect(repo.state.attempts).toBe(1);
  });

  it("fans out CONNECTION_CHANGED halted bursts to BurstScheduler.cancelForOwnerReply", async () => {
    const connEvent: OutboxEventRecord = {
      ...baseContactMsgEvent,
      id: "evt-conn-1",
      contactId: null,
      eventType: "CONNECTION_CHANGED"
    };
    const repo = createInMemoryOutboxRepo(connEvent);
    repo.processConnectionChangedAtomically = vi.fn(async () => ({
      processed: true,
      reason: "delivered",
      notificationId: null,
      haltedBursts: [
        {
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-1",
          generation: 4
        }
      ]
    }));

    const cancelMock = vi.fn(async () => ({ outcome: "ACCEPTED" as const }));
    const scheduler: BurstScheduler = {
      enqueueContactMessage: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      cancelForOwnerReply: cancelMock,
      recoverOverdueBurst: vi.fn(async () => ({ outcome: "ACCEPTED" as const }))
    };

    const dispatcher = new OutboxDispatcher(repo, scheduler);
    const outcome = await dispatcher.dispatchById("evt-conn-1", "waitUntil");

    expect(outcome).toBe("DELIVERED");
    expect(cancelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        generation: 4,
        reason: "CONNECTION_DISABLED"
      })
    );
  });

  it("recovers expired PROCESSING bursts and overdue PENDING_BURSTs during Cron sweep", async () => {
    const repo = createInMemoryOutboxRepo({
      ...baseContactMsgEvent,
      status: "DELIVERED"
    });
    const recoverMock = vi.fn(async () => ({ outcome: "ACCEPTED" as const }));
    const scheduler: BurstScheduler = {
      enqueueContactMessage: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      cancelForOwnerReply: vi.fn(async () => ({ outcome: "ACCEPTED" as const })),
      recoverOverdueBurst: recoverMock
    };
    const burstRepo: BurstRepository = {
      claimForProcessing: vi.fn(),
      getAuthoritativeBurstState: vi.fn(),
      validateProcessingLease: vi.fn(),
      completeBurstProcessingAtomically: vi.fn(),
      releaseProcessingOnFailure: vi.fn(),
      listNonDeletedBurstMessages: vi.fn(),
      listRecentConversationMessages: vi.fn(),
      recoverExpiredProcessingBursts: vi.fn(async () => [
        {
          burstId: "b-1",
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-1",
          generation: 2,
          burstStartedAt: new Date(1000),
          scheduledReplyAt: new Date(13000),
          maxWaitAt: new Date(46000),
          isUrgent: false
        }
      ]),
      findOverdueBursts: vi.fn(async () => [
        {
          burstId: "b-2",
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-2",
          status: "PENDING_BURST" as const,
          generation: 5,
          burstStartedAt: new Date(2000),
          scheduledReplyAt: new Date(5000),
          maxWaitAt: new Date(47000),
          isUrgent: true
        }
      ])
    };

    const dispatcher = new OutboxDispatcher(
      repo,
      scheduler,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      burstRepo
    );

    const summary = await dispatcher.runCronRecoverySweep(20);
    expect(summary.recoveredProcessingBursts).toBe(1);
    expect(summary.recoveredOverdueBursts).toBe(1);
    expect(recoverMock).toHaveBeenCalledTimes(2);
  });
});

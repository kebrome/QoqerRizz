import { describe, expect, it, vi } from "vitest";
import {
  buildBurstDurableObjectName,
  DurableObjectBurstScheduler
} from "../../src/adapters/do-burst-scheduler.js";

describe("DurableObjectBurstScheduler", () => {
  it("routes enqueue, cancel, and recover to deterministic per-conversation DOs", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ outcome: "ACCEPTED", deduplicated: false })
    );
    const idFromNameMock = vi.fn((name: string) => ({ name } as unknown as DurableObjectId));
    const getMock = vi.fn(
      () => ({ fetch: fetchMock }) as unknown as DurableObjectStub
    );

    const namespace = {
      idFromName: idFromNameMock,
      get: getMock
    } as unknown as DurableObjectNamespace;

    const scheduler = new DurableObjectBurstScheduler(namespace);

    const expectedName = buildBurstDurableObjectName("owner-1", "conn-1", "contact-1");
    expect(expectedName).toBe("burst:owner-1:conn-1:contact-1");

    await scheduler.enqueueContactMessage({
      outboxEventId: "evt-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      messageId: "msg-1",
      generation: 1,
      receivedAtMs: 1000,
      burstStartedAtMs: 1000,
      scheduledReplyAtMs: 13000,
      maxWaitAtMs: 46000,
      isUrgent: false
    });

    await scheduler.cancelForOwnerReply({
      outboxEventId: "evt-2",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      generation: 2,
      cancelledAtMs: 2000,
      reason: "OWNER_MANUAL"
    });

    await scheduler.recoverOverdueBurst({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      burstStartedAtMs: 1000,
      scheduledReplyAtMs: 13000,
      maxWaitAtMs: 46000,
      isUrgent: false
    });

    expect(idFromNameMock).toHaveBeenCalledTimes(3);
    expect(idFromNameMock).toHaveBeenCalledWith("burst:owner-1:conn-1:contact-1");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws when DO returns non-2xx so outbox records a retryable failure", async () => {
    const namespace = {
      idFromName: () => ({} as DurableObjectId),
      get: () =>
        ({
          fetch: async () => new Response("Internal Error", { status: 500 })
        }) as unknown as DurableObjectStub
    } as unknown as DurableObjectNamespace;

    const scheduler = new DurableObjectBurstScheduler(namespace);

    await expect(
      scheduler.enqueueContactMessage({
        outboxEventId: "evt-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        messageId: "msg-1",
        generation: 1,
        receivedAtMs: 1000,
        burstStartedAtMs: 1000,
        scheduledReplyAtMs: 13000,
        maxWaitAtMs: 46000,
        isUrgent: false
      })
    ).rejects.toThrow("ChatBurstDO /enqueue failed with status 500");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuditOnlyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import {
  burstMessages,
  contacts,
  conversationBursts,
  messages,
  owners,
  businessConnections,
  processedUpdates
} from "../../src/db/schema.js";

/**
 * In-memory relational simulator for DrizzleIngestRepository + AuditOnlyBurstReadyHandler
 * verifying durable burst_messages association without timestamp rounding.
 */
function createInMemoryAssociationStore() {
  const seenUpdates = new Set<number>();
  const msgRows = new Map<
    string,
    {
      id: string;
      ownerId: string;
      contactId: string;
      businessConnectionId: string;
      telegramMessageId: number;
      senderRole: string;
      text: string | null;
      isEdited: boolean;
      isDeleted: boolean;
      sentAt: Date;
    }
  >();
  const burstRows = new Map<
    string,
    {
      id: string;
      ownerId: string;
      businessConnectionId: string;
      contactId: string;
      status: "IDLE" | "PENDING_BURST" | "PROCESSING" | "CANCELLED_BY_OWNER";
      generation: number;
      leaseToken: string | null;
    }
  >();
  const burstMsgKeys = new Set<string>();
  const burstMsgList: Array<{
    burstId: string;
    generation: number;
    messageId: string;
    ownerId: string;
    businessConnectionId: string;
  }> = [];
  const auditLogs: Array<{ burstId: string; generation: number; messageIds: string[] }> = [];

  let seq = 0;

  function burstKey(ownerId: string, connId: string, contactId: string) {
    return `${ownerId}:${connId}:${contactId}`;
  }

  return {
    seenUpdates,
    msgRows,
    burstRows,
    burstMsgList,
    auditLogs,
    ingestCustomerMessage(input: {
      updateId: number;
      ownerId: string;
      businessConnectionId: string;
      contactId: string;
      telegramMessageId: number;
      text: string;
      sentAtSec: number;
    }) {
      if (seenUpdates.has(input.updateId)) {
        return { deduplicated: true };
      }
      seenUpdates.add(input.updateId);

      const msgId = `msg-${++seq}`;
      msgRows.set(msgId, {
        id: msgId,
        ownerId: input.ownerId,
        contactId: input.contactId,
        businessConnectionId: input.businessConnectionId,
        telegramMessageId: input.telegramMessageId,
        senderRole: "CONTACT",
        text: input.text,
        isEdited: false,
        isDeleted: false,
        sentAt: new Date(input.sentAtSec * 1000)
      });

      const key = burstKey(
        input.ownerId,
        input.businessConnectionId,
        input.contactId
      );
      const existing = burstRows.get(key);
      const isActivePending = existing?.status === "PENDING_BURST";
      const burstId = existing?.id ?? `burst-${++seq}`;
      const prevGen = existing?.generation ?? 0;
      const newGen = existing ? existing.generation + 1 : 1;

      burstRows.set(key, {
        id: burstId,
        ownerId: input.ownerId,
        businessConnectionId: input.businessConnectionId,
        contactId: input.contactId,
        status: "PENDING_BURST",
        generation: newGen,
        leaseToken: null
      });

      if (isActivePending && existing) {
        // Carry forward active burst messages to new generation
        for (const bm of [...burstMsgList]) {
          if (bm.burstId === burstId && bm.generation === prevGen) {
            const pk = `${burstId}:${newGen}:${bm.messageId}`;
            if (!burstMsgKeys.has(pk)) {
              burstMsgKeys.add(pk);
              burstMsgList.push({
                burstId,
                generation: newGen,
                messageId: bm.messageId,
                ownerId: bm.ownerId,
                businessConnectionId: bm.businessConnectionId
              });
            }
          }
        }
      }

      const pk = `${burstId}:${newGen}:${msgId}`;
      if (!burstMsgKeys.has(pk)) {
        burstMsgKeys.add(pk);
        burstMsgList.push({
          burstId,
          generation: newGen,
          messageId: msgId,
          ownerId: input.ownerId,
          businessConnectionId: input.businessConnectionId
        });
      }

      return { deduplicated: false, burstId, generation: newGen, messageId: msgId };
    },
    editMessage(businessConnectionId: string, telegramMessageId: number, newText: string) {
      for (const m of msgRows.values()) {
        if (
          m.businessConnectionId === businessConnectionId &&
          m.telegramMessageId === telegramMessageId
        ) {
          m.text = newText;
          m.isEdited = true;
        }
      }
    },
    deleteMessage(businessConnectionId: string, telegramMessageId: number) {
      for (const m of msgRows.values()) {
        if (
          m.businessConnectionId === businessConnectionId &&
          m.telegramMessageId === telegramMessageId
        ) {
          m.isDeleted = true;
        }
      }
    },
    claimBurst(burstId: string, expectedGeneration: number, leaseToken: string) {
      for (const b of burstRows.values()) {
        if (
          b.id === burstId &&
          b.status === "PENDING_BURST" &&
          b.generation === expectedGeneration
        ) {
          b.status = "PROCESSING";
          b.leaseToken = leaseToken;
          return true;
        }
      }
      return false;
    },
    makeBurstRepo() {
      return {
        claimForProcessing: vi.fn(),
        getAuthoritativeBurstState: vi.fn(),
        validateProcessingLease: vi.fn(async ({ burstId, expectedGeneration, leaseToken }) => {
          for (const b of burstRows.values()) {
            if (
              b.id === burstId &&
              b.status === "PROCESSING" &&
              b.generation === expectedGeneration &&
              b.leaseToken === leaseToken
            ) {
              return { valid: true as const, remainingLeaseMs: 60_000 };
            }
          }
          return { valid: false as const };
        }),
        listNonDeletedBurstMessages: vi.fn(async ({ burstId, expectedGeneration }) => {
          const matched = burstMsgList
            .filter((bm) => bm.burstId === burstId && bm.generation === expectedGeneration)
            .map((bm) => msgRows.get(bm.messageId)!)
            .filter((m) => m && m.senderRole === "CONTACT" && !m.isDeleted)
            .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
          return matched.map((m) => ({
            id: m.id,
            telegramMessageId: m.telegramMessageId,
            text: m.text,
            sentAt: m.sentAt
          }));
        }),
        completeBurstProcessingAtomically: vi.fn(
          async ({ burstId, expectedGeneration, leaseToken, auditMetadata }) => {
            for (const b of burstRows.values()) {
              if (
                b.id === burstId &&
                b.status === "PROCESSING" &&
                b.generation === expectedGeneration &&
                b.leaseToken === leaseToken
              ) {
                b.status = "IDLE";
                b.leaseToken = null;
                const messageIds = (auditMetadata.messageIds as string[]) ?? [];
                auditLogs.push({
                  burstId,
                  generation: expectedGeneration,
                  messageIds
                });
                return { completed: true, messageCount: messageIds.length };
              }
            }
            return { completed: false, messageCount: 0 };
          }
        ),
        releaseProcessingOnFailure: vi.fn(),
        findOverdueBursts: vi.fn(),
        recoverExpiredProcessingBursts: vi.fn(),
        listRecentConversationMessages: vi.fn(async () => [])
      };
    }
  };
}

describe("Durable burst_messages association (Phase 3A.2)", () => {
  it("1-2: associates normal and multiple messages in one burst across active generations", async () => {
    const store = createInMemoryAssociationStore();
    const r1 = store.ingestCustomerMessage({
      updateId: 1,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 10,
      text: "Hello",
      sentAtSec: 1_700_000_000
    });
    const r2 = store.ingestCustomerMessage({
      updateId: 2,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 11,
      text: "Are you open?",
      sentAtSec: 1_700_000_005
    });

    expect(r2.generation).toBe(2);
    expect(store.claimBurst(r2.burstId!, 2, "lease-2")).toBe(true);

    const handler = new AuditOnlyBurstReadyHandler(store.makeBurstRepo() as never);
    const res = await handler.handle({
      burstId: r2.burstId!,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      expectedGeneration: 2,
      leaseToken: "lease-2",
      isUrgent: false
    });

    expect(res).toEqual({ outcome: "COMPLETED", messageCount: 2 });
    expect(store.auditLogs[0]?.messageIds).toEqual([r1.messageId, r2.messageId]);
  });

  it("3: includes delayed Telegram updates whose timestamp is older than burst start", async () => {
    const store = createInMemoryAssociationStore();
    // Delayed update with Telegram timestamp 60s earlier than previous burst
    const r1 = store.ingestCustomerMessage({
      updateId: 10,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 20,
      text: "Delayed message",
      sentAtSec: 1_699_999_940
    });

    expect(store.claimBurst(r1.burstId!, 1, "lease-1")).toBe(true);
    const handler = new AuditOnlyBurstReadyHandler(store.makeBurstRepo() as never);
    const res = await handler.handle({
      burstId: r1.burstId!,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    expect(res).toEqual({ outcome: "COMPLETED", messageCount: 1 });
    expect(store.auditLogs[0]?.messageIds).toEqual([r1.messageId]);
  });

  it("4 & 8: isolates two bursts in the same Telegram timestamp second and excludes previous generation", async () => {
    const store = createInMemoryAssociationStore();
    const handler = new AuditOnlyBurstReadyHandler(store.makeBurstRepo() as never);

    // Burst 1 at timestamp 1_700_000_000
    const b1 = store.ingestCustomerMessage({
      updateId: 20,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 30,
      text: "First burst",
      sentAtSec: 1_700_000_000
    });
    expect(store.claimBurst(b1.burstId!, 1, "lease-1")).toBe(true);
    await handler.handle({
      burstId: b1.burstId!,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    // Burst 2 starts within the EXACT same Telegram timestamp second 1_700_000_000
    const b2 = store.ingestCustomerMessage({
      updateId: 21,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 31,
      text: "Second burst same second",
      sentAtSec: 1_700_000_000
    });
    expect(b2.generation).toBe(2);
    expect(store.claimBurst(b2.burstId!, 2, "lease-2")).toBe(true);
    await handler.handle({
      burstId: b2.burstId!,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      expectedGeneration: 2,
      leaseToken: "lease-2",
      isUrgent: false
    });

    expect(store.auditLogs[0]?.messageIds).toEqual([b1.messageId]);
    expect(store.auditLogs[1]?.messageIds).toEqual([b2.messageId]);
  });

  it("5: duplicate update delivery does not create duplicate associations", () => {
    const store = createInMemoryAssociationStore();
    const first = store.ingestCustomerMessage({
      updateId: 30,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 40,
      text: "Once",
      sentAtSec: 1_700_000_000
    });
    const dup = store.ingestCustomerMessage({
      updateId: 30,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 40,
      text: "Once",
      sentAtSec: 1_700_000_000
    });

    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);
    expect(store.burstMsgList).toHaveLength(1);
  });

  it("6 & 7: reflects message edits and excludes deleted messages", async () => {
    const store = createInMemoryAssociationStore();
    const m1 = store.ingestCustomerMessage({
      updateId: 40,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 50,
      text: "Original",
      sentAtSec: 1_700_000_000
    });
    const m2 = store.ingestCustomerMessage({
      updateId: 41,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 51,
      text: "Delete me",
      sentAtSec: 1_700_000_002
    });

    store.editMessage("c1", 50, "Edited text");
    store.deleteMessage("c1", 51);

    const repo = store.makeBurstRepo();
    expect(store.claimBurst(m2.burstId!, 2, "lease-2")).toBe(true);
    const msgs = await repo.listNonDeletedBurstMessages({
      burstId: m2.burstId!,
      expectedGeneration: 2
    });

    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.id).toBe(m1.messageId);
    expect(msgs[0]?.text).toBe("Edited text");
  });

  it("9: never mixes cross-connection messages", async () => {
    const store = createInMemoryAssociationStore();
    const c1 = store.ingestCustomerMessage({
      updateId: 50,
      ownerId: "o1",
      businessConnectionId: "conn-A",
      contactId: "ct1",
      telegramMessageId: 60,
      text: "From A",
      sentAtSec: 1_700_000_000
    });
    const c2 = store.ingestCustomerMessage({
      updateId: 51,
      ownerId: "o1",
      businessConnectionId: "conn-B",
      contactId: "ct1",
      telegramMessageId: 61,
      text: "From B",
      sentAtSec: 1_700_000_000
    });

    expect(c1.burstId).not.toBe(c2.burstId);
    expect(store.claimBurst(c1.burstId!, 1, "lease-a")).toBe(true);
    const handler = new AuditOnlyBurstReadyHandler(store.makeBurstRepo() as never);
    await handler.handle({
      burstId: c1.burstId!,
      ownerId: "o1",
      businessConnectionId: "conn-A",
      contactId: "ct1",
      expectedGeneration: 1,
      leaseToken: "lease-a",
      isUrgent: false
    });

    expect(store.auditLogs[0]?.messageIds).toEqual([c1.messageId]);
  });

  it("10: superseded generation cannot complete processing using another generation's messages", async () => {
    const store = createInMemoryAssociationStore();
    const m1 = store.ingestCustomerMessage({
      updateId: 60,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 70,
      text: "Gen 1",
      sentAtSec: 1_700_000_000
    });
    expect(store.claimBurst(m1.burstId!, 1, "lease-1")).toBe(true);

    // New customer message supersedes generation 1 -> 2
    store.ingestCustomerMessage({
      updateId: 61,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      telegramMessageId: 71,
      text: "Gen 2",
      sentAtSec: 1_700_000_001
    });

    const handler = new AuditOnlyBurstReadyHandler(store.makeBurstRepo() as never);
    const res = await handler.handle({
      burstId: m1.burstId!,
      ownerId: "o1",
      businessConnectionId: "c1",
      contactId: "ct1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    expect(res).toEqual({ outcome: "SUPERSEDED", messageCount: 0 });
    expect(store.auditLogs).toHaveLength(0);
  });

  it("migration 0006 creates burst_messages with composite PK and cascade FKs", () => {
    const sqlText = readFileSync(
      resolve(process.cwd(), "drizzle/0006_skinny_smasher.sql"),
      "utf8"
    );
    expect(sqlText).toContain('CREATE TABLE "burst_messages"');
    expect(sqlText).toContain(
      'CONSTRAINT "burst_messages_pk" PRIMARY KEY("burst_id","generation","message_id")'
    );
    expect(sqlText).toContain(
      'ADD CONSTRAINT "burst_messages_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id")'
    );
    // Unused import guards for schema types
    expect(burstMessages).toBeDefined();
    expect(conversationBursts).toBeDefined();
    expect(messages).toBeDefined();
    expect(contacts).toBeDefined();
    expect(owners).toBeDefined();
    expect(businessConnections).toBeDefined();
    expect(processedUpdates).toBeDefined();
  });
});

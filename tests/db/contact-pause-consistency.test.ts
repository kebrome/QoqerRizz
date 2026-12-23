import { describe, expect, it, vi } from "vitest";
import {
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  outboxEvents,
  owners,
  replyDrafts
} from "../../src/db/schema.js";

function extractSqlStrings(chunk: unknown): string {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string" || typeof chunk === "number") {
    return String(chunk);
  }
  if (typeof chunk === "object") {
    const obj = chunk as { value?: unknown; queryChunks?: unknown[] };
    if (Array.isArray(obj.value)) {
      return obj.value.map(extractSqlStrings).join("");
    }
    if (obj.value !== undefined) {
      return String(obj.value);
    }
    if (Array.isArray(obj.queryChunks)) {
      return obj.queryChunks.map(extractSqlStrings).join("");
    }
  }
  return "";
}

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleDraftGenerationRepository } from "../../src/db/repositories/draft-generation-repo.js";
import { DrizzleDraftSendRepository } from "../../src/db/repositories/draft-send-repo.js";

const dbNowMs = 1_700_000_100_000;

function mockPauseTransaction(params: {
  isPaused: boolean;
  pausedUntil: Date | null;
  draftStatus?: "PENDING_APPROVAL" | "READY_TO_SEND";
}) {
  const updatedDrafts: Array<Record<string, unknown>> = [];

  vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
    const tx = {
      execute: vi.fn(async (sqlObj: unknown) => {
        const rendered = extractSqlStrings(sqlObj);
        if (rendered.includes("clock_timestamp()")) {
          return { rows: [{ now_ms: dbNowMs }] };
        }
        return { rows: [] };
      }),
      select: () => ({
        from: (table: unknown) => {
          let rows: unknown[] = [];
          if (table === owners) {
            rows = [
              {
                id: "owner-1",
                telegramUserId: 1001,
                configChatId: 1001,
                status: "ACTIVE"
              }
            ];
          } else if (table === businessConnections) {
            rows = [
              {
                id: "conn-1",
                ownerId: "owner-1",
                telegramConnectionId: "tg-conn-1",
                status: "ACTIVE",
                isEnabled: true,
                canReply: true,
                rightsJson: { canReply: true },
                assistantEnabled: true,
                needsReactivation: false
              }
            ];
          } else if (table === contacts) {
            rows = [
              {
                id: "contact-1",
                ownerId: "owner-1",
                telegramChatId: 2002,
                displayName: "Blen",
                username: "blen_x",
                isPaused: params.isPaused,
                pausedUntil: params.pausedUntil
              }
            ];
          } else if (table === connectionConversations) {
            rows = [
              {
                id: "conv-1",
                lastIncomingCustomerMsgAt: new Date(dbNowMs - 60_000)
              }
            ];
          } else if (table === conversationBursts) {
            rows = [
              {
                id: "burst-1",
                ownerId: "owner-1",
                businessConnectionId: "conn-1",
                contactId: "contact-1",
                status: "PROCESSING",
                generation: 1,
                processingLeaseToken: "lease-1",
                processingLeaseUntil: new Date(dbNowMs + 30_000)
              }
            ];
          } else if (table === outboxEvents) {
            rows = [
              {
                id: "outbox-1",
                eventType: "SEND_DRAFT",
                replyDraftId: "draft-1",
                leaseToken: "outbox-lease-1",
                status: "PENDING"
              }
            ];
          } else if (table === replyDrafts) {
            rows = [
              {
                id: "draft-1",
                ownerId: "owner-1",
                contactId: "contact-1",
                businessConnectionId: "conn-1",
                status: params.draftStatus ?? "PENDING_APPROVAL",
                draftText: "hey there",
                replyToTelegramMsgId: 700,
                leaseUntil: null
              }
            ];
          }

          const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
            where: () => typeof chain;
            for: () => typeof chain;
          };
          chain.where = () => chain;
          chain.for = () => chain;
          return chain;
        }
      }),
      update: (table: unknown) => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => {
            if (table === replyDrafts) {
              updatedDrafts.push(vals);
            }
            const p = Promise.resolve({ rowCount: 1 }) as Promise<{ rowCount: number }> & {
              returning: () => Promise<unknown[]>;
            };
            p.returning = async () => [{ id: "draft-1" }];
            return p;
          }
        })
      }),
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          const row = {
            id:
              table === replyDrafts
                ? "draft-created"
                : table === configNotifications
                  ? "notif-1"
                  : "outbox-1",
            telegramUpdateId: vals.telegramUpdateId ?? 555,
            ...vals
          };
          const chain = Promise.resolve([row]) as unknown as Promise<unknown[]> & {
            onConflictDoNothing: () => typeof chain;
            returning: () => Promise<unknown[]>;
          };
          chain.onConflictDoNothing = () => chain;
          chain.returning = async () => [row];
          return chain;
        }
      })
    };
    return fn(tx as never);
  });

  return { updatedDrafts };
}

describe("Contact pause consistency across creation, approval, and pre-send (Milestone 3A)", () => {
  const genRepo = new DrizzleDraftGenerationRepository("postgres://fake");
  const sendRepo = new DrizzleDraftSendRepository("postgres://fake");

  const pauseCases = [
    {
      label: "permanently paused contact (isPaused=true)",
      isPaused: true,
      pausedUntil: null,
      expectAllowed: false
    },
    {
      label: "temporarily paused contact (pausedUntil > now)",
      isPaused: false,
      pausedUntil: new Date(dbNowMs + 60_000),
      expectAllowed: false
    },
    {
      label: "expired temporary pause (pausedUntil <= now)",
      isPaused: false,
      pausedUntil: new Date(dbNowMs - 1_000),
      expectAllowed: true
    }
  ];

  it.each(pauseCases)(
    "commitBurstDraftAtomically handles $label consistently",
    async ({ isPaused, pausedUntil, expectAllowed }) => {
      mockPauseTransaction({ isPaused, pausedUntil });

      const res = await genRepo.commitBurstDraftAtomically({
        burstId: "burst-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-1",
        shouldReply: true,
        triggerMessageIds: ["msg-1"],
        replyToTelegramMsgId: 700,
        analysisJson: { intent: "casual" },
        draftText: "hey!"
      });

      if (expectAllowed) {
        expect(res.outcome).toBe("DRAFT_CREATED");
      } else {
        expect(res).toEqual({
          outcome: "INELIGIBLE",
          reason: "owner_connection_or_contact_ineligible"
        });
      }
    }
  );

  it.each(pauseCases)(
    "approveDraftAtomically handles $label consistently",
    async ({ isPaused, pausedUntil, expectAllowed }) => {
      mockPauseTransaction({
        isPaused,
        pausedUntil,
        draftStatus: "PENDING_APPROVAL"
      });

      const res = await genRepo.approveDraftAtomically({
        updateId: 801,
        ownerId: "owner-1",
        draftId: "draft-1",
        notification: {
          chatId: 1001,
          idempotencyKey: "k-801",
          kind: "SEND_MESSAGE",
          payloadJson: {}
        }
      });

      if (expectAllowed) {
        expect(res.outcome).toBe("APPROVED");
      } else {
        expect(res).toEqual({
          outcome: "CANCELLED_INELIGIBLE",
          reason: "contact_paused",
          notificationId: "notif-1"
        });
      }
    }
  );

  it.each(pauseCases)(
    "authorizeDraftSendAtomically handles $label consistently",
    async ({ isPaused, pausedUntil, expectAllowed }) => {
      const { updatedDrafts } = mockPauseTransaction({
        isPaused,
        pausedUntil,
        draftStatus: "READY_TO_SEND"
      });

      const res = await sendRepo.authorizeDraftSendAtomically({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "outbox-lease-1",
        draftId: "draft-1",
        sendLeaseToken: "send-lease-1",
        leaseDurationSec: 30
      });

      if (expectAllowed) {
        expect(res.outcome).toBe("AUTHORIZED");
      } else {
        expect(res.outcome).toBe("CANCELLED_INELIGIBLE");
        expect(updatedDrafts[0]?.status).toBe("CANCELLED_STALE");
        expect(updatedDrafts[0]?.staleReason).toBe("contact_paused");
      }
    }
  );
});

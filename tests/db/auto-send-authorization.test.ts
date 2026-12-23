import { describe, expect, it, vi } from "vitest";
import { DraftSendService } from "../../src/application/draft-send-service.js";
import {
  businessConnections,
  connectionConversations,
  contacts,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../../src/db/schema.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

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
import { DrizzleDraftSendRepository } from "../../src/db/repositories/draft-send-repo.js";
import { DrizzleOwnerRepository } from "../../src/db/repositories/owner-repo.js";

const dbNowMs = 1_700_000_100_000;

function makeGateway(): TelegramGateway {
  return {
    sendConfigMessage: vi.fn(),
    editConfigMessage: vi.fn(),
    answerCallbackQuery: vi.fn(),
    sendBusinessMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 9001,
      sentAtUnix: 1_700_000_105
    }))
  };
}

function setupSendAuthState(params: {
  originMode: "AUTO" | "APPROVAL";
  ownerReplyMode: "AUTO" | "APPROVAL";
  analysisJson?: Record<string, unknown>;
}) {
  const ops: string[] = [];
  let draftStatus = "READY_TO_SEND";
  let draftStaleReason: string | null = null;
  let outboxStatus = "PENDING";
  let outboxLastError: string | null = null;

  vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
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
          let tableName = "unknown";
          if (table === outboxEvents) {
            tableName = "outbox_events";
            rows =
              outboxStatus === "PENDING"
                ? [
                    {
                      id: "outbox-1",
                      eventType: "SEND_DRAFT",
                      replyDraftId: "draft-1",
                      leaseToken: "outbox-lease-1",
                      status: outboxStatus
                    }
                  ]
                : [];
          } else if (table === replyDrafts) {
            tableName = "reply_drafts";
            rows = [
              {
                id: "draft-1",
                ownerId: "owner-1",
                contactId: "contact-1",
                businessConnectionId: "conn-1",
                originMode: params.originMode,
                status: draftStatus,
                draftText: "hey, down for coffee friday?",
                analysisJson: params.analysisJson ?? { boundaryAssessment: "NONE" },
                replyToTelegramMsgId: 700,
                leaseUntil: null,
                leaseToken: null
              }
            ];
          } else if (table === owners) {
            tableName = "owners";
            rows = [
              {
                id: "owner-1",
                telegramUserId: 1001,
                configChatId: 1001,
                status: "ACTIVE",
                replyMode: params.ownerReplyMode
              }
            ];
          } else if (table === businessConnections) {
            rows = [
              {
                id: "conn-1",
                telegramConnectionId: "tg-conn-1",
                status: "ACTIVE",
                isEnabled: true,
                assistantEnabled: true,
                rightsJson: { canReply: true }
              }
            ];
          } else if (table === contacts) {
            rows = [
              {
                id: "contact-1",
                telegramChatId: 2002,
                isPaused: false,
                pausedUntil: null
              }
            ];
          } else if (table === connectionConversations) {
            rows = [
              {
                id: "conv-1",
                lastIncomingCustomerMsgAt: new Date(dbNowMs - 60_000)
              }
            ];
          }

          const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
            where: () => typeof chain;
            for: () => typeof chain;
          };
          chain.where = () => chain;
          chain.for = () => {
            ops.push(`for_update:${tableName}`);
            return chain;
          };
          return chain;
        }
      }),
      update: (table: unknown) => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => {
            if (table === replyDrafts) {
              if (vals.status) draftStatus = String(vals.status);
              if (vals.staleReason !== undefined) {
                draftStaleReason = (vals.staleReason as string | null) ?? null;
              }
            } else if (table === outboxEvents) {
              if (vals.status) outboxStatus = String(vals.status);
              if (vals.lastError !== undefined) {
                outboxLastError = (vals.lastError as string | null) ?? null;
              }
            }
            const p = Promise.resolve({ rowCount: 1 }) as Promise<{ rowCount: number }> & {
              returning: () => Promise<unknown[]>;
            };
            p.returning = async () => [{ id: "row-1" }];
            return p;
          }
        })
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => []
          })
        })
      })
    };
    return fn(tx as never);
  });

  return {
    ops,
    getState: () => ({
      draftStatus,
      draftStaleReason,
      outboxStatus,
      outboxLastError
    })
  };
}

describe("Final AUTO send-authorization boundary (mocked PG transactions)", () => {
  it("allows AUTO-originated draft when owner is still in AUTO mode and locks outbox_events -> reply_drafts -> owners", async () => {
    const state = setupSendAuthState({
      originMode: "AUTO",
      ownerReplyMode: "AUTO"
    });
    const repo = new DrizzleDraftSendRepository("postgres://fake");
    const gateway = makeGateway();
    const service = new DraftSendService(repo, gateway);

    const outcome = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });

    expect(outcome).toBe("SENT");
    expect(gateway.sendBusinessMessage).toHaveBeenCalledTimes(1);
    expect(state.ops).toEqual([
      "for_update:outbox_events",
      "for_update:reply_drafts",
      "for_update:owners",
      "for_update:outbox_events"
    ]);
  });

  it("rejects AUTO-originated draft when owner switched to APPROVAL, cancels draft/outbox, never calls Telegram, and skips on retry", async () => {
    const state = setupSendAuthState({
      originMode: "AUTO",
      ownerReplyMode: "APPROVAL"
    });
    const repo = new DrizzleDraftSendRepository("postgres://fake");
    const gateway = makeGateway();
    const service = new DraftSendService(repo, gateway);

    const outcome1 = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });

    expect(outcome1).toBe("CANCELLED_INELIGIBLE");
    expect(gateway.sendBusinessMessage).not.toHaveBeenCalled();
    expect(state.getState()).toEqual({
      draftStatus: "CANCELLED_STALE",
      draftStaleReason: "owner_reply_mode_changed",
      outboxStatus: "CANCELLED",
      outboxLastError: "owner_reply_mode_changed"
    });

    // Subsequent retry / replay sees CANCELLED outbox and skips safely
    const outcome2 = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });
    expect(outcome2).toBe("SKIPPED");
    expect(gateway.sendBusinessMessage).not.toHaveBeenCalled();
  });

  it("allows APPROVAL-originated draft when owner is in APPROVAL mode", async () => {
    setupSendAuthState({
      originMode: "APPROVAL",
      ownerReplyMode: "APPROVAL"
    });
    const repo = new DrizzleDraftSendRepository("postgres://fake");
    const gateway = makeGateway();
    const service = new DraftSendService(repo, gateway);

    const outcome = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });

    expect(outcome).toBe("SENT");
    expect(gateway.sendBusinessMessage).toHaveBeenCalledTimes(1);
  });

  it("DrizzleOwnerRepository.updateSettingsAtomically locks owners FOR UPDATE before updating replyMode", async () => {
    const ops: string[] = [];

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        insert: (table: unknown) => ({
          values: () => ({
            onConflictDoNothing: () => ({
              returning: async () =>
                table === processedUpdates
                  ? [{ telegramUpdateId: 400 }]
                  : [{ id: "notif-1" }]
            })
          })
        }),
        select: () => ({
          from: () => {
            const chain = Promise.resolve([{ id: "owner-1" }]) as unknown as Promise<
              unknown[]
            > & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => {
              ops.push("for_update:owners");
              return chain;
            };
            return chain;
          }
        }),
        update: () => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              ops.push(`update:owners:${String(vals.replyMode)}`);
              return { rowCount: 1 };
            }
          })
        })
      };
      return fn(tx as never);
    });

    const ownerRepo = new DrizzleOwnerRepository("postgres://fake");
    const res = await ownerRepo.updateSettingsAtomically({
      updateId: 400,
      ownerId: "owner-1",
      patch: { replyMode: "APPROVAL" },
      auditAction: "OWNER_REPLY_MODE_APPROVAL",
      notification: {
        chatId: 1001,
        idempotencyKey: "cfg:400:MODE_APPROVAL",
        kind: "SEND_MESSAGE",
        payloadJson: { text: "Switched to APPROVAL" }
      }
    });

    expect(res.deduplicated).toBe(false);
    expect(ops).toEqual([
      "for_update:owners",
      "update:owners:APPROVAL"
    ]);
  });

  it("blocks final AUTO-send authorization for RESPECTFUL_EXIT and EMPATHETIC_RESPONSE and marks draft CANCELLED_STALE", async () => {
    for (const move of ["RESPECTFUL_EXIT", "EMPATHETIC_RESPONSE"] as const) {
      const state = setupSendAuthState({
        originMode: "AUTO",
        ownerReplyMode: "AUTO",
        analysisJson: { conversationalMove: move }
      });
      const repo = new DrizzleDraftSendRepository("postgres://fake");
      const gw = makeGateway();
      const service = new DraftSendService(repo, gw);

      const outcome = await service.executeAuthorizedDraftSend({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "outbox-lease-1",
        draftId: "draft-1"
      });

      expect(outcome).toBe("CANCELLED_INELIGIBLE");
      expect(state.getState()).toEqual({
        draftStatus: "CANCELLED_STALE",
        draftStaleReason: "move_not_auto_sendable",
        outboxStatus: "CANCELLED",
        outboxLastError: "move_not_auto_sendable"
      });
      expect(gw.sendBusinessMessage).not.toHaveBeenCalled();
    }
  });

  it("still permits explicit APPROVAL send for RESPECTFUL_EXIT and EMPATHETIC_RESPONSE", async () => {
    const state = setupSendAuthState({
      originMode: "APPROVAL",
      ownerReplyMode: "AUTO",
      analysisJson: { conversationalMove: "EMPATHETIC_RESPONSE" }
    });
    const repo = new DrizzleDraftSendRepository("postgres://fake");
    const gw = makeGateway();
    const service = new DraftSendService(repo, gw);

    const outcome = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });

    expect(outcome).toBe("SENT");
    expect(state.getState().draftStatus).toBe("SENT");
    expect(gw.sendBusinessMessage).toHaveBeenCalledTimes(1);
  });

  it("Phase 2.2.1: blocks final AUTO-send authorization for blocked or missing boundaryAssessment (even via leased outbox) while allowing PLAYFUL_RESISTANCE", async () => {
    for (const boundaryAssessment of [
      "AMBIGUOUS_BOUNDARY",
      "GENUINE_DISCOMFORT",
      "EXPLICIT_NO_CONTACT",
      "POST_NO_CONTACT_REENGAGEMENT",
      undefined,
      "INVALID"
    ]) {
      const state = setupSendAuthState({
        originMode: "AUTO",
        ownerReplyMode: "AUTO",
        analysisJson: {
          conversationalMove: "NATURAL_REACTION",
          ...(boundaryAssessment !== undefined ? { boundaryAssessment } : {})
        }
      });
      const repo = new DrizzleDraftSendRepository("postgres://fake");
      const gw = makeGateway();
      const service = new DraftSendService(repo, gw);

      const outcome = await service.executeAuthorizedDraftSend({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "outbox-lease-1",
        draftId: "draft-1"
      });

      expect(outcome).toBe("CANCELLED_INELIGIBLE");
      expect(state.getState()).toEqual({
        draftStatus: "CANCELLED_STALE",
        draftStaleReason: "boundary_not_auto_sendable",
        outboxStatus: "CANCELLED",
        outboxLastError: "boundary_not_auto_sendable"
      });
      expect(gw.sendBusinessMessage).not.toHaveBeenCalled();
    }

    // PLAYFUL_RESISTANCE passes final AUTO-send authorization
    const playfulState = setupSendAuthState({
      originMode: "AUTO",
      ownerReplyMode: "AUTO",
      analysisJson: {
        conversationalMove: "RETURN_TEASE",
        boundaryAssessment: "PLAYFUL_RESISTANCE"
      }
    });
    const playfulOutcome = await new DraftSendService(
      new DrizzleDraftSendRepository("postgres://fake"),
      makeGateway()
    ).executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "draft-1"
    });
    expect(playfulOutcome).toBe("SENT");
    expect(playfulState.getState().draftStatus).toBe("SENT");
  });
});

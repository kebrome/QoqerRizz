import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  burstMessages,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  messages,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../../src/db/schema.js";

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import { DraftSendService } from "../../src/application/draft-send-service.js";
import { DrizzleContactControlRepository } from "../../src/db/repositories/contact-control-repo.js";
import { DrizzleDraftGenerationRepository } from "../../src/db/repositories/draft-generation-repo.js";
import { DrizzleDraftSendRepository } from "../../src/db/repositories/draft-send-repo.js";
import { DrizzleIngestRepository } from "../../src/db/repositories/ingest-repo.js";
import { ChatBurstCoordinator } from "../../src/durable-objects/chat-burst-do.js";
import type { WorkerEnv } from "../../src/config/env.js";
import type {
  BusinessConnectionRepository,
  ContactControlRepository,
  DraftSendRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

function extractParams(cond: unknown, out: unknown[] = []): unknown[] {
  if (!cond || typeof cond !== "object") return out;
  const obj = cond as { value?: unknown; queryChunks?: unknown[] };
  if ((obj as { constructor?: { name?: string } }).constructor?.name === "Param") {
    out.push(obj.value);
    return out;
  }
  if (Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) {
      extractParams(c, out);
    }
  }
  return out;
}

function makeOwner(overrides: Partial<OwnerRecord> = {}): OwnerRecord {
  return {
    id: "owner-1",
    telegramUserId: 1001,
    configChatId: 1001,
    displayName: "Alex",
    username: "alex",
    status: "ACTIVE",
    onboardingStep: "COMPLETED",
    consentVersion: "v1-synthetic-dev",
    consentedAt: new Date(1000),
    replyMode: "APPROVAL",
    defaultNewContactTone: "casual and warm",
    burstWindowSec: 6,
    maxWaitSec: 45,
    autoPauseOnOwnerReplyMin: 30,
    urgentKeywords: [],
    interactionStateJson: null,
    ...overrides
  };
}

function makeEnv(): WorkerEnv {
  return {
    APP_ENV: "staging",
    DATABASE_URL: "postgres://unused",
    CONFIG_BOT_TOKEN: "cfg-tok",
    CONFIG_BOT_WEBHOOK_SECRET: "cfg-sec",
    BUSINESS_BOT_TOKEN: "biz-tok",
    BUSINESS_BOT_WEBHOOK_SECRET: "biz-sec",
    BUSINESS_BOT_ID: 999999,
    SYNTHETIC_DATA_ONLY: true,
    AI_PROVIDER: "mock",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    GEMINI_TEMPERATURE: 0.7,
    AI_RATE_LIMIT_OWNER_24H: 100,
    AI_RATE_LIMIT_CONTACT_24H: 20
  };
}

describe("Manual Takeover — End-to-End Guarantees", () => {
  it("OWNER_MANUAL cancels stale work without pausing contact, while explicit takeover suppresses bursts and explicit resume restores processing", async () => {
    const state = {
      processed: new Set<string>(),
      owner: {
        id: "owner-1",
        telegramUserId: 1001,
        configChatId: 1001,
        status: "ACTIVE",
        burstWindowSec: 6,
        maxWaitSec: 45,
        autoPauseOnOwnerReplyMin: 30,
        urgentKeywords: [] as string[]
      },
      conn: {
        id: "conn-1",
        ownerId: "owner-1",
        telegramConnectionId: "tg-conn-1",
        status: "ACTIVE",
        isEnabled: true,
        assistantEnabled: true,
        rightsJson: { canReply: true }
      },
      contact: {
        id: "contact-sarah",
        ownerId: "owner-1",
        telegramChatId: 2002,
        displayName: "Sarah",
        username: "sarah_k",
        isPaused: false,
        pausedUntil: null as Date | null
      },
      bursts: [] as Array<Record<string, unknown>>,
      burstMessages: [] as Array<Record<string, unknown>>,
      messages: [] as Array<Record<string, unknown>>,
      outboxEvents: [
        {
          id: "outbox-old-contact-msg",
          ownerId: "owner-1",
          contactId: "contact-sarah",
          eventType: "CONTACT_MSG",
          status: "PENDING",
          leaseUntil: null
        }
      ] as Array<Record<string, unknown>>,
      replyDrafts: [
        {
          id: "draft-pending",
          ownerId: "owner-1",
          contactId: "contact-sarah",
          status: "PENDING_APPROVAL",
          staleReason: null as string | null
        }
      ],
      audits: [] as Array<Record<string, unknown>>
    };

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn((cond: unknown) => {
              const run = async () => {
                if (table === businessConnections) return [state.conn];
                if (table === owners) return [state.owner];
                if (table === conversationBursts) return state.bursts;
                if (table === contacts) return [state.contact];
                if (table === messages) return state.messages;
                return [];
              };
              return {
                for: vi.fn(run),
                orderBy: vi.fn(() => ({
                  for: vi.fn(run),
                  then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                    run().then(res, rej)
                })),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        })),
        insert: vi.fn((table: unknown) => ({
          values: vi.fn((vals: Record<string, unknown>) => {
            const onConflictDoUpdate = vi.fn(() => ({
              returning: vi.fn(async () => {
                if (table === contacts) {
                  return [state.contact];
                }
                if (table === conversationBursts) {
                  const existing = state.bursts[0];
                  if (existing) {
                    existing.status = vals.status;
                    existing.generation = Number(existing.generation) + 1;
                    return [existing];
                  }
                  const row = { id: "burst-1", ...vals, generation: 1 };
                  state.bursts.push(row);
                  return [row];
                }
                return [];
              })
            }));

            const onConflictDoNothing = vi.fn(() => {
              const exec = async () => {
                if (table === processedUpdates) {
                  const key = `${String(vals.botType)}:${String(vals.telegramUpdateId)}`;
                  if (state.processed.has(key)) return [];
                  state.processed.add(key);
                  return [{ telegramUpdateId: vals.telegramUpdateId }];
                }
                if (table === messages) {
                  const row = { id: `msg-${state.messages.length + 1}`, ...vals };
                  state.messages.push(row);
                  return [{ id: row.id }];
                }
                if (table === burstMessages) {
                  state.burstMessages.push(vals);
                  return [];
                }
                return [];
              };
              return {
                returning: vi.fn(exec),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  exec().then(res, rej)
              };
            });

            const execPlain = async () => {
              if (table === conversationBursts) {
                const row = { id: "burst-1", ...vals, generation: 1 };
                state.bursts.push(row);
                return [row];
              }
              if (table === outboxEvents) {
                const row = { id: `outbox-${state.outboxEvents.length + 1}`, ...vals };
                state.outboxEvents.push(row);
                return [{ id: row.id }];
              }
              if (table === auditLogs) {
                state.audits.push(vals);
                return [];
              }
              return [];
            };

            return {
              onConflictDoUpdate,
              onConflictDoNothing,
              returning: vi.fn(execPlain),
              then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                execPlain().then(res, rej)
            };
          })
        })),
        update: vi.fn((table: unknown) => ({
          set: vi.fn((vals: Record<string, unknown>) => ({
            where: vi.fn(() => {
              const run = async () => {
                if (table === contacts) {
                  Object.assign(state.contact, vals);
                } else if (table === replyDrafts) {
                  for (const d of state.replyDrafts) {
                    if (d.status === "PENDING_APPROVAL" || d.status === "READY_TO_SEND") {
                      Object.assign(d, vals);
                    }
                  }
                } else if (table === outboxEvents) {
                  for (const o of state.outboxEvents) {
                    if (
                      (o.eventType === "CONTACT_MSG" || o.eventType === "SEND_DRAFT") &&
                      (o.status === "PENDING" || o.status === "WAITING_RETRY") &&
                      !o.leaseUntil
                    ) {
                      Object.assign(o, vals);
                    }
                  }
                }
                return [];
              };
              return {
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        }))
      };
      return fn(tx as never);
    });

    const ingestRepo = new DrizzleIngestRepository("postgres://unused");

    // 1. Ordinary OWNER_MANUAL does NOT pause contact, but cancels stale drafts/outbox and fences burst
    const manualRes = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 1,
      businessBotId: 999999,
      message: {
        message_id: 101,
        business_connection_id: "tg-conn-1",
        from: { id: 1001, first_name: "Alex" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000100,
        text: "Hey Sarah, I'll take it from here"
      }
    });
    expect(manualRes.eligible).toBe(true);
    expect(state.contact.isPaused).toBe(false);
    expect(state.replyDrafts[0]!.status).toBe("CANCELLED_STALE");
    expect(state.outboxEvents[0]!.status).toBe("CANCELLED");
    expect(state.bursts[0]!.status).toBe("CANCELLED_BY_OWNER");

    // 2. Duplicate OWNER_MANUAL webhook is deduplicated safely
    const dupRes = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 1,
      businessBotId: 999999,
      message: {
        message_id: 101,
        business_connection_id: "tg-conn-1",
        from: { id: 1001, first_name: "Alex" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000100,
        text: "Hey Sarah, I'll take it from here"
      }
    });
    expect(dupRes.deduplicated).toBe(true);

    // 3. Subsequent contact reply after ordinary OWNER_MANUAL is eligible for processing
    const afterManualRes = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 2,
      businessBotId: 999999,
      message: {
        message_id: 102,
        business_connection_id: "tg-conn-1",
        from: { id: 2002, first_name: "Sarah" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000150,
        text: "Sounds good!"
      }
    });
    expect(afterManualRes.eligible).toBe(true);
    expect(afterManualRes.outboxEventId).toBeTruthy();

    // 4. Explicit Manual Takeover -> incoming contact messages are stored in history but suppressed from burst/outbox
    state.contact.isPaused = true;
    state.contact.pausedUntil = null;
    const burstCountBeforeTakeover = state.burstMessages.length;

    const suppressedRes = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 3,
      businessBotId: 999999,
      message: {
        message_id: 103,
        business_connection_id: "tg-conn-1",
        from: { id: 2002, first_name: "Sarah" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000200,
        text: "Message during explicit takeover"
      }
    });
    expect(suppressedRes.suppressed).toBe(true);
    expect(suppressedRes.eligible).toBe(false);
    expect(suppressedRes.outboxEventId).toBeNull();
    expect(state.burstMessages).toHaveLength(burstCountBeforeTakeover);

    // 5. Explicit AI resume -> fresh incoming message creates new burst, never replaying takeover message
    state.contact.isPaused = false;
    state.contact.pausedUntil = null;
    state.bursts[0]!.status = "IDLE";
    state.bursts[0]!.generation = Number(state.bursts[0]!.generation) + 1;

    const freshRes = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 4,
      businessBotId: 999999,
      message: {
        message_id: 104,
        business_connection_id: "tg-conn-1",
        from: { id: 2002, first_name: "Sarah" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000300,
        text: "Fresh message after resume"
      }
    });
    expect(freshRes.eligible).toBe(true);
    expect(freshRes.outboxEventId).toBeTruthy();
    expect(state.burstMessages).toHaveLength(burstCountBeforeTakeover + 1);
    expect(state.bursts[0]!.status).toBe("PENDING_BURST");
  });

  it("handles multiple business connections in deterministic order, emits OWNER_MANUAL events, and prevents cross-owner access", async () => {
    const state = {
      processed: new Set<string>(),
      owner: { id: "owner-1", telegramUserId: 1001 },
      conns: [
        { id: "conn-b", ownerId: "owner-1", telegramConnectionId: "tg-b" },
        { id: "conn-a", ownerId: "owner-1", telegramConnectionId: "tg-a" }
      ],
      contact: {
        id: "contact-1",
        ownerId: "owner-1",
        displayName: "Sarah",
        username: "sarah_k",
        isPaused: false,
        pausedUntil: null as Date | null
      },
      bursts: [
        { id: "burst-a", ownerId: "owner-1", businessConnectionId: "conn-a", contactId: "contact-1", status: "PENDING_BURST", generation: 2 },
        { id: "burst-b", ownerId: "owner-1", businessConnectionId: "conn-b", contactId: "contact-1", status: "PENDING_BURST", generation: 4 }
      ],
      outboxEvents: [] as Array<Record<string, unknown>>,
      notifications: [] as Array<Record<string, unknown>>,
      lockOrder: [] as string[]
    };

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (q: unknown) => {
          const s = JSON.stringify(q);
          const m = s.match(/(owner_tg:[^"\\]+|biz_conn:[^"\\]+)/);
          if (m?.[1]) state.lockOrder.push(m[1]);
          return { rows: [] };
        }),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn((cond: unknown) => {
              const run = async () => {
                const params = extractParams(cond);
                if (table === owners) return params.includes("owner-1") ? [state.owner] : [];
                if (table === businessConnections) {
                  return [...state.conns].sort((a, b) =>
                    a.telegramConnectionId.localeCompare(b.telegramConnectionId)
                  );
                }
                if (table === contacts) {
                  return params.includes("contact-1") && params.includes("owner-1")
                    ? [state.contact]
                    : [];
                }
                if (table === conversationBursts) return state.bursts;
                return [];
              };
              return {
                for: vi.fn(run),
                orderBy: vi.fn(() => ({
                  for: vi.fn(run),
                  then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                    run().then(res, rej)
                })),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        })),
        insert: vi.fn((table: unknown) => ({
          values: vi.fn((vals: Record<string, unknown>) => {
            const onConflictDoNothing = vi.fn(() => ({
              returning: vi.fn(async () => {
                if (table === processedUpdates) {
                  const key = `${String(vals.botType)}:${String(vals.telegramUpdateId)}`;
                  if (state.processed.has(key)) return [];
                  state.processed.add(key);
                  return [{ telegramUpdateId: vals.telegramUpdateId }];
                }
                if (table === configNotifications) {
                  const row = { id: `notif-${state.notifications.length + 1}`, ...vals };
                  state.notifications.push(row);
                  return [{ id: row.id }];
                }
                return [];
              })
            }));
            const returning = vi.fn(async () => {
              if (table === outboxEvents) {
                const row = { id: `outbox-cancel-${state.outboxEvents.length + 1}`, ...vals };
                state.outboxEvents.push(row);
                return [{ id: row.id }];
              }
              return [];
            });
            return {
              onConflictDoNothing,
              returning,
              then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                returning().then(res, rej)
            };
          })
        })),
        update: vi.fn((table: unknown) => ({
          set: vi.fn((vals: Record<string, unknown>) => ({
            where: vi.fn((cond: unknown) => {
              const run = async () => {
                if (table === contacts) Object.assign(state.contact, vals);
                if (table === conversationBursts) {
                  const id = extractParams(cond)[0];
                  const b = state.bursts.find((x) => x.id === id);
                  if (b) {
                    b.status = String(vals.status);
                    b.generation += 1;
                    return [{ generation: b.generation }];
                  }
                }
                return [];
              };
              return {
                returning: vi.fn(run),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        }))
      };
      return fn(tx as never);
    });

    const repo = new DrizzleContactControlRepository("postgres://unused");

    // 1. Cross-owner attempt rejected
    const crossOwner = await repo.setContactManualTakeoverAtomically({
      updateId: 50,
      ownerId: "owner-2",
      contactId: "contact-1",
      chatId: 2002
    });
    expect(crossOwner.outcome).toBe("NOT_FOUND");
    expect(state.contact.isPaused).toBe(false);

    // 2. Valid takeover updates both connections, acquires locks in deterministic order, emits 2 OWNER_MANUAL events
    const takeover = await repo.setContactManualTakeoverAtomically({
      updateId: 51,
      ownerId: "owner-1",
      contactId: "contact-1",
      chatId: 1001
    });
    expect(takeover.outcome).toBe("UPDATED");
    if (takeover.outcome === "UPDATED") {
      expect(takeover.isPaused).toBe(true);
      expect(takeover.outboxEventIds).toHaveLength(2);
    }
    expect(state.lockOrder).toEqual([
      "owner_tg:1001",
      "biz_conn:tg-a",
      "biz_conn:tg-b"
    ]);
    expect(state.bursts.every((b) => b.status === "CANCELLED_BY_OWNER")).toBe(true);

    // 3. Duplicate callback deduplicated
    const dup = await repo.setContactManualTakeoverAtomically({
      updateId: 51,
      ownerId: "owner-1",
      contactId: "contact-1",
      chatId: 1001
    });
    expect(dup).toEqual({ outcome: "DEDUPLICATED" });

    // 4. Immediate resume resets isPaused=false, pausedUntil=null, bursts=IDLE with incremented generations
    const resume = await repo.resumeContactAiAtomically({
      updateId: 52,
      ownerId: "owner-1",
      contactId: "contact-1",
      chatId: 1001
    });
    expect(resume.outcome).toBe("UPDATED");
    expect(state.contact.isPaused).toBe(false);
    expect(state.contact.pausedUntil).toBeNull();
    expect(state.bursts.every((b) => b.status === "IDLE")).toBe(true);
    expect(state.bursts.map((b) => b.generation)).toEqual([4, 6]);
  });

  it("Bot A /contacts lists contacts without Telegram IDs and dispatches DO cancellation on takeover", async () => {
    const sentNotifications: Array<Record<string, unknown>> = [];
    const dispatchWithQueueFallback = vi.fn(async () => "DELIVERED");
    const dispatchNotification = vi.fn(async () => ({ ok: true }));

    const ownerRepo = {
      findByTelegramUserId: vi.fn(async () => makeOwner()),
      updateSettingsAtomically: vi.fn(async (input) => {
        sentNotifications.push(input.notification.payloadJson);
        return {
          deduplicated: false,
          owner: makeOwner(),
          notificationId: "notif-list-1"
        };
      })
    } as unknown as OwnerRepository;

    const contactControlRepo: ContactControlRepository = {
      listContactsForOwner: vi.fn(async () => [
        {
          id: "contact-1",
          displayName: "Sarah",
          username: "sarah_k",
          isPaused: false,
          updatedAt: new Date()
        }
      ]),
      setContactManualTakeoverAtomically: vi.fn(async () => ({
        outcome: "UPDATED" as const,
        contactId: "contact-1",
        isPaused: true,
        outboxEventIds: ["outbox-cancel-1", "outbox-cancel-2"],
        notificationId: "notif-takeover-1"
      })),
      resumeContactAiAtomically: vi.fn(async () => ({
        outcome: "UPDATED" as const,
        contactId: "contact-1",
        isPaused: false,
        outboxEventIds: [],
        notificationId: "notif-resume-1"
      }))
    };

    const service = new ConfigBotService({
      env: makeEnv(),
      ownerRepo,
      connectionRepo: {
        listByOwnerId: vi.fn(async () => [
          {
            id: "conn-1",
            ownerId: "owner-1",
            telegramUserId: 555,
            telegramConnectionId: "tg-conn-1",
            userChatId: 555,
            status: "ACTIVE",
            isEnabled: true,
            assistantEnabled: true,
            label: null,
            rightsJson: {
              canReply: true,
              canReadMessages: true,
              canDeleteSentMessages: false,
              canDeleteAllMessages: false
            },
            lastConnectionUpdateId: 1
          }
        ])
      } as unknown as BusinessConnectionRepository,
      notificationRepo: {} as NotificationRepository,
      notificationDispatcher: { dispatchNotification } as never,
      pendingReplayService: {} as never,
      telegramGateway: {
        answerCallbackQuery: vi.fn(async () => {})
      } as unknown as TelegramGateway,
      contactControlRepo,
      outboxDispatcher: { dispatchWithQueueFallback },
      waitUntil: (p) => {
        void p;
      }
    });

    await service.handleUpdate({
      update_id: 70,
      message: {
        message_id: 700,
        from: { id: 1001, first_name: "Alex" },
        chat: { id: 1001, type: "private" },
        date: 1700000700,
        text: "/contacts"
      }
    });
    const listText = String(sentNotifications[0]?.text ?? "");
    expect(listText).toContain("<b>Sarah (@sarah_k)</b> — 🟢 AI Active");
    expect(listText).not.toContain("2002");

    await service.handleUpdate({
      update_id: 71,
      callback_query: {
        id: "cb-71",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "contact:takeover:contact-1",
        message: { message_id: 701, chat: { id: 1001, type: "private" }, date: 1700000701 }
      }
    });
    expect(dispatchWithQueueFallback).toHaveBeenCalledTimes(2);
    expect(dispatchNotification).toHaveBeenCalledWith("notif-takeover-1");
  });

  it("blocks leased SEND_DRAFT when takeover is active and blocks stale DO enqueue/alarms", async () => {
    // 1. DraftSendService blocks send when authorizeDraftSendAtomically returns CANCELLED_INELIGIBLE
    const sendBusinessMessage = vi.fn();
    const draftSendService = new DraftSendService(
      {
        authorizeDraftSendAtomically: vi.fn(async () => ({
          outcome: "CANCELLED_INELIGIBLE" as const,
          cancelNotificationId: null
        }))
      } as unknown as DraftSendRepository,
      { sendBusinessMessage } as unknown as TelegramGateway
    );
    const sendResult = await draftSendService.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "lease-1",
      draftId: "draft-1"
    });
    expect(sendResult).toBe("CANCELLED_INELIGIBLE");
    expect(sendBusinessMessage).not.toHaveBeenCalled();

    // 2. ChatBurstCoordinator cancels alarm and ignores stale generation enqueue
    const rows = new Map<string, Record<string, unknown>>();
    const seen = new Set<string>();
    let alarmAt: number | null = null;
    const coord = new ChatBurstCoordinator(
      {
        exec: ((q: string, ...b: unknown[]) => {
          if (q.includes("CREATE TABLE")) return { toArray: () => [], rowsWritten: 0 };
          if (q.includes("FROM burst_state")) {
            const r = rows.get("state");
            return { toArray: () => (r ? [r] : []), rowsWritten: 0 };
          }
          if (q.includes("FROM seen_events")) {
            return { toArray: () => (seen.has(String(b[0])) ? [{ outbox_event_id: b[0] }] : []), rowsWritten: 0 };
          }
          if (q.includes("INSERT INTO seen_events")) {
            seen.add(String(b[0]));
            return { toArray: () => [], rowsWritten: 1 };
          }
          if (q.includes("INSERT INTO burst_state") || q.includes("UPDATE burst_state")) {
            const current = rows.get("state") ?? {};
            if (q.includes("CANCELLED")) {
              rows.set("state", {
                ...current,
                status: "IDLE",
                generation: 2,
                terminal_reason: "CANCELLED"
              });
            } else {
              rows.set("state", {
                owner_id: b[0],
                business_connection_id: b[1],
                contact_id: b[2],
                status: "PENDING_BURST",
                generation: b[3]
              });
            }
            return { toArray: () => [], rowsWritten: 1 };
          }
          return { toArray: () => [], rowsWritten: 0 };
        }) as never,
        transaction: (fn) => fn()
      },
      {
        getAlarm: async () => alarmAt,
        setAlarm: async (t: number) => {
          alarmAt = t;
        },
        deleteAlarm: async () => {
          alarmAt = null;
        }
      },
      { claimForProcessing: vi.fn(), getAuthoritativeBurstState: vi.fn() } as never,
      { handle: vi.fn() },
      () => 1000
    );

    await coord.handleCancel({
      outboxEventId: "outbox-cancel",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      generation: 2,
      cancelledAtMs: 1000
    });
    expect(alarmAt).toBeNull();

    const staleEnqueue = await coord.handleEnqueueContactMessage({
      outboxEventId: "outbox-old-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      messageId: "m-old",
      generation: 1,
      receivedAtMs: 900,
      burstStartedAtMs: 900,
      scheduledReplyAtMs: 6900,
      maxWaitAtMs: 45900,
      isUrgent: false
    });
    expect(staleEnqueue.outcome).toBe("ACCEPTED");
    expect(alarmAt).toBeNull();
  });

  it("OWNER_MANUAL cancels bursts and emits OWNER_MANUAL events across multiple business connections in deterministic lock order", async () => {
    const state = {
      processed: new Set<string>(),
      owner: {
        id: "owner-1",
        telegramUserId: 1001,
        configChatId: 1001,
        status: "ACTIVE",
        burstWindowSec: 6,
        maxWaitSec: 45,
        autoPauseOnOwnerReplyMin: 30,
        urgentKeywords: [] as string[]
      },
      conns: [
        {
          id: "conn-b",
          ownerId: "owner-1",
          telegramUserId: 1001,
          telegramConnectionId: "tg-conn-b",
          status: "ACTIVE",
          isEnabled: true,
          assistantEnabled: true,
          rightsJson: { canReply: true }
        },
        {
          id: "conn-a",
          ownerId: "owner-1",
          telegramUserId: 1001,
          telegramConnectionId: "tg-conn-a",
          status: "ACTIVE",
          isEnabled: true,
          assistantEnabled: true,
          rightsJson: { canReply: true }
        }
      ],
      contact: {
        id: "contact-sarah",
        ownerId: "owner-1",
        telegramChatId: 2002,
        displayName: "Sarah",
        username: "sarah_k",
        isPaused: false,
        pausedUntil: null as Date | null
      },
      bursts: [
        {
          id: "burst-a",
          ownerId: "owner-1",
          businessConnectionId: "conn-a",
          contactId: "contact-sarah",
          status: "PENDING_BURST",
          generation: 3
        },
        {
          id: "burst-b",
          ownerId: "owner-1",
          businessConnectionId: "conn-b",
          contactId: "contact-sarah",
          status: "PENDING_BURST",
          generation: 7
        }
      ],
      outboxEvents: [] as Array<Record<string, unknown>>,
      lockOrder: [] as string[]
    };

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (q: unknown) => {
          const s = JSON.stringify(q);
          const m = s.match(/(owner_tg:[^"\\]+|biz_conn:[^"\\]+)/);
          if (m?.[1]) state.lockOrder.push(m[1]);
          return { rows: [] };
        }),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn((cond: unknown) => {
              const run = async () => {
                const params = extractParams(cond);
                if (table === businessConnections) {
                  if (params.includes("tg-conn-a")) {
                    return [state.conns[1]!];
                  }
                  return [...state.conns].sort((a, b) =>
                    a.telegramConnectionId.localeCompare(b.telegramConnectionId)
                  );
                }
                if (table === owners) return [state.owner];
                if (table === conversationBursts) return state.bursts;
                if (table === contacts) return [state.contact];
                return [];
              };
              return {
                for: vi.fn(run),
                orderBy: vi.fn(() => ({
                  for: vi.fn(run),
                  then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                    run().then(res, rej)
                })),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        })),
        insert: vi.fn((table: unknown) => ({
          values: vi.fn((vals: Record<string, unknown>) => {
            const onConflictDoUpdate = vi.fn(() => ({
              returning: vi.fn(async () => (table === contacts ? [state.contact] : []))
            }));
            const onConflictDoNothing = vi.fn(() => {
              const exec = async () => {
                if (table === processedUpdates) {
                  const key = `${String(vals.botType)}:${String(vals.telegramUpdateId)}`;
                  if (state.processed.has(key)) return [];
                  state.processed.add(key);
                  return [{ telegramUpdateId: vals.telegramUpdateId }];
                }
                if (table === messages) return [{ id: "msg-manual-multi" }];
                return [];
              };
              return {
                returning: vi.fn(exec),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  exec().then(res, rej)
              };
            });
            const returning = vi.fn(async () => {
              if (table === outboxEvents) {
                const row = { id: `outbox-multi-${state.outboxEvents.length + 1}`, ...vals };
                state.outboxEvents.push(row);
                return [{ id: row.id }];
              }
              return [];
            });
            return {
              onConflictDoUpdate,
              onConflictDoNothing,
              returning,
              then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                returning().then(res, rej)
            };
          })
        })),
        update: vi.fn((table: unknown) => ({
          set: vi.fn((vals: Record<string, unknown>) => ({
            where: vi.fn((cond: unknown) => {
              const run = async () => {
                if (table === contacts) Object.assign(state.contact, vals);
                if (table === conversationBursts) {
                  const id = extractParams(cond)[0];
                  const b = state.bursts.find((x) => x.id === id);
                  if (b) {
                    b.status = String(vals.status);
                    b.generation += 1;
                    return [{ generation: b.generation }];
                  }
                }
                return [];
              };
              return {
                returning: vi.fn(run),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        }))
      };
      return fn(tx as never);
    });

    const ingestRepo = new DrizzleIngestRepository("postgres://unused");
    const res = await ingestRepo.ingestBusinessMessageAtomically({
      updateId: 801,
      businessBotId: 999999,
      message: {
        message_id: 801,
        business_connection_id: "tg-conn-a",
        from: { id: 1001, first_name: "Alex" },
        chat: { id: 2002, type: "private", first_name: "Sarah" },
        date: 1700000801,
        text: "Manual reply on conn A"
      }
    });

    expect(state.lockOrder).toEqual([
      "owner_tg:1001",
      "biz_conn:tg-conn-a",
      "biz_conn:tg-conn-b"
    ]);
    expect(state.bursts.every((b) => b.status === "CANCELLED_BY_OWNER")).toBe(true);
    expect(state.bursts.map((b) => b.generation)).toEqual([4, 8]);
    expect(res.outboxEventIds).toEqual(["outbox-multi-1", "outbox-multi-2"]);
    expect(state.outboxEvents).toHaveLength(2);
  });

  it("DrizzleDraftSendRepository.authorizeDraftSendAtomically rejects leased SEND_DRAFT when contact is in Manual Takeover (isPaused=true)", async () => {
    const outboxRow = {
      id: "outbox-1",
      ownerId: "owner-1",
      contactId: "contact-1",
      businessConnectionId: "conn-1",
      replyDraftId: "draft-1",
      eventType: "SEND_DRAFT",
      leaseToken: "lease-1",
      status: "PENDING",
      attempts: 0,
      lastError: null as string | null
    };
    const draftRow = {
      id: "draft-1",
      ownerId: "owner-1",
      contactId: "contact-1",
      businessConnectionId: "conn-1",
      status: "READY_TO_SEND",
      originMode: "AUTO",
      staleReason: null as string | null,
      leaseUntil: null as Date | null,
      leaseToken: null as string | null,
      attemptCount: 0
    };
    const ownerRow = { id: "owner-1", status: "ACTIVE", replyMode: "AUTO", configChatId: 1001 };
    const connRow = {
      id: "conn-1",
      status: "ACTIVE",
      isEnabled: true,
      assistantEnabled: true,
      rightsJson: { canReply: true }
    };
    const contactRow = { id: "contact-1", isPaused: true, pausedUntil: null };
    const convRow = { lastIncomingCustomerMsgAt: new Date() };

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (q: unknown) => {
          if (JSON.stringify(q).includes("clock_timestamp")) {
            return { rows: [{ now_ms: Date.now() }] };
          }
          return { rows: [] };
        }),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn(() => {
              const run = async () => {
                if (table === outboxEvents) return [outboxRow];
                if (table === replyDrafts) return [draftRow];
                if (table === owners) return [ownerRow];
                if (table === businessConnections) return [connRow];
                if (table === contacts) return [contactRow];
                if (table === connectionConversations) return [convRow];
                return [];
              };
              return {
                for: vi.fn(run),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        })),
        update: vi.fn((table: unknown) => ({
          set: vi.fn((vals: Record<string, unknown>) => ({
            where: vi.fn(() => {
              const run = async () => {
                if (table === replyDrafts) Object.assign(draftRow, vals);
                if (table === outboxEvents) Object.assign(outboxRow, vals);
                return [];
              };
              return {
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        }))
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftSendRepository("postgres://unused");
    const res = await repo.authorizeDraftSendAtomically({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "lease-1",
      draftId: "draft-1",
      sendLeaseToken: "send-lease-1",
      leaseDurationSec: 30
    });

    expect(res.outcome).toBe("CANCELLED_INELIGIBLE");
    expect(draftRow.status).toBe("CANCELLED_STALE");
    expect(draftRow.staleReason).toBe("contact_paused");
    expect(outboxRow.status).toBe("CANCELLED");
    expect(outboxRow.lastError).toBe("contact_paused");
  });

  it("DrizzleDraftGenerationRepository.approveDraftAtomically rejects pending draft approval when contact is in Manual Takeover (isPaused=true)", async () => {
    const draftRow = {
      id: "draft-1",
      ownerId: "owner-1",
      contactId: "contact-1",
      businessConnectionId: "conn-1",
      status: "PENDING_APPROVAL",
      staleReason: null as string | null
    };
    const ownerRow = { id: "owner-1", status: "ACTIVE", telegramUserId: 1001 };
    const connRow = {
      id: "conn-1",
      status: "ACTIVE",
      isEnabled: true,
      assistantEnabled: true,
      rightsJson: { canReply: true }
    };
    const contactRow = { id: "contact-1", isPaused: true, pausedUntil: null };
    const convRow = { lastIncomingCustomerMsgAt: new Date() };
    const insertedOutbox: Array<Record<string, unknown>> = [];

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (q: unknown) => {
          if (JSON.stringify(q).includes("clock_timestamp")) {
            return { rows: [{ now_ms: Date.now() }] };
          }
          return { rows: [] };
        }),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn(() => {
              const run = async () => {
                if (table === replyDrafts) return [draftRow];
                if (table === owners) return [ownerRow];
                if (table === businessConnections) return [connRow];
                if (table === contacts) return [contactRow];
                if (table === connectionConversations) return [convRow];
                return [];
              };
              return {
                for: vi.fn(run),
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        })),
        insert: vi.fn((table: unknown) => ({
          values: vi.fn((vals: Record<string, unknown>) => {
            const onConflictDoNothing = vi.fn(() => ({
              returning: vi.fn(async () => {
                if (table === processedUpdates) return [{ telegramUpdateId: vals.telegramUpdateId }];
                if (table === configNotifications) return [{ id: "notif-rej-1" }];
                if (table === outboxEvents) {
                  insertedOutbox.push(vals);
                  return [{ id: "outbox-unexpected" }];
                }
                return [];
              })
            }));
            return {
              onConflictDoNothing,
              returning: vi.fn(async () => {
                if (table === outboxEvents) {
                  insertedOutbox.push(vals);
                  return [{ id: "outbox-unexpected" }];
                }
                return [];
              })
            };
          })
        })),
        update: vi.fn((table: unknown) => ({
          set: vi.fn((vals: Record<string, unknown>) => ({
            where: vi.fn(() => {
              const run = async () => {
                if (table === replyDrafts) Object.assign(draftRow, vals);
                return [];
              };
              return {
                then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
                  run().then(res, rej)
              };
            })
          }))
        }))
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://unused");
    const res = await repo.approveDraftAtomically({
      updateId: 901,
      ownerId: "owner-1",
      draftId: "draft-1",
      notification: {
        chatId: 1001,
        idempotencyKey: "cfg:901:APPROVE",
        kind: "SEND_MESSAGE",
        payloadJson: { text: "Approved" }
      }
    });

    expect(res.outcome).toBe("CANCELLED_INELIGIBLE");
    expect(draftRow.status).toBe("CANCELLED_STALE");
    expect(draftRow.staleReason).toBe("contact_paused");
    expect(insertedOutbox).toHaveLength(0);
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  burstMessages,
  businessConnections,
  configNotifications,
  contacts,
  conversationBriefs,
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
import { DrizzleConversationBriefRepository } from "../../src/db/repositories/brief-repo.js";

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

function extractConditionParams(
  cond: unknown,
  out: unknown[] = []
): unknown[] {
  if (!cond || typeof cond !== "object") return out;
  const obj = cond as { value?: unknown; queryChunks?: unknown[] };
  if ("value" in obj && !(obj as { encoder?: unknown }).encoder) {
    // Param or raw
  }
  if ((obj as { constructor?: { name?: string } }).constructor?.name === "Param") {
    out.push((obj as { value: unknown }).value);
    return out;
  }
  if (Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) {
      extractConditionParams(c, out);
    }
  }
  return out;
}

interface HarnessState {
  owner: {
    id: string;
    telegramUserId: number;
    status: "ACTIVE" | "PAUSED";
    replyMode: "APPROVAL" | "AUTO";
    burstWindowSec: number;
    maxWaitSec: number;
  };
  conn: {
    id: string;
    ownerId: string;
    telegramConnectionId: string;
    status: "ACTIVE" | "DISABLED";
    isEnabled: boolean;
    assistantEnabled: boolean;
    rightsJson: { canReply: boolean };
  };
  contacts: Array<{
    id: string;
    ownerId: string;
    displayName: string | null;
    username: string | null;
    isPaused: boolean;
    pausedUntil: Date | null;
  }>;
  briefs: Array<{
    id: string;
    ownerId: string;
    businessConnectionId: string | null;
    contactId: string | null;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
    status: "ARMED" | "PENDING_CONFIRMATION" | "ACTIVE" | "CANCELLED" | "EXPIRED";
    claimedByMessageId: string | null;
    claimedAt: Date | null;
    confirmationExpiresAt: Date | null;
    expiresAt: Date;
    cancelledAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
  messages: Array<{
    id: string;
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO" | "AMBIGUOUS";
    text: string | null;
    isDeleted: boolean;
    sentAt: Date;
    createdAt: Date;
  }>;
  replyDrafts: Array<{
    id: string;
    ownerId: string;
    contactId: string;
    createdAt: Date;
  }>;
  processedUpdates: Set<string>;
  bursts: Array<Record<string, unknown>>;
  burstMessages: Array<Record<string, unknown>>;
  outboxEvents: Array<Record<string, unknown>>;
  notifications: Array<Record<string, unknown>>;
  auditLogs: Array<Record<string, unknown>>;
}

function setupRepoHarness(state: HarnessState) {
  vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
    const tx = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          const makeQuery = (cond: unknown) => {
            const run = async (): Promise<unknown[]> => {
              const sqlText = extractSqlStrings(cond);
              const params = extractConditionParams(cond);

              if (table === owners) {
                return [state.owner];
              }
              if (table === businessConnections) {
                return [state.conn];
              }
              if (table === conversationBriefs) {
                if (sqlText.includes("ACTIVE") && !params.includes(state.briefs[0]?.id)) {
                  return state.briefs.filter((b) => b.status === "ACTIVE");
                }
                return state.briefs.filter((b) =>
                  params.length > 0 ? params.includes(b.id) : true
                );
              }
              if (table === messages) {
                // 1) Claimed opener lookup by id
                if (sqlText.includes("OWNER_MANUAL") || params.some((p) => state.messages.some((m) => m.id === p))) {
                  const targetId = params.find((p) =>
                    state.messages.some((m) => m.id === p)
                  );
                  return state.messages.filter(
                    (m) =>
                      m.id === targetId &&
                      m.ownerId === state.owner.id &&
                      m.businessConnectionId === state.conn.id &&
                      m.contactId === state.briefs[0]?.contactId &&
                      m.senderRole === "OWNER_MANUAL"
                  );
                }
                // 2) Pending incoming CONTACT messages strictly after claimedMsg.createdAt
                const contactId = state.briefs[0]?.contactId;
                const cutoff = params.find((p) => p instanceof Date) as
                  | Date
                  | undefined;
                return state.messages
                  .filter(
                    (m) =>
                      m.ownerId === state.owner.id &&
                      m.businessConnectionId === state.conn.id &&
                      m.contactId === contactId &&
                      m.senderRole === "CONTACT" &&
                      !m.isDeleted &&
                      (!cutoff || m.createdAt.getTime() > cutoff.getTime())
                  )
                  .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
              }
              if (table === replyDrafts) {
                const contactId = state.briefs[0]?.contactId;
                const cutoff = params.find((p) => p instanceof Date) as
                  | Date
                  | undefined;
                return state.replyDrafts.filter(
                  (d) =>
                    d.ownerId === state.owner.id &&
                    d.contactId === contactId &&
                    (!cutoff || d.createdAt.getTime() > cutoff.getTime())
                );
              }
              return [];
            };

            return {
              for: vi.fn(run),
              limit: vi.fn(run),
              orderBy: vi.fn(run),
              then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
                run().then(resolve, reject)
            };
          };

          return {
            where: vi.fn((cond: unknown) => makeQuery(cond))
          };
        })
      })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((vals: Record<string, unknown>) => {
          const onConflictDoUpdate = vi.fn(() => ({
            returning: vi.fn(async () => {
              if (table === conversationBursts) {
                const gen = state.bursts.length + 1;
                const row = { id: `burst-${gen}`, generation: gen, ...vals };
                state.bursts.push(row);
                return [{ id: row.id, generation: gen }];
              }
              return [];
            })
          }));

          const onConflictDoNothing = vi.fn(() => {
            const exec = async () => {
              if (table === processedUpdates) {
                const key = `${String(vals.botType)}:${String(vals.telegramUpdateId)}`;
                if (state.processedUpdates.has(key)) return [];
                state.processedUpdates.add(key);
                return [{ telegramUpdateId: vals.telegramUpdateId }];
              }
              if (table === configNotifications) {
                const row = { id: `notif-${state.notifications.length + 1}`, ...vals };
                state.notifications.push(row);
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
              then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
                exec().then(resolve, reject)
            };
          });

          const execPlain = async () => {
            if (table === outboxEvents) {
              const row = { id: `outbox-${state.outboxEvents.length + 1}`, ...vals };
              state.outboxEvents.push(row);
              return [{ id: row.id }];
            }
            if (table === auditLogs) {
              state.auditLogs.push(vals);
              return [];
            }
            return [];
          };

          return {
            onConflictDoUpdate,
            onConflictDoNothing,
            returning: vi.fn(execPlain),
            then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
              execPlain().then(resolve, reject)
          };
        })
      })),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((vals: Record<string, unknown>) => ({
          where: vi.fn((_cond: unknown) => {
            const run = async () => {
              if (table === conversationBriefs && state.briefs[0]) {
                Object.assign(state.briefs[0], vals);
                return [state.briefs[0]];
              }
              if (table === contacts) {
                const c = state.contacts.find((x) => x.id === state.briefs[0]?.contactId);
                if (c) {
                  Object.assign(c, vals);
                  return [c];
                }
              }
              return [];
            };
            return {
              returning: vi.fn(run),
              then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
                run().then(resolve, reject)
            };
          })
        }))
      }))
    };

    return fn(tx as never);
  });
}

function baseState(): HarnessState {
  const t0 = new Date("2026-12-18T10:00:00Z");
  const tOpener = new Date("2026-12-18T10:05:00Z");
  return {
    owner: {
      id: "owner-1",
      telegramUserId: 1001,
      status: "ACTIVE",
      replyMode: "APPROVAL",
      burstWindowSec: 6,
      maxWaitSec: 45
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
    contacts: [
      {
        id: "contact-sarah",
        ownerId: "owner-1",
        displayName: "Sarah",
        username: "sarah_k",
        isPaused: false,
        pausedUntil: new Date("2026-12-18T10:35:00Z")
      },
      {
        id: "contact-other",
        ownerId: "owner-1",
        displayName: "Other",
        username: null,
        isPaused: false,
        pausedUntil: new Date("2026-12-18T10:35:00Z")
      }
    ],
    briefs: [
      {
        id: "brief-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-sarah",
        goal: "Flirt",
        desiredStyle: "playful",
        backgroundContext: "University",
        boundaries: "Not pushy",
        status: "PENDING_CONFIRMATION",
        claimedByMessageId: "msg-opener",
        claimedAt: null,
        confirmationExpiresAt: new Date(Date.now() + 10 * 60_000),
        expiresAt: new Date(Date.now() + 20 * 60 * 60_000),
        cancelledAt: null,
        createdAt: t0,
        updatedAt: t0
      }
    ],
    messages: [
      {
        id: "msg-opener",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-sarah",
        telegramMessageId: 10,
        senderRole: "OWNER_MANUAL",
        text: "Hey Sarah!",
        isDeleted: false,
        sentAt: tOpener,
        createdAt: tOpener
      }
    ],
    replyDrafts: [],
    processedUpdates: new Set(),
    bursts: [],
    burstMessages: [],
    outboxEvents: [],
    notifications: [],
    auditLogs: []
  };
}

describe("DrizzleConversationBriefRepository — Milestone 2 Direct Repository Tests", () => {
  it("resumes an early reply received after the manual opener, clears pause, and ignores pre-opener & other-contact messages", async () => {
    const state = baseState();
    // Pre-opener message from Sarah (after brief.createdAt, BEFORE msg-opener.createdAt)
    state.messages.push({
      id: "msg-pre-opener",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      telegramMessageId: 9,
      senderRole: "CONTACT",
      text: "Old pre-opener message",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:02:00Z"),
      createdAt: new Date("2026-12-18T10:02:00Z")
    });
    // Message from another contact after opener
    state.messages.push({
      id: "msg-other-contact",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-other",
      telegramMessageId: 11,
      senderRole: "CONTACT",
      text: "Wrong contact reply",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:06:00Z"),
      createdAt: new Date("2026-12-18T10:06:00Z")
    });
    // Genuine early reply from Sarah AFTER msg-opener
    state.messages.push({
      id: "msg-sarah-reply",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      telegramMessageId: 12,
      senderRole: "CONTACT",
      text: "Hey! How are you?",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:06:10Z"),
      createdAt: new Date("2026-12-18T10:06:10Z")
    });

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const res = await repo.confirmBriefCandidateAtomically({
      updateId: 100,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(res.outcome).toBe("ACTIVATED");
    if (res.outcome === "ACTIVATED") {
      expect(res.resumedOutboxEventId).toBe("outbox-1");
    }
    expect(state.briefs[0]!.status).toBe("ACTIVE");
    expect(state.contacts[0]!.pausedUntil).toBeNull();
    expect(state.contacts[1]!.pausedUntil).not.toBeNull();
    expect(state.burstMessages).toHaveLength(1);
    expect(state.burstMessages[0]!.messageId).toBe("msg-sarah-reply");
    expect(state.outboxEvents).toHaveLength(1);
    expect(state.outboxEvents[0]!.contactId).toBe("contact-sarah");
  });

  it("does not resume if a reply draft already exists after the manual opener", async () => {
    const state = baseState();
    state.messages.push({
      id: "msg-sarah-reply",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      telegramMessageId: 12,
      senderRole: "CONTACT",
      text: "Hey!",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:06:10Z"),
      createdAt: new Date("2026-12-18T10:06:10Z")
    });
    state.replyDrafts.push({
      id: "draft-existing",
      ownerId: "owner-1",
      contactId: "contact-sarah",
      createdAt: new Date("2026-12-18T10:06:20Z")
    });

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const res = await repo.confirmBriefCandidateAtomically({
      updateId: 101,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(res.outcome).toBe("ACTIVATED");
    if (res.outcome === "ACTIVATED") {
      expect(res.resumedOutboxEventId).toBeNull();
    }
    expect(state.outboxEvents).toHaveLength(0);
  });

  it("handles missing or mismatched claimedByMessageId safely without resuming or falling back to brief.createdAt", async () => {
    const state = baseState();
    state.briefs[0]!.claimedByMessageId = "msg-does-not-exist";
    state.messages.push({
      id: "msg-sarah-reply",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      telegramMessageId: 12,
      senderRole: "CONTACT",
      text: "Hey!",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:06:10Z"),
      createdAt: new Date("2026-12-18T10:06:10Z")
    });

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const res = await repo.confirmBriefCandidateAtomically({
      updateId: 102,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(res.outcome).toBe("ACTIVATED");
    if (res.outcome === "ACTIVATED") {
      expect(res.resumedOutboxEventId).toBeNull();
    }
    expect(state.outboxEvents).toHaveLength(0);
    expect(state.auditLogs).toContainEqual(
      expect.objectContaining({
        action: "CONVERSATION_BRIEF_EARLY_REPLY_SKIPPED_CLAIMED_MSG_MISMATCH"
      })
    );
  });

  it("deduplicates repeated confirmation callbacks without creating duplicate burst or outbox work", async () => {
    const state = baseState();
    state.messages.push({
      id: "msg-sarah-reply",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      telegramMessageId: 12,
      senderRole: "CONTACT",
      text: "Hey!",
      isDeleted: false,
      sentAt: new Date("2026-12-18T10:06:10Z"),
      createdAt: new Date("2026-12-18T10:06:10Z")
    });

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const first = await repo.confirmBriefCandidateAtomically({
      updateId: 103,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });
    const second = await repo.confirmBriefCandidateAtomically({
      updateId: 103,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(first.outcome).toBe("ACTIVATED");
    expect(second.outcome).toBe("DEDUPLICATED");
    expect(state.outboxEvents).toHaveLength(1);
    expect(state.bursts).toHaveLength(1);
  });

  it("declining returns brief to ARMED without activating it or clearing contact pause", async () => {
    const state = baseState();
    const originalPausedUntil = state.contacts[0]!.pausedUntil;

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const res = await repo.declineBriefCandidateAtomically({
      updateId: 104,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(res.outcome).toBe("DECLINED");
    expect(state.briefs[0]!.status).toBe("ARMED");
    expect(state.briefs[0]!.businessConnectionId).toBeNull();
    expect(state.briefs[0]!.contactId).toBeNull();
    expect(state.briefs[0]!.claimedByMessageId).toBeNull();
    expect(state.briefs[0]!.confirmationExpiresAt).toBeNull();
    expect(state.contacts[0]!.pausedUntil).toEqual(originalPausedUntil);
  });

  it("explicitly clears Manual Takeover (isPaused=false, pausedUntil=null) when confirming a Wingman brief", async () => {
    const state = baseState();
    state.contacts[0]!.isPaused = true;
    state.contacts[0]!.pausedUntil = new Date("2026-12-18T10:35:00Z");

    setupRepoHarness(state);
    const repo = new DrizzleConversationBriefRepository("postgres://unused");

    const res = await repo.confirmBriefCandidateAtomically({
      updateId: 105,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });

    expect(res.outcome).toBe("ACTIVATED");
    expect(state.briefs[0]!.status).toBe("ACTIVE");
    expect(state.contacts[0]!.isPaused).toBe(false);
    expect(state.contacts[0]!.pausedUntil).toBeNull();
  });
});

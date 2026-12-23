import { describe, expect, it, vi } from "vitest";
import {
  businessConnections,
  conversationBursts,
  outboxEvents,
  owners,
  processedUpdates
} from "../../src/db/schema.js";

const mockLockState = vi.hoisted(() => ({
  locks: [] as string[],
  burstRowLockSeen: false
}));

function extractSqlStrings(chunk: unknown): string {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string" || typeof chunk === "number") {
    return String(chunk);
  }
  if (typeof chunk === "object") {
    const obj = chunk as {
      value?: unknown;
      queryChunks?: unknown[];
    };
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
import { DrizzleIngestRepository } from "../../src/db/repositories/ingest-repo.js";
import { DrizzleOutboxRepository } from "../../src/db/repositories/outbox-repo.js";
import { DrizzleOwnerRepository } from "../../src/db/repositories/owner-repo.js";

function createRecorderTx(tableRows: Record<string, unknown[]>) {
  const makeSelectChain = (table: unknown) => {
    const rows =
      table === businessConnections
        ? tableRows.businessConnections ?? []
        : table === owners
          ? tableRows.owners ?? []
          : table === conversationBursts
            ? tableRows.conversationBursts ?? []
            : [];

    const result = Promise.resolve(rows) as Promise<unknown[]> & {
      from: (t: unknown) => ReturnType<typeof makeSelectChain>;
      where: () => typeof result;
      orderBy: () => typeof result;
      limit: () => typeof result;
      for: () => typeof result;
    };
    result.from = (t: unknown) => makeSelectChain(t);
    result.where = () => result;
    result.orderBy = () => result;
    result.limit = () => result;
    result.for = () => {
      if (table === conversationBursts) {
        mockLockState.burstRowLockSeen = true;
      }
      return result;
    };
    return result;
  };

  return {
    execute: vi.fn(async (sqlObj: unknown) => {
      const rendered = extractSqlStrings(sqlObj);
      const ownerMatch = rendered.match(/owner_tg:[^\s)'",]+/);
      const connMatch = rendered.match(/biz_conn:[^\s)'",]+/);
      if (ownerMatch) mockLockState.locks.push(ownerMatch[0]);
      if (connMatch) mockLockState.locks.push(connMatch[0]);
      return { rows: [] };
    }),
    select: () => ({
      from: (table: unknown) => makeSelectChain(table)
    }),
    insert: (table: unknown) => ({
      values: () => {
        const ret = Promise.resolve([]) as unknown as Promise<unknown[]> & {
          onConflictDoNothing: () => typeof ret;
          onConflictDoUpdate: () => typeof ret;
          returning: () => Promise<unknown[]>;
        };
        ret.onConflictDoNothing = () => ret;
        ret.onConflictDoUpdate = () => ret;
        ret.returning = async () => {
          if (table === processedUpdates) {
            return [{ telegramUpdateId: 1001 }];
          }
          if (table === businessConnections) {
            return tableRows.insertedConnections ?? [{ id: "conn-uuid-1" }];
          }
          if (table === outboxEvents) {
            return [{ id: "outbox-1" }];
          }
          if (table === conversationBursts) {
            return [{ generation: 1 }];
          }
          return [{ id: "row-1" }];
        };
        return ret;
      }
    }),
    update: (table: unknown) => ({
      set: () => ({
        where: () => {
          if (table === conversationBursts) {
            mockLockState.burstRowLockSeen = true;
          }
          const ret = Promise.resolve([]) as unknown as Promise<unknown[]> & {
            returning: () => Promise<unknown[]>;
          };
          ret.returning = async () => {
            if (table === outboxEvents) {
              return tableRows.claimedOutbox ?? [];
            }
            if (table === conversationBursts) {
              return [];
            }
            return [];
          };
          return ret;
        }
      })
    }),
    delete: () => ({
      where: async () => []
    })
  };
}

describe("Canonical advisory lock acquisition order (Phase 3A.2)", () => {
  it("ingestBusinessConnectionAtomically acquires owner_tg -> biz_conn", async () => {
    mockLockState.locks = [];
    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = createRecorderTx({
        owners: [{ id: "owner-1", status: "ACTIVE" }],
        businessConnections: []
      });
      return fn(tx as never);
    });

    const repo = new DrizzleIngestRepository("postgres://example");
    await repo.ingestBusinessConnectionAtomically(1001, {
      id: "tg-conn-1",
      user: { id: 999, is_bot: false, first_name: "Owner" },
      user_chat_id: 999,
      date: 1_700_000_000,
      is_enabled: true,
      rights: {
        can_reply: true,
        can_read_messages: true,
        can_delete_sent_messages: true,
        can_delete_all_messages: false
      }
    });

    expect(mockLockState.locks).toEqual(["owner_tg:999", "biz_conn:tg-conn-1"]);
  });

  it("applyBusinessMessageTx acquires owner_tg -> biz_conn -> conversation_bursts", async () => {
    mockLockState.locks = [];
    mockLockState.burstRowLockSeen = false;

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = createRecorderTx({
        businessConnections: [
          {
            id: "conn-uuid-1",
            ownerId: "owner-1",
            telegramUserId: 999,
            telegramConnectionId: "tg-conn-1",
            status: "ACTIVE",
            isEnabled: true,
            assistantEnabled: true,
            rightsJson: { canReply: true }
          }
        ],
        owners: [
          {
            id: "owner-1",
            telegramUserId: 999,
            status: "ACTIVE",
            burstWindowSec: 12,
            maxWaitSec: 45,
            autoPauseOnOwnerReplyMin: 30,
            urgentKeywords: []
          }
        ],
        conversationBursts: []
      });
      return fn(tx as never);
    });

    const repo = new DrizzleIngestRepository("postgres://example");
    await repo.ingestBusinessMessageAtomically({
      updateId: 1002,
      businessBotId: 777,
      message: {
        message_id: 55,
        date: 1_700_000_010,
        chat: { id: 222, type: "private", first_name: "Client" },
        from: { id: 222, is_bot: false, first_name: "Client" },
        business_connection_id: "tg-conn-1",
        text: "Hi there"
      }
    });

    expect(mockLockState.locks).toEqual(["owner_tg:999", "biz_conn:tg-conn-1"]);
    expect(mockLockState.burstRowLockSeen).toBe(true);
  });

  it("processConnectionChangedAtomically acquires owner_tg -> biz_conn -> conversation_bursts", async () => {
    mockLockState.locks = [];
    mockLockState.burstRowLockSeen = false;

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = createRecorderTx({
        claimedOutbox: [
          {
            id: "outbox-1",
            ownerId: "owner-1",
            businessConnectionId: "conn-uuid-1",
            eventType: "CONNECTION_CHANGED",
            payloadJson: {
              newState: { status: "DISABLED", isEnabled: false, canReply: false }
            }
          }
        ],
        owners: [{ id: "owner-1", telegramUserId: 999, configChatId: null, status: "ACTIVE" }],
        businessConnections: [{ telegramConnectionId: "tg-conn-1" }]
      });
      return fn(tx as never);
    });

    const repo = new DrizzleOutboxRepository("postgres://example");
    await repo.processConnectionChangedAtomically("outbox-1", "lease-1", 30);

    expect(mockLockState.locks).toEqual(["owner_tg:999", "biz_conn:tg-conn-1"]);
    expect(mockLockState.burstRowLockSeen).toBe(true);
  });

  it("deleteOwnerDataAtomically acquires owner_tg -> sorted biz_conn", async () => {
    mockLockState.locks = [];

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = createRecorderTx({
        owners: [{ id: "owner-1", telegramUserId: 999, configChatId: 999 }],
        businessConnections: [
          { id: "c2", telegramConnectionId: "tg-conn-b", lastConnectionUpdateId: 2 },
          { id: "c1", telegramConnectionId: "tg-conn-a", lastConnectionUpdateId: 1 }
        ]
      });
      return fn(tx as never);
    });

    const repo = new DrizzleOwnerRepository("postgres://example");
    await repo.deleteOwnerDataAtomically({ updateId: 2001, ownerId: "owner-1" });

    expect(mockLockState.locks).toEqual([
      "owner_tg:999",
      "biz_conn:tg-conn-a",
      "biz_conn:tg-conn-b"
    ]);
  });
});

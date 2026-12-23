import { describe, expect, it, vi } from "vitest";
import { contacts, learningSignals, owners } from "../../src/db/schema.js";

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
import {
  buildFeedbackIdempotencyKey,
  buildLearnScopeLockKey,
  DrizzleLearningSignalRepository
} from "../../src/db/repositories/learning-signal-repo.js";

describe("DrizzleLearningSignalRepository (Milestone 2)", () => {
  it("builds consistent lock keys and owner/contact/global idempotency keys", () => {
    expect(
      buildLearnScopeLockKey("owner-1", "contact-1", "CONTACT_ADAPTATION")
    ).toBe("learn_scope:owner-1:contact:contact-1:CONTACT_ADAPTATION");

    expect(buildLearnScopeLockKey("owner-1", null, "GLOBAL_STYLE")).toBe(
      "learn_scope:owner-1:global:GLOBAL_STYLE"
    );

    expect(() =>
      buildLearnScopeLockKey("owner-1", null, "CONTACT_ADAPTATION")
    ).toThrow(/requires a non-null contactId/);

    expect(() =>
      buildLearnScopeLockKey("owner-1", "contact-1", "GLOBAL_STYLE")
    ).toThrow(/must have contactId = null/);

    const contactKey = buildFeedbackIdempotencyKey({
      ownerId: "owner-1",
      contactId: "contact-1",
      scope: "CONTACT_ADAPTATION",
      signalType: "DRAFT_EDITED",
      sourceKey: "draft-99:upd-5"
    });
    expect(contactKey).toBe(
      "owner-1:CONTACT_ADAPTATION:contact:contact-1:DRAFT_EDITED:draft-99:upd-5"
    );

    const otherOwnerKey = buildFeedbackIdempotencyKey({
      ownerId: "owner-2",
      contactId: "contact-1",
      scope: "CONTACT_ADAPTATION",
      signalType: "DRAFT_EDITED",
      sourceKey: "draft-99:upd-5"
    });
    expect(otherOwnerKey).not.toBe(contactKey);

    const globalKey = buildFeedbackIdempotencyKey({
      ownerId: "owner-1",
      contactId: null,
      scope: "GLOBAL_STYLE",
      signalType: "OWNER_MANUAL",
      sourceKey: "profile-v2"
    });
    expect(globalKey).toBe(
      "owner-1:GLOBAL_STYLE:global:OWNER_MANUAL:profile-v2"
    );
  });

  it("acquires owner_tg -> learn_scope lock order and deduplicates repeated signals", async () => {
    const locks: string[] = [];
    const seenKeys = new Set<string>();

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          const ownerMatch = rendered.match(/owner_tg:[^\s)'",]+/);
          const scopeMatch = rendered.match(/learn_scope:[^\s)'",]+/);
          if (ownerMatch) locks.push(ownerMatch[0]);
          if (scopeMatch) locks.push(scopeMatch[0]);
          return { rows: [] };
        }),
        select: () => ({
          from: (table: unknown) => {
            const rows =
              table === owners
                ? [{ id: "owner-1", telegramUserId: 555, status: "ACTIVE" }]
                : table === contacts
                  ? [{ id: "contact-1" }]
                  : [];
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            const ret = Promise.resolve([]) as unknown as Promise<unknown[]> & {
              onConflictDoNothing: () => typeof ret;
              returning: () => Promise<unknown[]>;
            };
            ret.onConflictDoNothing = () => ret;
            ret.returning = async () => {
              if (table === learningSignals) {
                const key = String(vals.idempotencyKey);
                if (seenKeys.has(key)) {
                  return [];
                }
                seenKeys.add(key);
                return [{ id: "sig-1" }];
              }
              return [];
            };
            return ret;
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleLearningSignalRepository("postgres://example");

    const first = await repo.recordFeedbackAtomically({
      ownerId: "owner-1",
      contactId: "contact-1",
      scope: "CONTACT_ADAPTATION",
      signalType: "DRAFT_EDITED",
      sourceKey: "draft-1:upd-10",
      payloadJson: { editedText: "hey, what's up" }
    });

    expect(first).toEqual({
      inserted: true,
      idempotencyKey:
        "owner-1:CONTACT_ADAPTATION:contact:contact-1:DRAFT_EDITED:draft-1:upd-10",
      signalId: "sig-1"
    });
    expect(locks).toEqual([
      "owner_tg:555",
      "learn_scope:owner-1:contact:contact-1:CONTACT_ADAPTATION"
    ]);

    const duplicate = await repo.recordFeedbackAtomically({
      ownerId: "owner-1",
      contactId: "contact-1",
      scope: "CONTACT_ADAPTATION",
      signalType: "DRAFT_EDITED",
      sourceKey: "draft-1:upd-10",
      payloadJson: { editedText: "hey, what's up" }
    });

    expect(duplicate.inserted).toBe(false);
    expect(duplicate.signalId).toBeNull();
  });

  it("enforces owner_tg lock precondition in recordFeedbackTx and contact tenant isolation", async () => {
    const repo = new DrizzleLearningSignalRepository("postgres://example");

    const txWithoutContact = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: () => ({
        from: () => ({
          where: async () => []
        })
      })
    };

    // Missing lock context rejected
    await expect(
      repo.recordFeedbackTx(
        txWithoutContact as never,
        { ownerTelegramUserId: 0, ownerAdvisoryLockHeld: false as never },
        {
          ownerId: "owner-1",
          contactId: "contact-1",
          scope: "CONTACT_ADAPTATION",
          signalType: "DRAFT_REJECTED",
          sourceKey: "draft-1",
          payloadJson: {}
        }
      )
    ).rejects.toThrow(/requires an active owner_tg advisory lock context/);

    // Cross-tenant contact rejected
    await expect(
      repo.recordFeedbackTx(
        txWithoutContact as never,
        { ownerTelegramUserId: 555, ownerAdvisoryLockHeld: true },
        {
          ownerId: "owner-1",
          contactId: "other-owner-contact",
          scope: "CONTACT_ADAPTATION",
          signalType: "DRAFT_REJECTED",
          sourceKey: "draft-1",
          payloadJson: {}
        }
      )
    ).rejects.toThrow(/Contact other-owner-contact not found for owner owner-1/);

    // Scope/contact consistency enforced on both recordFeedbackAtomically and recordFeedbackTx
    await expect(
      repo.recordFeedbackAtomically({
        ownerId: "owner-1",
        contactId: null,
        scope: "CONTACT_ADAPTATION",
        signalType: "DRAFT_REJECTED",
        sourceKey: "draft-1",
        payloadJson: {}
      })
    ).rejects.toThrow(/CONTACT_ADAPTATION requires a non-null contactId/);

    await expect(
      repo.recordFeedbackAtomically({
        ownerId: "owner-1",
        contactId: "contact-1",
        scope: "GLOBAL_STYLE",
        signalType: "OWNER_MANUAL",
        sourceKey: "v1",
        payloadJson: {}
      })
    ).rejects.toThrow(/GLOBAL_STYLE must have contactId = null/);

    await expect(
      repo.recordFeedbackTx(
        txWithoutContact as never,
        { ownerTelegramUserId: 555, ownerAdvisoryLockHeld: true },
        {
          ownerId: "owner-1",
          contactId: "contact-1",
          scope: "GLOBAL_STYLE",
          signalType: "OWNER_MANUAL",
          sourceKey: "v1",
          payloadJson: {}
        }
      )
    ).rejects.toThrow(/GLOBAL_STYLE must have contactId = null/);
  });

  it("lists partner feedback strictly capped at 5 records regardless of supplied limit", async () => {
    const capturedLimits: number[] = [];
    vi.mocked(dbIndex.createHttpDb).mockReturnValue({
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (n: number) => {
                capturedLimits.push(n);
                return [
                  {
                    id: "sig-1",
                    ownerId: "owner-1",
                    contactId: "contact-1",
                    scope: "CONTACT_ADAPTATION",
                    signalType: "DRAFT_EDITED",
                    idempotencyKey: "k1",
                    payloadJson: { editedText: "keep it short" },
                    processedAt: null,
                    createdAt: new Date(1000)
                  }
                ];
              }
            })
          })
        })
      })
    } as never);

    const repo = new DrizzleLearningSignalRepository("postgres://example");
    const rows = await repo.listRecentPartnerFeedback({
      ownerId: "owner-1",
      contactId: "contact-1",
      limit: 50
    });

    await repo.listRecentPartnerFeedback({
      ownerId: "owner-1",
      contactId: "contact-1"
    });

    await repo.listRecentPartnerFeedback({
      ownerId: "owner-1",
      contactId: "contact-1",
      limit: 0
    });

    expect(capturedLimits).toEqual([5, 5, 1]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contactId).toBe("contact-1");
  });
});

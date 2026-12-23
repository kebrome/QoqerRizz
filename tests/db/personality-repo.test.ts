import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  ownerPersonalityProfiles,
  owners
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
import { DrizzlePersonalityRepository } from "../../src/db/repositories/personality-repo.js";

describe("DrizzlePersonalityRepository (Milestone 2)", () => {
  it("acquires owner_tg advisory lock, deactivates old profile, increments version, and audits", async () => {
    const ops: string[] = [];
    const storedProfiles: Array<typeof ownerPersonalityProfiles.$inferSelect> = [
      {
        id: "prof-1",
        ownerId: "owner-1",
        version: 1,
        isActive: true,
        toneTraitsJson: { vibe: "dry humor" },
        boundariesJson: ["no fake promises"],
        knownFactsJson: [],
        styleExamplesJson: ["hey there"],
        sourceSummary: "initial",
        createdAt: new Date(1000)
      }
    ];
    const storedAudits: Array<Record<string, unknown>> = [];

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          const match = rendered.match(/owner_tg:[^\s)'",]+/);
          if (match) ops.push(`lock:${match[0]}`);
          return { rows: [] };
        }),
        select: (projection?: Record<string, unknown>) => ({
          from: (table: unknown) => {
            const chain = Promise.resolve(
              table === owners
                ? [{ id: "owner-1", telegramUserId: 999, status: "ACTIVE" }]
                : projection && "maxVersion" in projection
                  ? [{ maxVersion: Math.max(0, ...storedProfiles.map((p) => p.version)) }]
                  : storedProfiles
            ) as unknown as Promise<unknown[]> & {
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
            where: async () => {
              if (table === ownerPersonalityProfiles) {
                ops.push("deactivate_old");
                for (const p of storedProfiles) {
                  if (p.isActive) p.isActive = Boolean(vals.isActive);
                }
              }
            }
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === auditLogs) {
              ops.push("insert_audit");
              storedAudits.push(vals);
              return Promise.resolve([]);
            }
            return {
              returning: async () => {
                if (table === ownerPersonalityProfiles) {
                  ops.push("insert_new_profile");
                  const created = {
                    id: "prof-2",
                    ownerId: String(vals.ownerId),
                    version: Number(vals.version),
                    isActive: Boolean(vals.isActive),
                    toneTraitsJson: vals.toneTraitsJson as Record<string, unknown>,
                    boundariesJson: vals.boundariesJson as string[],
                    knownFactsJson: vals.knownFactsJson as string[],
                    styleExamplesJson: vals.styleExamplesJson as string[],
                    sourceSummary: (vals.sourceSummary as string | null) ?? null,
                    createdAt: new Date(2000)
                  };
                  storedProfiles.push(created);
                  return [created];
                }
                return [];
              }
            };
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzlePersonalityRepository("postgres://example");
    const saved = await repo.saveOwnerProfileAtomically({
      ownerId: "owner-1",
      toneTraitsJson: { vibe: "witty and playful" },
      boundariesJson: ["no double texting"],
      knownFactsJson: ["lives in NYC"],
      styleExamplesJson: ["example 1", "example 2"],
      sourceSummary: "updated by user"
    });

    expect(ops).toEqual([
      "lock:owner_tg:999",
      "deactivate_old",
      "insert_new_profile",
      "insert_audit"
    ]);
    expect(saved.version).toBe(2);
    expect(saved.isActive).toBe(true);
    expect(storedProfiles[0]?.isActive).toBe(false);
    expect(storedProfiles[1]?.isActive).toBe(true);
    expect(storedAudits).toHaveLength(1);
  });

  it("rejects DELETED or missing owners", async () => {
    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        select: () => ({
          from: () => {
            const chain = Promise.resolve([
              { id: "owner-1", telegramUserId: 999, status: "DELETED" }
            ]) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzlePersonalityRepository("postgres://example");
    await expect(
      repo.saveOwnerProfileAtomically({
        ownerId: "owner-1",
        toneTraitsJson: {},
        boundariesJson: [],
        knownFactsJson: [],
        styleExamplesJson: [],
        sourceSummary: null
      })
    ).rejects.toThrow(/deleted or unavailable/);
  });

  it("reads active profile and specific historical version for an owner", async () => {
    const profileRow = {
      id: "prof-1",
      ownerId: "owner-1",
      version: 1,
      isActive: true,
      toneTraitsJson: { vibe: "chill" },
      boundariesJson: [],
      knownFactsJson: [],
      styleExamplesJson: ["sup"],
      sourceSummary: null,
      createdAt: new Date(1000)
    };

    vi.mocked(dbIndex.createHttpDb).mockReturnValue({
      select: () => ({
        from: () => ({
          where: async () => [profileRow]
        })
      })
    } as never);

    const repo = new DrizzlePersonalityRepository("postgres://example");
    const active = await repo.getActiveProfile("owner-1");
    const v1 = await repo.getProfileVersion("owner-1", 1);

    expect(active?.id).toBe("prof-1");
    expect(v1?.version).toBe(1);
  });
});

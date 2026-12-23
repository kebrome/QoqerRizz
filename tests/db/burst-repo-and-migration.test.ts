import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { auditLogs, conversationBursts } from "../../src/db/schema.js";

const mockTxState = vi.hoisted(() => ({
  row: {
    id: "burst-1",
    status: "PROCESSING" as string,
    generation: 2,
    processingLeaseToken: "token-1" as string | null,
    processingLeaseUntilMs: 2_000_000,
    nowMs: 1_000_000
  },
  auditInserts: [] as Array<Record<string, unknown>>
}));

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn(
    async (_url: string, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: (_where: unknown) => ({
              returning: async () => {
                if (table !== conversationBursts) {
                  return [];
                }
                const target = (tx as { _lastInput?: Record<string, unknown> })._lastInput;
                void target;
                return [];
              }
            })
          })
        })
      };
      return fn(tx);
    }
  )
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleBurstRepository } from "../../src/db/repositories/burst-repo.js";

function setupMockBurstTx(params: {
  expectedBurstId: string;
  expectedGeneration: number;
  expectedToken: string;
  requireUnexpiredLease: boolean;
}) {
  vi.mocked(dbIndex.withTransaction).mockImplementationOnce(
    async (_url, fn) => {
      const tx = {
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: () => ({
              returning: async () => {
                if (table !== conversationBursts) {
                  return [];
                }
                const r = mockTxState.row;
                const leaseValid =
                  !params.requireUnexpiredLease ||
                  r.processingLeaseUntilMs > r.nowMs;

                if (
                  r.id === params.expectedBurstId &&
                  r.status === "PROCESSING" &&
                  r.generation === params.expectedGeneration &&
                  r.processingLeaseToken === params.expectedToken &&
                  leaseValid
                ) {
                  r.status = String(values.status ?? r.status);
                  if (values.processingLeaseToken === null) {
                    r.processingLeaseToken = null;
                  }
                  if (values.processingLeaseUntil === null) {
                    r.processingLeaseUntilMs = 0;
                  }
                  return [{ id: r.id }];
                }
                return [];
              }
            })
          })
        }),
        insert: (table: unknown) => ({
          values: async (val: Record<string, unknown>) => {
            if (table === auditLogs) {
              mockTxState.auditInserts.push(val);
            }
          }
        })
      };
      return fn(tx as never);
    }
  );
}

describe("DrizzleBurstRepository completion & release fencing (Phase 3A.1)", () => {
  it("enforces lease validity on completeBurstProcessingAtomically and creates 0 audit logs on failure", async () => {
    const repo = new DrizzleBurstRepository("postgres://example");

    // 1. Expired lease prevents completion and inserts no audit log
    mockTxState.row = {
      id: "burst-1",
      status: "PROCESSING",
      generation: 2,
      processingLeaseToken: "token-1",
      processingLeaseUntilMs: 900_000,
      nowMs: 1_000_000
    };
    mockTxState.auditInserts = [];
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 2,
      expectedToken: "token-1",
      requireUnexpiredLease: true
    });
    const expiredRes = await repo.completeBurstProcessingAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "token-1",
      auditMetadata: { messageCount: 2 }
    });
    expect(expiredRes.completed).toBe(false);
    expect(mockTxState.auditInserts).toHaveLength(0);
    expect(mockTxState.row.status).toBe("PROCESSING");

    // 2. Wrong token prevents completion and inserts no audit log
    mockTxState.row.processingLeaseUntilMs = 2_000_000;
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 2,
      expectedToken: "wrong-token",
      requireUnexpiredLease: true
    });
    const wrongTokenRes = await repo.completeBurstProcessingAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "wrong-token",
      auditMetadata: { messageCount: 2 }
    });
    expect(wrongTokenRes.completed).toBe(false);
    expect(mockTxState.auditInserts).toHaveLength(0);

    // 3. Superseded generation prevents completion and inserts no audit log
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 1,
      expectedToken: "token-1",
      requireUnexpiredLease: true
    });
    const staleGenRes = await repo.completeBurstProcessingAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "token-1",
      auditMetadata: { messageCount: 2 }
    });
    expect(staleGenRes.completed).toBe(false);
    expect(mockTxState.auditInserts).toHaveLength(0);

    // 4. Valid lease permits completion and inserts audit log
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 2,
      expectedToken: "token-1",
      requireUnexpiredLease: true
    });
    const okRes = await repo.completeBurstProcessingAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "token-1",
      auditMetadata: { messageCount: 2 }
    });
    expect(okRes).toEqual({ completed: true, messageCount: 2 });
    expect(mockTxState.auditInserts).toHaveLength(1);
    expect(mockTxState.row.status).toBe("IDLE");
  });

  it("releases only exact matching PROCESSING lease on releaseProcessingOnFailure", async () => {
    const repo = new DrizzleBurstRepository("postgres://example");

    mockTxState.row = {
      id: "burst-1",
      status: "PROCESSING",
      generation: 3,
      processingLeaseToken: "token-3",
      processingLeaseUntilMs: 2_000_000,
      nowMs: 1_000_000
    };

    // Stale generation -> no-op
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 2,
      expectedToken: "token-3",
      requireUnexpiredLease: false
    });
    expect(
      await repo.releaseProcessingOnFailure({
        burstId: "burst-1",
        expectedGeneration: 2,
        leaseToken: "token-3"
      })
    ).toEqual({ released: false });
    expect(mockTxState.row.status).toBe("PROCESSING");

    // Stale token -> no-op
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 3,
      expectedToken: "token-old",
      requireUnexpiredLease: false
    });
    expect(
      await repo.releaseProcessingOnFailure({
        burstId: "burst-1",
        expectedGeneration: 3,
        leaseToken: "token-old"
      })
    ).toEqual({ released: false });

    // Exact match -> releases to PENDING_BURST
    setupMockBurstTx({
      expectedBurstId: "burst-1",
      expectedGeneration: 3,
      expectedToken: "token-3",
      requireUnexpiredLease: false
    });
    expect(
      await repo.releaseProcessingOnFailure({
        burstId: "burst-1",
        expectedGeneration: 3,
        leaseToken: "token-3"
      })
    ).toEqual({ released: true });
    expect(mockTxState.row.status).toBe("PENDING_BURST");
    expect(mockTxState.row.processingLeaseToken).toBeNull();
  });
});

describe("Migration 0005 & canonical lock ordering invariants", () => {
  it("migration 0005 stages nullable column, unambiguous backfill, guard exception, and NOT NULL", () => {
    const sqlPath = resolve(
      process.cwd(),
      "drizzle/0005_aberrant_taskmaster.sql"
    );
    const sqlText = readFileSync(sqlPath, "utf8");

    const addNullableIdx = sqlText.indexOf(
      'ADD COLUMN "business_connection_id" uuid;'
    );
    const backfillIdx = sqlText.indexOf('UPDATE "conversation_bursts" cb');
    const guardIdx = sqlText.indexOf("RAISE EXCEPTION");
    const setNotNullIdx = sqlText.indexOf(
      'ALTER COLUMN "business_connection_id" SET NOT NULL;'
    );
    const fkIdx = sqlText.indexOf(
      'ADD CONSTRAINT "conversation_bursts_owner_conn_fk"'
    );

    expect(addNullableIdx).toBeGreaterThan(-1);
    expect(backfillIdx).toBeGreaterThan(addNullableIdx);
    expect(guardIdx).toBeGreaterThan(backfillIdx);
    expect(setNotNullIdx).toBeGreaterThan(guardIdx);
    expect(fkIdx).toBeGreaterThan(setNotNullIdx);
  });

  it("enforces canonical owner_tg -> biz_conn advisory lock order across repositories", () => {
    const files = [
      "src/db/repositories/ingest-repo.ts",
      "src/db/repositories/owner-repo.ts",
      "src/db/repositories/outbox-repo.ts"
    ];

    for (const rel of files) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      const ownerIdx = src.indexOf("owner_tg:");
      const bizIdx = src.indexOf("biz_conn:");
      if (ownerIdx !== -1 && bizIdx !== -1) {
        expect(ownerIdx).toBeLessThan(bizIdx);
      }
    }

    const burstRepoSrc = readFileSync(
      resolve(process.cwd(), "src/db/repositories/burst-repo.ts"),
      "utf8"
    );
    expect(burstRepoSrc).toContain("processingLeaseUntil} > now()");
  });
});

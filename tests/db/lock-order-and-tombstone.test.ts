import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Structural invariant tests for Phase 2.1 concurrency & lock-ordering repairs.
 * Note: Live PostgreSQL deadlock/concurrency execution requires a live Neon/Postgres
 * instance, which is not available in this offline unit-test environment.
 */
describe("Phase 2.1 lock-order & advisory-lock invariants", () => {
  it("recoverExpiredSendingDrafts locks outbox_events before reply_drafts", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/db/repositories/draft-send-repo.ts"),
      "utf8"
    );
    const fnBody = src.slice(src.indexOf("async recoverExpiredSendingDrafts()"));
    const firstLockIdx = fnBody.indexOf(".from(outboxEvents)");
    const secondLockIdx = fnBody.indexOf(".from(replyDrafts)", firstLockIdx);

    expect(firstLockIdx).toBeGreaterThan(-1);
    expect(secondLockIdx).toBeGreaterThan(firstLockIdx);
  });

  it("deleteOwnerDataAtomically and ingestBusinessConnectionAtomically both acquire owner_tg advisory lock", () => {
    const ownerRepoSrc = readFileSync(
      resolve(process.cwd(), "src/db/repositories/owner-repo.ts"),
      "utf8"
    );
    const ingestRepoSrc = readFileSync(
      resolve(process.cwd(), "src/db/repositories/ingest-repo.ts"),
      "utf8"
    );

    const deleteFn = ownerRepoSrc.slice(
      ownerRepoSrc.indexOf("async deleteOwnerDataAtomically")
    );
    const ingestConnFn = ingestRepoSrc.slice(
      ingestRepoSrc.indexOf("async ingestBusinessConnectionAtomically")
    );

    expect(deleteFn).toContain("pg_advisory_xact_lock");
    expect(deleteFn).toContain("owner_tg:");
    expect(ingestConnFn).toContain("pg_advisory_xact_lock");
    expect(ingestConnFn).toContain("owner_tg:");

    // Verify owner_tg lock is acquired before biz_conn lock in ingestBusinessConnectionAtomically
    const ownerLockPos = ingestConnFn.indexOf("owner_tg:");
    const connLockPos = ingestConnFn.indexOf("biz_conn:");
    expect(ownerLockPos).toBeGreaterThan(-1);
    expect(connLockPos).toBeGreaterThan(ownerLockPos);
  });
});

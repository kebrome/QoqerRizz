import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { learningJobs, learningSignals, outboxEvents, owners } from "../../src/db/schema.js";

describe("Phase 3B Milestone 1 migrations (0007 & 0008) & schema", () => {
  it("stages SEND_DRAFT enum addition in 0007 before referencing it in outbox_events_event_refs_check in 0008", () => {
    const m0007 = readFileSync(
      resolve(process.cwd(), "drizzle/0007_freezing_obadiah_stane.sql"),
      "utf8"
    );
    const m0008 = readFileSync(
      resolve(process.cwd(), "drizzle/0008_cuddly_shadow_king.sql"),
      "utf8"
    );
    const journal = JSON.parse(
      readFileSync(resolve(process.cwd(), "drizzle/meta/_journal.json"), "utf8")
    ) as { entries: Array<{ idx: number; tag: string }> };

    // 0007 adds enum value, learning tables, partial unique indexes, and owners.uncertainty_threshold
    expect(m0007).toContain(
      `ALTER TYPE "public"."outbox_event_type" ADD VALUE 'SEND_DRAFT';`
    );
    expect(m0007).not.toContain("outbox_events_event_refs_check");
    expect(m0007).toContain(
      `ALTER TABLE "owners" ADD COLUMN "uncertainty_threshold" real DEFAULT 0.65 NOT NULL;`
    );
    expect(m0007).toContain(`CREATE TABLE "learning_jobs"`);
    expect(m0007).toContain(`CREATE TABLE "learning_signals"`);
    expect(m0007).toContain(`CREATE UNIQUE INDEX "learning_jobs_global_active_uidx"`);
    expect(m0007).toContain(`CREATE UNIQUE INDEX "learning_jobs_contact_active_uidx"`);
    expect(m0007).toContain(`CREATE UNIQUE INDEX "learning_signals_idempotency_uidx"`);
    expect(m0007).toContain(`CREATE UNIQUE INDEX "outbox_events_reply_draft_uidx"`);

    // 0008 updates the CHECK constraint in its own committed transaction
    expect(m0008).toContain(
      `ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_event_refs_check";`
    );
    expect(m0008).toContain(
      `"outbox_events"."event_type" = 'SEND_DRAFT'`
    );
    expect(m0008).toContain(`"outbox_events"."reply_draft_id" IS NOT NULL`);
    expect(m0008).toContain(`"outbox_events"."reply_draft_id" IS NULL`);

    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf("0007_freezing_obadiah_stane")).toBeLessThan(
      tags.indexOf("0008_cuddly_shadow_king")
    );

    expect(learningJobs).toBeDefined();
    expect(learningSignals).toBeDefined();
    expect(outboxEvents).toBeDefined();
    expect(owners).toBeDefined();
  });
});

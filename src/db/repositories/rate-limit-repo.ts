import { and, eq, gte, sql } from "drizzle-orm";
import { withTransaction } from "../index.js";
import { aiInferenceAttempts, auditLogs } from "../schema.js";
import type {
  AiQuotaCheckResult,
  AiRateLimitRepository
} from "../../ports/repositories.js";

const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

export class DrizzleAiRateLimitRepository implements AiRateLimitRepository {
  constructor(private readonly databaseUrl: string) {}

  async consumeAiInferenceQuotaAtomically(input: {
    ownerId: string;
    contactId: string;
    burstId: string;
    burstGeneration: number;
    ownerLimit24h: number;
    contactLimit24h: number;
  }): Promise<AiQuotaCheckResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // Serialize concurrent quota checks for the same owner across Worker isolates
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai_quota:${input.ownerId}`}, 0))`
      );

      const [clockRow] = await tx
        .execute(sql`SELECT EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS now_ms`)
        .then((res) => res.rows as Array<{ now_ms: string | number }>);

      if (!clockRow || clockRow.now_ms === undefined || clockRow.now_ms === null) {
        throw new Error("PostgreSQL clock_timestamp() query returned no row");
      }

      const dbNowMs = Number(clockRow.now_ms);
      if (!Number.isFinite(dbNowMs)) {
        throw new Error(
          `Invalid PostgreSQL clock_timestamp() value: ${String(clockRow.now_ms)}`
        );
      }

      const dbNow = new Date(dbNowMs);
      const windowStart = new Date(dbNowMs - ROLLING_WINDOW_MS);

      const [ownerCountRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(aiInferenceAttempts)
        .where(
          and(
            eq(aiInferenceAttempts.ownerId, input.ownerId),
            gte(aiInferenceAttempts.createdAt, windowStart)
          )
        );

      const [contactCountRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(aiInferenceAttempts)
        .where(
          and(
            eq(aiInferenceAttempts.ownerId, input.ownerId),
            eq(aiInferenceAttempts.contactId, input.contactId),
            gte(aiInferenceAttempts.createdAt, windowStart)
          )
        );

      const ownerCount = Number(ownerCountRow?.count ?? 0);
      const contactCount = Number(contactCountRow?.count ?? 0);

      if (ownerCount >= input.ownerLimit24h) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "SYSTEM",
          action: "AI_INFERENCE_RATE_LIMITED",
          metadataJson: {
            scope: "owner",
            contactId: input.contactId,
            burstId: input.burstId,
            generation: input.burstGeneration,
            ownerCount,
            ownerLimit24h: input.ownerLimit24h,
            contactCount,
            contactLimit24h: input.contactLimit24h
          }
        });
        return {
          allowed: false,
          scope: "owner",
          ownerCount,
          contactCount
        };
      }

      if (contactCount >= input.contactLimit24h) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "SYSTEM",
          action: "AI_INFERENCE_RATE_LIMITED",
          metadataJson: {
            scope: "contact",
            contactId: input.contactId,
            burstId: input.burstId,
            generation: input.burstGeneration,
            ownerCount,
            ownerLimit24h: input.ownerLimit24h,
            contactCount,
            contactLimit24h: input.contactLimit24h
          }
        });
        return {
          allowed: false,
          scope: "contact",
          ownerCount,
          contactCount
        };
      }

      await tx.insert(aiInferenceAttempts).values({
        ownerId: input.ownerId,
        contactId: input.contactId,
        burstId: input.burstId,
        burstGeneration: input.burstGeneration,
        createdAt: dbNow
      });

      return {
        allowed: true,
        ownerCount: ownerCount + 1,
        contactCount: contactCount + 1
      };
    });
  }
}

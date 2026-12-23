import { and, count, eq, inArray, lt, min, sql } from "drizzle-orm";
import type { HttpDb } from "../db/index.js";
import {
  configNotifications,
  conversationBursts,
  outboxEvents,
  replyDrafts
} from "../db/schema.js";
import type { TelegramGateway } from "../ports/telegram-gateway.js";

export interface StuckStateMetrics {
  pendingOutboxOldestAgeSec: number | null;
  failedPermanentOutboxCount: number;
  pendingBurstOldestAgeSec: number | null;
  expiredProcessingBurstCount: number;
  failedBurstCount: number;
  failedBurstOldestAgeSec: number | null;
  failedBurstByCode: Record<string, number>;
  retryableDraftCount: number;
  pendingNotificationCount: number;
}

export interface StuckStateMetricsReader {
  readStuckStateMetrics(now: Date): Promise<StuckStateMetrics>;
}

function ageSeconds(oldest: Date | string | null | undefined, now: Date): number | null {
  if (!oldest) {
    return null;
  }
  const date = oldest instanceof Date ? oldest : new Date(oldest);
  const ms = now.getTime() - date.getTime();
  if (!Number.isFinite(ms)) {
    return null;
  }
  return Math.max(0, Math.floor(ms / 1000));
}

export class DrizzleStuckStateMetricsReader implements StuckStateMetricsReader {
  constructor(private readonly db: HttpDb) {}

  async readStuckStateMetrics(now: Date): Promise<StuckStateMetrics> {
    const [
      oldestPendingOutboxRows,
      failedPermanentOutboxRows,
      oldestPendingBurstRows,
      expiredProcessingBurstRows,
      failedBurstAggRows,
      failedBurstByCodeRows,
      retryableDraftRows,
      pendingNotificationRows
    ] = await Promise.all([
      this.db
        .select({ oldest: min(outboxEvents.createdAt) })
        .from(outboxEvents)
        .where(eq(outboxEvents.status, "PENDING")),
      this.db
        .select({ cnt: count() })
        .from(outboxEvents)
        .where(eq(outboxEvents.status, "FAILED_PERMANENT")),
      this.db
        .select({
          oldest: min(
            sql<Date | null>`coalesce(${conversationBursts.burstStartedAt}, ${conversationBursts.scheduledReplyAt}, ${conversationBursts.updatedAt})`
          )
        })
        .from(conversationBursts)
        .where(eq(conversationBursts.status, "PENDING_BURST")),
      this.db
        .select({ cnt: count() })
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.status, "PROCESSING"),
            lt(conversationBursts.processingLeaseUntil, now)
          )
        ),
      this.db
        .select({
          cnt: count(),
          oldest: min(
            sql<Date | null>`coalesce(${conversationBursts.failedAt}, ${conversationBursts.lastFailureAt}, ${conversationBursts.updatedAt})`
          )
        })
        .from(conversationBursts)
        .where(eq(conversationBursts.status, "FAILED")),
      this.db
        .select({
          code: conversationBursts.lastFailureCode,
          cnt: count()
        })
        .from(conversationBursts)
        .where(eq(conversationBursts.status, "FAILED"))
        .groupBy(conversationBursts.lastFailureCode)
        .limit(20),
      this.db
        .select({ cnt: count() })
        .from(replyDrafts)
        .where(eq(replyDrafts.status, "FAILED_RETRYABLE")),
      this.db
        .select({ cnt: count() })
        .from(configNotifications)
        .where(inArray(configNotifications.status, ["PENDING", "FAILED_RETRYABLE"]))
    ]);

    const failedBurstByCode: Record<string, number> = {};
    for (const row of failedBurstByCodeRows) {
      const key = row.code?.trim() || "UNKNOWN";
      failedBurstByCode[key] = Number(row.cnt ?? 0);
    }

    return {
      pendingOutboxOldestAgeSec: ageSeconds(oldestPendingOutboxRows[0]?.oldest, now),
      failedPermanentOutboxCount: Number(failedPermanentOutboxRows[0]?.cnt ?? 0),
      pendingBurstOldestAgeSec: ageSeconds(oldestPendingBurstRows[0]?.oldest, now),
      expiredProcessingBurstCount: Number(expiredProcessingBurstRows[0]?.cnt ?? 0),
      failedBurstCount: Number(failedBurstAggRows[0]?.cnt ?? 0),
      failedBurstOldestAgeSec: ageSeconds(failedBurstAggRows[0]?.oldest, now),
      failedBurstByCode,
      retryableDraftCount: Number(retryableDraftRows[0]?.cnt ?? 0),
      pendingNotificationCount: Number(pendingNotificationRows[0]?.cnt ?? 0)
    };
  }
}

export async function runReliabilityMonitoring(input: {
  telegramGateway: Pick<TelegramGateway, "getBusinessWebhookInfo">;
  metricsReader: StuckStateMetricsReader;
  now?: Date;
  logInfo?: (line: string) => void;
  logWarn?: (line: string) => void;
}): Promise<void> {
  const now = input.now ?? new Date();
  const logInfo = input.logInfo ?? ((line: string) => console.info(line));
  const logWarn = input.logWarn ?? ((line: string) => console.warn(line));

  try {
    const webhookInfo = await input.telegramGateway.getBusinessWebhookInfo?.();
    if (!webhookInfo) {
      logWarn(
        JSON.stringify({
          stage: "webhook_health_monitor",
          status: "unavailable"
        })
      );
    } else {
      logInfo(
        JSON.stringify({
          stage: "webhook_health_monitor",
          status: webhookInfo.lastErrorDate !== null ? "degraded" : "ok",
          hasWebhookUrl: webhookInfo.hasWebhookUrl,
          webhookOriginPath: webhookInfo.webhookOriginPath,
          pendingUpdateCount: webhookInfo.pendingUpdateCount,
          lastErrorDate: webhookInfo.lastErrorDate,
          lastErrorMessage: webhookInfo.lastErrorMessage
        })
      );
    }
  } catch (error) {
    logWarn(
      JSON.stringify({
        stage: "webhook_health_monitor",
        status: "error",
        reason: error instanceof Error ? error.name : "unknown_error"
      })
    );
  }

  try {
    const metrics = await input.metricsReader.readStuckStateMetrics(now);
    logInfo(
      JSON.stringify({
        stage: "stuck_state_monitor",
        ...metrics
      })
    );
  } catch (error) {
    logWarn(
      JSON.stringify({
        stage: "stuck_state_monitor",
        status: "error",
        reason: error instanceof Error ? error.name : "unknown_error"
      })
    );
  }
}

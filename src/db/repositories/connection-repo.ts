import { and, eq, sql } from "drizzle-orm";
import { createHttpDb } from "../index.js";
import { businessConnections } from "../schema.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository
} from "../../ports/repositories.js";

export class DrizzleBusinessConnectionRepository
  implements BusinessConnectionRepository
{
  constructor(private readonly databaseUrl: string) {}

  async findByTelegramConnectionId(
    telegramConnectionId: string
  ): Promise<BusinessConnectionRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, telegramConnectionId));

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      ownerId: row.ownerId,
      telegramUserId: row.telegramUserId,
      telegramConnectionId: row.telegramConnectionId,
      userChatId: row.userChatId,
      status: row.status,
      isEnabled: row.isEnabled,
      rightsJson: row.rightsJson,
      lastConnectionUpdateId: row.lastConnectionUpdateId
    };
  }

  async acquireReplayLease(
    connectionId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(businessConnections)
      .set({
        replayLeaseToken: leaseToken,
        replayLeaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`
      })
      .where(
        and(
          eq(businessConnections.id, connectionId),
          sql`${businessConnections.ownerId} IS NOT NULL`,
          sql`(${businessConnections.replayLeaseUntil} IS NULL OR ${businessConnections.replayLeaseUntil} < now())`
        )
      )
      .returning({ id: businessConnections.id });

    return updated.length > 0;
  }

  async releaseReplayLease(
    connectionId: string,
    leaseToken: string
  ): Promise<void> {
    const db = createHttpDb(this.databaseUrl);
    await db
      .update(businessConnections)
      .set({
        replayLeaseToken: null,
        replayLeaseUntil: null
      })
      .where(
        and(
          eq(businessConnections.id, connectionId),
          eq(businessConnections.replayLeaseToken, leaseToken)
        )
      );
  }
}

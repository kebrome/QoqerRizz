import { and, desc, eq, sql } from "drizzle-orm";
import { createHttpDb, withTransaction, type TransactionHandle } from "../index.js";
import { contacts, learningSignals, owners } from "../schema.js";
import type { LearningJobScope, LearningSignalType } from "../../domain/types.js";
import type {
  LearningSignalRecord,
  LearningSignalRepository,
  OwnerLockContext,
  RecordFeedbackInput
} from "../../ports/repositories.js";

const MAX_PARTNER_FEEDBACK_LIMIT = 5;
const DEFAULT_PARTNER_FEEDBACK_LIMIT = 5;

export function validateScopeContactConsistency(
  scope: LearningJobScope,
  contactId: string | null
): void {
  if (scope === "CONTACT_ADAPTATION" && (!contactId || !contactId.trim())) {
    throw new Error("CONTACT_ADAPTATION requires a non-null contactId");
  }
  if (scope === "GLOBAL_STYLE" && contactId !== null) {
    throw new Error("GLOBAL_STYLE must have contactId = null");
  }
}

export function buildLearnScopeLockKey(
  ownerId: string,
  contactId: string | null,
  scope: LearningJobScope
): string {
  validateScopeContactConsistency(scope, contactId);
  if (scope === "CONTACT_ADAPTATION") {
    return `learn_scope:${ownerId}:contact:${contactId}:${scope}`;
  }
  return `learn_scope:${ownerId}:global:${scope}`;
}

export function buildFeedbackIdempotencyKey(input: {
  ownerId: string;
  contactId: string | null;
  scope: LearningJobScope;
  signalType: LearningSignalType;
  sourceKey: string;
}): string {
  const trimmedSource = input.sourceKey.trim();
  if (!trimmedSource) {
    throw new Error("sourceKey must be a non-empty string");
  }
  validateScopeContactConsistency(input.scope, input.contactId);
  if (input.scope === "CONTACT_ADAPTATION") {
    return `${input.ownerId}:${input.scope}:contact:${input.contactId}:${input.signalType}:${trimmedSource}`;
  }
  return `${input.ownerId}:${input.scope}:global:${input.signalType}:${trimmedSource}`;
}

function toLearningSignalRecord(
  row: typeof learningSignals.$inferSelect
): LearningSignalRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    contactId: row.contactId,
    scope: row.scope,
    signalType: row.signalType,
    idempotencyKey: row.idempotencyKey,
    payloadJson: row.payloadJson,
    processedAt: row.processedAt,
    createdAt: row.createdAt
  };
}

export class DrizzleLearningSignalRepository implements LearningSignalRepository {
  constructor(private readonly databaseUrl: string) {}

  async recordFeedbackTx(
    tx: TransactionHandle,
    lockContext: OwnerLockContext,
    input: RecordFeedbackInput
  ): Promise<{ inserted: boolean; idempotencyKey: string; signalId: string | null }> {
    if (
      lockContext.ownerAdvisoryLockHeld !== true ||
      !Number.isSafeInteger(lockContext.ownerTelegramUserId) ||
      lockContext.ownerTelegramUserId <= 0
    ) {
      throw new Error(
        "recordFeedbackTx requires an active owner_tg advisory lock context"
      );
    }

    const learnScopeKey = buildLearnScopeLockKey(
      input.ownerId,
      input.contactId,
      input.scope
    );
    const idempotencyKey = buildFeedbackIdempotencyKey(input);

    // Leaf lock acquired after owner_tg:<ownerTelegramUserId>
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${learnScopeKey}, 0))`
    );

    if (input.contactId !== null) {
      const [contactRow] = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        );

      if (!contactRow) {
        throw new Error(
          `Contact ${input.contactId} not found for owner ${input.ownerId}`
        );
      }
    }

    const [insertedRow] = await tx
      .insert(learningSignals)
      .values({
        ownerId: input.ownerId,
        contactId: input.contactId,
        scope: input.scope,
        signalType: input.signalType,
        idempotencyKey,
        payloadJson: input.payloadJson
      })
      .onConflictDoNothing()
      .returning({ id: learningSignals.id });

    return {
      inserted: Boolean(insertedRow),
      idempotencyKey,
      signalId: insertedRow?.id ?? null
    };
  }

  async recordFeedbackAtomically(
    input: RecordFeedbackInput
  ): Promise<{ inserted: boolean; idempotencyKey: string; signalId: string | null }> {
    validateScopeContactConsistency(input.scope, input.contactId);

    return withTransaction(this.databaseUrl, async (tx) => {
      const [ownerLookup] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId,
          status: owners.status
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!ownerLookup) {
        throw new Error(`Owner ${input.ownerId} not found`);
      }

      // Canonical lock order: 1) owner_tg:<telegramUserId>, 2) learn_scope:...
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [ownerRow] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId,
          status: owners.status
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId))
        .for("update");

      if (!ownerRow || ownerRow.status === "DELETED") {
        throw new Error(`Owner ${input.ownerId} is deleted or unavailable`);
      }

      return this.recordFeedbackTx(
        tx,
        {
          ownerTelegramUserId: ownerRow.telegramUserId,
          ownerAdvisoryLockHeld: true
        },
        input
      );
    });
  }

  async listRecentPartnerFeedback(input: {
    ownerId: string;
    contactId: string;
    limit?: number;
  }): Promise<LearningSignalRecord[]> {
    const safeLimit = Math.min(
      Math.max(1, Math.floor(input.limit ?? DEFAULT_PARTNER_FEEDBACK_LIMIT)),
      MAX_PARTNER_FEEDBACK_LIMIT
    );
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select()
      .from(learningSignals)
      .where(
        and(
          eq(learningSignals.ownerId, input.ownerId),
          eq(learningSignals.contactId, input.contactId),
          eq(learningSignals.scope, "CONTACT_ADAPTATION")
        )
      )
      .orderBy(desc(learningSignals.createdAt))
      .limit(safeLimit);

    return rows.map(toLearningSignalRecord);
  }
}

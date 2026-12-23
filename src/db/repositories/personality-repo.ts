import { and, eq, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import { auditLogs, ownerPersonalityProfiles, owners } from "../schema.js";
import type {
  OwnerPersonalityProfileRecord,
  PersonalityRepository,
  SaveOwnerProfileInput
} from "../../ports/repositories.js";

function toProfileRecord(
  row: typeof ownerPersonalityProfiles.$inferSelect
): OwnerPersonalityProfileRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    version: row.version,
    isActive: row.isActive,
    toneTraitsJson: row.toneTraitsJson,
    boundariesJson: row.boundariesJson,
    knownFactsJson: row.knownFactsJson,
    styleExamplesJson: row.styleExamplesJson,
    sourceSummary: row.sourceSummary,
    createdAt: row.createdAt
  };
}

export class DrizzlePersonalityRepository implements PersonalityRepository {
  constructor(private readonly databaseUrl: string) {}

  async getActiveProfile(
    ownerId: string
  ): Promise<OwnerPersonalityProfileRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(ownerPersonalityProfiles)
      .where(
        and(
          eq(ownerPersonalityProfiles.ownerId, ownerId),
          eq(ownerPersonalityProfiles.isActive, true)
        )
      );

    return row ? toProfileRecord(row) : null;
  }

  async getProfileVersion(
    ownerId: string,
    version: number
  ): Promise<OwnerPersonalityProfileRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(ownerPersonalityProfiles)
      .where(
        and(
          eq(ownerPersonalityProfiles.ownerId, ownerId),
          eq(ownerPersonalityProfiles.version, version)
        )
      );

    return row ? toProfileRecord(row) : null;
  }

  async saveOwnerProfileAtomically(
    input: SaveOwnerProfileInput
  ): Promise<OwnerPersonalityProfileRecord> {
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

      // Canonical owner-level advisory lock before reading/mutating profile versions
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [ownerRow] = await tx
        .select({
          id: owners.id,
          status: owners.status
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId))
        .for("update");

      if (!ownerRow || ownerRow.status === "DELETED") {
        throw new Error(`Owner ${input.ownerId} is deleted or unavailable`);
      }

      const [versionRow] = await tx
        .select({
          maxVersion: sql<number>`COALESCE(MAX(${ownerPersonalityProfiles.version}), 0)`
        })
        .from(ownerPersonalityProfiles)
        .where(eq(ownerPersonalityProfiles.ownerId, input.ownerId));

      const nextVersion = Number(versionRow?.maxVersion ?? 0) + 1;

      await tx
        .update(ownerPersonalityProfiles)
        .set({ isActive: false })
        .where(
          and(
            eq(ownerPersonalityProfiles.ownerId, input.ownerId),
            eq(ownerPersonalityProfiles.isActive, true)
          )
        );

      const [inserted] = await tx
        .insert(ownerPersonalityProfiles)
        .values({
          ownerId: input.ownerId,
          version: nextVersion,
          isActive: true,
          toneTraitsJson: input.toneTraitsJson,
          boundariesJson: input.boundariesJson,
          knownFactsJson: input.knownFactsJson,
          styleExamplesJson: input.styleExamplesJson,
          sourceSummary: input.sourceSummary
        })
        .returning();

      if (!inserted) {
        throw new Error("Failed to insert owner personality profile");
      }

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "OWNER",
        action: input.auditAction ?? "OWNER_PERSONALITY_UPDATED",
        metadataJson: {
          profileId: inserted.id,
          version: inserted.version
        }
      });

      return toProfileRecord(inserted);
    });
  }
}

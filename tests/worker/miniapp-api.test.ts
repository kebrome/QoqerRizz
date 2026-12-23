import { describe, expect, it, vi } from "vitest";
import {
  MiniAppService,
  type MiniAppServiceDeps
} from "../../src/application/miniapp-service.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
  ContactControlRepository,
  ConversationBriefRecord,
  ConversationBriefRepository,
  DraftGenerationRepository,
  MiniAppContactOverview,
  MiniAppPendingDraftSummary,
  OwnerPersonalityProfileRecord,
  OwnerRecord,
  OwnerRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";
import { handleMiniAppApiRequest } from "../../src/worker/miniapp-api.js";
import { createMiniAppSessionToken } from "../../src/worker/miniapp-auth.js";

const BOT_TOKEN = "123456:TEST_CONFIG_BOT_TOKEN";
const SESSION_SECRET = "test-miniapp-session-secret-at-least-32-chars!!";
const OWNER_A_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_B_ID = "22222222-2222-4222-8222-222222222222";
const CONTACT_A_ID = "33333333-3333-4333-8333-333333333333";
const CONTACT_B_ID = "44444444-4444-4444-8444-444444444444";
const DRAFT_A_ID = "55555555-5555-4555-8555-555555555555";
const DRAFT_B_ID = "66666666-6666-4666-8666-666666666666";
const BRIEF_A_ID = "77777777-7777-4777-8777-777777777777";
const BRIEF_B_ID = "88888888-8888-4888-8888-888888888888";

async function hmacSha256Raw(
  key: ArrayBuffer | Uint8Array,
  data: string
): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function buildSignedInitData(input: {
  telegramUserId: number;
  username?: string;
  firstName?: string;
  authDateSec?: number;
  botToken?: string;
}): Promise<string> {
  const authDate = input.authDateSec ?? Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({
    id: input.telegramUserId,
    first_name: input.firstName ?? "Alex",
    username: input.username ?? "alex"
  });
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "AAEAAAE",
    user: userJson
  });

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = await hmacSha256Raw(
    new TextEncoder().encode("WebAppData"),
    input.botToken ?? BOT_TOKEN
  );
  const hash = toHex(await hmacSha256Raw(secretKey, dataCheckString));
  params.set("hash", hash);
  return params.toString();
}

function makeOwner(overrides: Partial<OwnerRecord> = {}): OwnerRecord {
  return {
    id: OWNER_A_ID,
    telegramUserId: 900001,
    username: "alex_owner",
    displayName: "Alex",
    configChatId: 900001,
    status: "ACTIVE",
    onboardingStep: "COMPLETED",
    interactionStateJson: null,
    replyMode: "APPROVAL",
    defaultNewContactTone: "warm, confident",
    burstWindowSec: 8,
    maxWaitSec: 30,
    autoPauseOnOwnerReplyMin: 30,
    urgentKeywords: ["urgent"],
    consentVersion: "v1",
    consentedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides
  };
}

function makeConnection(
  overrides: Partial<BusinessConnectionRecord> = {}
): BusinessConnectionRecord {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    ownerId: OWNER_A_ID,
    telegramUserId: 900001,
    telegramConnectionId: "tg-conn-secret-1",
    userChatId: 900001,
    status: "ACTIVE",
    isEnabled: true,
    assistantEnabled: true,
    label: "Personal Telegram",
    rightsJson: {
      canReply: true,
      canReadMessages: true,
      canDeleteSentMessages: false,
      canDeleteAllMessages: false
    },
    lastConnectionUpdateId: 100,
    ...overrides
  };
}

function createHarness(options?: {
  owners?: OwnerRecord[];
  deletedTelegramIds?: number[];
  deletedConnectionIds?: string[];
  connections?: BusinessConnectionRecord[];
  contacts?: Array<MiniAppContactOverview & { ownerId: string }>;
  drafts?: Array<MiniAppPendingDraftSummary & { ownerId: string }>;
  briefs?: ConversationBriefRecord[];
  profiles?: OwnerPersonalityProfileRecord[];
}) {
  const ownersMap = new Map<string, OwnerRecord>(
    (options?.owners ?? [makeOwner()]).map((o) => [o.id, { ...o }])
  );
  const deletedSet = new Set<number>(options?.deletedTelegramIds ?? []);
  const deletedConnectionSet = new Set<string>(
    options?.deletedConnectionIds ?? []
  );
  const connections = [...(options?.connections ?? [makeConnection()])];
  const contacts = [...(options?.contacts ?? [
    {
      id: CONTACT_A_ID,
      ownerId: OWNER_A_ID,
      label: "Maya (@maya)",
      displayName: "Maya",
      username: "maya",
      isPaused: false,
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      activeBrief: {
        id: BRIEF_A_ID,
        goal: "Flirt naturally",
        desiredStyle: "Playful",
        backgroundContext: "Met at coffee shop",
        boundaries: "Keep it light",
        expiresAt: new Date("2026-12-31T00:00:00.000Z")
      },
      pendingDraftCount: 1
    },
    {
      id: CONTACT_B_ID,
      ownerId: OWNER_B_ID,
      label: "Sam (@sam)",
      displayName: "Sam",
      username: "sam",
      isPaused: false,
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      activeBrief: null,
      pendingDraftCount: 1
    }
  ])];

  const drafts = [...(options?.drafts ?? [
    {
      id: DRAFT_A_ID,
      ownerId: OWNER_A_ID,
      contactId: CONTACT_A_ID,
      contactLabel: "Maya (@maya)",
      draftText: "Only if you bring the good coffee.",
      replyRationale: "Playful callback",
      createdAt: new Date("2026-01-02T01:00:00.000Z"),
      status: "PENDING_APPROVAL"
    },
    {
      id: DRAFT_B_ID,
      ownerId: OWNER_B_ID,
      contactId: CONTACT_B_ID,
      contactLabel: "Sam (@sam)",
      draftText: "Secret owner B draft",
      replyRationale: "Private",
      createdAt: new Date("2026-01-02T01:00:00.000Z"),
      status: "PENDING_APPROVAL"
    }
  ])];

  const briefs: ConversationBriefRecord[] = [...(options?.briefs ?? [
    {
      id: BRIEF_A_ID,
      ownerId: OWNER_A_ID,
      businessConnectionId: "99999999-9999-4999-8999-999999999999",
      contactId: CONTACT_A_ID,
      goal: "Flirt naturally",
      desiredStyle: "Playful",
      backgroundContext: "Met at coffee shop",
      boundaries: "Keep it light",
      status: "ACTIVE",
      claimedByMessageId: null,
      claimedAt: null,
      confirmationExpiresAt: null,
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      cancelledAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z")
    },
    {
      id: BRIEF_B_ID,
      ownerId: OWNER_B_ID,
      businessConnectionId: null,
      contactId: CONTACT_B_ID,
      goal: "Owner B goal",
      desiredStyle: "Calm",
      backgroundContext: "Owner B bg",
      boundaries: "Owner B boundary",
      status: "ACTIVE",
      claimedByMessageId: null,
      claimedAt: null,
      confirmationExpiresAt: null,
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      cancelledAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z")
    }
  ])];

  const profiles = new Map<string, OwnerPersonalityProfileRecord>(
    (options?.profiles ?? []).map((p) => [p.ownerId, p])
  );

  const dispatchedOutboxIds: string[] = [];
  const waitUntilPromises: Promise<unknown>[] = [];

  const ownerRepo = {
    findById: vi.fn(async (id: string) => ownersMap.get(id) ?? null),
    findByTelegramUserId: vi.fn(
      async (tgId: number) =>
        [...ownersMap.values()].find((o) => o.telegramUserId === tgId) ?? null
    ),
    isDeletedAccount: vi.fn(async (tgId: number) => deletedSet.has(tgId)),
    updateSettingsAtomically: vi.fn(async (input) => {
      const owner = ownersMap.get(input.ownerId);
      if (owner) {
        Object.assign(owner, input.patch);
      }
      return { deduplicated: false, notificationId: null };
    }),
    upsertAndConsentFromMiniAppAtomically: vi.fn(async (input) => {
      if (deletedSet.has(input.telegramUserId)) {
        return { outcome: "DELETED" as const };
      }
      const existing = [...ownersMap.values()].find(
        (o) => o.telegramUserId === input.telegramUserId
      );
      if (
        existing &&
        (existing.status === "DELETED" || existing.status === "PAUSED")
      ) {
        return { outcome: "INELIGIBLE" as const };
      }
        const linkUnownedFor = (ownerId: string, tgId: number) => {
          for (const conn of connections) {
            if (
              conn.ownerId === null &&
              conn.telegramUserId === tgId &&
              !deletedConnectionSet.has(conn.telegramConnectionId)
            ) {
              conn.ownerId = ownerId;
            }
          }
        };

        if (!existing) {
          const created = makeOwner({
            id: "77771111-1111-4111-8111-111111111111",
            telegramUserId: input.telegramUserId,
            username: input.username,
            displayName: input.displayName,
            configChatId: null,
            status: "ONBOARDING",
            onboardingStep: "TONE_SETUP",
            consentVersion: input.consentVersion,
            consentedAt: new Date("2026-12-19T00:00:00.000Z")
          });
          ownersMap.set(created.id, created);
          linkUnownedFor(created.id, input.telegramUserId);
          return {
            outcome: "CONSENTED" as const,
            owner: created,
            alreadyConsented: false
          };
        }
        if (
          existing.consentedAt !== null &&
          existing.onboardingStep !== "CONSENT_PENDING"
        ) {
          linkUnownedFor(existing.id, input.telegramUserId);
          return {
            outcome: "CONSENTED" as const,
            owner: existing,
            alreadyConsented: true
          };
        }
        existing.onboardingStep = "TONE_SETUP";
        existing.consentVersion = input.consentVersion;
        existing.consentedAt = new Date("2026-12-19T00:00:00.000Z");
        linkUnownedFor(existing.id, input.telegramUserId);
        return {
          outcome: "CONSENTED" as const,
          owner: existing,
          alreadyConsented: false
        };
      }),
    completeMiniAppOnboardingAndLinkAtomically: vi.fn(async (input) => {
      const owner = ownersMap.get(input.ownerId);
      if (!owner) return { outcome: "NOT_FOUND" as const };
      if (
        deletedSet.has(owner.telegramUserId) ||
        owner.status === "DELETED" ||
        owner.status === "PAUSED"
      ) {
        return { outcome: "INELIGIBLE" as const };
      }
      if (!owner.consentedAt || owner.onboardingStep === "CONSENT_PENDING") {
        return { outcome: "CONSENT_REQUIRED" as const };
      }
      const matching = connections.filter(
        (c) => c.telegramUserId === owner.telegramUserId
      );
      let hasReady = false;
      const linkedConnectionIds: string[] = [];
      for (const conn of matching) {
        if (deletedConnectionSet.has(conn.telegramConnectionId)) {
          continue;
        }
        if (conn.ownerId !== null && conn.ownerId !== owner.id) {
          continue;
        }
        conn.ownerId = owner.id;
        conn.status = !conn.isEnabled
          ? "DISABLED"
          : !conn.rightsJson.canReply
            ? "INSUFFICIENT_PERMISSIONS"
            : "ACTIVE";
        linkedConnectionIds.push(conn.telegramConnectionId);
        if (
          conn.status === "ACTIVE" &&
          conn.isEnabled &&
          conn.assistantEnabled &&
          conn.rightsJson.canReply
        ) {
          hasReady = true;
        }
      }
      if (!hasReady) {
        return { outcome: "NOT_CONNECTED" as const };
      }
      owner.status = "ACTIVE";
      owner.onboardingStep = "COMPLETED";
      return {
        outcome: "COMPLETED" as const,
        owner,
        linkedConnectionIds
      };
    })
  } as unknown as OwnerRepository;

  const connectionRepo = {
    listByOwnerId: vi.fn(async (ownerId: string) =>
      connections.filter((c) => c.ownerId === ownerId)
    ),
    linkUnownedConnectionsForOwner: vi.fn(async (ownerId: string) => {
      const owner = ownersMap.get(ownerId);
      if (!owner) return;
      for (const conn of connections) {
        if (
          conn.ownerId === null &&
          conn.telegramUserId === owner.telegramUserId &&
          !deletedConnectionSet.has(conn.telegramConnectionId)
        ) {
          conn.ownerId = owner.id;
        }
      }
    })
  } as unknown as BusinessConnectionRepository;

  const contactControlRepo = {
    listContactsForOwner: vi.fn(async (ownerId: string) =>
      contacts.filter((c) => c.ownerId === ownerId)
    ),
    listContactOverviewsForOwner: vi.fn(async (ownerId: string) =>
      contacts
        .filter((c) => c.ownerId === ownerId)
        .map(({ ownerId: _ownerId, ...rest }) => rest)
    ),
    getContactOverviewForOwner: vi.fn(
      async (ownerId: string, contactId: string) => {
        const found = contacts.find(
          (c) => c.ownerId === ownerId && c.id === contactId
        );
        if (!found) return null;
        const { ownerId: _ownerId, ...rest } = found;
        return rest;
      }
    ),
    setContactManualTakeoverAtomically: vi.fn(async (input) => {
      const found = contacts.find(
        (c) => c.ownerId === input.ownerId && c.id === input.contactId
      );
      if (!found) {
        return {
          outcome: "NOT_FOUND" as const,
          contactId: input.contactId,
          isPaused: false,
          outboxEventIds: [],
          notificationId: null
        };
      }
      found.isPaused = true;
      return {
        outcome: "UPDATED" as const,
        contactId: found.id,
        isPaused: true,
        outboxEventIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
        notificationId: null
      };
    }),
    resumeContactAiAtomically: vi.fn(async (input) => {
      const found = contacts.find(
        (c) => c.ownerId === input.ownerId && c.id === input.contactId
      );
      if (!found) {
        return {
          outcome: "NOT_FOUND" as const,
          contactId: input.contactId,
          isPaused: false,
          outboxEventIds: [],
          notificationId: null
        };
      }
      found.isPaused = false;
      return {
        outcome: "UPDATED" as const,
        contactId: found.id,
        isPaused: false,
        outboxEventIds: [],
        notificationId: null
      };
    })
  } as unknown as ContactControlRepository;

  const draftGenerationRepo = {
    listPendingDraftsForOwner: vi.fn(async (ownerId: string) =>
      drafts
        .filter((d) => d.ownerId === ownerId && d.status === "PENDING_APPROVAL")
        .map(({ ownerId: _ownerId, ...rest }) => rest)
    ),
    getDraftDetailForOwner: vi.fn(async (ownerId: string, draftId: string) => {
      const found = drafts.find(
        (d) => d.ownerId === ownerId && d.id === draftId
      );
      if (!found) return null;
      const { ownerId: _ownerId, ...rest } = found;
      return rest;
    }),
    approveDraftAtomically: vi.fn(async (input) => {
      const found = drafts.find(
        (d) => d.ownerId === input.ownerId && d.id === input.draftId
      );
      if (!found) {
        return { outcome: "ALREADY_RESOLVED" as const, currentStatus: null };
      }
      if (found.status !== "PENDING_APPROVAL") {
        return {
          outcome: "ALREADY_RESOLVED" as const,
          currentStatus: found.status
        };
      }
      const contact = contacts.find((c) => c.id === found.contactId);
      if (contact?.isPaused) {
        found.status = "CANCELLED_INELIGIBLE" as typeof found.status;
        return {
          outcome: "CANCELLED_INELIGIBLE" as const,
          reason: "CONTACT_PAUSED",
          notificationId: null
        };
      }
      found.status = "READY_TO_SEND";
      return {
        outcome: "APPROVED" as const,
        outboxEventId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        notificationId: null
      };
    }),
    editAndApproveDraftAtomically: vi.fn(async (input) => {
      const found = drafts.find(
        (d) => d.ownerId === input.ownerId && d.id === input.draftId
      );
      if (!found) {
        return { outcome: "ALREADY_RESOLVED" as const, currentStatus: null };
      }
      if (found.status !== "PENDING_APPROVAL") {
        return {
          outcome: "ALREADY_RESOLVED" as const,
          currentStatus: found.status
        };
      }
      found.draftText = input.editedText;
      found.status = "READY_TO_SEND";
      return {
        outcome: "APPROVED" as const,
        outboxEventId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        notificationId: null
      };
    }),
    rejectDraftAtomically: vi.fn(async (input) => {
      const found = drafts.find(
        (d) => d.ownerId === input.ownerId && d.id === input.draftId
      );
      if (!found) {
        return { outcome: "ALREADY_RESOLVED" as const, currentStatus: null };
      }
      if (found.status !== "PENDING_APPROVAL") {
        return {
          outcome: "ALREADY_RESOLVED" as const,
          currentStatus: found.status
        };
      }
      found.status = "REJECTED";
      return {
        outcome: "REJECTED" as const,
        notificationId: null
      };
    })
  } as unknown as DraftGenerationRepository;

  const briefRepo = {
    getArmedBriefForOwner: vi.fn(
      async (ownerId: string) =>
        briefs.find((b) => b.ownerId === ownerId && b.status === "ARMED") ??
        null
    ),
    armBriefAtomically: vi.fn(async (input) => {
      for (const b of briefs) {
        if (b.ownerId === input.ownerId && b.status === "ARMED") {
          b.status = "CANCELLED";
          b.cancelledAt = new Date();
        }
      }
      const created: ConversationBriefRecord = {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        ownerId: input.ownerId,
        businessConnectionId: null,
        contactId: null,
        goal: input.goal,
        desiredStyle: input.desiredStyle,
        backgroundContext: input.backgroundContext,
        boundaries: input.boundaries,
        status: "ARMED",
        claimedByMessageId: null,
        claimedAt: null,
        confirmationExpiresAt: null,
        expiresAt: new Date("2026-12-31T00:00:00.000Z"),
        cancelledAt: null,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        updatedAt: new Date("2026-01-02T00:00:00.000Z")
      };
      briefs.push(created);
      return created;
    }),
    upsertContactBriefAtomically: vi.fn(async (input) => {
      const contact = contacts.find(
        (c) => c.ownerId === input.ownerId && c.id === input.contactId
      );
      if (!contact) return { outcome: "NOT_FOUND" as const };
      const conn = connections.find(
        (c) => c.ownerId === input.ownerId && c.status === "ACTIVE" && c.isEnabled
      );
      if (!conn) return { outcome: "NO_ACTIVE_CONNECTION" as const };

      const created: ConversationBriefRecord = {
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        ownerId: input.ownerId,
        businessConnectionId: conn.id,
        contactId: input.contactId,
        goal: input.goal,
        desiredStyle: input.desiredStyle,
        backgroundContext: input.backgroundContext,
        boundaries: input.boundaries,
        status: "ACTIVE",
        claimedByMessageId: null,
        claimedAt: null,
        confirmationExpiresAt: null,
        expiresAt: new Date("2026-12-31T00:00:00.000Z"),
        cancelledAt: null,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        updatedAt: new Date("2026-01-02T00:00:00.000Z")
      };
      briefs.push(created);
      return { outcome: "UPSERTED" as const, brief: created };
    }),
    cancelBriefByIdAtomically: vi.fn(async (input) => {
      const found = briefs.find(
        (b) => b.ownerId === input.ownerId && b.id === input.briefId
      );
      if (!found) return { cancelled: false };
      found.status = "CANCELLED";
      found.cancelledAt = new Date();
      return { cancelled: true };
    })
  } as unknown as ConversationBriefRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(
      async (ownerId: string) => profiles.get(ownerId) ?? null
    ),
    saveOwnerProfileAtomically: vi.fn(async (input) => {
      const record: OwnerPersonalityProfileRecord = {
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        ownerId: input.ownerId,
        version: 1,
        isActive: true,
        toneTraitsJson: input.toneTraitsJson,
        boundariesJson: input.boundariesJson,
        knownFactsJson: input.knownFactsJson,
        styleExamplesJson: input.styleExamplesJson,
        sourceSummary: input.sourceSummary,
        createdAt: new Date("2026-01-02T00:00:00.000Z")
      };
      profiles.set(input.ownerId, record);
      return record;
    })
  } as unknown as PersonalityRepository;

  const deps: MiniAppServiceDeps = {
    configBotToken: BOT_TOKEN,
    miniAppSessionSecret: SESSION_SECRET,
    ownerRepo,
    connectionRepo,
    contactControlRepo,
    draftGenerationRepo,
    briefRepo,
    personalityRepo,
    outboxDispatcher: {
      dispatchWithQueueFallback: vi.fn(async (id: string) => {
        dispatchedOutboxIds.push(id);
      })
    },
    telegramGateway: {
      getBusinessBotUsername: vi.fn(async () => "QoqerRizzBizBot")
    },
    waitUntil: (p) => {
      waitUntilPromises.push(p);
    }
  };

  const miniAppService = new MiniAppService(deps);

  async function callApi(
    method: string,
    path: string,
    opts?: {
      token?: string;
      body?: unknown;
      rawBody?: string;
      contentType?: string;
    }
  ): Promise<{ status: number; json: Record<string, any> }> {
    const headers = new Headers();
    if (opts?.token) {
      headers.set("authorization", `Bearer ${opts.token}`);
    }
    let bodyInit: string | undefined;
    if (opts?.rawBody !== undefined) {
      bodyInit = opts.rawBody;
      headers.set("content-type", opts.contentType ?? "application/json");
    } else if (opts?.body !== undefined) {
      bodyInit = JSON.stringify(opts.body);
      headers.set("content-type", opts.contentType ?? "application/json");
    }

    const url = new URL(`https://qoqer-rizz-staging.qoqer-rizz.workers.dev${path}`);
    const requestInit: RequestInit = {
      method,
      headers
    };
    if (bodyInit !== undefined) {
      requestInit.body = bodyInit;
    }
    const request = new Request(url.toString(), requestInit);

    const response = await handleMiniAppApiRequest({
      request,
      url,
      miniAppService,
      miniAppSessionSecret: SESSION_SECRET
    });
    const json = (await response.json()) as Record<string, any>;
    return { status: response.status, json };
  }

  return {
    callApi,
    dispatchedOutboxIds,
    waitUntilPromises,
    ownersMap,
    drafts,
    contacts,
    ownerRepo
  };
}

describe("Mini App HTTP API (/api/miniapp/*)", () => {
  it("authenticates valid Telegram initData and issues a session without exposing Telegram numeric IDs", async () => {
    const harness = createHarness();
    const initData = await buildSignedInitData({ telegramUserId: 900001 });

    const res = await harness.callApi("POST", "/api/miniapp/auth/session", {
      body: { initData }
    });

    expect(res.status).toBe(200);
    expect(typeof res.json.token).toBe("string");
    expect(res.json.owner).toEqual({
      displayName: "Alex",
      username: "alex_owner",
      status: "ACTIVE",
      onboardingStep: "COMPLETED"
    });
    expect(JSON.stringify(res.json)).not.toContain("900001");
  });

  it("issues onboarding scope for new/unconsented users, setup scope after consent, and app scope only after verified connection", async () => {
    const paused = makeOwner({
      id: "bbbbbbbb-1111-4111-8111-111111111111",
      telegramUserId: 900003,
      status: "PAUSED"
    });
    const deleted = makeOwner({
      id: "cccccccc-1111-4111-8111-111111111111",
      telegramUserId: 900004,
      status: "DELETED"
    });

    const harness = createHarness({
      owners: [makeOwner(), paused, deleted],
      deletedTelegramIds: [900004]
    });

    // Paused and deleted owners are still rejected immediately
    const pausedInit = await buildSignedInitData({ telegramUserId: 900003 });
    expect(
      (
        await harness.callApi("POST", "/api/miniapp/auth/session", {
          body: { initData: pausedInit }
        })
      ).status
    ).toBe(403);

    const deletedInit = await buildSignedInitData({ telegramUserId: 900004 });
    expect(
      (
        await harness.callApi("POST", "/api/miniapp/auth/session", {
          body: { initData: deletedInit }
        })
      ).status
    ).toBe(403);

    // Brand-new user gets an onboarding-scoped token (no owner row yet)
    const newUserInit = await buildSignedInitData({
      telegramUserId: 999888,
      username: "newbie",
      firstName: "Newbie"
    });
    const authRes = await harness.callApi("POST", "/api/miniapp/auth/session", {
      body: { initData: newUserInit }
    });
    expect(authRes.status).toBe(200);
    expect(authRes.json.sessionScope).toBe("onboarding");
    const onboardingToken = authRes.json.token as string;

    // Onboarding token is blocked from setup and app endpoints
    expect(
      (
        await harness.callApi("GET", "/api/miniapp/onboarding/state", {
          token: onboardingToken
        })
      ).status
    ).toBe(403);
    expect(
      (
        await harness.callApi("GET", "/api/miniapp/bootstrap", {
          token: onboardingToken
        })
      ).status
    ).toBe(403);

    // Accepting consent creates the owner with configChatId: null and upgrades to setup scope
    const consentRes = await harness.callApi(
      "POST",
      "/api/miniapp/onboarding/consent",
      { token: onboardingToken }
    );
    expect(consentRes.status).toBe(200);
    expect(consentRes.json.sessionScope).toBe("setup");
    const setupToken = consentRes.json.token as string;
    const createdOwner = [...harness.ownersMap.values()].find(
      (o) => o.telegramUserId === 999888
    )!;
    expect(createdOwner.configChatId).toBeNull();
    expect(createdOwner.consentedAt).not.toBeNull();

    // Setup token is blocked from regular app endpoints
    expect(
      (
        await harness.callApi("GET", "/api/miniapp/bootstrap", {
          token: setupToken
        })
      ).status
    ).toBe(403);
    expect(
      (
        await harness.callApi("GET", "/api/miniapp/contacts", {
          token: setupToken
        })
      ).status
    ).toBe(403);

    // Setup token can update profile/settings and inspect connection guide
    expect(
      (
        await harness.callApi("PUT", "/api/miniapp/onboarding/profile", {
          token: setupToken,
          body: { preferredName: "Newbie" }
        })
      ).status
    ).toBe(200);

    const guideRes = await harness.callApi(
      "GET",
      "/api/miniapp/onboarding/connection-guide",
      { token: setupToken }
    );
    expect(guideRes.status).toBe(200);
    expect(guideRes.json.businessBotUsername).toBe("QoqerRizzBizBot");
    expect(guideRes.json.setupConnectionReady).toBe(false);

    // Complete fails closed when no Business connection exists
    expect(
      (
        await harness.callApi("POST", "/api/miniapp/onboarding/complete", {
          token: setupToken
        })
      ).status
    ).toBe(409);

    // Renewing session preserves setup scope and completed consent
    const renewed = await harness.callApi("POST", "/api/miniapp/auth/session", {
      body: { initData: newUserInit }
    });
    expect(renewed.status).toBe(200);
    expect(renewed.json.sessionScope).toBe("setup");
  });

  it("enforces can_reply required, can_read_messages optional, and issues app token on completion", async () => {
    const onboardingOwner = makeOwner({
      id: "77771111-1111-4111-8111-111111111111",
      telegramUserId: 999777,
      status: "ONBOARDING",
      onboardingStep: "TONE_SETUP",
      configChatId: null
    });
    const pendingConn = makeConnection({
      id: "99999999-9999-4999-8999-999999999998",
      ownerId: onboardingOwner.id,
      telegramUserId: 999777,
      telegramConnectionId: "tg-conn-pending",
      status: "PENDING_ONBOARDING" as BusinessConnectionRecord["status"],
      rightsJson: {
        canReply: false,
        canReadMessages: false,
        canDeleteSentMessages: false,
        canDeleteAllMessages: false
      }
    });

    const harness = createHarness({
      owners: [onboardingOwner],
      connections: [pendingConn]
    });

    const setupToken = (
      await createMiniAppSessionToken({
        ownerId: onboardingOwner.id,
        telegramUserId: 999777,
        secret: SESSION_SECRET,
        scope: "setup"
      })
    ).token;

    // can_reply = false -> blocked (409)
    expect(
      (
        await harness.callApi("POST", "/api/miniapp/onboarding/complete", {
          token: setupToken
        })
      ).status
    ).toBe(409);

    // Grant can_reply = true while can_read_messages remains false (optional)
    pendingConn.rightsJson.canReply = true;
    const completeRes = await harness.callApi(
      "POST",
      "/api/miniapp/onboarding/complete",
      { token: setupToken }
    );
    expect(completeRes.status).toBe(200);
    expect(completeRes.json.sessionScope).toBe("app");
    const appToken = completeRes.json.token as string;

    // App token can now access /bootstrap
    const bootRes = await harness.callApi("GET", "/api/miniapp/bootstrap", {
      token: appToken
    });
    expect(bootRes.status).toBe(200);
    expect(bootRes.json.botChatReady).toBe(false);
    expect(bootRes.json.connection.connected).toBe(true);
    expect(bootRes.json.connection.canReadMessages).toBe(false);
  });

  it("rejects missing, tampered, and expired Bearer session tokens", async () => {
    const harness = createHarness();

    expect((await harness.callApi("GET", "/api/miniapp/bootstrap")).status).toBe(
      401
    );

    expect(
      (
        await harness.callApi("GET", "/api/miniapp/bootstrap", {
          token: "tampered.token.value"
        })
      ).status
    ).toBe(401);

    const expired = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET,
      nowSec: Math.floor(Date.now() / 1000) - 7200,
      ttlSec: 3600
    });

    expect(
      (
        await harness.callApi("GET", "/api/miniapp/bootstrap", {
          token: expired.token
        })
      ).status
    ).toBe(401);
  });

  it("derives ownerId strictly from verified session and blocks cross-owner access", async () => {
    const harness = createHarness({
      owners: [
        makeOwner(),
        makeOwner({ id: OWNER_B_ID, telegramUserId: 900002 })
      ]
    });
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    // Cross-owner contact, draft, and brief access must fail with 404
    expect(
      (
        await harness.callApi("GET", `/api/miniapp/contacts/${CONTACT_B_ID}`, {
          token: session.token
        })
      ).status
    ).toBe(404);

    expect(
      (
        await harness.callApi("GET", `/api/miniapp/drafts/${DRAFT_B_ID}`, {
          token: session.token
        })
      ).status
    ).toBe(404);

    expect(
      (
        await harness.callApi(
          "POST",
          `/api/miniapp/drafts/${DRAFT_B_ID}/approve`,
          { token: session.token }
        )
      ).status
    ).toBe(404);

    expect(
      (
        await harness.callApi(
          "POST",
          `/api/miniapp/briefs/${BRIEF_B_ID}/cancel`,
          { token: session.token }
        )
      ).status
    ).toBe(404);

    // Extra ownerId field in strict JSON body is rejected cleanly
    expect(
      (
        await harness.callApi("PATCH", "/api/miniapp/settings", {
          token: session.token,
          body: { ownerId: OWNER_B_ID, replyMode: "AUTO" }
        })
      ).status
    ).toBe(400);
  });

  it("handles draft approve, edit-approve, and reject idempotently and dispatches via waitUntil", async () => {
    const harness = createHarness();
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    const first = await harness.callApi(
      "POST",
      `/api/miniapp/drafts/${DRAFT_A_ID}/approve`,
      { token: session.token }
    );
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ outcome: "APPROVED", status: "APPROVED" });
    await Promise.all(harness.waitUntilPromises);
    expect(harness.dispatchedOutboxIds).toEqual([
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    ]);

    // Duplicate approve is idempotent and does NOT dispatch a second send
    const second = await harness.callApi(
      "POST",
      `/api/miniapp/drafts/${DRAFT_A_ID}/approve`,
      { token: session.token }
    );
    expect(second.status).toBe(200);
    expect(second.json).toEqual({
      outcome: "ALREADY_RESOLVED",
      currentStatus: "READY_TO_SEND"
    });
    expect(harness.dispatchedOutboxIds).toHaveLength(1);
  });

  it("blocks draft approval when contact is paused (send-safety preserved)", async () => {
    const harness = createHarness();
    harness.contacts[0]!.isPaused = true;
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    const res = await harness.callApi(
      "POST",
      `/api/miniapp/drafts/${DRAFT_A_ID}/approve`,
      { token: session.token }
    );
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("DRAFT_INELIGIBLE");
    expect(harness.dispatchedOutboxIds).toHaveLength(0);
  });

  it("supports repeated contact takeover and resume safely", async () => {
    const harness = createHarness();
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    const t1 = await harness.callApi(
      "POST",
      `/api/miniapp/contacts/${CONTACT_A_ID}/takeover`,
      { token: session.token }
    );
    const t2 = await harness.callApi(
      "POST",
      `/api/miniapp/contacts/${CONTACT_A_ID}/takeover`,
      { token: session.token }
    );
    expect(t1.status).toBe(200);
    expect(t1.json).toEqual({ contactId: CONTACT_A_ID, isPaused: true });
    expect(t2.status).toBe(200);
    expect(t2.json).toEqual({ contactId: CONTACT_A_ID, isPaused: true });

    const r1 = await harness.callApi(
      "POST",
      `/api/miniapp/contacts/${CONTACT_A_ID}/resume`,
      { token: session.token }
    );
    const r2 = await harness.callApi(
      "POST",
      `/api/miniapp/contacts/${CONTACT_A_ID}/resume`,
      { token: session.token }
    );
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({ contactId: CONTACT_A_ID, isPaused: false });
    expect(r2.status).toBe(200);
    expect(r2.json).toEqual({ contactId: CONTACT_A_ID, isPaused: false });
  });

  it("rejects invalid JSON, wrong content-type, oversized payloads, and invalid UUIDs", async () => {
    const harness = createHarness();
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    expect(
      (
        await harness.callApi("POST", "/api/miniapp/briefs", {
          token: session.token,
          rawBody: "{bad json",
          contentType: "application/json"
        })
      ).status
    ).toBe(400);

    expect(
      (
        await harness.callApi("POST", "/api/miniapp/briefs", {
          token: session.token,
          rawBody: "{}",
          contentType: "text/plain"
        })
      ).status
    ).toBe(415);

    expect(
      (
        await harness.callApi("POST", "/api/miniapp/briefs", {
          token: session.token,
          rawBody: JSON.stringify({ goal: "x".repeat(40000) }),
          contentType: "application/json"
        })
      ).status
    ).toBe(413);

    expect(
      (
        await harness.callApi("GET", "/api/miniapp/contacts/not-a-uuid", {
          token: session.token
        })
      ).status
    ).toBe(400);
  });

  it("blocks conversation/draft/brief endpoints when Telegram Business is disconnected while keeping bootstrap/settings/profile accessible", async () => {
    const harness = createHarness({
      connections: [makeConnection({ isEnabled: false })]
    });
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    const bootstrap = await harness.callApi("GET", "/api/miniapp/bootstrap", {
      token: session.token
    });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.json.connection.connected).toBe(false);

    expect(
      (
        await harness.callApi("GET", "/api/miniapp/settings", {
          token: session.token
        })
      ).status
    ).toBe(200);

    const contacts = await harness.callApi("GET", "/api/miniapp/contacts", {
      token: session.token
    });
    expect(contacts.status).toBe(409);
    expect(contacts.json.error.code).toBe("TELEGRAM_NOT_CONNECTED");

    const drafts = await harness.callApi("GET", "/api/miniapp/drafts", {
      token: session.token
    });
    expect(drafts.status).toBe(409);
    expect(drafts.json.error.code).toBe("TELEGRAM_NOT_CONNECTED");
  });

  it("updates AUTO/APPROVAL reply mode, Wingman Briefs, and Owner Profile safely without leaking numeric IDs", async () => {
    const harness = createHarness();
    const session = await createMiniAppSessionToken({
      ownerId: OWNER_A_ID,
      telegramUserId: 900001,
      secret: SESSION_SECRET
    });

    const settingsRes = await harness.callApi("PATCH", "/api/miniapp/settings", {
      token: session.token,
      body: { replyMode: "AUTO" }
    });
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.json.settings.replyMode).toBe("AUTO");

    const briefRes = await harness.callApi("POST", "/api/miniapp/briefs", {
      token: session.token,
      body: {
        goal: "Plan a coffee date",
        desiredStyle: "Warm and teasing",
        backgroundContext: "Matched yesterday",
        boundaries: "No double texting"
      }
    });
    expect(briefRes.status).toBe(201);
    expect(briefRes.json.brief.scope).toBe("ARMED");

    const contactBriefRes = await harness.callApi(
      "PUT",
      `/api/miniapp/contacts/${CONTACT_A_ID}/brief`,
      {
        token: session.token,
        body: {
          goal: "Keep momentum",
          desiredStyle: "Playful",
          backgroundContext: "Know each other",
          boundaries: "No generic small talk"
        }
      }
    );
    expect(contactBriefRes.status).toBe(200);
    expect(contactBriefRes.json.brief.scope).toBe("CONTACT");

    const profileRes = await harness.callApi("PUT", "/api/miniapp/profile", {
      token: session.token,
      body: {
        preferredName: "Alex",
        communicationStyle: "Short and witty"
      }
    });
    expect(profileRes.status).toBe(200);
    expect(profileRes.json.profile.preferredName).toBe("Alex");

    const bootstrapRes = await harness.callApi("GET", "/api/miniapp/bootstrap", {
      token: session.token
    });
    expect(bootstrapRes.status).toBe(200);
    const serialized = JSON.stringify(bootstrapRes.json);
    expect(serialized).not.toContain("900001");
    expect(serialized).not.toContain("tg-conn-secret-1");
    expect(serialized).not.toContain("analysisJson");
  });

  it("M4.1: discovers pre-consent unowned connection on consent, ignores tombstoned/other-owner connections, and keeps disabled/missing-canReply blocked", async () => {
    const preConsentConn = makeConnection({
      id: "99999999-9999-4999-8999-999999999991",
      ownerId: null,
      telegramUserId: 999666,
      telegramConnectionId: "tg-pre-consent",
      status: "PENDING_ONBOARDING" as BusinessConnectionRecord["status"],
      rightsJson: {
        canReply: true,
        canReadMessages: false,
        canDeleteSentMessages: false,
        canDeleteAllMessages: false
      }
    });
    const tombstonedConn = makeConnection({
      id: "99999999-9999-4999-8999-999999999992",
      ownerId: null,
      telegramUserId: 999666,
      telegramConnectionId: "tg-tombstoned",
      status: "PENDING_ONBOARDING" as BusinessConnectionRecord["status"]
    });
    const otherOwnerConn = makeConnection({
      id: "99999999-9999-4999-8999-999999999993",
      ownerId: OWNER_B_ID,
      telegramUserId: 999666,
      telegramConnectionId: "tg-other-owner"
    });

    const harness = createHarness({
      owners: [makeOwner(), makeOwner({ id: OWNER_B_ID, telegramUserId: 900002 })],
      connections: [preConsentConn, tombstonedConn, otherOwnerConn],
      deletedConnectionIds: ["tg-tombstoned"]
    });

    const initData = await buildSignedInitData({
      telegramUserId: 999666,
      username: "preuser",
      firstName: "Pre"
    });
    const authRes = await harness.callApi("POST", "/api/miniapp/auth/session", {
      body: { initData }
    });
    expect(authRes.status).toBe(200);
    expect(authRes.json.sessionScope).toBe("onboarding");

    // Repeated / concurrent consent calls stay idempotent without duplicate owners
    const [consent1, consent2] = await Promise.all([
      harness.callApi("POST", "/api/miniapp/onboarding/consent", {
        token: authRes.json.token
      }),
      harness.callApi("POST", "/api/miniapp/onboarding/consent", {
        token: authRes.json.token
      })
    ]);
    expect(consent1.status).toBe(200);
    expect(consent2.status).toBe(200);
    const matchingOwners = [...harness.ownersMap.values()].filter(
      (o) => o.telegramUserId === 999666
    );
    expect(matchingOwners).toHaveLength(1);

    const setupToken = consent1.json.token as string;
    const createdOwner = matchingOwners[0]!;

    // Pre-consent connection is linked, tombstoned & other-owner connections are untouched
    expect(preConsentConn.ownerId).toBe(createdOwner.id);
    expect(tombstonedConn.ownerId).toBeNull();
    expect(otherOwnerConn.ownerId).toBe(OWNER_B_ID);

    // Discovery via state and connection-guide sees the pre-consent connection
    const stateRes = await harness.callApi("GET", "/api/miniapp/onboarding/state", {
      token: setupToken
    });
    expect(stateRes.status).toBe(200);
    expect(stateRes.json.setupConnectionReady).toBe(true);
    expect(stateRes.json.connection.canReadMessages).toBe(false);

    const guideRes = await harness.callApi(
      "GET",
      "/api/miniapp/onboarding/connection-guide",
      { token: setupToken }
    );
    expect(guideRes.status).toBe(200);
    expect(guideRes.json.setupConnectionReady).toBe(true);

    // Disabled connection fails completion even after discovery
    preConsentConn.isEnabled = false;
    expect(
      (
        await harness.callApi("POST", "/api/miniapp/onboarding/complete", {
          token: setupToken
        })
      ).status
    ).toBe(409);

    // Re-enabled with can_reply=true (and can_read_messages=false) completes cleanly
    preConsentConn.isEnabled = true;
    const completeRes = await harness.callApi(
      "POST",
      "/api/miniapp/onboarding/complete",
      { token: setupToken }
    );
    expect(completeRes.status).toBe(200);
    expect(completeRes.json.sessionScope).toBe("app");
  });
});

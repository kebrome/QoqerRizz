import { DEFAULT_ONBOARDING } from "../config/defaults.js";
import {
  buildOwnerProfilePersistencePayload,
  extractOwnerIdentityProfile,
  ownerIdentityFieldsSchema,
  type OwnerIdentityProfile
} from "../domain/owner-profile.js";
import type { TelegramGateway } from "../ports/telegram-gateway.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
  ContactControlRepository,
  ConversationBriefRecord,
  ConversationBriefRepository,
  DraftGenerationRepository,
  MiniAppContactOverview,
  MiniAppPendingDraftSummary,
  OwnerRecord,
  OwnerRepository,
  PersonalityRepository
} from "../ports/repositories.js";
import {
  createMiniAppSessionToken,
  verifyTelegramInitData,
  type MiniAppSessionScope,
  type MiniAppTokenTgUser
} from "../worker/miniapp-auth.js";

export class MiniAppHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "MiniAppHttpError";
  }
}

export interface MiniAppServiceDeps {
  configBotToken: string;
  miniAppSessionSecret?: string | undefined;
  ownerRepo: OwnerRepository;
  connectionRepo: BusinessConnectionRepository;
  contactControlRepo: ContactControlRepository;
  draftGenerationRepo: DraftGenerationRepository;
  briefRepo: ConversationBriefRepository;
  personalityRepo: PersonalityRepository;
  outboxDispatcher?: {
    dispatchWithQueueFallback: (outboxEventId: string) => Promise<unknown>;
  };
  outboxQueue?: {
    send: (msg: { outboxEventId: string }) => Promise<unknown>;
  };
  telegramGateway?: Pick<TelegramGateway, "getBusinessBotUsername"> | undefined;
  waitUntil: (promise: Promise<unknown>) => void;
}

export interface MiniAppBriefDto {
  id: string;
  scope: "ARMED" | "CONTACT";
  contactId: string | null;
  goal: string;
  desiredStyle: string;
  backgroundContext: string;
  boundaries: string;
  status: ConversationBriefRecord["status"];
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface MiniAppConnectionDto {
  connected: boolean;
  status: BusinessConnectionRecord["status"] | null;
  isEnabled: boolean;
  assistantEnabled: boolean;
  canReply: boolean;
  canReadMessages: boolean;
  label: string | null;
}

export interface MiniAppSettingsDto {
  replyMode: OwnerRecord["replyMode"];
  defaultNewContactTone: string;
  burstWindowSec: number;
  maxWaitSec: number;
  autoPauseOnOwnerReplyMin: number;
}

export interface MiniAppContactDto {
  id: string;
  label: string;
  displayName: string | null;
  username: string | null;
  isPaused: boolean;
  updatedAt: string;
  activeBrief: {
    id: string;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
    expiresAt: string;
  } | null;
  pendingDraftCount: number;
}

export interface MiniAppDraftDto {
  id: string;
  contactId: string;
  contactLabel: string;
  draftText: string;
  replyRationale: string | null;
  createdAt: string;
  status: MiniAppPendingDraftSummary["status"];
}

function isReadyBusinessConnection(c: BusinessConnectionRecord): boolean {
  return (
    c.status === "ACTIVE" &&
    c.isEnabled &&
    c.assistantEnabled &&
    c.rightsJson.canReply
  );
}

function isSetupReadyBusinessConnection(c: BusinessConnectionRecord): boolean {
  return (
    (c.status === "ACTIVE" || c.status === "PENDING_ONBOARDING") &&
    c.isEnabled &&
    c.assistantEnabled &&
    c.rightsJson.canReply
  );
}

function sanitizeOwnerSummary(owner: OwnerRecord) {
  return {
    displayName: owner.displayName,
    username: owner.username,
    status: owner.status,
    onboardingStep: owner.onboardingStep
  };
}

function sanitizeBrief(brief: ConversationBriefRecord): MiniAppBriefDto {
  return {
    id: brief.id,
    scope: brief.contactId ? "CONTACT" : "ARMED",
    contactId: brief.contactId,
    goal: brief.goal,
    desiredStyle: brief.desiredStyle,
    backgroundContext: brief.backgroundContext,
    boundaries: brief.boundaries,
    status: brief.status,
    expiresAt: brief.expiresAt.toISOString(),
    createdAt: brief.createdAt.toISOString(),
    updatedAt: brief.updatedAt.toISOString()
  };
}

function sanitizeConnection(
  connections: BusinessConnectionRecord[]
): MiniAppConnectionDto {
  const readyConn = connections.find(isReadyBusinessConnection) ?? null;
  const displayConn = readyConn ?? connections[0] ?? null;

  return {
    connected: Boolean(readyConn),
    status: displayConn?.status ?? null,
    isEnabled: displayConn?.isEnabled ?? false,
    assistantEnabled: displayConn?.assistantEnabled ?? false,
    canReply: displayConn?.rightsJson.canReply ?? false,
    canReadMessages: displayConn?.rightsJson.canReadMessages ?? false,
    label: displayConn?.label ?? null
  };
}

function sanitizeSettings(owner: OwnerRecord): MiniAppSettingsDto {
  return {
    replyMode: owner.replyMode,
    defaultNewContactTone: owner.defaultNewContactTone,
    burstWindowSec: owner.burstWindowSec,
    maxWaitSec: owner.maxWaitSec,
    autoPauseOnOwnerReplyMin: owner.autoPauseOnOwnerReplyMin
  };
}

function buildCleanSettingsPatch(
  patch: Partial<{
    replyMode: OwnerRecord["replyMode"];
    defaultNewContactTone: string;
    burstWindowSec: number;
    maxWaitSec: number;
    autoPauseOnOwnerReplyMin: number;
  }>
): Partial<{
  replyMode: OwnerRecord["replyMode"];
  defaultNewContactTone: string;
  burstWindowSec: number;
  maxWaitSec: number;
  autoPauseOnOwnerReplyMin: number;
}> {
  const cleanPatch: Partial<{
    replyMode: OwnerRecord["replyMode"];
    defaultNewContactTone: string;
    burstWindowSec: number;
    maxWaitSec: number;
    autoPauseOnOwnerReplyMin: number;
  }> = {};
  if (patch.replyMode !== undefined) cleanPatch.replyMode = patch.replyMode;
  if (patch.defaultNewContactTone !== undefined) {
    cleanPatch.defaultNewContactTone = patch.defaultNewContactTone;
  }
  if (patch.burstWindowSec !== undefined) {
    cleanPatch.burstWindowSec = patch.burstWindowSec;
  }
  if (patch.maxWaitSec !== undefined) cleanPatch.maxWaitSec = patch.maxWaitSec;
  if (patch.autoPauseOnOwnerReplyMin !== undefined) {
    cleanPatch.autoPauseOnOwnerReplyMin = patch.autoPauseOnOwnerReplyMin;
  }
  return cleanPatch;
}

function sanitizeContactOverview(
  contact: MiniAppContactOverview
): MiniAppContactDto {
  return {
    id: contact.id,
    label: contact.label,
    displayName: contact.displayName,
    username: contact.username,
    isPaused: contact.isPaused,
    updatedAt: contact.updatedAt.toISOString(),
    activeBrief: contact.activeBrief
      ? {
          id: contact.activeBrief.id,
          goal: contact.activeBrief.goal,
          desiredStyle: contact.activeBrief.desiredStyle,
          backgroundContext: contact.activeBrief.backgroundContext,
          boundaries: contact.activeBrief.boundaries,
          expiresAt: contact.activeBrief.expiresAt.toISOString()
        }
      : null,
    pendingDraftCount: contact.pendingDraftCount
  };
}

function sanitizeDraft(draft: MiniAppPendingDraftSummary): MiniAppDraftDto {
  return {
    id: draft.id,
    contactId: draft.contactId,
    contactLabel: draft.contactLabel,
    draftText: draft.draftText,
    replyRationale: draft.replyRationale,
    createdAt: draft.createdAt.toISOString(),
    status: draft.status
  };
}

export class MiniAppService {
  constructor(private readonly deps: MiniAppServiceDeps) {}

  async createSessionFromInitData(initData: string): Promise<{
    sessionScope: MiniAppSessionScope;
    token: string;
    expiresAt: string;
    owner: {
      displayName: string | null;
      username: string | null;
      status: OwnerRecord["status"];
      onboardingStep: OwnerRecord["onboardingStep"];
    };
  }> {
    if (!this.deps.miniAppSessionSecret) {
      throw new MiniAppHttpError(
        503,
        "SERVICE_UNAVAILABLE",
        "Mini App authentication is not configured."
      );
    }

    const verified = await verifyTelegramInitData({
      initData,
      botToken: this.deps.configBotToken
    });
    if (!verified.ok) {
      throw new MiniAppHttpError(
        401,
        "UNAUTHORIZED",
        "Invalid or expired Telegram authentication."
      );
    }

    const isDeleted = await this.deps.ownerRepo.isDeletedAccount(
      verified.user.id
    );
    if (isDeleted) {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }

    const tgDisplayName =
      [verified.user.first_name, verified.user.last_name]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(" ")
        .trim() ||
      verified.user.username ||
      null;

    const tgUser: MiniAppTokenTgUser = {
      id: verified.user.id,
      username: verified.user.username ?? null,
      displayName: tgDisplayName
    };

    const owner = await this.deps.ownerRepo.findByTelegramUserId(
      verified.user.id
    );

    if (!owner) {
      const session = await createMiniAppSessionToken({
        ownerId: `pending:${verified.user.id}`,
        telegramUserId: verified.user.id,
        secret: this.deps.miniAppSessionSecret,
        scope: "onboarding",
        tgUser
      });

      return {
        sessionScope: "onboarding",
        token: session.token,
        expiresAt: new Date(session.expiresAtSec * 1000).toISOString(),
        owner: {
          displayName: tgUser.displayName,
          username: tgUser.username,
          status: "ONBOARDING",
          onboardingStep: "CONSENT_PENDING"
        }
      };
    }

    if (owner.status === "DELETED" || owner.status === "PAUSED") {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }

    if (
      owner.status === "ONBOARDING" &&
      (!owner.consentedAt || owner.onboardingStep === "CONSENT_PENDING")
    ) {
      const session = await createMiniAppSessionToken({
        ownerId: owner.id,
        telegramUserId: owner.telegramUserId,
        secret: this.deps.miniAppSessionSecret,
        scope: "onboarding",
        tgUser
      });

      return {
        sessionScope: "onboarding",
        token: session.token,
        expiresAt: new Date(session.expiresAtSec * 1000).toISOString(),
        owner: sanitizeOwnerSummary(owner)
      };
    }

    const sessionScope: MiniAppSessionScope =
      owner.status === "ACTIVE" && owner.onboardingStep === "COMPLETED"
        ? "app"
        : "setup";

    const session = await createMiniAppSessionToken({
      ownerId: owner.id,
      telegramUserId: owner.telegramUserId,
      secret: this.deps.miniAppSessionSecret,
      scope: sessionScope
    });

    return {
      sessionScope,
      token: session.token,
      expiresAt: new Date(session.expiresAtSec * 1000).toISOString(),
      owner: sanitizeOwnerSummary(owner)
    };
  }

  async acceptOnboardingConsent(auth: {
    ownerId: string;
    scope: MiniAppSessionScope;
    tgUser?: MiniAppTokenTgUser | undefined;
  }): Promise<{
    sessionScope: MiniAppSessionScope;
    token: string;
    expiresAt: string;
    owner: {
      displayName: string | null;
      username: string | null;
      status: OwnerRecord["status"];
      onboardingStep: OwnerRecord["onboardingStep"];
    };
  }> {
    if (!this.deps.miniAppSessionSecret) {
      throw new MiniAppHttpError(
        503,
        "SERVICE_UNAVAILABLE",
        "Mini App authentication is not configured."
      );
    }

    if (!this.deps.ownerRepo.upsertAndConsentFromMiniAppAtomically) {
      throw new MiniAppHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Mini App onboarding is unavailable."
      );
    }

    let tgUser = auth.tgUser;
    if (!tgUser) {
      const existing = await this.deps.ownerRepo.findById(auth.ownerId);
      if (!existing) {
        throw new MiniAppHttpError(
          401,
          "UNAUTHORIZED",
          "Session is no longer valid."
        );
      }
      tgUser = {
        id: existing.telegramUserId,
        username: existing.username,
        displayName: existing.displayName
      };
    }

    const res = await this.deps.ownerRepo.upsertAndConsentFromMiniAppAtomically({
      telegramUserId: tgUser.id,
      username: tgUser.username,
      displayName: tgUser.displayName,
      consentVersion: DEFAULT_ONBOARDING.currentConsentVersion
    });

    if (res.outcome === "DELETED" || res.outcome === "INELIGIBLE") {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }
    if (res.outcome !== "CONSENTED") {
      throw new MiniAppHttpError(
        409,
        "CONFLICT",
        "Unable to record consent."
      );
    }

    const nextScope: MiniAppSessionScope =
      res.owner.status === "ACTIVE" && res.owner.onboardingStep === "COMPLETED"
        ? "app"
        : "setup";

    const session = await createMiniAppSessionToken({
      ownerId: res.owner.id,
      telegramUserId: res.owner.telegramUserId,
      secret: this.deps.miniAppSessionSecret,
      scope: nextScope
    });

    return {
      sessionScope: nextScope,
      token: session.token,
      expiresAt: new Date(session.expiresAtSec * 1000).toISOString(),
      owner: sanitizeOwnerSummary(res.owner)
    };
  }

  async getOnboardingState(ownerId: string): Promise<{
    owner: {
      displayName: string | null;
      username: string | null;
      status: OwnerRecord["status"];
      onboardingStep: OwnerRecord["onboardingStep"];
    };
    settings: MiniAppSettingsDto;
    connection: MiniAppConnectionDto;
    setupConnectionReady: boolean;
    profile: OwnerIdentityProfile;
    businessBotUsername: string | null;
    botChatReady: boolean;
  }> {
    const owner = await this.requireConsentedOwner(ownerId);
    await this.deps.connectionRepo.linkUnownedConnectionsForOwner?.(owner.id);
    const [connections, profileRecord, businessBotUsername] = await Promise.all([
      this.deps.connectionRepo.listByOwnerId(owner.id),
      this.deps.personalityRepo.getActiveProfile(owner.id),
      this.getSafeBusinessBotUsername()
    ]);

    return {
      owner: sanitizeOwnerSummary(owner),
      settings: sanitizeSettings(owner),
      connection: sanitizeConnection(connections),
      setupConnectionReady: connections.some(isSetupReadyBusinessConnection),
      profile: extractOwnerIdentityProfile(profileRecord),
      businessBotUsername,
      botChatReady: owner.configChatId !== null
    };
  }

  async updateOnboardingProfile(
    ownerId: string,
    input: unknown
  ): Promise<{ profile: OwnerIdentityProfile }> {
    await this.requireConsentedOwner(ownerId);
    const parsed = ownerIdentityFieldsSchema.safeParse(input);
    if (!parsed.success) {
      throw new MiniAppHttpError(
        400,
        "VALIDATION_ERROR",
        "Invalid profile fields."
      );
    }

    const payload = buildOwnerProfilePersistencePayload(parsed.data);
    const saved = await this.deps.personalityRepo.saveOwnerProfileAtomically({
      ownerId,
      ...payload,
      auditAction: "MINIAPP_ONBOARDING_PROFILE_UPDATED"
    });

    return { profile: extractOwnerIdentityProfile(saved) };
  }

  async updateOnboardingSettings(
    ownerId: string,
    patch: Partial<{
      replyMode: OwnerRecord["replyMode"];
      defaultNewContactTone: string;
      burstWindowSec: number;
      maxWaitSec: number;
      autoPauseOnOwnerReplyMin: number;
    }>
  ): Promise<{ settings: MiniAppSettingsDto }> {
    const owner = await this.requireConsentedOwner(ownerId);
    const cleanPatch = buildCleanSettingsPatch(patch);
    if (Object.keys(cleanPatch).length === 0) {
      throw new MiniAppHttpError(
        400,
        "VALIDATION_ERROR",
        "At least one setting field must be provided."
      );
    }

    await this.deps.ownerRepo.updateSettingsAtomically({
      ownerId: owner.id,
      patch: cleanPatch,
      auditAction: "MINIAPP_ONBOARDING_SETTINGS_UPDATED"
    });

    const updated = await this.requireConsentedOwner(owner.id);
    return { settings: sanitizeSettings(updated) };
  }

  async getOnboardingConnectionGuide(ownerId: string): Promise<{
    businessBotUsername: string | null;
    connection: MiniAppConnectionDto;
    setupConnectionReady: boolean;
  }> {
    const owner = await this.requireConsentedOwner(ownerId);
    await this.deps.connectionRepo.linkUnownedConnectionsForOwner?.(owner.id);
    const [connections, businessBotUsername] = await Promise.all([
      this.deps.connectionRepo.listByOwnerId(owner.id),
      this.getSafeBusinessBotUsername()
    ]);

    return {
      businessBotUsername,
      connection: sanitizeConnection(connections),
      setupConnectionReady: connections.some(isSetupReadyBusinessConnection)
    };
  }

  async completeOnboarding(ownerId: string): Promise<{
    sessionScope: "app";
    token: string;
    expiresAt: string;
    owner: {
      displayName: string | null;
      username: string | null;
      status: OwnerRecord["status"];
      onboardingStep: OwnerRecord["onboardingStep"];
    };
    connection: MiniAppConnectionDto;
  }> {
    if (!this.deps.miniAppSessionSecret) {
      throw new MiniAppHttpError(
        503,
        "SERVICE_UNAVAILABLE",
        "Mini App authentication is not configured."
      );
    }
    if (!this.deps.ownerRepo.completeMiniAppOnboardingAndLinkAtomically) {
      throw new MiniAppHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Mini App onboarding completion is unavailable."
      );
    }

    await this.requireConsentedOwner(ownerId);
    const res =
      await this.deps.ownerRepo.completeMiniAppOnboardingAndLinkAtomically({
        ownerId
      });

    if (res.outcome === "NOT_FOUND") {
      throw new MiniAppHttpError(
        401,
        "UNAUTHORIZED",
        "Session is no longer valid."
      );
    }
    if (res.outcome === "INELIGIBLE") {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }
    if (res.outcome === "CONSENT_REQUIRED") {
      throw new MiniAppHttpError(
        403,
        "CONSENT_REQUIRED",
        "Please accept terms before completing setup."
      );
    }
    if (res.outcome === "NOT_CONNECTED") {
      throw new MiniAppHttpError(
        409,
        "TELEGRAM_NOT_CONNECTED",
        "Connect QoqerRizz Business in Telegram Settings → Account → Chat Automation and enable Reply to messages first."
      );
    }
    if (res.outcome !== "COMPLETED") {
      throw new MiniAppHttpError(
        409,
        "CONFLICT",
        "Unable to complete onboarding."
      );
    }

    const [connections, session] = await Promise.all([
      this.deps.connectionRepo.listByOwnerId(res.owner.id),
      createMiniAppSessionToken({
        ownerId: res.owner.id,
        telegramUserId: res.owner.telegramUserId,
        secret: this.deps.miniAppSessionSecret,
        scope: "app"
      })
    ]);

    return {
      sessionScope: "app",
      token: session.token,
      expiresAt: new Date(session.expiresAtSec * 1000).toISOString(),
      owner: sanitizeOwnerSummary(res.owner),
      connection: sanitizeConnection(connections)
    };
  }

  async getBootstrap(ownerId: string): Promise<{
    owner: {
      displayName: string | null;
      username: string | null;
      status: OwnerRecord["status"];
      onboardingStep: OwnerRecord["onboardingStep"];
    };
    settings: MiniAppSettingsDto;
    connection: MiniAppConnectionDto;
    profile: OwnerIdentityProfile;
    pendingDraftCount: number;
    armedBrief: MiniAppBriefDto | null;
    botChatReady: boolean;
  }> {
    const owner = await this.requireEligibleOwner(ownerId);
    const [connections, profileRecord, armedBrief, pendingDrafts] =
      await Promise.all([
        this.deps.connectionRepo.listByOwnerId(owner.id),
        this.deps.personalityRepo.getActiveProfile(owner.id),
        this.deps.briefRepo.getArmedBriefForOwner(owner.id),
        this.deps.draftGenerationRepo.listPendingDraftsForOwner
          ? this.deps.draftGenerationRepo.listPendingDraftsForOwner(owner.id, 25)
          : Promise.resolve([])
      ]);

    return {
      owner: sanitizeOwnerSummary(owner),
      settings: sanitizeSettings(owner),
      connection: sanitizeConnection(connections),
      profile: extractOwnerIdentityProfile(profileRecord),
      pendingDraftCount: pendingDrafts.length,
      armedBrief: armedBrief ? sanitizeBrief(armedBrief) : null,
      botChatReady: owner.configChatId !== null
    };
  }

  async listContacts(
    ownerId: string,
    limit = 25
  ): Promise<{ contacts: MiniAppContactDto[] }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    if (this.deps.contactControlRepo.listContactOverviewsForOwner) {
      const overviews =
        await this.deps.contactControlRepo.listContactOverviewsForOwner(
          ownerId,
          limit
        );
      return { contacts: overviews.map(sanitizeContactOverview) };
    }

    const summaries = await this.deps.contactControlRepo.listContactsForOwner(
      ownerId,
      limit
    );
    return {
      contacts: summaries.map((row) => ({
        id: row.id,
        label: row.displayName ?? (row.username ? `@${row.username}` : "Contact"),
        displayName: row.displayName,
        username: row.username,
        isPaused: row.isPaused,
        updatedAt: row.updatedAt.toISOString(),
        activeBrief: null,
        pendingDraftCount: 0
      }))
    };
  }

  async getContactDetail(
    ownerId: string,
    contactId: string
  ): Promise<{ contact: MiniAppContactDto }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    if (!this.deps.contactControlRepo.getContactOverviewForOwner) {
      throw new MiniAppHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Contact detail lookup is unavailable."
      );
    }

    const contact =
      await this.deps.contactControlRepo.getContactOverviewForOwner(
        ownerId,
        contactId
      );
    if (!contact) {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Contact not found.");
    }

    return { contact: sanitizeContactOverview(contact) };
  }

  async listDrafts(
    ownerId: string,
    limit = 25
  ): Promise<{ drafts: MiniAppDraftDto[] }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const drafts = this.deps.draftGenerationRepo.listPendingDraftsForOwner
      ? await this.deps.draftGenerationRepo.listPendingDraftsForOwner(
          ownerId,
          limit
        )
      : [];

    return { drafts: drafts.map(sanitizeDraft) };
  }

  async getDraftDetail(
    ownerId: string,
    draftId: string
  ): Promise<{ draft: MiniAppDraftDto }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const draft = this.deps.draftGenerationRepo.getDraftDetailForOwner
      ? await this.deps.draftGenerationRepo.getDraftDetailForOwner(
          ownerId,
          draftId
        )
      : null;

    if (!draft) {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Draft not found.");
    }

    return { draft: sanitizeDraft(draft) };
  }

  async approveDraft(
    ownerId: string,
    draftId: string
  ): Promise<
    | { outcome: "APPROVED"; status: "APPROVED" }
    | {
        outcome: "ALREADY_RESOLVED";
        currentStatus: MiniAppPendingDraftSummary["status"];
      }
  > {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const result = await this.deps.draftGenerationRepo.approveDraftAtomically({
      ownerId,
      draftId
    });

    if (result.outcome === "APPROVED") {
      this.enqueueOutboxDispatch(result.outboxEventId);
      return { outcome: "APPROVED", status: "APPROVED" };
    }

    if (result.outcome === "ALREADY_RESOLVED") {
      if (!result.currentStatus) {
        throw new MiniAppHttpError(404, "NOT_FOUND", "Draft not found.");
      }
      return {
        outcome: "ALREADY_RESOLVED",
        currentStatus: result.currentStatus
      };
    }

    if (result.outcome === "CANCELLED_INELIGIBLE") {
      throw new MiniAppHttpError(
        409,
        "DRAFT_INELIGIBLE",
        "Draft is no longer eligible to send."
      );
    }

    throw new MiniAppHttpError(409, "CONFLICT", "Draft could not be approved.");
  }

  async editAndApproveDraft(
    ownerId: string,
    draftId: string,
    editedText: string
  ): Promise<
    | { outcome: "APPROVED"; status: "APPROVED" }
    | {
        outcome: "ALREADY_RESOLVED";
        currentStatus: MiniAppPendingDraftSummary["status"];
      }
  > {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const trimmed = editedText.trim();
    if (!trimmed || trimmed.length > 4096) {
      throw new MiniAppHttpError(
        400,
        "VALIDATION_ERROR",
        "Edited reply must be between 1 and 4096 characters."
      );
    }

    const result =
      await this.deps.draftGenerationRepo.editAndApproveDraftAtomically({
        ownerId,
        draftId,
        editedText: trimmed,
        sourceKey: `miniapp:${crypto.randomUUID()}`
      });

    if (result.outcome === "APPROVED") {
      this.enqueueOutboxDispatch(result.outboxEventId);
      return { outcome: "APPROVED", status: "APPROVED" };
    }

    if (result.outcome === "ALREADY_RESOLVED") {
      if (!result.currentStatus) {
        throw new MiniAppHttpError(404, "NOT_FOUND", "Draft not found.");
      }
      return {
        outcome: "ALREADY_RESOLVED",
        currentStatus: result.currentStatus
      };
    }

    if (result.outcome === "CANCELLED_INELIGIBLE") {
      throw new MiniAppHttpError(
        409,
        "DRAFT_INELIGIBLE",
        "Draft is no longer eligible to send."
      );
    }

    throw new MiniAppHttpError(409, "CONFLICT", "Draft could not be edited.");
  }

  async rejectDraft(
    ownerId: string,
    draftId: string
  ): Promise<
    | { outcome: "REJECTED"; status: "REJECTED" }
    | {
        outcome: "ALREADY_RESOLVED";
        currentStatus: MiniAppPendingDraftSummary["status"];
      }
  > {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const result = await this.deps.draftGenerationRepo.rejectDraftAtomically({
      ownerId,
      draftId,
      sourceKey: `miniapp:${crypto.randomUUID()}`
    });

    if (result.outcome === "REJECTED") {
      return { outcome: "REJECTED", status: "REJECTED" };
    }

    if (result.outcome === "ALREADY_RESOLVED") {
      if (!result.currentStatus) {
        throw new MiniAppHttpError(404, "NOT_FOUND", "Draft not found.");
      }
      return {
        outcome: "ALREADY_RESOLVED",
        currentStatus: result.currentStatus
      };
    }

    if (result.outcome === "CANCELLED_INELIGIBLE") {
      throw new MiniAppHttpError(
        409,
        "DRAFT_INELIGIBLE",
        "Draft is no longer eligible."
      );
    }

    throw new MiniAppHttpError(409, "CONFLICT", "Draft could not be rejected.");
  }

  async takeoverContact(
    ownerId: string,
    contactId: string
  ): Promise<{ contactId: string; isPaused: boolean }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const result =
      await this.deps.contactControlRepo.setContactManualTakeoverAtomically({
        ownerId,
        contactId
      });

    if (result.outcome === "NOT_FOUND") {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Contact not found.");
    }
    if (result.outcome !== "UPDATED") {
      throw new MiniAppHttpError(
        409,
        "CONFLICT",
        "Contact takeover could not be updated."
      );
    }

    for (const outboxEventId of result.outboxEventIds) {
      this.enqueueOutboxDispatch(outboxEventId);
    }

    return { contactId: result.contactId, isPaused: result.isPaused };
  }

  async resumeContact(
    ownerId: string,
    contactId: string
  ): Promise<{ contactId: string; isPaused: boolean }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const result = await this.deps.contactControlRepo.resumeContactAiAtomically(
      {
        ownerId,
        contactId
      }
    );

    if (result.outcome === "NOT_FOUND") {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Contact not found.");
    }
    if (result.outcome !== "UPDATED") {
      throw new MiniAppHttpError(
        409,
        "CONFLICT",
        "Contact AI could not be resumed."
      );
    }

    return { contactId: result.contactId, isPaused: result.isPaused };
  }

  async createArmedBrief(
    ownerId: string,
    input: {
      goal: string;
      desiredStyle: string;
      backgroundContext: string;
      boundaries: string;
    }
  ): Promise<{ brief: MiniAppBriefDto }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    const brief = await this.deps.briefRepo.armBriefAtomically({
      ownerId,
      goal: input.goal,
      desiredStyle: input.desiredStyle,
      backgroundContext: input.backgroundContext,
      boundaries: input.boundaries
    });

    return { brief: sanitizeBrief(brief) };
  }

  async upsertContactBrief(
    ownerId: string,
    contactId: string,
    input: {
      goal: string;
      desiredStyle: string;
      backgroundContext: string;
      boundaries: string;
    }
  ): Promise<{ brief: MiniAppBriefDto }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    if (!this.deps.briefRepo.upsertContactBriefAtomically) {
      throw new MiniAppHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Contact brief updates are unavailable."
      );
    }

    const result = await this.deps.briefRepo.upsertContactBriefAtomically({
      ownerId,
      contactId,
      goal: input.goal,
      desiredStyle: input.desiredStyle,
      backgroundContext: input.backgroundContext,
      boundaries: input.boundaries
    });

    if (result.outcome === "NOT_FOUND") {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Contact not found.");
    }
    if (result.outcome === "NO_ACTIVE_CONNECTION") {
      throw new MiniAppHttpError(
        409,
        "TELEGRAM_NOT_CONNECTED",
        "An active Telegram Business connection is required."
      );
    }
    if (result.outcome === "AMBIGUOUS_CONNECTION") {
      throw new MiniAppHttpError(
        409,
        "AMBIGUOUS_CONNECTION",
        "Unable to resolve a single active connection for this contact."
      );
    }
    if (result.outcome !== "UPSERTED") {
      throw new MiniAppHttpError(
        409,
        "CONFLICT",
        "Unable to update contact brief."
      );
    }

    return { brief: sanitizeBrief(result.brief) };
  }

  async cancelBrief(
    ownerId: string,
    briefId: string
  ): Promise<{ cancelled: boolean }> {
    await this.requireEligibleOwner(ownerId);
    await this.requireConnectedTelegram(ownerId);

    if (!this.deps.briefRepo.cancelBriefByIdAtomically) {
      throw new MiniAppHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Brief cancellation is unavailable."
      );
    }

    const result = await this.deps.briefRepo.cancelBriefByIdAtomically({
      ownerId,
      briefId
    });
    if (!result.cancelled) {
      throw new MiniAppHttpError(404, "NOT_FOUND", "Brief not found.");
    }

    return { cancelled: true };
  }

  async getSettings(ownerId: string): Promise<{
    settings: MiniAppSettingsDto;
    connection: MiniAppConnectionDto;
    profile: OwnerIdentityProfile;
  }> {
    const owner = await this.requireEligibleOwner(ownerId);
    const [connections, profileRecord] = await Promise.all([
      this.deps.connectionRepo.listByOwnerId(owner.id),
      this.deps.personalityRepo.getActiveProfile(owner.id)
    ]);

    return {
      settings: sanitizeSettings(owner),
      connection: sanitizeConnection(connections),
      profile: extractOwnerIdentityProfile(profileRecord)
    };
  }

  async updateSettings(
    ownerId: string,
    patch: Partial<{
      replyMode: OwnerRecord["replyMode"];
      defaultNewContactTone: string;
      burstWindowSec: number;
      maxWaitSec: number;
      autoPauseOnOwnerReplyMin: number;
    }>
  ): Promise<{ settings: MiniAppSettingsDto }> {
    const owner = await this.requireEligibleOwner(ownerId);
    const cleanPatch = buildCleanSettingsPatch(patch);

    if (Object.keys(cleanPatch).length === 0) {
      throw new MiniAppHttpError(
        400,
        "VALIDATION_ERROR",
        "At least one setting field must be provided."
      );
    }

    await this.deps.ownerRepo.updateSettingsAtomically({
      ownerId: owner.id,
      patch: cleanPatch,
      auditAction: "MINIAPP_SETTINGS_UPDATED"
    });

    const updated = await this.requireEligibleOwner(owner.id);
    return { settings: sanitizeSettings(updated) };
  }

  async getProfile(ownerId: string): Promise<{ profile: OwnerIdentityProfile }> {
    await this.requireEligibleOwner(ownerId);
    const record = await this.deps.personalityRepo.getActiveProfile(ownerId);
    return { profile: extractOwnerIdentityProfile(record) };
  }

  async updateProfile(
    ownerId: string,
    input: unknown
  ): Promise<{ profile: OwnerIdentityProfile }> {
    await this.requireEligibleOwner(ownerId);

    const parsed = ownerIdentityFieldsSchema.safeParse(input);
    if (!parsed.success) {
      throw new MiniAppHttpError(
        400,
        "VALIDATION_ERROR",
        "Invalid profile fields."
      );
    }

    const payload = buildOwnerProfilePersistencePayload(parsed.data);
    const saved = await this.deps.personalityRepo.saveOwnerProfileAtomically({
      ownerId,
      ...payload,
      auditAction: "MINIAPP_PROFILE_UPDATED"
    });

    return { profile: extractOwnerIdentityProfile(saved) };
  }

  private async requireConsentedOwner(ownerId: string): Promise<OwnerRecord> {
    const owner = await this.deps.ownerRepo.findById(ownerId);
    if (!owner) {
      throw new MiniAppHttpError(
        401,
        "UNAUTHORIZED",
        "Session is no longer valid."
      );
    }

    const isDeleted = await this.deps.ownerRepo.isDeletedAccount(
      owner.telegramUserId
    );
    if (isDeleted) {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }

    this.assertOwnerConsented(owner);
    return owner;
  }

  private async requireEligibleOwner(ownerId: string): Promise<OwnerRecord> {
    const owner = await this.requireConsentedOwner(ownerId);
    if (owner.status !== "ACTIVE" || owner.onboardingStep !== "COMPLETED") {
      throw new MiniAppHttpError(
        403,
        "ONBOARDING_INCOMPLETE",
        "Please finish onboarding setup first."
      );
    }
    return owner;
  }

  private assertOwnerConsented(owner: OwnerRecord): void {
    if (owner.status === "DELETED" || owner.status === "PAUSED") {
      throw new MiniAppHttpError(
        403,
        "FORBIDDEN",
        "Account is not eligible for Mini App access."
      );
    }

    if (!owner.consentedAt || owner.onboardingStep === "CONSENT_PENDING") {
      throw new MiniAppHttpError(
        403,
        "CONSENT_REQUIRED",
        "Please accept terms first."
      );
    }
  }

  private async getSafeBusinessBotUsername(): Promise<string | null> {
    if (!this.deps.telegramGateway?.getBusinessBotUsername) {
      return null;
    }
    try {
      return await this.deps.telegramGateway.getBusinessBotUsername();
    } catch {
      return null;
    }
  }

  private async requireConnectedTelegram(ownerId: string): Promise<void> {
    const connections = await this.deps.connectionRepo.listByOwnerId(ownerId);
    if (!connections.some(isReadyBusinessConnection)) {
      throw new MiniAppHttpError(
        409,
        "TELEGRAM_NOT_CONNECTED",
        "Connect Telegram Business in Bot A before using conversation features."
      );
    }
  }

  private enqueueOutboxDispatch(outboxEventId: string): void {
    if (this.deps.outboxDispatcher) {
      this.deps.waitUntil(
        this.deps.outboxDispatcher
          .dispatchWithQueueFallback(outboxEventId)
          .catch(() => {})
      );
    } else if (this.deps.outboxQueue) {
      this.deps.waitUntil(
        this.deps.outboxQueue.send({ outboxEventId }).catch(() => {})
      );
    }
  }
}

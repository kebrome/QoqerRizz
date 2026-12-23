export type ReplyMode = "AUTO" | "APPROVAL";
export type MiniAppSessionScope = "onboarding" | "setup" | "app";

export interface MiniAppOwnerDto {
  displayName: string | null;
  username: string | null;
  status: "ONBOARDING" | "ACTIVE" | "PAUSED" | "DELETED";
  onboardingStep: "CONSENT_PENDING" | "TONE_SETUP" | "COMPLETED";
}

export interface MiniAppSettingsDto {
  replyMode: ReplyMode;
  defaultNewContactTone: string;
  burstWindowSec: number;
  maxWaitSec: number;
  autoPauseOnOwnerReplyMin: number;
}

export interface MiniAppConnectionDto {
  connected: boolean;
  status: "ACTIVE" | "DISCONNECTED" | "PENDING_REACTIVATION" | null;
  isEnabled: boolean;
  assistantEnabled: boolean;
  canReply: boolean;
  canReadMessages: boolean;
  label: string | null;
}

export interface OwnerIdentityProfile {
  preferredName?: string;
  age?: number;
  gender?: string;
  occupationOrStudies?: string;
  personalityDescription?: string;
  communicationStyle?: string;
  humorPreferences?: string;
  datingPreferences?: string;
  likesAndDislikes?: string;
  personalBoundaries?: string;
  otherContext?: string;
}

export interface MiniAppBriefDto {
  id: string;
  scope: "ARMED" | "CONTACT";
  contactId: string | null;
  goal: string;
  desiredStyle: string;
  backgroundContext: string;
  boundaries: string;
  status:
    | "ARMED"
    | "PENDING_CONFIRMATION"
    | "ACTIVE"
    | "EXPIRED"
    | "CANCELLED";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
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
  status:
    | "PENDING_APPROVAL"
    | "READY_TO_SEND"
    | "SENDING"
    | "SENT"
    | "REJECTED"
    | "CANCELLED_STALE";
}

export interface MiniAppBootstrapDto {
  owner: MiniAppOwnerDto;
  settings: MiniAppSettingsDto;
  connection: MiniAppConnectionDto;
  profile: OwnerIdentityProfile;
  pendingDraftCount: number;
  armedBrief: MiniAppBriefDto | null;
  botChatReady?: boolean;
}

export interface MiniAppAuthSessionDto {
  sessionScope: MiniAppSessionScope;
  token: string;
  expiresAt: string;
  owner: MiniAppOwnerDto;
}

export interface MiniAppOnboardingStateDto {
  owner: MiniAppOwnerDto;
  settings: MiniAppSettingsDto;
  connection: MiniAppConnectionDto;
  setupConnectionReady: boolean;
  profile: OwnerIdentityProfile;
  businessBotUsername: string | null;
  botChatReady: boolean;
}

export interface MiniAppConnectionGuideDto {
  businessBotUsername: string | null;
  connection: MiniAppConnectionDto;
  setupConnectionReady: boolean;
}

export interface BriefInputPayload {
  goal: string;
  desiredStyle: string;
  backgroundContext: string;
  boundaries: string;
}

export type DraftActionResult =
  | { outcome: "APPROVED"; status: "APPROVED" }
  | { outcome: "REJECTED"; status: "REJECTED" }
  | { outcome: "ALREADY_RESOLVED"; currentStatus: MiniAppDraftDto["status"] };

export class MiniAppClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "MiniAppClientError";
  }
}

function mapUserFriendlyError(
  status: number,
  code: string,
  fallbackMessage: string
): string {
  if (status === 401) {
    return "Your session expired. Close and reopen QoqerRizz from Telegram to continue.";
  }
  if (code === "CONSENT_REQUIRED") {
    return "Please accept the terms to continue.";
  }
  if (code === "ONBOARDING_INCOMPLETE") {
    return "Please finish setting up your account first.";
  }
  if (code === "TELEGRAM_NOT_CONNECTED") {
    return "Connect your Telegram Business account in the QoqerRizz bot before managing conversations.";
  }
  if (code === "DRAFT_INELIGIBLE") {
    return "This reply can no longer be sent because the conversation changed or the 24-hour window expired.";
  }
  if (code === "AMBIGUOUS_CONNECTION") {
    return "Multiple active Telegram connections were found for this contact. Please manage this brief in Telegram.";
  }
  if (status === 403) {
    return "Your account is not eligible for Mini App access right now. Check your status in the QoqerRizz bot.";
  }
  if (status === 404) {
    return "That item is no longer available.";
  }
  if (status === 400) {
    return fallbackMessage || "Please check the entered details and try again.";
  }
  return "Something went wrong. Please try again.";
}

export class MiniAppApiClient {
  private bearerToken: string | null = null;

  constructor(
    private readonly onSessionExpired?: () => void,
    private readonly fetchImpl: typeof fetch = fetch.bind(globalThis)
  ) {}

  setToken(token: string | null): void {
    this.bearerToken = token;
  }

  hasToken(): boolean {
    return this.bearerToken !== null;
  }

  async authenticate(initData: string): Promise<MiniAppAuthSessionDto> {
    const res = await this.rawRequest<MiniAppAuthSessionDto>(
      "POST",
      "/api/miniapp/auth/session",
      { initData },
      false
    );
    this.bearerToken = res.token;
    return res;
  }

  async acceptOnboardingConsent(): Promise<MiniAppAuthSessionDto> {
    const res = await this.rawRequest<MiniAppAuthSessionDto>(
      "POST",
      "/api/miniapp/onboarding/consent"
    );
    this.bearerToken = res.token;
    return res;
  }

  getOnboardingState(): Promise<MiniAppOnboardingStateDto> {
    return this.rawRequest("GET", "/api/miniapp/onboarding/state");
  }

  updateOnboardingProfile(
    profile: OwnerIdentityProfile
  ): Promise<{ profile: OwnerIdentityProfile }> {
    return this.rawRequest("PUT", "/api/miniapp/onboarding/profile", profile);
  }

  updateOnboardingSettings(
    patch: Partial<MiniAppSettingsDto>
  ): Promise<{ settings: MiniAppSettingsDto }> {
    return this.rawRequest("PATCH", "/api/miniapp/onboarding/settings", patch);
  }

  getOnboardingConnectionGuide(): Promise<MiniAppConnectionGuideDto> {
    return this.rawRequest("GET", "/api/miniapp/onboarding/connection-guide");
  }

  async completeOnboarding(): Promise<{
    sessionScope: "app";
    token: string;
    expiresAt: string;
    owner: MiniAppOwnerDto;
    connection: MiniAppConnectionDto;
  }> {
    const res = await this.rawRequest<{
      sessionScope: "app";
      token: string;
      expiresAt: string;
      owner: MiniAppOwnerDto;
      connection: MiniAppConnectionDto;
    }>("POST", "/api/miniapp/onboarding/complete");
    this.bearerToken = res.token;
    return res;
  }

  getBootstrap(): Promise<MiniAppBootstrapDto> {
    return this.rawRequest("GET", "/api/miniapp/bootstrap");
  }

  listContacts(): Promise<{ contacts: MiniAppContactDto[] }> {
    return this.rawRequest("GET", "/api/miniapp/contacts");
  }

  getContact(contactId: string): Promise<{ contact: MiniAppContactDto }> {
    return this.rawRequest(
      "GET",
      `/api/miniapp/contacts/${encodeURIComponent(contactId)}`
    );
  }

  takeoverContact(
    contactId: string
  ): Promise<{ contactId: string; isPaused: boolean }> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/contacts/${encodeURIComponent(contactId)}/takeover`
    );
  }

  resumeContact(
    contactId: string
  ): Promise<{ contactId: string; isPaused: boolean }> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/contacts/${encodeURIComponent(contactId)}/resume`
    );
  }

  upsertContactBrief(
    contactId: string,
    payload: BriefInputPayload
  ): Promise<{ brief: MiniAppBriefDto }> {
    return this.rawRequest(
      "PUT",
      `/api/miniapp/contacts/${encodeURIComponent(contactId)}/brief`,
      payload
    );
  }

  listDrafts(): Promise<{ drafts: MiniAppDraftDto[] }> {
    return this.rawRequest("GET", "/api/miniapp/drafts");
  }

  approveDraft(draftId: string): Promise<DraftActionResult> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/drafts/${encodeURIComponent(draftId)}/approve`
    );
  }

  editAndApproveDraft(
    draftId: string,
    editedText: string
  ): Promise<DraftActionResult> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/drafts/${encodeURIComponent(draftId)}/edit-approve`,
      { editedText }
    );
  }

  rejectDraft(draftId: string): Promise<DraftActionResult> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/drafts/${encodeURIComponent(draftId)}/reject`
    );
  }

  createArmedBrief(
    payload: BriefInputPayload
  ): Promise<{ brief: MiniAppBriefDto }> {
    return this.rawRequest("POST", "/api/miniapp/briefs", payload);
  }

  cancelBrief(briefId: string): Promise<{ cancelled: boolean }> {
    return this.rawRequest(
      "POST",
      `/api/miniapp/briefs/${encodeURIComponent(briefId)}/cancel`
    );
  }

  updateSettings(
    patch: Partial<MiniAppSettingsDto>
  ): Promise<{ settings: MiniAppSettingsDto }> {
    return this.rawRequest("PATCH", "/api/miniapp/settings", patch);
  }

  updateProfile(
    profile: OwnerIdentityProfile
  ): Promise<{ profile: OwnerIdentityProfile }> {
    return this.rawRequest("PUT", "/api/miniapp/profile", profile);
  }

  private async rawRequest<T>(
    method: string,
    path: string,
    body?: unknown,
    requireAuth = true
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (requireAuth) {
      if (!this.bearerToken) {
        throw new MiniAppClientError(
          401,
          "UNAUTHORIZED",
          "Your session expired. Close and reopen QoqerRizz from Telegram to continue."
        );
      }
      headers["authorization"] = `Bearer ${this.bearerToken}`;
    }

    const init: RequestInit = {
      method,
      headers
    };

    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(path, init);
    } catch {
      throw new MiniAppClientError(
        0,
        "NETWORK_ERROR",
        "Unable to reach QoqerRizz. Check your connection and try again."
      );
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await response.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const errorObj =
        parsed && typeof parsed.error === "object" && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : null;
      const code =
        typeof errorObj?.code === "string" ? errorObj.code : "HTTP_ERROR";
      const rawMsg =
        typeof errorObj?.message === "string" ? errorObj.message : "";

      if (response.status === 401 && requireAuth) {
        this.bearerToken = null;
        this.onSessionExpired?.();
      }

      throw new MiniAppClientError(
        response.status,
        code,
        mapUserFriendlyError(response.status, code, rawMsg)
      );
    }

    return parsed as T;
  }
}

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  MiniAppApiClient,
  MiniAppClientError,
  type BriefInputPayload,
  type MiniAppBootstrapDto,
  type MiniAppContactDto,
  type MiniAppDraftDto,
  type MiniAppOnboardingStateDto,
  type MiniAppSessionScope,
  type MiniAppSettingsDto,
  type OwnerIdentityProfile,
  type ReplyMode
} from "./api";
import { ContactDetailView } from "./components/ContactDetailView";
import { ConversationsView } from "./components/ConversationsView";
import { HomeView } from "./components/HomeView";
import { OnboardingFlow } from "./components/OnboardingFlow";
import { PrepareBriefView } from "./components/PrepareBriefView";
import { SettingsView } from "./components/SettingsView";
import { applyTelegramTheme, getTelegramWebApp } from "./telegram-webapp";

export type PrimaryTab = "home" | "conversations" | "settings";

type AuthState =
  | { status: "authenticating" }
  | { status: "missing_telegram" }
  | { status: "expired"; message: string }
  | { status: "blocked"; message: string }
  | { status: "onboarding"; scope: "onboarding" | "setup" }
  | { status: "authenticated" };

export interface AppProps {
  apiClient?: MiniAppApiClient;
  initDataOverride?: string;
}

export function App({ apiClient, initDataOverride }: AppProps) {
  const [authState, setAuthState] = useState<AuthState>({
    status: "authenticating"
  });

  const client = useMemo(
    () =>
      apiClient ??
      new MiniAppApiClient(() => {
        setAuthState({
          status: "expired",
          message:
            "Your session expired. Close and reopen QoqerRizz from Telegram to continue."
        });
      }),
    [apiClient]
  );

  const [activeTab, setActiveTab] = useState<PrimaryTab>("home");
  const [preparingNewBrief, setPreparingNewBrief] = useState(false);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(
    null
  );
  const [editingContactBriefId, setEditingContactBriefId] = useState<
    string | null
  >(null);
  const [showPostOnboardingBrief, setShowPostOnboardingBrief] = useState(false);
  const [onboardingState, setOnboardingState] =
    useState<MiniAppOnboardingStateDto | null>(null);

  const [bootstrap, setBootstrap] = useState<MiniAppBootstrapDto | null>(null);
  const [drafts, setDrafts] = useState<MiniAppDraftDto[]>([]);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [contacts, setContacts] = useState<MiniAppContactDto[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsError, setContactsError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadWorkspaceData = useCallback(async () => {
    setLoadError(null);
    const boot = await client.getBootstrap();
    setBootstrap(boot);

    if (boot.connection.connected) {
      setContactsLoading(true);
      setDraftsError(null);
      setContactsError(null);

      const [draftRes, contactRes] = await Promise.allSettled([
        client.listDrafts(),
        client.listContacts()
      ]);

      if (draftRes.status === "fulfilled") {
        setDrafts(draftRes.value.drafts);
      } else {
        setDrafts([]);
        setDraftsError(
          draftRes.reason instanceof MiniAppClientError
            ? draftRes.reason.message
            : "Unable to load pending replies."
        );
      }

      if (contactRes.status === "fulfilled") {
        setContacts(contactRes.value.contacts);
      } else {
        setContacts([]);
        setContactsError(
          contactRes.reason instanceof MiniAppClientError
            ? contactRes.reason.message
            : "Unable to load conversations."
        );
      }
      setContactsLoading(false);
    } else {
      setDrafts([]);
      setContacts([]);
      setDraftsError(null);
      setContactsError(null);
    }
  }, [client]);

  const authenticateAndLoad = useCallback(async () => {
    const webApp = getTelegramWebApp();
    webApp?.ready();
    webApp?.expand();
    applyTelegramTheme(webApp);

    const rawInitData = initDataOverride ?? webApp?.initData ?? "";
    if (!rawInitData.trim()) {
      setAuthState({ status: "missing_telegram" });
      return;
    }

    setAuthState({ status: "authenticating" });
    try {
      const session = await client.authenticate(rawInitData);
      if (session.sessionScope === "onboarding") {
        setOnboardingState(null);
        setAuthState({ status: "onboarding", scope: "onboarding" });
        return;
      }
      if (session.sessionScope === "setup") {
        const state = await client.getOnboardingState();
        setOnboardingState(state);
        setAuthState({ status: "onboarding", scope: "setup" });
        return;
      }

      await loadWorkspaceData();
      setAuthState({ status: "authenticated" });
    } catch (err) {
      if (err instanceof MiniAppClientError) {
        if (err.status === 401) {
          setAuthState({
            status: "expired",
            message: err.message
          });
          return;
        }
        if (err.status === 403 || err.status === 503) {
          setAuthState({
            status: "blocked",
            message: err.message
          });
          return;
        }
        setLoadError(err.message);
        setAuthState({ status: "authenticated" });
        return;
      }
      setAuthState({
        status: "blocked",
        message: "Unable to start QoqerRizz right now. Please try again."
      });
    }
  }, [client, initDataOverride, loadWorkspaceData]);

  useEffect(() => {
    void authenticateAndLoad();

    const webApp = getTelegramWebApp();
    const handleTheme = () => applyTelegramTheme(getTelegramWebApp());
    webApp?.onEvent?.("themeChanged", handleTheme);
    webApp?.onEvent?.("viewportChanged", handleTheme);

    return () => {
      webApp?.offEvent?.("themeChanged", handleTheme);
      webApp?.offEvent?.("viewportChanged", handleTheme);
    };
  }, [authenticateAndLoad]);

  const handleAcceptConsent = useCallback(async (): Promise<MiniAppSessionScope> => {
    const res = await client.acceptOnboardingConsent();
    if (res.sessionScope === "app") {
      await loadWorkspaceData();
      setShowPostOnboardingBrief(true);
      setAuthState({ status: "authenticated" });
      return "app";
    }
    const state = await client.getOnboardingState();
    setOnboardingState(state);
    setAuthState({ status: "onboarding", scope: "setup" });
    return "setup";
  }, [client, loadWorkspaceData]);

  const handleSaveOnboardingProfile = useCallback(
    async (profile: OwnerIdentityProfile) => {
      const res = await client.updateOnboardingProfile(profile);
      setOnboardingState((prev) =>
        prev ? { ...prev, profile: res.profile } : prev
      );
    },
    [client]
  );

  const handleSaveOnboardingReplyMode = useCallback(
    async (replyMode: ReplyMode) => {
      const res = await client.updateOnboardingSettings({ replyMode });
      setOnboardingState((prev) =>
        prev ? { ...prev, settings: res.settings } : prev
      );
    },
    [client]
  );

  const handleCheckOnboardingConnection = useCallback(async () => {
    const guide = await client.getOnboardingConnectionGuide();
    setOnboardingState((prev) =>
      prev
        ? {
            ...prev,
            businessBotUsername: guide.businessBotUsername,
            connection: guide.connection,
            setupConnectionReady: guide.setupConnectionReady
          }
        : prev
    );
    return guide;
  }, [client]);

  const handleCompleteOnboarding = useCallback(async () => {
    await client.completeOnboarding();
    await loadWorkspaceData();
    setShowPostOnboardingBrief(true);
    setAuthState({ status: "authenticated" });
  }, [client, loadWorkspaceData]);

  const handleDraftResolved = useCallback(
    (draftId: string) => {
      setDrafts((prev) => prev.filter((d) => d.id !== draftId));
      void loadWorkspaceData().catch(() => {});
    },
    [loadWorkspaceData]
  );

  const handleApproveDraft = useCallback(
    (draftId: string) => client.approveDraft(draftId),
    [client]
  );

  const handleEditAndApproveDraft = useCallback(
    (draftId: string, editedText: string) =>
      client.editAndApproveDraft(draftId, editedText),
    [client]
  );

  const handleRejectDraft = useCallback(
    (draftId: string) => client.rejectDraft(draftId),
    [client]
  );

  const handleCreateArmedBrief = useCallback(
    async (payload: BriefInputPayload) => {
      await client.createArmedBrief(payload);
      await loadWorkspaceData();
      setPreparingNewBrief(false);
      setShowPostOnboardingBrief(false);
    },
    [client, loadWorkspaceData]
  );

  const handleCancelBrief = useCallback(
    async (briefId: string) => {
      await client.cancelBrief(briefId);
      await loadWorkspaceData();
    },
    [client, loadWorkspaceData]
  );

  const handleTakeoverContact = useCallback(
    async (contactId: string) => {
      await client.takeoverContact(contactId);
      await loadWorkspaceData();
    },
    [client, loadWorkspaceData]
  );

  const handleResumeContact = useCallback(
    async (contactId: string) => {
      await client.resumeContact(contactId);
      await loadWorkspaceData();
    },
    [client, loadWorkspaceData]
  );

  const handleSaveContactBrief = useCallback(
    async (contactId: string, payload: BriefInputPayload) => {
      await client.upsertContactBrief(contactId, payload);
      await loadWorkspaceData();
      setEditingContactBriefId(null);
    },
    [client, loadWorkspaceData]
  );

  const handleSaveSettings = useCallback(
    async (patch: Partial<MiniAppSettingsDto>) => {
      const res = await client.updateSettings(patch);
      setBootstrap((prev) =>
        prev ? { ...prev, settings: res.settings } : prev
      );
    },
    [client]
  );

  const handleSaveProfile = useCallback(
    async (profile: OwnerIdentityProfile) => {
      const res = await client.updateProfile(profile);
      setBootstrap((prev) => (prev ? { ...prev, profile: res.profile } : prev));
    },
    [client]
  );

  if (authState.status === "authenticating") {
    return (
      <main className="app-shell">
        <div className="card">
          <h1 className="app-title">QoqerRizz</h1>
          <p className="muted" style={{ margin: "6px 0 0" }}>
            Opening your wingman control center...
          </p>
        </div>
      </main>
    );
  }

  if (authState.status === "missing_telegram") {
    return (
      <main className="app-shell">
        <div className="card">
          <h1 className="app-title">Open from Telegram</h1>
          <p className="muted" style={{ margin: "8px 0 0" }}>
            QoqerRizz Mini App authenticates with your Telegram session. Please
            launch it from the QoqerRizz bot inside Telegram.
          </p>
        </div>
      </main>
    );
  }

  if (authState.status === "expired") {
    return (
      <main className="app-shell">
        <div className="card stack">
          <div>
            <h1 className="app-title">Session Expired</h1>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              {authState.message}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void authenticateAndLoad()}
          >
            Try Again
          </button>
        </div>
      </main>
    );
  }

  if (authState.status === "blocked") {
    return (
      <main className="app-shell">
        <div className="card">
          <h1 className="app-title">Access Unavailable</h1>
          <p className="muted" style={{ margin: "8px 0 0" }}>
            {authState.message}
          </p>
        </div>
      </main>
    );
  }

  if (authState.status === "onboarding") {
    return (
      <OnboardingFlow
        sessionScope={authState.scope}
        onboardingState={onboardingState}
        onAcceptConsent={handleAcceptConsent}
        onSaveProfile={handleSaveOnboardingProfile}
        onSaveReplyMode={handleSaveOnboardingReplyMode}
        onCheckConnection={handleCheckOnboardingConnection}
        onCompleteOnboarding={handleCompleteOnboarding}
        onCreateFirstBrief={handleCreateArmedBrief}
        onFinishToHome={() => setShowPostOnboardingBrief(false)}
      />
    );
  }

  if (showPostOnboardingBrief) {
    return (
      <OnboardingFlow
        sessionScope="app"
        onboardingState={onboardingState}
        onAcceptConsent={handleAcceptConsent}
        onSaveProfile={handleSaveOnboardingProfile}
        onSaveReplyMode={handleSaveOnboardingReplyMode}
        onCheckConnection={handleCheckOnboardingConnection}
        onCompleteOnboarding={handleCompleteOnboarding}
        onCreateFirstBrief={handleCreateArmedBrief}
        onFinishToHome={() => setShowPostOnboardingBrief(false)}
      />
    );
  }

  if (!bootstrap) {
    return (
      <main className="app-shell">
        <div className="stack">
          <div className="banner banner-danger">
            {loadError ?? "Unable to load QoqerRizz."}
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void authenticateAndLoad()}
          >
            Retry
          </button>
        </div>
      </main>
    );
  }

  const selectedContact =
    selectedContactId !== null
      ? contacts.find((c) => c.id === selectedContactId) ?? null
      : null;

  const editingContact =
    editingContactBriefId !== null
      ? contacts.find((c) => c.id === editingContactBriefId) ?? null
      : null;

  const headerTitle =
    activeTab === "home"
      ? "QoqerRizz"
      : activeTab === "conversations"
        ? "Conversations"
        : "Settings";

  return (
    <>
      <main className="app-shell">
        <header className="app-header">
          <div>
            <h1 className="app-title">{headerTitle}</h1>
            <p className="app-subtitle">
              {bootstrap.owner.displayName ?? "Personal AI Wingman"}
            </p>
          </div>
        </header>

        {activeTab === "home" ? (
          preparingNewBrief ? (
            <PrepareBriefView
              mode="new"
              onSave={handleCreateArmedBrief}
              onCancel={() => setPreparingNewBrief(false)}
            />
          ) : (
            <HomeView
              bootstrap={bootstrap}
              drafts={drafts}
              draftsError={draftsError}
              onPrepareConversation={() => setPreparingNewBrief(true)}
              onCancelArmedBrief={handleCancelBrief}
              onApproveDraft={handleApproveDraft}
              onEditAndApproveDraft={handleEditAndApproveDraft}
              onRejectDraft={handleRejectDraft}
              onDraftResolved={handleDraftResolved}
              onOpenSettings={() => {
                setPreparingNewBrief(false);
                setActiveTab("settings");
              }}
            />
          )
        ) : null}

        {activeTab === "conversations" ? (
          editingContact ? (
            <PrepareBriefView
              mode="contact"
              contactLabel={editingContact.label}
              initialValues={
                editingContact.activeBrief
                  ? {
                      goal: editingContact.activeBrief.goal,
                      desiredStyle: editingContact.activeBrief.desiredStyle,
                      backgroundContext:
                        editingContact.activeBrief.backgroundContext,
                      boundaries: editingContact.activeBrief.boundaries
                    }
                  : undefined
              }
              onSave={(payload) =>
                handleSaveContactBrief(editingContact.id, payload)
              }
              onCancel={() => setEditingContactBriefId(null)}
            />
          ) : selectedContact ? (
            <ContactDetailView
              contact={selectedContact}
              pendingDrafts={drafts.filter(
                (d) => d.contactId === selectedContact.id
              )}
              onBack={() => setSelectedContactId(null)}
              onTakeover={handleTakeoverContact}
              onResume={handleResumeContact}
              onEditBrief={() => setEditingContactBriefId(selectedContact.id)}
              onCancelBrief={handleCancelBrief}
              onApproveDraft={handleApproveDraft}
              onEditAndApproveDraft={handleEditAndApproveDraft}
              onRejectDraft={handleRejectDraft}
              onDraftResolved={handleDraftResolved}
            />
          ) : (
            <ConversationsView
              connected={bootstrap.connection.connected}
              contacts={contacts}
              loading={contactsLoading}
              error={contactsError}
              onRetry={() => void loadWorkspaceData()}
              onSelectContact={(id) => setSelectedContactId(id)}
            />
          )
        ) : null}

        {activeTab === "settings" ? (
          <SettingsView
            settings={bootstrap.settings}
            connection={bootstrap.connection}
            profile={bootstrap.profile}
            onSaveSettings={handleSaveSettings}
            onSaveProfile={handleSaveProfile}
          />
        ) : null}
      </main>

      <nav className="tab-bar" aria-label="Primary Navigation">
        <div className="tab-bar-inner" role="tablist">
          <button
            type="button"
            role="tab"
            className="tab-btn"
            aria-selected={activeTab === "home"}
            onClick={() => {
              setActiveTab("home");
              setPreparingNewBrief(false);
            }}
          >
            Home
          </button>
          <button
            type="button"
            role="tab"
            className="tab-btn"
            aria-selected={activeTab === "conversations"}
            onClick={() => {
              setActiveTab("conversations");
              setSelectedContactId(null);
              setEditingContactBriefId(null);
            }}
          >
            Conversations
          </button>
          <button
            type="button"
            role="tab"
            className="tab-btn"
            aria-selected={activeTab === "settings"}
            onClick={() => setActiveTab("settings")}
          >
            Settings
          </button>
        </div>
      </nav>
    </>
  );
}

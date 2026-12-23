import { useState, type FormEvent } from "react";
import {
  MiniAppClientError,
  type BriefInputPayload,
  type MiniAppConnectionGuideDto,
  type MiniAppOnboardingStateDto,
  type MiniAppSessionScope,
  type OwnerIdentityProfile,
  type ReplyMode
} from "../api";
import { triggerHaptic } from "../telegram-webapp";
import { PrepareBriefView } from "./PrepareBriefView";

export type OnboardingStep = 1 | 2 | 3 | 4 | 5;

interface OnboardingFlowProps {
  sessionScope: MiniAppSessionScope;
  onboardingState: MiniAppOnboardingStateDto | null;
  onAcceptConsent: () => Promise<MiniAppSessionScope>;
  onSaveProfile: (profile: OwnerIdentityProfile) => Promise<void>;
  onSaveReplyMode: (replyMode: ReplyMode) => Promise<void>;
  onCheckConnection: () => Promise<MiniAppConnectionGuideDto>;
  onCompleteOnboarding: () => Promise<void>;
  onCreateFirstBrief: (payload: BriefInputPayload) => Promise<void>;
  onFinishToHome: () => void;
}

function deriveInitialStep(
  scope: MiniAppSessionScope,
  state: MiniAppOnboardingStateDto | null
): OnboardingStep {
  if (scope === "onboarding" || !state) {
    return 1;
  }
  if (scope === "app") {
    return 5;
  }
  if (state.setupConnectionReady) {
    return 4;
  }
  const hasProfile = Object.values(state.profile).some(
    (v) => v !== undefined && v !== ""
  );
  if (hasProfile) {
    return 3;
  }
  return 2;
}

export function OnboardingFlow({
  sessionScope,
  onboardingState,
  onAcceptConsent,
  onSaveProfile,
  onSaveReplyMode,
  onCheckConnection,
  onCompleteOnboarding,
  onCreateFirstBrief,
  onFinishToHome
}: OnboardingFlowProps) {
  const [step, setStep] = useState<OnboardingStep>(() =>
    deriveInitialStep(sessionScope, onboardingState)
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedBot, setCopiedBot] = useState(false);

  const [preferredName, setPreferredName] = useState(
    onboardingState?.profile.preferredName ?? ""
  );
  const [communicationStyle, setCommunicationStyle] = useState(
    onboardingState?.profile.communicationStyle ?? ""
  );
  const [personality, setPersonality] = useState(
    onboardingState?.profile.personalityDescription ?? ""
  );
  const [humorPreferences, setHumorPreferences] = useState(
    onboardingState?.profile.humorPreferences ?? ""
  );

  const [replyMode, setReplyMode] = useState<ReplyMode>(
    onboardingState?.settings.replyMode ?? "APPROVAL"
  );

  const [guide, setGuide] = useState<MiniAppConnectionGuideDto | null>(
    onboardingState
      ? {
          businessBotUsername: onboardingState.businessBotUsername,
          connection: onboardingState.connection,
          setupConnectionReady: onboardingState.setupConnectionReady
        }
      : null
  );

  async function handleConsent() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const nextScope = await onAcceptConsent();
      triggerHaptic("success");
      setStep(nextScope === "app" ? 5 : 2);
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save your consent. Please try again."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleProfileSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;

    const nextProfile: OwnerIdentityProfile = {};
    if (preferredName.trim()) nextProfile.preferredName = preferredName.trim();
    if (communicationStyle.trim()) {
      nextProfile.communicationStyle = communicationStyle.trim();
    }
    if (personality.trim()) {
      nextProfile.personalityDescription = personality.trim();
    }
    if (humorPreferences.trim()) {
      nextProfile.humorPreferences = humorPreferences.trim();
    }

    setError(null);
    setBusy(true);
    try {
      await onSaveProfile(nextProfile);
      triggerHaptic("success");
      setStep(3);
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save profile details."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleReplyModeContinue() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await onSaveReplyMode(replyMode);
      const latestGuide = await onCheckConnection();
      setGuide(latestGuide);
      triggerHaptic("success");
      setStep(4);
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save your reply mode."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyConnection() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const latestGuide = await onCheckConnection();
      setGuide(latestGuide);
      if (latestGuide.setupConnectionReady) {
        triggerHaptic("success");
      } else {
        triggerHaptic("warning");
      }
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to check your Telegram connection right now."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCompleteSetup() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await onCompleteOnboarding();
      triggerHaptic("success");
      setStep(5);
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to finish setup yet. Please verify your connection."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyUsername(username: string) {
    try {
      await navigator.clipboard.writeText(`@${username}`);
      setCopiedBot(true);
      setTimeout(() => setCopiedBot(false), 2000);
    } catch {
      // Clipboard may be restricted in some WebViews
    }
  }

  const botUsername =
    guide?.businessBotUsername ?? onboardingState?.businessBotUsername ?? null;

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <h1 className="app-title">QoqerRizz Setup</h1>
          <p className="app-subtitle">Step {step} of 5</p>
        </div>
      </header>
      <div className="progress-track" aria-hidden="true">
        <div
          className="progress-fill"
          style={{ width: `${(step / 5) * 100}%` }}
        />
      </div>

      {step === 1 ? (
        <div className="card stack">
          <div>
            <h2 className="card-title">Meet your personal AI wingman</h2>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              QoqerRizz helps you reply naturally in Telegram dating and social
              chats while keeping you in control.
            </p>
          </div>
          <div className="banner">
            <strong>Before we begin</strong>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              By continuing, you agree that QoqerRizz processes messages from
              contacts you allow in Telegram Business solely to draft or send
              replies on your behalf. You can pause AI for any contact or delete
              your data anytime.
            </p>
          </div>
          {error ? <div className="banner banner-danger">{error}</div> : null}
          <button
            type="button"
            className="btn btn-primary btn-full"
            disabled={busy}
            onClick={() => void handleConsent()}
          >
            {busy ? "Setting up..." : "I Agree & Continue"}
          </button>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="card stack">
          <div>
            <h2 className="card-title">How do you sound?</h2>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              Optional — share a few notes so replies match your natural voice.
              You can skip this and edit it anytime in Settings.
            </p>
          </div>

          <form className="stack" onSubmit={(e) => void handleProfileSubmit(e)}>
            <label className="field">
              <span className="field-label">Preferred Name</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. Alex"
                value={preferredName}
                onChange={(e) => setPreferredName(e.target.value)}
                maxLength={60}
                disabled={busy}
              />
            </label>

            <label className="field">
              <span className="field-label">Communication Style</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. Short, warm, confident"
                value={communicationStyle}
                onChange={(e) => setCommunicationStyle(e.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>

            <label className="field">
              <span className="field-label">Personality</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. Laid-back, curious, light teasing"
                value={personality}
                onChange={(e) => setPersonality(e.target.value)}
                maxLength={240}
                disabled={busy}
              />
            </label>

            <label className="field">
              <span className="field-label">Humor Style</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. Dry sarcasm, playful callbacks"
                value={humorPreferences}
                onChange={(e) => setHumorPreferences(e.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>

            {error ? <div className="banner banner-danger">{error}</div> : null}

            <div className="stack">
              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={busy}
              >
                {busy ? "Saving..." : "Save & Continue"}
              </button>
              <button
                type="button"
                className="btn btn-full"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep(3);
                }}
              >
                Skip for now
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="card stack">
          <div>
            <h2 className="card-title">Choose how Qoqer replies</h2>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              Review First is recommended so you approve every reply before it
              is sent.
            </p>
          </div>

          <div className="segmented" role="group" aria-label="Reply Mode">
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={replyMode === "APPROVAL"}
              disabled={busy}
              onClick={() => setReplyMode("APPROVAL")}
            >
              Review First
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={replyMode === "AUTO"}
              disabled={busy}
              onClick={() => setReplyMode("AUTO")}
            >
              AUTO
            </button>
          </div>

          <div className="banner">
            {replyMode === "APPROVAL" ? (
              <span>
                <strong>Review First (Default):</strong> Qoqer drafts replies
                and waits for your approval before sending.
              </span>
            ) : (
              <span>
                <strong>AUTO Mode:</strong> Confident replies send
                automatically; sensitive or uncertain replies still pause for
                your review.
              </span>
            )}
          </div>

          {error ? <div className="banner banner-danger">{error}</div> : null}

          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleReplyModeContinue()}
            >
              {busy ? "Saving..." : "Continue"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep(2);
              }}
            >
              Back
            </button>
          </div>
        </div>
      ) : null}

      {step === 4 ? (
        <div className="stack">
          <div className="card stack">
            <div>
              <h2 className="card-title">Connect Telegram Business</h2>
              <p className="muted" style={{ margin: "6px 0 0" }}>
                Authorize QoqerRizz in Telegram so it can assist in the private
                chats you choose.
              </p>
            </div>

            {botUsername ? (
              <div className="banner">
                <div className="row">
                  <div>
                    <div className="muted">Business Bot Username</div>
                    <strong>@{botUsername}</strong>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleCopyUsername(botUsername)}
                  >
                    {copiedBot ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="step-list">
              <div>
                <strong>1.</strong> Open Telegram{" "}
                <strong>Settings → Account → Chat Automation</strong>{" "}
                <span className="muted">(or Settings → Chat Automation)</span>.
              </div>
              <div>
                <strong>2.</strong> Add{" "}
                <strong>
                  {botUsername ? `@${botUsername}` : "QoqerRizz Business"}
                </strong>{" "}
                and select which private chats it can access.
              </div>
              <div>
                <strong>3.</strong> Turn on{" "}
                <strong>Reply to messages</strong>{" "}
                <span className="muted">
                  (required so Qoqer can send approved or AUTO replies)
                </span>
                .
              </div>
              <div>
                <strong>4.</strong> Optionally turn on{" "}
                <strong>Read messages</strong>{" "}
                <span className="muted">
                  (optional — allows automatic read receipts; replies work
                  without it)
                </span>
                .
              </div>
              <div>
                <strong>5.</strong> Tap <strong>Save</strong> in Telegram, then
                return here and tap <strong>Verify Connection</strong>.
              </div>
            </div>

            {guide ? (
              guide.setupConnectionReady ? (
                <div className="banner banner-success">
                  <strong>Telegram Business connected.</strong> Reply permission
                  is active
                  {guide.connection.canReadMessages
                    ? " and Read Receipts are enabled."
                    : " (Read Receipts optional and currently off)."}
                </div>
              ) : guide.connection.status !== null &&
                !guide.connection.canReply ? (
                <div className="banner banner-warning">
                  Your Telegram account is linked, but{" "}
                  <strong>Reply to messages</strong> is off. Enable it in
                  Telegram Chat Automation settings, tap Save, and verify again.
                </div>
              ) : guide.connection.status !== null &&
                !guide.connection.isEnabled ? (
                <div className="banner banner-warning">
                  The connection is currently disabled in Telegram. Enable it in
                  Chat Automation settings and tap Save.
                </div>
              ) : (
                <div className="banner">
                  Not connected yet. Follow the steps above in Telegram, tap
                  Save, then tap Verify Connection.
                </div>
              )
            ) : null}

            {error ? <div className="banner banner-danger">{error}</div> : null}

            <div className="stack">
              <button
                type="button"
                className="btn btn-primary btn-full"
                disabled={busy}
                onClick={() => void handleVerifyConnection()}
              >
                {busy ? "Checking..." : "Verify Connection"}
              </button>

              {guide?.setupConnectionReady ? (
                <button
                  type="button"
                  className="btn btn-primary btn-full"
                  disabled={busy}
                  onClick={() => void handleCompleteSetup()}
                >
                  {busy ? "Finishing..." : "Complete Setup"}
                </button>
              ) : null}

              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep(3);
                }}
              >
                ← Back to Reply Mode
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {step === 5 ? (
        <div className="stack">
          <div className="banner banner-success">
            <strong>You&apos;re all set!</strong> Your Telegram Business account
            is connected and ready.
          </div>

          <PrepareBriefView
            mode="new"
            onSave={async (payload) => {
              await onCreateFirstBrief(payload);
              onFinishToHome();
            }}
            onCancel={onFinishToHome}
          />

          <button
            type="button"
            className="btn btn-full"
            onClick={onFinishToHome}
          >
            Skip to Home
          </button>
        </div>
      ) : null}
    </main>
  );
}

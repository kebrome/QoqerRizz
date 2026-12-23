import { useState, type FormEvent } from "react";
import {
  MiniAppClientError,
  type MiniAppConnectionDto,
  type MiniAppSettingsDto,
  type OwnerIdentityProfile,
  type ReplyMode
} from "../api";
import { triggerHaptic } from "../telegram-webapp";

interface SettingsViewProps {
  settings: MiniAppSettingsDto;
  connection: MiniAppConnectionDto;
  profile: OwnerIdentityProfile;
  onSaveSettings: (patch: Partial<MiniAppSettingsDto>) => Promise<void>;
  onSaveProfile: (profile: OwnerIdentityProfile) => Promise<void>;
}

export function SettingsView({
  settings,
  connection,
  profile,
  onSaveSettings,
  onSaveProfile
}: SettingsViewProps) {
  const [replyMode, setReplyMode] = useState<ReplyMode>(settings.replyMode);
  const [defaultTone, setDefaultTone] = useState(
    settings.defaultNewContactTone
  );
  const [burstWindowSec, setBurstWindowSec] = useState(
    String(settings.burstWindowSec)
  );
  const [maxWaitSec, setMaxWaitSec] = useState(String(settings.maxWaitSec));
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [settingsErr, setSettingsErr] = useState<string | null>(null);

  const [preferredName, setPreferredName] = useState(
    profile.preferredName ?? ""
  );
  const [occupation, setOccupation] = useState(
    profile.occupationOrStudies ?? ""
  );
  const [personality, setPersonality] = useState(
    profile.personalityDescription ?? ""
  );
  const [communicationStyle, setCommunicationStyle] = useState(
    profile.communicationStyle ?? ""
  );
  const [humorPreferences, setHumorPreferences] = useState(
    profile.humorPreferences ?? ""
  );
  const [datingPreferences, setDatingPreferences] = useState(
    profile.datingPreferences ?? ""
  );
  const [likesAndDislikes, setLikesAndDislikes] = useState(
    profile.likesAndDislikes ?? ""
  );
  const [personalBoundaries, setPersonalBoundaries] = useState(
    profile.personalBoundaries ?? ""
  );
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileMsg, setProfileMsg] = useState<string | null>(null);
  const [profileErr, setProfileErr] = useState<string | null>(null);

  async function handleModeChange(nextMode: ReplyMode) {
    if (savingSettings || nextMode === replyMode) return;
    setReplyMode(nextMode);
    setSettingsMsg(null);
    setSettingsErr(null);
    setSavingSettings(true);
    try {
      await onSaveSettings({ replyMode: nextMode });
      triggerHaptic("success");
      setSettingsMsg(
        nextMode === "AUTO"
          ? "AUTO mode enabled."
          : "Review First mode enabled."
      );
    } catch (err) {
      triggerHaptic("error");
      setReplyMode(settings.replyMode);
      setSettingsErr(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to update reply mode."
      );
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSavePreferences(event: FormEvent) {
    event.preventDefault();
    if (savingSettings) return;

    const cleanTone = defaultTone.trim();
    const bw = Number(burstWindowSec);
    const mw = Number(maxWaitSec);

    if (!cleanTone) {
      setSettingsErr("Default tone cannot be empty.");
      return;
    }
    if (!Number.isInteger(bw) || bw < 1 || bw > 60) {
      setSettingsErr("Wait window must be between 1 and 60 seconds.");
      return;
    }
    if (!Number.isInteger(mw) || mw < 5 || mw > 120) {
      setSettingsErr("Max wait must be between 5 and 120 seconds.");
      return;
    }

    setSettingsMsg(null);
    setSettingsErr(null);
    setSavingSettings(true);
    try {
      await onSaveSettings({
        defaultNewContactTone: cleanTone,
        burstWindowSec: bw,
        maxWaitSec: mw
      });
      triggerHaptic("success");
      setSettingsMsg("Reply preferences saved.");
    } catch (err) {
      triggerHaptic("error");
      setSettingsErr(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save preferences."
      );
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveProfile(event: FormEvent) {
    event.preventDefault();
    if (savingProfile) return;

    const nextProfile: OwnerIdentityProfile = {};
    if (preferredName.trim()) nextProfile.preferredName = preferredName.trim();
    if (occupation.trim()) nextProfile.occupationOrStudies = occupation.trim();
    if (personality.trim())
      nextProfile.personalityDescription = personality.trim();
    if (communicationStyle.trim())
      nextProfile.communicationStyle = communicationStyle.trim();
    if (humorPreferences.trim())
      nextProfile.humorPreferences = humorPreferences.trim();
    if (datingPreferences.trim())
      nextProfile.datingPreferences = datingPreferences.trim();
    if (likesAndDislikes.trim())
      nextProfile.likesAndDislikes = likesAndDislikes.trim();
    if (personalBoundaries.trim())
      nextProfile.personalBoundaries = personalBoundaries.trim();
    if (profile.age !== undefined) nextProfile.age = profile.age;
    if (profile.gender !== undefined) nextProfile.gender = profile.gender;
    if (profile.otherContext !== undefined) {
      nextProfile.otherContext = profile.otherContext;
    }

    setProfileMsg(null);
    setProfileErr(null);
    setSavingProfile(true);
    try {
      await onSaveProfile(nextProfile);
      triggerHaptic("success");
      setProfileMsg("Your profile was saved.");
    } catch (err) {
      triggerHaptic("error");
      setProfileErr(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save profile."
      );
    } finally {
      setSavingProfile(false);
    }
  }

  return (
    <div className="stack">
      <div className="card">
        <h2 className="card-title">Reply Mode</h2>
        <p className="muted" style={{ margin: "0 0 12px" }}>
          Review First sends drafts to you for approval before replying. AUTO
          replies automatically when confidence is high.
        </p>

        <div className="segmented" role="group" aria-label="Reply Mode">
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={replyMode === "APPROVAL"}
            disabled={savingSettings}
            onClick={() => void handleModeChange("APPROVAL")}
          >
            Review First
          </button>
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={replyMode === "AUTO"}
            disabled={savingSettings}
            onClick={() => void handleModeChange("AUTO")}
          >
            AUTO
          </button>
        </div>

        <hr className="divider" />

        <form className="stack" onSubmit={(e) => void handleSavePreferences(e)}>
          <label className="field">
            <span className="field-label">Default Tone for New Contacts</span>
            <input
              className="input"
              type="text"
              value={defaultTone}
              onChange={(e) => setDefaultTone(e.target.value)}
              maxLength={60}
              disabled={savingSettings}
            />
          </label>

          <div className="grid-2">
            <label className="field">
              <span className="field-label">Reply Delay (sec)</span>
              <input
                className="input"
                type="number"
                min={1}
                max={60}
                value={burstWindowSec}
                onChange={(e) => setBurstWindowSec(e.target.value)}
                disabled={savingSettings}
              />
            </label>
            <label className="field">
              <span className="field-label">Max Wait (sec)</span>
              <input
                className="input"
                type="number"
                min={5}
                max={120}
                value={maxWaitSec}
                onChange={(e) => setMaxWaitSec(e.target.value)}
                disabled={savingSettings}
              />
            </label>
          </div>

          {settingsMsg ? (
            <div className="banner banner-success">{settingsMsg}</div>
          ) : null}
          {settingsErr ? (
            <div className="banner banner-danger">{settingsErr}</div>
          ) : null}

          <button
            type="submit"
            className="btn btn-primary"
            disabled={savingSettings}
          >
            {savingSettings ? "Saving..." : "Save Preferences"}
          </button>
        </form>
      </div>

      <div className="card">
        <h2 className="card-title">Your Profile</h2>
        <p className="muted" style={{ margin: "0 0 12px" }}>
          Helps Qoqer match your natural voice and boundaries. Every field is
          optional.
        </p>

        <form className="stack" onSubmit={(e) => void handleSaveProfile(e)}>
          <label className="field">
            <span className="field-label">Preferred Name</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Alex"
              value={preferredName}
              onChange={(e) => setPreferredName(e.target.value)}
              maxLength={60}
              disabled={savingProfile}
            />
          </label>

          <label className="field">
            <span className="field-label">Occupation or Studies</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Product designer"
              value={occupation}
              onChange={(e) => setOccupation(e.target.value)}
              maxLength={120}
              disabled={savingProfile}
            />
          </label>

          <label className="field">
            <span className="field-label">Personality</span>
            <textarea
              className="textarea"
              placeholder="e.g. Laid-back, curious, light teasing"
              value={personality}
              onChange={(e) => setPersonality(e.target.value)}
              maxLength={240}
              disabled={savingProfile}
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
              disabled={savingProfile}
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
              disabled={savingProfile}
            />
          </label>

          <label className="field">
            <span className="field-label">Dating &amp; Chat Preferences</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Low-pressure, move toward coffee dates"
              value={datingPreferences}
              onChange={(e) => setDatingPreferences(e.target.value)}
              maxLength={240}
              disabled={savingProfile}
            />
          </label>

          <label className="field">
            <span className="field-label">Likes &amp; Dislikes</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Love coffee and sci-fi; hate small talk"
              value={likesAndDislikes}
              onChange={(e) => setLikesAndDislikes(e.target.value)}
              maxLength={280}
              disabled={savingProfile}
            />
          </label>

          <label className="field">
            <span className="field-label">Personal Boundaries</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Never sound desperate or over-explain"
              value={personalBoundaries}
              onChange={(e) => setPersonalBoundaries(e.target.value)}
              maxLength={280}
              disabled={savingProfile}
            />
          </label>

          {profileMsg ? (
            <div className="banner banner-success">{profileMsg}</div>
          ) : null}
          {profileErr ? (
            <div className="banner banner-danger">{profileErr}</div>
          ) : null}

          <button
            type="submit"
            className="btn btn-primary"
            disabled={savingProfile}
          >
            {savingProfile ? "Saving..." : "Save Profile"}
          </button>
        </form>
      </div>

      <div className="card">
        <h2 className="card-title">Telegram Connection &amp; Permissions</h2>
        <div style={{ marginTop: 8 }}>
          <div className="kv-row">
            <span className="muted">Connection</span>
            <span>{connection.connected ? "Connected" : "Not Connected"}</span>
          </div>
          <div className="kv-row">
            <span className="muted">Assistant</span>
            <span>{connection.assistantEnabled ? "Active" : "Paused"}</span>
          </div>
          <div className="kv-row">
            <span className="muted">Reply Permission</span>
            <span>{connection.canReply ? "Granted" : "Missing"}</span>
          </div>
          <div className="kv-row">
            <span className="muted">Read Receipts</span>
            <span>
              {connection.canReadMessages ? "Granted" : "Not granted"}
            </span>
          </div>
        </div>
        <p className="muted" style={{ margin: "12px 0 0" }}>
          To reconnect, pause the assistant, or delete your account data, open
          the QoqerRizz bot in Telegram.
        </p>
      </div>
    </div>
  );
}

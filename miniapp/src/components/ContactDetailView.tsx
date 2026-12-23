import { useState } from "react";
import {
  MiniAppClientError,
  type DraftActionResult,
  type MiniAppContactDto,
  type MiniAppDraftDto
} from "../api";
import { triggerHaptic, useTelegramBackButton } from "../telegram-webapp";
import { DraftReviewCard } from "./DraftReviewCard";

interface ContactDetailViewProps {
  contact: MiniAppContactDto;
  pendingDrafts: MiniAppDraftDto[];
  onBack: () => void;
  onTakeover: (contactId: string) => Promise<void>;
  onResume: (contactId: string) => Promise<void>;
  onEditBrief: () => void;
  onCancelBrief: (briefId: string) => Promise<void>;
  onApproveDraft: (draftId: string) => Promise<DraftActionResult>;
  onEditAndApproveDraft: (
    draftId: string,
    editedText: string
  ) => Promise<DraftActionResult>;
  onRejectDraft: (draftId: string) => Promise<DraftActionResult>;
  onDraftResolved: (draftId: string) => void;
}

export function ContactDetailView({
  contact,
  pendingDrafts,
  onBack,
  onTakeover,
  onResume,
  onEditBrief,
  onCancelBrief,
  onApproveDraft,
  onEditAndApproveDraft,
  onRejectDraft,
  onDraftResolved
}: ContactDetailViewProps) {
  useTelegramBackButton(true, onBack);

  const [toggling, setToggling] = useState(false);
  const [cancellingBrief, setCancellingBrief] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleTogglePause() {
    if (toggling) return;
    setError(null);
    setToggling(true);
    try {
      if (contact.isPaused) {
        await onResume(contact.id);
      } else {
        await onTakeover(contact.id);
      }
      triggerHaptic("success");
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to update contact control."
      );
    } finally {
      setToggling(false);
    }
  }

  async function handleCancelBrief(briefId: string) {
    if (cancellingBrief) return;
    setError(null);
    setCancellingBrief(true);
    try {
      await onCancelBrief(briefId);
      triggerHaptic("success");
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to cancel brief."
      );
    } finally {
      setCancellingBrief(false);
    }
  }

  return (
    <div className="stack">
      <div className="row">
        <button type="button" className="btn btn-ghost" onClick={onBack}>
          ← Conversations
        </button>
      </div>

      <div className="card">
        <div className="row">
          <div className="stack-xs">
            <h2 className="card-title">{contact.label}</h2>
            <div className="muted">
              {contact.isPaused
                ? "AI replies are paused for this contact."
                : "Qoqer is actively assisting with this contact."}
            </div>
          </div>
          <span
            className={`pill ${contact.isPaused ? "pill-warning" : "pill-success"}`}
          >
            {contact.isPaused ? "Manual Takeover" : "AI Active"}
          </span>
        </div>

        <hr className="divider" />

        <button
          type="button"
          className={`btn btn-full ${contact.isPaused ? "btn-primary" : ""}`}
          disabled={toggling}
          onClick={() => void handleTogglePause()}
        >
          {toggling
            ? "Updating..."
            : contact.isPaused
              ? "Resume AI"
              : "Take Over Manually"}
        </button>
      </div>

      {error ? <div className="banner banner-danger">{error}</div> : null}

      <div className="card">
        <div className="row">
          <h3 className="card-title" style={{ margin: 0 }}>
            Wingman Brief
          </h3>
          <button type="button" className="btn btn-ghost" onClick={onEditBrief}>
            {contact.activeBrief ? "Edit" : "Add Brief"}
          </button>
        </div>

        {contact.activeBrief ? (
          <div className="stack-sm" style={{ marginTop: 10 }}>
            <div className="stack-xs">
              <span className="eyebrow">Goal</span>
              <div>{contact.activeBrief.goal}</div>
            </div>
            <div className="stack-xs">
              <span className="eyebrow">Style</span>
              <div>{contact.activeBrief.desiredStyle}</div>
            </div>
            {contact.activeBrief.backgroundContext ? (
              <div className="stack-xs">
                <span className="eyebrow">Background</span>
                <div>{contact.activeBrief.backgroundContext}</div>
              </div>
            ) : null}
            {contact.activeBrief.boundaries ? (
              <div className="stack-xs">
                <span className="eyebrow">Boundaries</span>
                <div>{contact.activeBrief.boundaries}</div>
              </div>
            ) : null}
            <div style={{ paddingTop: 4 }}>
              <button
                type="button"
                className="btn btn-danger"
                disabled={cancellingBrief}
                onClick={() => void handleCancelBrief(contact.activeBrief!.id)}
              >
                {cancellingBrief ? "Cancelling..." : "Cancel Brief"}
              </button>
            </div>
          </div>
        ) : (
          <p className="muted" style={{ margin: "8px 0 0" }}>
            No active Wingman Brief for this contact. Add one to tailor Qoqer's
            goals, style, and boundaries.
          </p>
        )}
      </div>

      {pendingDrafts.length > 0 ? (
        <div className="stack">
          <h3 className="card-title" style={{ margin: 0 }}>
            Pending Replies ({pendingDrafts.length})
          </h3>
          {pendingDrafts.map((draft) => (
            <DraftReviewCard
              key={draft.id}
              draft={draft}
              onApprove={onApproveDraft}
              onEditAndApprove={onEditAndApproveDraft}
              onReject={onRejectDraft}
              onResolved={onDraftResolved}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

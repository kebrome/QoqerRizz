import { useState } from "react";
import {
  MiniAppClientError,
  type DraftActionResult,
  type MiniAppDraftDto
} from "../api";
import { triggerHaptic } from "../telegram-webapp";

interface DraftReviewCardProps {
  draft: MiniAppDraftDto;
  onApprove: (draftId: string) => Promise<DraftActionResult>;
  onEditAndApprove: (
    draftId: string,
    editedText: string
  ) => Promise<DraftActionResult>;
  onReject: (draftId: string) => Promise<DraftActionResult>;
  onResolved: (draftId: string) => void;
}

export function DraftReviewCard({
  draft,
  onApprove,
  onEditAndApprove,
  onReject,
  onResolved
}: DraftReviewCardProps) {
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState(draft.draftText);
  const [busyAction, setBusyAction] = useState<
    "approve" | "edit" | "reject" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const isBusy = busyAction !== null;

  async function handleAction(action: "approve" | "edit" | "reject") {
    if (isBusy) return;
    setError(null);
    setStatusMessage(null);

    if (action === "edit") {
      const trimmed = editedText.trim();
      if (!trimmed) {
        setError("Reply text cannot be empty.");
        return;
      }
      if (trimmed.length > 4096) {
        setError("Reply text must be 4096 characters or fewer.");
        return;
      }
    }

    setBusyAction(action);
    try {
      let result: DraftActionResult;
      if (action === "approve") {
        result = await onApprove(draft.id);
      } else if (action === "edit") {
        result = await onEditAndApprove(draft.id, editedText.trim());
      } else {
        result = await onReject(draft.id);
      }

      triggerHaptic("success");
      if (result.outcome === "ALREADY_RESOLVED") {
        setStatusMessage("This reply was already handled.");
      }
      onResolved(draft.id);
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to complete that action. Please try again."
      );
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="card stack-sm" data-testid={`draft-card-${draft.id}`}>
      <div className="row">
        <span className="value-primary">{draft.contactLabel}</span>
        <span className="pill">Needs review</span>
      </div>

      {editing ? (
        <div className="stack" style={{ marginTop: 10 }}>
          <label className="field">
            <span className="field-label">Edit reply before sending</span>
            <textarea
              className="textarea"
              value={editedText}
              onChange={(e) => setEditedText(e.target.value)}
              maxLength={4096}
              disabled={isBusy}
            />
          </label>
          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={isBusy}
              onClick={() => void handleAction("edit")}
            >
              {busyAction === "edit" ? "Sending..." : "Save & Send"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => {
                setEditing(false);
                setEditedText(draft.draftText);
                setError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="quote-box">{draft.draftText}</div>
          {draft.replyRationale ? (
            <p className="muted" style={{ margin: "0 0 12px" }}>
              {draft.replyRationale}
            </p>
          ) : null}
          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={isBusy}
              onClick={() => void handleAction("approve")}
            >
              {busyAction === "approve" ? "Sending..." : "Approve & Send"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => {
                setEditing(true);
                setError(null);
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={isBusy}
              onClick={() => void handleAction("reject")}
            >
              {busyAction === "reject" ? "Rejecting..." : "Reject"}
            </button>
          </div>
        </>
      )}

      {statusMessage ? (
        <div className="banner" style={{ marginTop: 10 }}>
          {statusMessage}
        </div>
      ) : null}
      {error ? (
        <div className="banner banner-danger" style={{ marginTop: 10 }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}

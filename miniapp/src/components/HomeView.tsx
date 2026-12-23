import { useState } from "react";
import {
  MiniAppClientError,
  type DraftActionResult,
  type MiniAppBootstrapDto,
  type MiniAppDraftDto
} from "../api";
import { DraftReviewCard } from "./DraftReviewCard";

interface HomeViewProps {
  bootstrap: MiniAppBootstrapDto;
  drafts: MiniAppDraftDto[];
  draftsError: string | null;
  onPrepareConversation: () => void;
  onCancelArmedBrief: (briefId: string) => Promise<void>;
  onApproveDraft: (draftId: string) => Promise<DraftActionResult>;
  onEditAndApproveDraft: (
    draftId: string,
    editedText: string
  ) => Promise<DraftActionResult>;
  onRejectDraft: (draftId: string) => Promise<DraftActionResult>;
  onDraftResolved: (draftId: string) => void;
  onOpenSettings: () => void;
}

export function HomeView({
  bootstrap,
  drafts,
  draftsError,
  onPrepareConversation,
  onCancelArmedBrief,
  onApproveDraft,
  onEditAndApproveDraft,
  onRejectDraft,
  onDraftResolved,
  onOpenSettings
}: HomeViewProps) {
  const [showAllDrafts, setShowAllDrafts] = useState(false);
  const [cancellingBrief, setCancellingBrief] = useState(false);
  const [briefActionError, setBriefActionError] = useState<string | null>(null);

  const { connection, settings, armedBrief } = bootstrap;
  const replyModeLabel =
    settings.replyMode === "AUTO" ? "AUTO" : "Review First";

  const warnings: string[] = [];
  if (!connection.connected) {
    warnings.push(
      "Telegram Business is not connected yet. Complete setup in the QoqerRizz Telegram bot to enable replies."
    );
  } else {
    if (!connection.canReply) {
      warnings.push(
        'Missing "Reply to messages" permission in Telegram Chat Automation settings.'
      );
    }
    if (!connection.assistantEnabled) {
      warnings.push("Your assistant is currently paused in Telegram.");
    }
  }

  async function handleCancelArmed(briefId: string) {
    if (cancellingBrief) return;
    setBriefActionError(null);
    setCancellingBrief(true);
    try {
      await onCancelArmedBrief(briefId);
    } catch (err) {
      setBriefActionError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to cancel the prepared brief."
      );
    } finally {
      setCancellingBrief(false);
    }
  }

  const visibleDrafts = showAllDrafts ? drafts : drafts.slice(0, 1);
  const remainingCount = Math.max(0, drafts.length - 1);

  return (
    <div className="stack">
      <div className="card">
        <div className="row">
          <div className="stack-xs">
            <span className="eyebrow">Telegram Connection</span>
            <span className="value-primary">
              {connection.connected
                ? connection.label ?? "Telegram Business"
                : "Not Connected"}
            </span>
          </div>
          <span
            className={`pill ${connection.connected ? "pill-success" : "pill-warning"}`}
          >
            {connection.connected ? "Connected" : "Setup Required"}
          </span>
        </div>

        <hr className="divider" />

        <div className="row">
          <div className="stack-xs">
            <span className="eyebrow">Reply Mode</span>
            <span className="value-primary">{replyModeLabel}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onOpenSettings}
          >
            Change
          </button>
        </div>
      </div>

      {warnings.length > 0 ? (
        <div className="banner banner-warning">
          {warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      ) : null}

      <div className="card stack-sm">
        <h2 className="card-title">Prepare a Conversation</h2>
        {armedBrief ? (
          <div className="stack">
            <div className="banner stack-xs">
              <strong>Prepared brief ready</strong>
              <div>{armedBrief.goal}</div>
              <div className="muted">
                Send your opening message in Telegram, then confirm the recipient
                when Qoqer asks.
              </div>
            </div>
            {briefActionError ? (
              <div className="banner banner-danger">{briefActionError}</div>
            ) : null}
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!connection.connected}
                onClick={onPrepareConversation}
              >
                Replace Brief
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={cancellingBrief}
                onClick={() => void handleCancelArmed(armedBrief.id)}
              >
                {cancellingBrief ? "Cancelling..." : "Cancel Brief"}
              </button>
            </div>
          </div>
        ) : (
          <div className="stack">
            <p className="muted" style={{ margin: 0 }}>
              Set your goal, tone, and boundaries before messaging someone new.
            </p>
            <button
              type="button"
              className="btn btn-primary btn-full"
              disabled={!connection.connected}
              onClick={onPrepareConversation}
            >
              Prepare Conversation
            </button>
          </div>
        )}
      </div>

      {draftsError ? (
        <div className="banner banner-danger">{draftsError}</div>
      ) : null}

      {drafts.length > 0 ? (
        <div className="stack">
          <div className="row">
            <h2 className="card-title" style={{ margin: 0 }}>
              Pending Replies ({drafts.length})
            </h2>
            {remainingCount > 0 ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setShowAllDrafts((prev) => !prev)}
              >
                {showAllDrafts
                  ? "Show fewer"
                  : `View remaining (${remainingCount})`}
              </button>
            ) : null}
          </div>

          {visibleDrafts.map((draft) => (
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

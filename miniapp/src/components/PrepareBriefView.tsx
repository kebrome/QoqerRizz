import { useState, type FormEvent } from "react";
import { MiniAppClientError, type BriefInputPayload } from "../api";
import { triggerHaptic, useTelegramBackButton } from "../telegram-webapp";

interface PrepareBriefViewProps {
  mode: "new" | "contact";
  contactLabel?: string | undefined;
  initialValues?: Partial<BriefInputPayload> | undefined;
  onSave: (payload: BriefInputPayload) => Promise<void>;
  onCancel: () => void;
}

export function PrepareBriefView({
  mode,
  contactLabel,
  initialValues,
  onSave,
  onCancel
}: PrepareBriefViewProps) {
  useTelegramBackButton(true, onCancel);

  const [goal, setGoal] = useState(initialValues?.goal ?? "");
  const [desiredStyle, setDesiredStyle] = useState(
    initialValues?.desiredStyle ?? ""
  );
  const [backgroundContext, setBackgroundContext] = useState(
    initialValues?.backgroundContext ?? ""
  );
  const [boundaries, setBoundaries] = useState(
    initialValues?.boundaries ?? ""
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;

    const cleanGoal = goal.trim();
    const cleanStyle = desiredStyle.trim();
    if (!cleanGoal) {
      setError("Please describe your goal for this conversation.");
      return;
    }
    if (!cleanStyle) {
      setError("Please describe the tone or style you want.");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      await onSave({
        goal: cleanGoal,
        desiredStyle: cleanStyle,
        backgroundContext: backgroundContext.trim(),
        boundaries: boundaries.trim()
      });
      triggerHaptic("success");
    } catch (err) {
      triggerHaptic("error");
      setError(
        err instanceof MiniAppClientError
          ? err.message
          : "Unable to save this brief. Please try again."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack">
      <div className="row">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={saving}
        >
          ← Back
        </button>
      </div>

      <div className="card">
        <h2 className="card-title">
          {mode === "new"
            ? "Prepare a New Conversation"
            : `Wingman Brief — ${contactLabel ?? "Contact"}`}
        </h2>
        <p className="muted" style={{ margin: "0 0 14px" }}>
          {mode === "new"
            ? "After saving, send your opening message manually in Telegram. Qoqer will ask you to confirm the recipient before activating this brief."
            : "Update how Qoqer should approach this specific conversation."}
        </p>

        <form className="stack" onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            <span className="field-label">Goal</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Keep it playful and suggest getting coffee"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              maxLength={240}
              disabled={saving}
              required
            />
          </label>

          <label className="field">
            <span className="field-label">Desired Style</span>
            <input
              className="input"
              type="text"
              placeholder="e.g. Confident, warm, light teasing"
              value={desiredStyle}
              onChange={(e) => setDesiredStyle(e.target.value)}
              maxLength={240}
              disabled={saving}
              required
            />
          </label>

          <label className="field">
            <span className="field-label">Background Context (optional)</span>
            <textarea
              className="textarea"
              placeholder="e.g. Met at a friend's dinner last weekend"
              value={backgroundContext}
              onChange={(e) => setBackgroundContext(e.target.value)}
              maxLength={600}
              disabled={saving}
            />
          </label>

          <label className="field">
            <span className="field-label">Boundaries (optional)</span>
            <textarea
              className="textarea"
              placeholder="e.g. Don't double-text or push too fast"
              value={boundaries}
              onChange={(e) => setBoundaries(e.target.value)}
              maxLength={300}
              disabled={saving}
            />
          </label>

          {error ? <div className="banner banner-danger">{error}</div> : null}

          <div className="row-wrap">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving}
            >
              {saving
                ? "Saving..."
                : mode === "new"
                  ? "Save & Prepare"
                  : "Save Brief"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={onCancel}
              disabled={saving}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

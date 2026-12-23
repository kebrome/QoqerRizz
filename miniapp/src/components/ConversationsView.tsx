import type { MiniAppContactDto } from "../api";

interface ConversationsViewProps {
  connected: boolean;
  contacts: MiniAppContactDto[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSelectContact: (contactId: string) => void;
}

export function ConversationsView({
  connected,
  contacts,
  loading,
  error,
  onRetry,
  onSelectContact
}: ConversationsViewProps) {
  if (!connected) {
    return (
      <div className="card">
        <h2 className="card-title">Telegram Business Required</h2>
        <p className="muted" style={{ margin: 0 }}>
          Connect your Telegram Business account in the QoqerRizz bot to manage
          contacts, takeover controls, and Wingman Briefs.
        </p>
      </div>
    );
  }

  if (loading && contacts.length === 0) {
    return (
      <div className="card">
        <div className="muted">Loading conversations...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="stack">
        <div className="banner banner-danger">{error}</div>
        <button type="button" className="btn" onClick={onRetry}>
          Try Again
        </button>
      </div>
    );
  }

  if (contacts.length === 0) {
    return (
      <div className="card">
        <h2 className="card-title">No conversations yet</h2>
        <p className="muted" style={{ margin: 0 }}>
          When someone messages your connected Telegram account, they will
          appear here so you can pause AI or adjust their Wingman Brief.
        </p>
      </div>
    );
  }

  return (
    <div className="stack">
      {contacts.map((contact) => (
        <button
          key={contact.id}
          type="button"
          className="list-item"
          onClick={() => onSelectContact(contact.id)}
        >
          <div className="row">
            <div className="stack-xs">
              <span className="value-primary">{contact.label}</span>
              {contact.activeBrief ? (
                <div className="muted">Brief: {contact.activeBrief.goal}</div>
              ) : (
                <div className="muted">No active brief</div>
              )}
            </div>
            <div className="row-wrap">
              {contact.pendingDraftCount > 0 ? (
                <span className="pill pill-warning">
                  {contact.pendingDraftCount} pending
                </span>
              ) : null}
              <span
                className={`pill ${contact.isPaused ? "pill-warning" : "pill-success"}`}
              >
                {contact.isPaused ? "Manual Takeover" : "AI Active"}
              </span>
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}

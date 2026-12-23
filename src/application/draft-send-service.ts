import { DEFAULT_TIMING } from "../config/defaults.js";
import type { DraftSendRepository } from "../ports/repositories.js";
import type { TelegramGateway } from "../ports/telegram-gateway.js";
import type { NotificationDispatcher } from "./notification-dispatcher.js";

const SEND_LEASE_SEC = 30;

export class DraftSendService {
  constructor(
    private readonly draftSendRepo: DraftSendRepository,
    private readonly telegramGateway: TelegramGateway,
    private readonly notificationDispatcher?: NotificationDispatcher
  ) {}

  async executeAuthorizedDraftSend(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
  }): Promise<
    | "SENT"
    | "SKIPPED"
    | "ACTIVE_LEASE_CONTENTION"
    | "CANCELLED_INELIGIBLE"
    | "RETRY_WAITING"
    | "FAILED_PERMANENT"
    | "DELIVERY_UNKNOWN"
  > {
    const totalStart = performance.now();
    const sendLeaseToken = crypto.randomUUID();
    const authStart = performance.now();
    const auth = await this.draftSendRepo.authorizeDraftSendAtomically({
      outboxEventId: input.outboxEventId,
      outboxLeaseToken: input.outboxLeaseToken,
      draftId: input.draftId,
      sendLeaseToken,
      leaseDurationSec: SEND_LEASE_SEC
    });
    const authDbMs = Math.round(performance.now() - authStart);

    if (auth.outcome === "SKIPPED") {
      console.info(
        JSON.stringify({
          stage: "draft_send_timing",
          outcome: "SKIPPED",
          authDbMs,
          telegramSendMs: null,
          finalizeDbMs: null,
          totalSendMs: Math.round(performance.now() - totalStart)
        })
      );
      return "SKIPPED";
    }

    if (auth.outcome === "ACTIVE_LEASE_CONTENTION") {
      return "ACTIVE_LEASE_CONTENTION";
    }

    if (auth.outcome === "CANCELLED_INELIGIBLE") {
      if (auth.cancelNotificationId && this.notificationDispatcher) {
        await this.notificationDispatcher.dispatchNotification(
          auth.cancelNotificationId
        );
      }
      console.info(
        JSON.stringify({
          stage: "draft_send_timing",
          outcome: "CANCELLED_INELIGIBLE",
          authDbMs,
          telegramSendMs: null,
          finalizeDbMs: null,
          totalSendMs: Math.round(performance.now() - totalStart)
        })
      );
      return "CANCELLED_INELIGIBLE";
    }

    const draft = auth.draft!;
    const tgStart = performance.now();
    const sendRes = await this.telegramGateway.sendBusinessMessage({
      businessConnectionId: draft.telegramConnectionId,
      chatId: draft.contactTelegramChatId,
      text: draft.draftText,
      ...(draft.replyToTelegramMsgId !== null
        ? { replyToMessageId: draft.replyToTelegramMsgId }
        : {})
    });
    const telegramSendMs = Math.round(performance.now() - tgStart);

    if (sendRes.ok) {
      const finalizeStart = performance.now();
      await this.draftSendRepo.markDraftSentAtomically({
        outboxEventId: input.outboxEventId,
        outboxLeaseToken: input.outboxLeaseToken,
        draftId: draft.id,
        sendLeaseToken,
        telegramMessageId: sendRes.telegramMessageId
      });
      const finalizeDbMs = Math.round(performance.now() - finalizeStart);
      console.info(
        JSON.stringify({
          stage: "draft_send_timing",
          outcome: "SENT",
          authDbMs,
          telegramSendMs,
          finalizeDbMs,
          totalSendMs: Math.round(performance.now() - totalStart)
        })
      );
      return "SENT";
    }

    const cls = sendRes.classification;
    if (cls.kind === "RETRYABLE_429") {
      const res = await this.draftSendRepo.handleDraft429Atomically({
        outboxEventId: input.outboxEventId,
        outboxLeaseToken: input.outboxLeaseToken,
        draftId: draft.id,
        sendLeaseToken,
        retryAfterSec: cls.retryAfterSec,
        maxAttempts: DEFAULT_TIMING.outboxMaxAttempts,
        description: cls.description
      });
      return res.markedPermanent ? "FAILED_PERMANENT" : "RETRY_WAITING";
    }

    if (
      cls.kind === "PERMANENT_24H_WINDOW" ||
      cls.kind === "PERMANENT_OTHER"
    ) {
      const res = await this.draftSendRepo.handleDraftPermanentFailureAtomically({
        outboxEventId: input.outboxEventId,
        outboxLeaseToken: input.outboxLeaseToken,
        draftId: draft.id,
        sendLeaseToken,
        is24hWindowRejection: cls.kind === "PERMANENT_24H_WINDOW",
        error: `${cls.errorCode}:${cls.description}`
      });
      if (res.notificationId && this.notificationDispatcher) {
        await this.notificationDispatcher.dispatchNotification(res.notificationId);
      }
      return "FAILED_PERMANENT";
    }

    const reason =
      cls.kind === "DELIVERY_UNKNOWN" ? cls.reason : cls.description;
    await this.draftSendRepo.handleDraftUncertainAtomically({
      outboxEventId: input.outboxEventId,
      outboxLeaseToken: input.outboxLeaseToken,
      draftId: draft.id,
      sendLeaseToken,
      reason
    });
    return "DELIVERY_UNKNOWN";
  }

  async runDraftRecoverySweep(limit = 50): Promise<{
    recoveredSending: number;
    reactivatedRetries: number;
  }> {
    const recoveredSending =
      await this.draftSendRepo.recoverExpiredSendingDrafts();
    const due = await this.draftSendRepo.findDueWaitingRetries(limit);
    let reactivatedRetries = 0;

    for (const item of due) {
      const res = await this.draftSendRepo.reactivateDueRetryAtomically(item);
      if (res.reactivated) {
        reactivatedRetries += 1;
      }
    }

    return { recoveredSending, reactivatedRetries };
  }
}

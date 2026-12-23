import { DEFAULT_TIMING } from "../config/defaults.js";
import type {
  ConversationBriefRepository,
  NotificationRepository
} from "../ports/repositories.js";
import type {
  InlineKeyboardMarkup,
  TelegramGateway,
  TelegramSendResult
} from "../ports/telegram-gateway.js";

const NOTIFICATION_LEASE_SEC = 30;
const NOTIFICATION_MAX_ATTEMPTS = DEFAULT_TIMING.outboxMaxAttempts;

export const DELETION_CONFIRMATION_TEXT =
  "Your QoqerRizz data has been permanently deleted.\n\n" +
  "To stop Telegram from sending future events, please also disconnect QoqerRizz in Telegram:\n" +
  "Settings → Telegram Business → Chatbots → Remove QoqerRizz.";

export function extractBriefIdFromConfirmationKey(
  idempotencyKey: string
): string | null {
  if (!idempotencyKey.startsWith("brief_confirm:")) {
    return null;
  }
  const parts = idempotencyKey.split(":");
  const briefId = parts[1]?.trim();
  return briefId ? briefId : null;
}

export class NotificationDispatcher {
  constructor(
    private readonly notificationRepo: NotificationRepository,
    private readonly telegramGateway: TelegramGateway,
    private readonly briefRepo?: Pick<
      ConversationBriefRepository,
      "isBriefPendingConfirmation"
    >
  ) {}

  async dispatchNotification(notificationId: string): Promise<string> {
    const start = performance.now();
    const leaseToken = crypto.randomUUID();
    const claimed = await this.notificationRepo.claimNotificationForSend(
      notificationId,
      leaseToken,
      NOTIFICATION_LEASE_SEC
    );

    if (!claimed) {
      return "SKIPPED";
    }

    const payload = claimed.payloadJson as {
      text?: string;
      parseMode?: "HTML";
      replyMarkup?: InlineKeyboardMarkup;
    };
    const text = payload.text ?? "";

    let res: TelegramSendResult;
    if (
      claimed.kind === "EDIT_MESSAGE" &&
      claimed.targetTelegramMessageId !== null
    ) {
      res = await this.telegramGateway.editConfigMessage({
        chatId: claimed.chatId,
        messageId: claimed.targetTelegramMessageId,
        text,
        ...(payload.parseMode ? { parseMode: payload.parseMode } : {}),
        ...(payload.replyMarkup ? { replyMarkup: payload.replyMarkup } : {})
      });
    } else {
      res = await this.telegramGateway.sendConfigMessage({
        chatId: claimed.chatId,
        text,
        ...(payload.parseMode ? { parseMode: payload.parseMode } : {}),
        ...(payload.replyMarkup ? { replyMarkup: payload.replyMarkup } : {})
      });
    }

    if (res.ok) {
      await this.notificationRepo.markNotificationSent(
        claimed.id,
        leaseToken,
        res.telegramMessageId
      );
      console.info(
        JSON.stringify({
          stage: "notification_dispatch_timing",
          kind: claimed.kind,
          outcome: "SENT",
          totalMs: Math.round(performance.now() - start)
        })
      );
      return "SENT";
    }

    const cls = res.classification;
    if (cls.kind === "NOT_MODIFIED") {
      await this.notificationRepo.markNotificationSent(
        claimed.id,
        leaseToken,
        claimed.targetTelegramMessageId ?? 0
      );
      return "SENT";
    }

    if (cls.kind === "RETRYABLE_429") {
      const r = await this.notificationRepo.markNotificationRetryable429(
        claimed.id,
        leaseToken,
        cls.retryAfterSec,
        NOTIFICATION_MAX_ATTEMPTS,
        cls.description
      );
      return r.markedPermanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE";
    }

    if (
      cls.kind === "PERMANENT_24H_WINDOW" ||
      cls.kind === "PERMANENT_OTHER"
    ) {
      await this.notificationRepo.markNotificationPermanentFailure(
        claimed.id,
        leaseToken,
        `${cls.errorCode}:${cls.description}`
      );
      return "FAILED_PERMANENT";
    }

    await this.notificationRepo.markNotificationUncertain(
      claimed.id,
      leaseToken,
      cls.reason
    );
    return "DELIVERY_UNKNOWN";
  }

  async dispatchDeletionReceipt(receiptId: string): Promise<string> {
    const leaseToken = crypto.randomUUID();
    const claimed = await this.notificationRepo.claimDeletionReceiptForSend(
      receiptId,
      leaseToken,
      NOTIFICATION_LEASE_SEC
    );

    if (!claimed) {
      return "SKIPPED";
    }

    const res = await this.telegramGateway.sendConfigMessage({
      chatId: claimed.configChatId,
      text: DELETION_CONFIRMATION_TEXT
    });

    if (res.ok) {
      await this.notificationRepo.markDeletionReceiptSent(
        claimed.id,
        leaseToken,
        res.telegramMessageId
      );
      return "SENT";
    }

    const cls = res.classification;
    if (cls.kind === "RETRYABLE_429") {
      const r = await this.notificationRepo.markDeletionReceiptRetryable429(
        claimed.id,
        leaseToken,
        cls.retryAfterSec,
        NOTIFICATION_MAX_ATTEMPTS,
        cls.description
      );
      return r.markedPermanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE";
    }

    if (
      cls.kind === "PERMANENT_24H_WINDOW" ||
      cls.kind === "PERMANENT_OTHER"
    ) {
      await this.notificationRepo.markDeletionReceiptPermanentFailure(
        claimed.id,
        leaseToken,
        `${cls.errorCode}:${cls.description}`
      );
      return "FAILED_PERMANENT";
    }

    const reason =
      cls.kind === "DELIVERY_UNKNOWN" ? cls.reason : cls.description;
    await this.notificationRepo.markDeletionReceiptUncertain(
      claimed.id,
      leaseToken,
      reason
    );
    return "DELIVERY_UNKNOWN";
  }

  async runNotificationCronSweep(limit = 50): Promise<{
    recoveredSendingNotifications: number;
    recoveredSendingReceipts: number;
    dispatchedNotifications: number;
    dispatchedReceipts: number;
    purgedReceipts: number;
  }> {
    const recoveredSendingNotifications =
      await this.notificationRepo.recoverExpiredSendingNotifications();
    const recoveredSendingReceipts =
      await this.notificationRepo.recoverExpiredSendingReceipts();

    const pendingNotifs =
      await this.notificationRepo.findPendingNotifications(limit);
    let dispatchedNotifications = 0;
    for (const notif of pendingNotifs) {
      const briefId = extractBriefIdFromConfirmationKey(notif.idempotencyKey);
      if (briefId && this.briefRepo?.isBriefPendingConfirmation) {
        const stillPending =
          await this.briefRepo.isBriefPendingConfirmation(briefId);
        if (!stillPending) {
          await this.notificationRepo.markStaleConfirmationNotificationTerminal?.(
            notif.id,
            "brief_confirmation_expired_or_inactive"
          );
          continue;
        }
      }
      await this.dispatchNotification(notif.id);
      dispatchedNotifications += 1;
    }

    const pendingReceipts =
      await this.notificationRepo.findPendingDeletionReceipts(limit);
    let dispatchedReceipts = 0;
    for (const receipt of pendingReceipts) {
      await this.dispatchDeletionReceipt(receipt.id);
      dispatchedReceipts += 1;
    }

    const purgedReceipts =
      await this.notificationRepo.purgeExpiredDeletionReceipts();

    return {
      recoveredSendingNotifications,
      recoveredSendingReceipts,
      dispatchedNotifications,
      dispatchedReceipts,
      purgedReceipts
    };
  }
}

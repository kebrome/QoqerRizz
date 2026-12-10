export interface SendBusinessMessageInput {
  businessConnectionId: string;
  chatId: number;
  text: string;
  replyToMessageId?: number;
}

export interface SendBusinessMessageResult {
  telegramMessageId: number;
  sentAtUnix: number;
}

export interface SendConfigMessageInput {
  chatId: number;
  text: string;
}

export interface TelegramGateway {
  sendBusinessMessage(
    input: SendBusinessMessageInput
  ): Promise<SendBusinessMessageResult>;
  sendConfigMessage(input: SendConfigMessageInput): Promise<{ telegramMessageId: number }>;
}

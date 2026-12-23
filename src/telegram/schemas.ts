import { z } from "zod";

export const telegramUserSchema = z.object({
  id: z.number().int().positive(),
  is_bot: z.boolean().optional(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional()
});

export const telegramChatSchema = z.object({
  id: z.number().int(),
  type: z.string(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional()
});

export const businessBotRightsSchema = z
  .object({
    can_reply: z.boolean().optional().default(false),
    can_read_messages: z.boolean().optional().default(false),
    can_delete_sent_messages: z.boolean().optional().default(false),
    can_delete_all_messages: z.boolean().optional().default(false)
  })
  .optional();

export const businessConnectionSchema = z.object({
  id: z.string().min(1),
  user: telegramUserSchema,
  user_chat_id: z.number().int(),
  date: z.number().int(),
  rights: businessBotRightsSchema,
  is_enabled: z.boolean()
});

export const telegramMessageSchema = z.object({
  message_id: z.number().int().positive(),
  from: telegramUserSchema.optional(),
  sender_business_bot: telegramUserSchema.optional(),
  chat: telegramChatSchema,
  date: z.number().int(),
  edit_date: z.number().int().optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  photo: z.unknown().optional(),
  voice: z.unknown().optional(),
  audio: z.unknown().optional(),
  video: z.unknown().optional(),
  video_note: z.unknown().optional(),
  animation: z.unknown().optional(),
  sticker: z.unknown().optional(),
  document: z.unknown().optional(),
  business_connection_id: z.string().min(1).optional(),
  reply_to_message: z
    .object({
      message_id: z.number().int().positive()
    })
    .optional()
});

export const deletedBusinessMessagesSchema = z.object({
  business_connection_id: z.string().min(1),
  chat: telegramChatSchema,
  message_ids: z.array(z.number().int().positive()).min(1)
});

export const callbackQuerySchema = z.object({
  id: z.string().min(1),
  from: telegramUserSchema,
  message: telegramMessageSchema.optional(),
  inline_message_id: z.string().optional(),
  chat_instance: z.string().min(1),
  data: z.string().optional()
});

export const telegramUpdateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: telegramMessageSchema.optional(),
  callback_query: callbackQuerySchema.optional(),
  business_connection: businessConnectionSchema.optional(),
  business_message: telegramMessageSchema.optional(),
  edited_business_message: telegramMessageSchema.optional(),
  deleted_business_messages: deletedBusinessMessagesSchema.optional()
});

export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>;
export type TelegramCallbackQuery = z.infer<typeof callbackQuerySchema>;
export type TelegramBusinessConnection = z.infer<typeof businessConnectionSchema>;
export type TelegramMessage = z.infer<typeof telegramMessageSchema>;
export type TelegramDeletedBusinessMessages = z.infer<typeof deletedBusinessMessagesSchema>;

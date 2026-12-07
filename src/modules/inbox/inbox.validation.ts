import { z } from 'zod';

const optionalQueryBoolSchema = z
  .enum(['true', 'false'])
  .transform((val) => val === 'true')
  .optional();

export const listConversationsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  onlyHot: optionalQueryBoolSchema,
  unreadOnly: optionalQueryBoolSchema
});

export const conversationIdParamsSchema = z.object({
  conversationId: z.string().uuid()
});

export const listMessagesQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
});

export const sendHumanMessageBodySchema = z.object({
  content: z.string().trim().min(1).max(4096)
});

export const aiToggleBodySchema = z.object({
  aiAutoReply: z.boolean()
});

export const whatsappWebhookVerifyQuerySchema = z.object({
  'hub.mode': z.string().optional(),
  'hub.verify_token': z.string().optional(),
  'hub.challenge': z.string().optional()
});

export const whatsappWebhookPayloadSchema = z.object({
  object: z.string().optional(),
  entry: z
    .array(
      z.object({
        id: z.string().optional(),
        changes: z
          .array(
            z.object({
              field: z.string().optional(),
              value: z
                .object({
                  metadata: z
                    .object({
                      phone_number_id: z.string().optional(),
                      display_phone_number: z.string().optional()
                    })
                    .optional(),
                  contacts: z
                    .array(
                      z.object({
                        wa_id: z.string().optional(),
                        profile: z
                          .object({
                            name: z.string().optional()
                          })
                          .optional()
                      })
                    )
                    .optional(),
                  messages: z
                    .array(
                      z.object({
                        id: z.string().min(1),
                        from: z.string().min(1),
                        timestamp: z.string().optional(),
                        type: z.string().optional(),
                        text: z
                          .object({
                            body: z.string()
                          })
                          .optional(),
                        button: z
                          .object({
                            text: z.string()
                          })
                          .optional(),
                        interactive: z
                          .object({
                            button_reply: z.object({ title: z.string() }).optional(),
                            list_reply: z.object({ title: z.string() }).optional()
                          })
                          .optional()
                      })
                    )
                    .optional()
                })
                .optional()
            })
          )
          .optional()
      })
    )
    .optional()
});

export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type ConversationIdParams = z.infer<typeof conversationIdParamsSchema>;
export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;
export type SendHumanMessageInput = z.infer<typeof sendHumanMessageBodySchema>;
export type AiToggleInput = z.infer<typeof aiToggleBodySchema>;
export type WhatsAppWebhookVerifyQuery = z.infer<typeof whatsappWebhookVerifyQuerySchema>;
export type WhatsAppWebhookPayload = z.infer<typeof whatsappWebhookPayloadSchema>;

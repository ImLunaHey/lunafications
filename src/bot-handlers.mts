import { ChatMessage } from '@skyware/bot';
import { createReply } from './common/create-reply.mts';
import { logger } from './logger.mts';
import { TimeCache } from './time-cache.mts';
import { isDeniedAccount } from './notification-denylist.mts';
import { getApiOperation, runApiOperation } from './common/api-operation.mts';

const processedMessages = new TimeCache<boolean>(60 * 60 * 1000);

export const chatMessageHandler = async (message: ChatMessage) => {
  if (processedMessages.get(message.id)) {
    logger.debug('Skipping duplicate message', { messageId: message.id });
    return;
  }

  let phase = 'sender_lookup';
  try {
    const sender = await runApiOperation('app.bsky.actor.getProfile', 'appview', () => message.getSender());
    if (isDeniedAccount(sender.did, sender.handle)) return;
    logger.info('Received message', { handle: sender.handle, messageId: message.id });

    phase = 'conversation_lookup';
    const conversation = await runApiOperation('chat.bsky.convo.getConvo', 'chat', () => message.getConversation());
    if (!conversation) return;

    phase = 'reply_preparation';
    const text = await createReply(sender, message);
    phase = 'message_send';
    await runApiOperation('chat.bsky.convo.sendMessage', 'chat', () => conversation.sendMessage({ text }));

    processedMessages.set(message.id, true);
  } catch (error) {
    logger.error('Failed to handle chat message', { messageId: message.id, phase, ...getApiOperation(error) }, error);
  }
};

export const chatErrorHandler = async (error: unknown, hasSession: boolean) => {
  const message = error instanceof Error ? error.message : String(error);
  const isAuthError = /AuthMissing|ExpiredToken|InvalidToken/.test(message);

  if (isAuthError && !hasSession) {
    return;
  }

  logger.error('Bot error:', error instanceof Error ? error : new Error(String(error)));

  if (isAuthError) {
    logger.error('Session lost, exiting for restart');
    process.exit(1);
  }
};

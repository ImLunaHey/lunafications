import { ChatMessage } from '@skyware/bot';
import { createReply } from './common/create-reply.mts';
import { logger } from './logger.mts';
import { TimeCache } from './time-cache.mts';
import { isDeniedAccount } from './notification-denylist.mts';

const processedMessages = new TimeCache<boolean>(60 * 60 * 1000);

export const chatMessageHandler = async (message: ChatMessage) => {
  if (processedMessages.get(message.id)) {
    logger.debug('Skipping duplicate message', { messageId: message.id });
    return;
  }

  try {
    const sender = await message.getSender();
    if (isDeniedAccount(sender.did, sender.handle)) return;
    logger.info('Received message', { handle: sender.handle, messageId: message.id });

    const conversation = await message.getConversation();
    if (!conversation) return;

    await conversation.sendMessage({
      text: await createReply(sender, message),
    });

    processedMessages.set(message.id, true);
  } catch (error) {
    logger.error(error);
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

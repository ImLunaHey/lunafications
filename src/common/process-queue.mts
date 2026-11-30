import { bot } from '../bot.mts';
import { db, type Database } from '../db/index.mts';
import { messagesToRichText, MissingListError } from '../queue.mts';
import { deferMessage, getPendingMessages, markMessageSent, pauseQueue } from '../outbox.mts';
import { getRateLimitDetails, getRateLimitRetryAt } from './rate-limit.mts';
import { logger } from '../logger.mts';
import { runtimeState } from '../runtime-state.mts';
import { hasIgnoredParty } from '../ignored-accounts.mts';
import { getApiOperation, runApiOperation } from './api-operation.mts';

type MessageSender = (recipient: string, text: Awaited<ReturnType<typeof messagesToRichText>>) => Promise<void>;

const defaultSender: MessageSender = async (recipient, text) => {
  const conversation = await runApiOperation('chat.bsky.convo.getConvoForMembers', 'chat',
    () => bot.getConversationForMembers([recipient]));
  await runApiOperation('chat.bsky.convo.sendMessage', 'chat', () => conversation.sendMessage({ text }));
};

type PermanentRecipientFailure = 'blocked_actor' | 'recipient_not_found';

export const getPermanentRecipientFailure = (error: unknown): PermanentRecipientFailure | null => {
  let current = error;
  for (let depth = 0; depth < 10 && current && typeof current === 'object'; depth++) {
    const candidate = current as { kind?: unknown; cause?: unknown };
    if (candidate.kind === 'BlockedActor') return 'blocked_actor';
    if (candidate.kind === 'RecipientNotFound') return 'recipient_not_found';
    current = candidate.cause;
  }
  return null;
};

export const isBlockedActorError = (error: unknown) => getPermanentRecipientFailure(error) === 'blocked_actor';

const disableRecipient = async (database: Database, recipient: string) =>
  database.transaction().execute(async (transaction) => {
    const settings = await transaction.deleteFrom('settings').where('did', '=', recipient).executeTakeFirst();
    const postSubscriptions = await transaction
      .deleteFrom('post_notifications')
      .where('did', '=', recipient)
      .executeTakeFirst();
    const pendingMessages = await transaction
      .deleteFrom('notification_outbox')
      .where('recipient', '=', recipient)
      .where('delivered_at', 'is', null)
      .executeTakeFirst();
    return {
      settingsRemoved: Number(settings.numDeletedRows),
      postSubscriptionsRemoved: Number(postSubscriptions.numDeletedRows),
      pendingMessagesRemoved: Number(pendingMessages.numDeletedRows),
    };
  });

export const processQueue = async (
  database: Database = db,
  sendMessage: MessageSender = defaultSender,
  now?: number,
) => {
  runtimeState.lastQueueRunAt = now ?? Date.now();
  const pending = await getPendingMessages(database, now);
  const disabledRecipients = new Set<string>();
  for (const item of pending) {
    if (disabledRecipients.has(item.recipient)) continue;
    let phase = 'account_filter';
    try {
      if (await hasIgnoredParty(item.message.did, item.recipient)) {
        await database.deleteFrom('notification_outbox').where('key', '=', item.key).execute();
        continue;
      }
      phase = 'notification_render';
      const text = await messagesToRichText([item.message]);
      phase = 'delivery';
      await sendMessage(item.recipient, text);
      phase = 'mark_delivered';
      await markMessageSent(database, item.key, now);
      logger.info('Notification delivered', {
        key: item.key,
        recipient: item.recipient,
        type: item.message.type,
        attempt: item.attempts + 1,
      });
      runtimeState.lastDeliveryAt = now ?? Date.now();
      runtimeState.lastDeliveryError = null;
    } catch (error) {
      const retryAt = getRateLimitRetryAt(error, now ?? Date.now(), item.attempts);
      if (retryAt !== null) {
        await pauseQueue(database, item.key, item.attempts, retryAt);
        logger.warn('Notification queue paused due to rate limiting', {
          recipient: item.recipient,
          key: item.key,
          phase,
          ...getApiOperation(error),
          retryAt: new Date(retryAt).toISOString(),
          rateLimitHeaders: getRateLimitDetails(error, now ?? Date.now())?.headers,
        }, error);
        runtimeState.lastDeliveryError = 'Rate limit exceeded; notification queue paused';
        break;
      }
      if (error instanceof MissingListError) {
        await database.deleteFrom('notification_outbox').where('key', '=', item.key).execute();
        logger.info('Notification skipped because the list was not found', {
          key: item.key,
          recipient: item.recipient,
        });
        continue;
      }
      const permanentFailure = getPermanentRecipientFailure(error);
      if (permanentFailure) {
        const removed = await disableRecipient(database, item.recipient);
        disabledRecipients.add(item.recipient);
        const message =
          permanentFailure === 'blocked_actor'
            ? 'Notifications disabled because a block exists between the recipient and the bot'
            : 'Notifications disabled because the recipient account no longer exists';
        logger.warn(message, {
          recipient: item.recipient,
          reason: permanentFailure,
          ...removed,
        });
        continue;
      }
      await deferMessage(database, item.key, item.attempts, now);
      logger.error('Failed to send message; deferred for retry', {
        recipient: item.recipient, key: item.key, phase, ...getApiOperation(error),
      }, error);
      runtimeState.lastDeliveryError = error instanceof Error ? error.message : String(error);
    }
  }
};

export const startQueueProcessor = (intervalMs = 30_000) => {
  const run = async () => {
    try {
      await processQueue();
    } catch (error) {
      logger.error('Queue processing failed', error);
    } finally {
      setTimeout(run, intervalMs);
    }
  };
  setTimeout(run, intervalMs);
};

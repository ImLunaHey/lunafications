import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./cache.mts', () => ({
  resolveDidToHandle: vi.fn(async () => 'actor.test'),
  fetchListDetails: vi.fn(),
}));

import { createDb, migrateToLatest, type Database } from './db/index.mts';
import { addMessage, getPendingMessages } from './outbox.mts';
import * as outbox from './outbox.mts';
import { fetchListDetails } from './cache.mts';
import {
  getPermanentRecipientFailure,
  isBlockedActorError,
  processQueue,
  startQueueProcessor,
} from './common/process-queue.mts';
import { logger } from './logger.mts';
import { bot } from './bot.mts';

describe('durable notification outbox', () => {
  let database: Database;

  beforeEach(async () => {
    database = createDb(':memory:');
    await migrateToLatest(database);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await database.destroy();
  });

  test('skips a missing list and continues delivering without disabling the recipient', async () => {
    vi.mocked(fetchListDetails).mockResolvedValueOnce(null);
    await database.insertInto('settings').values({ did: 'did:plc:recipient', lists: 1, blocks: 1 }).execute();
    await addMessage(database, 'did:plc:recipient', {
      type: 'list', did: 'did:plc:actor', list: 'missing', event: '1:list',
    }, 100);
    await addMessage(database, 'did:plc:recipient', {
      type: 'blocked', did: 'did:plc:actor', event: '2:block',
    }, 101);
    const send = vi.fn(async () => undefined);

    await processQueue(database, send, 101);

    expect(send).toHaveBeenCalledOnce();
    expect(await getPendingMessages(database, 101)).toEqual([]);
    const rows = await database.selectFrom('notification_outbox').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0].delivered_at).toBe(101);
    expect(await database.selectFrom('settings').selectAll().execute()).toHaveLength(1);
  });

  test('retries transient list failures while delivering other notifications', async () => {
    vi.mocked(fetchListDetails).mockRejectedValueOnce(new Error('Service unavailable'));
    await addMessage(database, 'did:plc:recipient', {
      type: 'list', did: 'did:plc:actor', list: 'list', event: '1:list',
    }, 100);
    await addMessage(database, 'did:plc:other', {
      type: 'blocked', did: 'did:plc:actor', event: '2:block',
    }, 101);
    const send = vi.fn(async () => undefined);

    await processQueue(database, send, 101);

    expect(send).toHaveBeenCalledOnce();
    expect(await getPendingMessages(database, 101)).toEqual([]);
    const pending = await getPendingMessages(database, 30_101);
    expect(pending).toHaveLength(1);
    expect(pending[0].attempts).toBe(1);
  });

  test('contains queue-level failures and runs the worker again', async () => {
    vi.useFakeTimers();
    const failure = new Error('Database unavailable');
    const pending = vi.spyOn(outbox, 'getPendingMessages')
      .mockRejectedValueOnce(failure)
      .mockResolvedValue([]);
    const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    startQueueProcessor(100);

    await vi.advanceTimersByTimeAsync(100);
    expect(log).toHaveBeenCalledWith('Queue processing failed', failure);
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toHaveBeenCalledTimes(2);
    vi.clearAllTimers();
  });

  test('deduplicates the same event for the same recipient', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const message = { type: 'blocked' as const, did: 'did:plc:actor' as const, event: '1:block-1' };
    expect(await addMessage(database, 'did:plc:recipient', message, 100)).toBe(true);
    expect(await addMessage(database, 'did:plc:recipient', message, 200)).toBe(false);
    expect(await getPendingMessages(database, 200)).toHaveLength(1);
    expect(info).toHaveBeenNthCalledWith(1, 'Notification queued', {
      key: 'did:plc:recipient:blocked:did:plc:actor:1:block-1',
      recipient: 'did:plc:recipient',
      type: 'blocked',
    });
    expect(info).toHaveBeenNthCalledWith(2, 'Duplicate notification ignored', {
      key: 'did:plc:recipient:blocked:did:plc:actor:1:block-1',
      recipient: 'did:plc:recipient',
      type: 'blocked',
    });
  });

  test('pauses the whole queue on a wrapped rate limit, including newly queued messages', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const message = { type: 'blocked' as const, did: 'did:plc:actor' as const, event: '1:block' };
    await addMessage(database, 'did:plc:first', message, 100);
    await addMessage(database, 'did:plc:second', message, 101);
    const send = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('Failed to send message.', {
      cause: { kind: 'RateLimitExceeded', status: 429, headers: {
        'retry-after': '120', 'ratelimit-limit': '100', 'ratelimit-remaining': '0', 'ratelimit-policy': '100;w=120',
      } },
    }));

    await processQueue(database, send, 101);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Notification queue paused due to rate limiting', expect.objectContaining({
      retryAt: new Date(121_101).toISOString(),
      rateLimitHeaders: {
        'retry-after': '120', 'ratelimit-limit': '100', 'ratelimit-remaining': '0', 'ratelimit-policy': '100;w=120',
      },
    }), expect.any(Error));
    await addMessage(database, 'did:plc:third', message, 102);
    await processQueue(database, send, 121_100);
    expect(send).toHaveBeenCalledTimes(1);
    const rows = await database.selectFrom('notification_outbox').selectAll().orderBy('created_at').execute();
    expect(rows.map((row) => row.attempts)).toEqual([1, 0, 0]);
    expect(rows.every((row) => row.delivered_at === null)).toBe(true);

    await processQueue(database, send, 121_101);
    expect(send).toHaveBeenCalledTimes(4);
    expect(await getPendingMessages(database, 121_101)).toEqual([]);
  });

  test('retains a rate-limit cooldown across a database reopen', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lunafications-cooldown-'));
    const location = join(directory, 'test.db');
    let persistent = createDb(location);
    try {
      await migrateToLatest(persistent);
      await addMessage(persistent, 'did:plc:recipient', {
        type: 'blocked', did: 'did:plc:actor', event: '1:block',
      }, 100);
      await processQueue(persistent, vi.fn().mockRejectedValue({ kind: 'RateLimitExceeded' }), 100);
      await persistent.destroy();
      persistent = createDb(location);
      await addMessage(persistent, 'did:plc:new', {
        type: 'blocked', did: 'did:plc:actor', event: '2:block',
      }, 200);
      const send = vi.fn(async () => undefined);
      await processQueue(persistent, send, 60_099);
      expect(send).not.toHaveBeenCalled();
      await processQueue(persistent, send, 60_100);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      await persistent.destroy();
      rmSync(directory, { recursive: true });
    }
  });

  test.each(['conversation_lookup', 'message_send'])('identifies the chat operation rejected during %s', async (stage) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const failure = Object.assign(new Error('RateLimitExceeded'), {
      kind: 'RateLimitExceeded', status: 429, headers: { 'retry-after': '60' },
    });
    const send = vi.fn().mockRejectedValue(failure);
    const conversation = vi.spyOn(bot, 'getConversationForMembers');
    if (stage === 'conversation_lookup') conversation.mockRejectedValue(failure);
    else conversation.mockResolvedValue({ sendMessage: send } as any);
    await addMessage(database, 'did:plc:recipient', {
      type: 'blocked', did: 'did:plc:actor', event: '1:block',
    }, 100);

    await processQueue(database, undefined, 100);

    expect(warn).toHaveBeenCalledWith('Notification queue paused due to rate limiting', expect.objectContaining({
      phase: 'delivery', service: 'chat',
      operation: stage === 'conversation_lookup' ? 'chat.bsky.convo.getConvoForMembers' : 'chat.bsky.convo.sendMessage',
    }), expect.objectContaining({ cause: failure }));
    expect(send).toHaveBeenCalledTimes(stage === 'message_send' ? 1 : 0);
  });

  test('identifies list rendering rate limits before attempting delivery', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const failure = Object.assign(new Error('limited'), {
      status: 429, operation: 'app.bsky.graph.getList', service: 'https://public.api.bsky.app',
    });
    vi.mocked(fetchListDetails).mockRejectedValueOnce(failure);
    await addMessage(database, 'did:plc:recipient', {
      type: 'list', did: 'did:plc:actor', list: 'list', event: '1:list',
    }, 100);
    const send = vi.fn(async () => undefined);
    await processQueue(database, send, 100);
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Notification queue paused due to rate limiting', expect.objectContaining({
      phase: 'notification_render', operation: 'app.bsky.graph.getList', service: 'https://public.api.bsky.app',
    }), failure);
  });

  test('keeps the same event separately for different recipients', async () => {
    const message = {
      type: 'post' as const,
      did: 'did:plc:actor' as const,
      post: 'post-1',
      event: '1:post-1',
    };
    await addMessage(database, 'did:plc:first', message, 100);
    await addMessage(database, 'did:plc:second', message, 100);
    expect(await getPendingMessages(database, 100)).toHaveLength(2);
  });

  test('survives a database close and process-style reopen', async () => {
    await database.destroy();
    const directory = mkdtempSync(join(tmpdir(), 'lunafications-outbox-'));
    const location = join(directory, 'test.db');
    try {
      database = createDb(location);
      await migrateToLatest(database);
      await addMessage(
        database,
        'did:plc:recipient',
        { type: 'blocked', did: 'did:plc:actor', event: '1:block-1' },
        100,
      );
      await database.destroy();

      database = createDb(location);
      await migrateToLatest(database);
      expect(await getPendingMessages(database, 100)).toHaveLength(1);
    } finally {
      await database.destroy();
      database = createDb(':memory:');
      rmSync(directory, { recursive: true });
    }
  });

  test('marks a notification delivered only after successful delivery', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    await addMessage(
      database,
      'did:plc:recipient',
      { type: 'blocked', did: 'did:plc:actor', event: '1:block-1' },
      100,
    );
    const send = vi.fn(async () => undefined);
    await processQueue(database, send, 100);
    expect(send).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith('Notification delivered', {
      key: 'did:plc:recipient:blocked:did:plc:actor:1:block-1',
      recipient: 'did:plc:recipient',
      type: 'blocked',
      attempt: 1,
    });
    expect(await getPendingMessages(database, Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  test('suppresses an inclusive Jetstream replay after successful delivery', async () => {
    const message = { type: 'blocked' as const, did: 'did:plc:actor' as const, event: '1:block-1' };
    await addMessage(database, 'did:plc:recipient', message, 100);
    await processQueue(database, vi.fn(async () => undefined), 100);

    await addMessage(database, 'did:plc:recipient', message, 200);

    expect(await getPendingMessages(database, 200)).toHaveLength(0);
    const markers = await database.selectFrom('notification_outbox').selectAll().execute();
    expect(markers).toHaveLength(1);
    expect(markers[0].delivered_at).toBe(100);
  });

  test('defers a failed notification and retries it later', async () => {
    await addMessage(
      database,
      'did:plc:recipient',
      { type: 'blocked', did: 'did:plc:actor', event: '1:block-1' },
      100,
    );
    const failedSend = vi.fn(async () => {
      throw new Error('temporary failure');
    });
    await processQueue(database, failedSend, 100);

    expect(await getPendingMessages(database, 30_099)).toHaveLength(0);
    const deferred = await getPendingMessages(database, 30_100);
    expect(deferred).toHaveLength(1);
    expect(deferred[0].attempts).toBe(1);

    await processQueue(database, vi.fn(async () => undefined), 30_100);
    expect(await getPendingMessages(database, Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  test('disables a blocked recipient and removes all of their pending work', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await database.insertInto('settings').values({ did: 'did:plc:blocked', blocks: 1, lists: 1 }).execute();
    await database.insertInto('post_notifications').values([
      { did: 'did:plc:blocked', from: 'did:plc:author-one' },
      { did: 'did:plc:blocked', from: 'did:plc:author-two' },
    ]).execute();
    await addMessage(database, 'did:plc:blocked', { type: 'blocked', did: 'did:plc:actor', event: '1:a' }, 100);
    await addMessage(database, 'did:plc:blocked', { type: 'blocked', did: 'did:plc:actor', event: '2:b' }, 101);
    await addMessage(database, 'did:plc:other', { type: 'blocked', did: 'did:plc:actor', event: '3:c' }, 102);
    const xrpcError = Object.assign(new Error('BlockedActor > block between recipient and sender'), {
      name: 'XRPCError',
      kind: 'BlockedActor',
    });
    const send = vi.fn(async (recipient: string) => {
      if (recipient === 'did:plc:blocked') throw new Error('Failed to create conversation.', { cause: xrpcError });
    });

    await processQueue(database, send, 102);

    expect(send).toHaveBeenCalledTimes(2);
    expect(await database.selectFrom('settings').selectAll().where('did', '=', 'did:plc:blocked').execute()).toEqual([]);
    expect(await database.selectFrom('post_notifications').selectAll().where('did', '=', 'did:plc:blocked').execute()).toEqual([]);
    expect(await database.selectFrom('notification_outbox').selectAll().where('recipient', '=', 'did:plc:blocked').execute()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Notifications disabled because a block exists between the recipient and the bot',
      {
        recipient: 'did:plc:blocked',
        reason: 'blocked_actor',
        settingsRemoved: 1,
        postSubscriptionsRemoved: 2,
        pendingMessagesRemoved: 2,
      },
    );
  });

  test('only treats the structured BlockedActor error kind as permanent', () => {
    expect(isBlockedActorError(new Error('BlockedActor > block between recipient and sender'))).toBe(false);
    expect(isBlockedActorError(new Error('wrapper', {
      cause: Object.assign(new Error('blocked'), { kind: 'BlockedActor' }),
    }))).toBe(true);
  });

  test('disables a recipient that no longer exists instead of retrying forever', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await database.insertInto('settings').values({ did: 'did:plc:missing', blocks: 1, lists: 1 }).execute();
    await database
      .insertInto('post_notifications')
      .values({ did: 'did:plc:missing', from: 'did:plc:author' })
      .execute();
    await addMessage(
      database,
      'did:plc:missing',
      { type: 'post', did: 'did:plc:author', post: 'one', event: '1:one' },
      100,
    );
    const xrpcError = Object.assign(new Error('RecipientNotFound > recipient does not exist'), {
      name: 'XRPCError',
      kind: 'RecipientNotFound',
    });

    await processQueue(
      database,
      vi.fn(async () => {
        throw new Error('Failed to create conversation.', { cause: xrpcError });
      }),
      100,
    );

    expect(
      await database.selectFrom('settings').selectAll().where('did', '=', 'did:plc:missing').execute(),
    ).toEqual([]);
    expect(
      await database.selectFrom('post_notifications').selectAll().where('did', '=', 'did:plc:missing').execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom('notification_outbox')
        .selectAll()
        .where('recipient', '=', 'did:plc:missing')
        .execute(),
    ).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Notifications disabled because the recipient account no longer exists', {
      recipient: 'did:plc:missing',
      reason: 'recipient_not_found',
      settingsRemoved: 1,
      postSubscriptionsRemoved: 1,
      pendingMessagesRemoved: 1,
    });
  });

  test('only classifies structured permanent recipient error kinds', () => {
    expect(getPermanentRecipientFailure(new Error('RecipientNotFound > recipient does not exist'))).toBeNull();
    expect(
      getPermanentRecipientFailure(
        new Error('wrapper', {
          cause: Object.assign(new Error('missing'), { kind: 'RecipientNotFound' }),
        }),
      ),
    ).toBe('recipient_not_found');
    expect(
      getPermanentRecipientFailure(Object.assign(new Error('rate limited'), { kind: 'RateLimitExceeded' })),
    ).toBeNull();
  });
});

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
vi.mock('./cache.mts', () => ({
  resolveDidToHandle: vi.fn(async (did: string) => did === 'did:plc:spam' ? 'jill.funlist.space' : 'allowed.example'),
  fetchListDetails: vi.fn(),
}));
import { resolveDidToHandle } from './cache.mts';
import { createDb, migrateToLatest, type Database } from './db/index.mts';
import { isDeniedAccount } from './notification-denylist.mts';
import { cleanupIgnoredAccounts, hasIgnoredParty } from './ignored-accounts.mts';
import { addMessage } from './outbox.mts';
import { processQueue } from './common/process-queue.mts';
import type { Message } from './queue.mts';

let db: Database;
beforeEach(async () => {
  vi.mocked(resolveDidToHandle).mockReset().mockImplementation(async (did) =>
    did === 'did:plc:spam' ? 'jill.funlist.space' : 'allowed.example');
  db = createDb(':memory:');
  await migrateToLatest(db);
});
afterEach(async () => { await db.destroy(); });

const seed = async (key: string, sender: string, recipient: string, delivered: number | null = null) => {
  await db.insertInto('notification_outbox').values({
    key, recipient, payload: JSON.stringify({ type: 'blocked', did: sender, event: key }),
    attempts: 0, available_at: 0, created_at: 0, delivered_at: delivered,
  }).execute();
};

test('matches domain boundaries, normalized handles, exact handles and exact DIDs', () => {
  for (const handle of ['jill.funlist.space', 'a.b.funlist.space', '@JILL.FUNLIST.SPACE']) {
    expect(isDeniedAccount('did:plc:any', handle)).toBe(true);
  }
  for (const handle of ['funlist.space', 'notfunlist.space', 'jill.funlist.space.evil.test', 'allowed.example']) {
    expect(isDeniedAccount('did:plc:any', handle)).toBe(false);
  }
  expect(isDeniedAccount('did:plc:any', '@SPAM.EXAMPLE', ['spam.example'])).toBe(true);
  expect(isDeniedAccount('did:plc:spam', undefined, ['did:plc:spam'])).toBe(true);
  expect(isDeniedAccount('did:plc:spam-extra', undefined, ['did:plc:spam'])).toBe(false);
});

test.each(['blocked', 'list', 'post'] as const)('rejects %s notifications for either ignored party', async (type) => {
  const message = { type, did: 'did:plc:spam', event: '1', list: 'list', post: 'post' } as Message;
  expect(await addMessage(db, 'did:plc:allowed', message)).toBe(false);
  expect(await addMessage(db, 'did:plc:spam', { ...message, did: 'did:plc:allowed' })).toBe(false);
  expect(await db.selectFrom('notification_outbox').selectAll().execute()).toEqual([]);
});

test('filters previously queued notifications on both sides and delivers legitimate work', async () => {
  await seed('sender', 'did:plc:spam', 'did:plc:allowed');
  await seed('recipient', 'did:plc:allowed', 'did:plc:spam');
  await seed('safe', 'did:plc:allowed', 'did:plc:other');
  const send = vi.fn(async () => undefined);
  await processQueue(db, send, 100);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toBe('did:plc:other');
  const rows = await db.selectFrom('notification_outbox').selectAll().execute();
  expect(rows.map((row) => row.key)).toEqual(['safe']);
  expect(rows[0].delivered_at).toBe(100);
});

test('purges sender and recipient records, including deferred and delivered rows during cooldown', async () => {
  await seed('sender', 'did:plc:spam', 'did:plc:allowed', 100);
  await seed('recipient', 'did:plc:allowed', 'did:plc:spam');
  await seed('safe', 'did:plc:allowed', 'did:plc:other');
  await db.updateTable('notification_outbox').set({ available_at: 999_999 }).execute();
  await db.insertInto('app_state').values({ key: 'notification_queue_retry_at', value: '999999' }).execute();
  await db.insertInto('settings').values([
    { did: 'did:plc:spam', blocks: 1, lists: 1 }, { did: 'did:plc:allowed', blocks: 1, lists: 1 },
  ]).execute();
  await db.insertInto('post_notifications').values([
    { did: 'did:plc:spam', from: 'did:plc:allowed' },
    { did: 'did:plc:allowed', from: 'did:plc:spam' },
    { did: 'did:plc:allowed', from: 'did:plc:other' },
  ]).execute();
  expect(await cleanupIgnoredAccounts(db)).toEqual({ removed: 5, failed: 0 });
  expect((await db.selectFrom('notification_outbox').selectAll().execute()).map((row) => row.key)).toEqual(['safe']);
  expect((await db.selectFrom('settings').selectAll().execute()).map((row) => row.did)).toEqual(['did:plc:allowed']);
  expect(await db.selectFrom('post_notifications').selectAll().execute()).toEqual([{ did: 'did:plc:allowed', from: 'did:plc:other' }]);
  expect(await cleanupIgnoredAccounts(db)).toEqual({ removed: 0, failed: 0 });
});

test('preserves lookup failures for retry without sending or crashing ingestion', async () => {
  vi.mocked(resolveDidToHandle).mockRejectedValue(new Error('lookup unavailable'));
  expect(await addMessage(db, 'did:plc:allowed', { type: 'blocked', did: 'did:plc:other', event: '1' }, 0)).toBe(true);
  expect(await cleanupIgnoredAccounts(db)).toEqual({ removed: 0, failed: 2 });
  const send = vi.fn(async () => undefined);
  await processQueue(db, send, 100);
  expect(send).not.toHaveBeenCalled();
  expect((await db.selectFrom('notification_outbox').selectAll().execute())[0].attempts).toBe(1);
});

test('a known denied party wins over a lookup failure for the other party', async () => {
  vi.mocked(resolveDidToHandle).mockImplementation(async (did) => {
    if (did === 'did:plc:spam') return 'jill.funlist.space';
    throw new Error('unavailable');
  });
  expect(await hasIgnoredParty('did:plc:spam', 'did:plc:unknown')).toBe(true);
});

test.each([
  { error: 'AccountTakedown', description: 'Account has been suspended' },
  { error: 'AccountDeactivated', description: 'Account is deactivated' },
  { error: 'InvalidRequest', description: 'Profile not found' },
])('cleans unavailable accounts on both sides and rejects future notifications: %j', async (response) => {
  vi.mocked(resolveDidToHandle).mockImplementation(async (did) => {
    if (did === 'did:plc:suspended') throw Object.assign(new Error(response.description), {
      status: 400, ...response,
    });
    return 'allowed.example';
  });
  await seed('sender', 'did:plc:suspended', 'did:plc:allowed', 100);
  await seed('recipient', 'did:plc:allowed', 'did:plc:suspended');
  await seed('safe', 'did:plc:allowed', 'did:plc:other');
  await db.insertInto('settings').values({ did: 'did:plc:suspended', blocks: 1, lists: 1 }).execute();
  await db.insertInto('post_notifications').values([
    { did: 'did:plc:suspended', from: 'did:plc:allowed' },
    { did: 'did:plc:allowed', from: 'did:plc:suspended' },
  ]).execute();
  expect(await cleanupIgnoredAccounts(db)).toEqual({ removed: 5, failed: 0 });
  expect(await db.selectFrom('settings').selectAll().execute()).toEqual([]);
  expect(await db.selectFrom('post_notifications').selectAll().execute()).toEqual([]);
  expect((await db.selectFrom('notification_outbox').selectAll().execute()).map((row) => row.key)).toEqual(['safe']);
  const message = { type: 'blocked' as const, did: 'did:plc:suspended' as const, event: 'new' };
  expect(await addMessage(db, 'did:plc:allowed', message)).toBe(false);
  expect(await addMessage(db, 'did:plc:suspended', { ...message, did: 'did:plc:allowed' })).toBe(false);

  // A previously queued notification is also filtered before sending.
  await seed('old', 'did:plc:suspended', 'did:plc:allowed');
  const send = vi.fn(async () => undefined);
  await processQueue(db, send, 200);
  expect(send).toHaveBeenCalledOnce();
  expect((await db.selectFrom('notification_outbox').selectAll().execute()).map((row) => row.key)).toEqual(['safe']);
});

test.each([
  { status: 400, error: 'InvalidRequest' },
  { status: 400, error: 'InvalidRequest', description: 'Invalid actor' },
  { status: 503, error: 'InvalidRequest', description: 'Profile not found' },
  { status: 503, error: 'AccountDeactivated' },
  { status: 503, error: 'AccountTakedown' },
  { status: 429, error: 'RateLimitExceeded' },
  new Error('AccountTakedown'),
])('preserves accounts for other lookup errors: %j', async (error) => {
  vi.mocked(resolveDidToHandle).mockRejectedValue(error);
  await seed('preserved', 'did:plc:unknown', 'did:plc:unknown');
  expect(await cleanupIgnoredAccounts(db)).toEqual({ removed: 0, failed: 1 });
  expect(await db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(1);
});

import { ChatMessage, Profile } from '@skyware/bot';
import { beforeEach, vi } from 'vitest';

vi.mock('../cache.mts', () => ({
  resolveHandleToDid: vi.fn(async (handle: string) =>
    handle === '@imlunahey.com' ? 'did:plc:monitored' : null,
  ),
  resolveDidToHandle: vi.fn(async () => 'imlunahey.com'),
}));

import { createReply } from './create-reply.mts';
import { test, expect } from 'vitest';
import { db, migrateToLatest } from '../db/index.mts';
import { addMessage } from '../outbox.mts';
import { outdent } from 'outdent';

await migrateToLatest(db);

const did = 'did:plc:k6acu4chiwkixvdedcmdgmal';

beforeEach(async () => {
  await db.deleteFrom('post_notifications').execute();
  await db.deleteFrom('settings').execute();
  await db.deleteFrom('notification_outbox').execute();
});

test('createReply (menu)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'menu' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(outdent`
    Thanks for messaging me! I can notify you when you're blocked or added to lists.

    Reply with one of the following options:
    - 'notify blocks': Get notified when someone blocks you
    - 'notify lists': Get notified when you're added to lists
    - 'notify all': Get all notifications
    - 'notify posts @imlunahey.com': Get notified when a specific user makes a post
    - 'hide blocks': Turn off block notifications
    - 'hide lists': Turn off list notifications
    - 'hide posts @imlunahey.com': Stop monitoring a specific user's posts
    - 'hide all': Turn off all notifications
    - 'settings': View your current notification settings
  `);
});

test('createReply (notify blocks)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'notify blocks' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`You'll now receive notifications when someone blocks you.`);
});

test('createReply (notify lists)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'notify lists' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`You'll now receive notifications when you're added to lists.`);
});

test('createReply (notify all)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'notify all' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`You'll now receive all notifications.`);
});

test('createReply (hide all)', async () => {
  await db.insertInto('settings').values({ did, blocks: 1, lists: 1 }).execute();
  await db.insertInto('post_notifications').values({ did, from: 'did:plc:monitored' }).execute();
  await addMessage(db, did, { type: 'blocked', did: 'did:plc:blocker', event: '1:block-1' });
  const sender = { did } as unknown as Profile;
  const message = { text: 'hide all' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`You'll no longer receive any notifications.`);
  expect(await db.selectFrom('settings').selectAll().where('did', '=', did).execute()).toEqual([]);
  expect(await db.selectFrom('post_notifications').selectAll().where('did', '=', did).execute()).toEqual([]);
  expect(await db.selectFrom('notification_outbox').selectAll().where('recipient', '=', did).execute()).toEqual([]);
});

test('createReply accepts surrounding and repeated whitespace', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: '  notify    blocks  ' } as unknown as ChatMessage;
  expect(await createReply(sender, message)).toBe("You'll now receive notifications when someone blocks you.");
});

test('createReply (settings)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'settings' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(outdent`
    Your current settings:
    - Notify blocks: off
    - Notify lists: off
    - Notify posts: none
  `);
});

test('createReply (notify posts @imlunahey.com)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'notify posts @imlunahey.com' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`You will be notified when @imlunahey.com makes a post.`);
});

test('createReply (notify posts @i-am-an-invalid-domain.tld)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'notify posts @i-am-an-invalid-domain.tld' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe(`Could not find a user with the handle @i-am-an-invalid-domain.tld.`);
});

test('createReply (default reply)', async () => {
  const sender = { did } as unknown as Profile;
  const message = { text: 'invalid text' } as unknown as ChatMessage;
  const reply = await createReply(sender, message);
  expect(reply).toBe('I did not understand that. Please reply with "menu" to see the available options.');
});

test('does not subscribe to posts from a denied account', async () => {
  const { resolveDidToHandle } = await import('../cache.mts');
  vi.mocked(resolveDidToHandle).mockResolvedValueOnce('jill.funlist.space');
  const result = await createReply(
    { did } as Profile,
    { text: 'notify posts @imlunahey.com' } as ChatMessage,
  );
  expect(result).toBe('Notifications for this account are disabled.');
  expect(await db.selectFrom('post_notifications').selectAll().execute()).toEqual([]);
});

import { test, expect } from 'vitest';
import { chatMessageHandler } from './bot-handlers.mts';
import { ChatMessage } from '@skyware/bot';
import { outdent } from 'outdent';

test('chatMessageHandler', async () => {
  let reply = '';
  const mockedMessage = {
    getSender: async () => ({ handle: 'test' }),
    getConversation: async () => ({
      sendMessage: async (message: any) => {
        reply = message.text;
        return message;
      },
    }),
    id: 'message-1',
    text: 'menu',
  } as ChatMessage;

  await chatMessageHandler(mockedMessage);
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

test('ignores chat commands from denied accounts before accessing a conversation', async () => {
  let conversationRequested = false;
  const message = {
    id: 'spam-message', text: 'notify all',
    getSender: async () => ({ did: 'did:plc:spam', handle: 'jill.funlist.space' }),
    getConversation: async () => { conversationRequested = true; },
  } as unknown as ChatMessage;
  await chatMessageHandler(message);
  expect(conversationRequested).toBe(false);
});

test('records the exact chat send operation and original rate-limit cause', async () => {
  const { vi } = await import('vitest');
  const { logger } = await import('./logger.mts');
  const failure = Object.assign(new Error('limited'), { status: 429, kind: 'RateLimitExceeded' });
  const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  try {
    await chatMessageHandler({
      id: 'rate-limited-reply', text: 'menu',
      getSender: async () => ({ did: 'did:plc:allowed', handle: 'allowed.example' }),
      getConversation: async () => ({ sendMessage: async () => { throw failure; } }),
    } as unknown as ChatMessage);
    expect(log).toHaveBeenCalledWith('Failed to handle chat message', {
      messageId: 'rate-limited-reply', phase: 'message_send',
      operation: 'chat.bsky.convo.sendMessage', service: 'chat',
    }, expect.objectContaining({ cause: failure }));
  } finally {
    log.mockRestore();
  }
});

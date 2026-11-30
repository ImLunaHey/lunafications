import { beforeEach, describe, expect, test, vi } from 'vitest';

const { getList } = vi.hoisted(() => ({ getList: vi.fn() }));
vi.mock('./common/agents.mts', () => ({
  publicAgent: { app: { bsky: { graph: { getList } } } },
}));

import { fetchListDetails, resolveDidToHandle, resolveHandleToDid } from './cache.mts';

beforeEach(() => {
  getList.mockReset();
  vi.unstubAllGlobals();
});

describe('identity and list lookups', () => {
  test('keys list cache entries by repository as well as rkey', async () => {
    getList.mockImplementation(async ({ list }: { list: string }) => ({ data: { list: { name: list } } }));
    const first = await fetchListDetails('did:plc:first', 'shared-rkey');
    const second = await fetchListDetails('did:plc:second', 'shared-rkey');
    expect(first?.name).not.toBe(second?.name);
    expect(getList).toHaveBeenCalledTimes(2);
  });

  test('normalizes handles and validates successful identity responses', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ did: 'did:plc:resolved' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveHandleToDid(' @Example.COM ')).toBe('did:plc:resolved');
    expect(fetchMock.mock.calls[0][0]).toContain('handle=example.com');
  });

  test('resolves did:web values through the profile service', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ handle: 'canonical.test' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveDidToHandle('did:web:alias.test')).toBe('canonical.test');
    expect(fetchMock.mock.calls[0][0]).toContain('actor=did%3Aweb%3Aalias.test');
  });

  test('returns null for failed identity requests', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect(await resolveHandleToDid('@missing.test')).toBeNull();
  });
});

test('returns null for a missing list without caching the missing result', async () => {
  getList.mockRejectedValueOnce(Object.assign(new Error('List not found'), {
    status: 400, error: 'InvalidRequest',
  }));
  expect(await fetchListDetails('did:plc:missing', 'list')).toBeNull();
  getList.mockResolvedValueOnce({ data: { list: { name: 'Now indexed' } } });
  expect(await fetchListDetails('did:plc:missing', 'list')).toEqual({ name: 'Now indexed' });
});

test.each([
  new Error('List not found'),
  Object.assign(new Error('List not found'), { status: 503, error: 'InternalServerError' }),
  Object.assign(new Error('Invalid list URI'), { status: 400, error: 'InvalidRequest' }),
  Object.assign(new Error('Rate limit exceeded'), { status: 429, error: 'RateLimitExceeded' }),
])('propagates other list lookup failures: %s', async (error) => {
  getList.mockRejectedValueOnce(error);
  await expect(fetchListDetails('did:plc:failed', 'list')).rejects.toMatchObject({
    operation: 'app.bsky.graph.getList', service: 'https://public.api.bsky.app', cause: error,
  });
});

test('preserves the structured suspension response from a profile lookup', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    error: 'AccountTakedown', message: 'Account has been suspended',
  }), { status: 400 })));
  await expect(resolveDidToHandle('did:plc:suspended')).rejects.toMatchObject({
    status: 400, error: 'AccountTakedown',
    message: 'Request failed with status 400 (AccountTakedown): Account has been suspended',
  });
});

test('retains status and retry headers when a lookup is rate limited', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('not JSON', {
    status: 429, headers: { 'retry-after': '120' },
    operation: 'app.bsky.actor.getProfile', service: 'https://public.api.bsky.app',
  })));
  await expect(resolveDidToHandle('did:plc:limited')).rejects.toMatchObject({
    status: 429, headers: { 'retry-after': '120' },
  });
});

test.each([
  { error: 'AccountDeactivated', message: 'Account is deactivated' },
  { error: 'InvalidRequest', message: 'Profile not found' },
])('preserves the exact API description for unavailable accounts: %j', async (body) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 400 })));
  await expect(resolveDidToHandle('did:plc:unavailable')).rejects.toMatchObject({
    status: 400, error: body.error, description: body.message,
  });
});

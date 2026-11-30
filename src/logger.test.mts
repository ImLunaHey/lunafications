import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('serializes nested bigint values in production logs without throwing', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const { logger } = await import('./logger.mts');

  expect(() => logger.info('Updated settings', {
    result: { numInsertedOrUpdatedRows: 1n, nested: { count: 2n } },
  })).not.toThrow();
  expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toEqual({
    level: 'info',
    message: 'Updated settings',
    result: { numInsertedOrUpdatedRows: '1', nested: { count: '2' } },
  });
});

test('preserves structured errors whose causes contain bigint values', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { logger } = await import('./logger.mts');
  const error = new Error('outer', { cause: { affectedRows: 3n } });

  expect(() => logger.error('Database failed', error)).not.toThrow();
  expect(JSON.parse(String(errorLog.mock.calls[0]?.[0])).error.cause).toEqual({ affectedRows: '3' });
});

test.each([
  [{ 'ratelimit-reset': '1800000120' }, '2027-01-15T08:02:00.000Z'],
  [{ 'rate-limit-reset': '1800000120' }, '2027-01-15T08:02:00.000Z'],
  [{ 'Retry-After': '120' }, '2027-01-15T08:02:00.000Z'],
  [new Headers({ 'retry-after': 'Fri, 15 Jan 2027 08:02:00 GMT' }), '2027-01-15T08:02:00.000Z'],
  [{}, null],
  [{ 'retry-after': 'garbage' }, null],
])('logs header-derived retry timing from wrapped chat errors: %j', async (headers, retryAt) => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { logger } = await import('./logger.mts');
  const cause = Object.assign(new Error('RateLimitExceeded > Rate Limit Exceeded'), {
    name: 'XRPCError', kind: 'RateLimitExceeded', status: 429, headers,
  });
  logger.error(new Error('Failed to send message.', { cause }));
  const entry = JSON.parse(String(errorLog.mock.calls[0]?.[0]));
  expect(entry.error.rateLimit.retryAt).toBe(retryAt);
  expect(entry.error.cause.rateLimit.retryAt).toBe(retryAt);
  expect(entry.error.cause.message).toBe(cause.message);
});

test.each(['record', 'Headers'])('includes rate-limit budgets and policy from %s without other headers', async (format) => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { logger } = await import('./logger.mts');
  const headers = {
    'Retry-After': '120', 'RateLimit-Limit': '3000', 'RateLimit-Remaining': '0',
    'RateLimit-Policy': '3000;w=300', 'rate-limit-limit': '100', 'rate-limit-remaining': '0',
    'rate-limit-policy': '100;w=60', 'set-cookie': 'private', authorization: 'private',
  };
  logger.error(new Error('Failed to send message.', { cause: Object.assign(new Error('limited'), {
    status: 429,
    headers: format === 'Headers' ? new Headers(headers) : headers,
  }) }));
  const entry = JSON.parse(String(errorLog.mock.calls[0]?.[0]));
  expect(entry.error.rateLimit.headers).toEqual({
    'retry-after': '120', 'ratelimit-limit': '3000', 'ratelimit-remaining': '0',
    'ratelimit-policy': '3000;w=300', 'rate-limit-limit': '100', 'rate-limit-remaining': '0',
    'rate-limit-policy': '100;w=60',
  });
  expect(String(errorLog.mock.calls[0]?.[0])).not.toContain('private');
});

test('logs the API operation and structured codes throughout a wrapped failure', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.resetModules();
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { logger } = await import('./logger.mts');
  const { ApiOperationError } = await import('./common/api-operation.mts');
  const cause = Object.assign(new Error('RateLimitExceeded'), { status: 429, kind: 'RateLimitExceeded' });
  logger.warn('Paused', new ApiOperationError('chat.bsky.convo.sendMessage', 'chat', cause));
  const entry = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(entry.error).toMatchObject({
    operation: 'chat.bsky.convo.sendMessage', service: 'chat',
    cause: { status: 429, kind: 'RateLimitExceeded' },
  });
});

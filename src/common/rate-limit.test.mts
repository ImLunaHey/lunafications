import { expect, test } from 'vitest';
import { getRateLimitRetryAt } from './rate-limit.mts';

const now = 1_800_000_000_000;

test('recognizes wrapped SDK errors and uses the latest server deadline', () => {
  const error = new Error('Failed to send message.', {
    cause: Object.assign(new Error('RateLimitExceeded > Rate Limit Exceeded'), {
      kind: 'RateLimitExceeded', status: 429,
      headers: { 'ratelimit-reset': String(now / 1000 + 120), 'retry-after': '60' },
    }),
  });
  expect(getRateLimitRetryAt(error, now, 0)).toBe(now + 121_000);
});

test.each([
  [{ 'Retry-After': '90' }, now + 91_000],
  [{ 'retry-after': new Date(now + 90_000).toUTCString() }, now + 91_000],
  [{ 'rate-limit-reset': String(now / 1000 + 90) }, now + 91_000],
  [new Headers({ 'ratelimit-reset': String(now / 1000 + 90) }), now + 91_000],
  [{ 'retry-after': 'invalid', 'ratelimit-reset': 'Infinity' }, now + 60_000],
  [{ 'retry-after': '-1', 'ratelimit-reset': '1' }, now + 60_000],
  [{ 'retry-after': '', 'ratelimit-reset': '' }, now + 60_000],
])('handles retry headers %j', (headers, expected) => {
  expect(getRateLimitRetryAt({ status: 429, headers }, now, 0)).toBe(expected);
});

test('backs off repeated rate limits without headers and caps the fallback at one hour', () => {
  expect(getRateLimitRetryAt({ kind: 'RateLimitExceeded' }, now, 1)).toBe(now + 120_000);
  expect(getRateLimitRetryAt({ error: 'RateLimitExceeded' }, now, 100)).toBe(now + 3_600_000);
});

test('does not classify unrelated errors or loop over cyclic causes', () => {
  expect(getRateLimitRetryAt(new Error('RateLimitExceeded'), now, 0)).toBeNull();
  expect(getRateLimitRetryAt({ status: 503 }, now, 0)).toBeNull();
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  expect(getRateLimitRetryAt(cycle, now, 0)).toBeNull();
});

/** Extract rate-limit metadata without inventing a deadline when headers are unavailable. */
export const getRateLimitDetails = (error: unknown, now: number): {
  retryAt: number | null;
  headers: Record<string, string>;
} | null => {
  let current = error;
  for (let depth = 0; depth < 10 && current && typeof current === 'object'; depth++) {
    const candidate = current as { status?: unknown; kind?: unknown; error?: unknown; headers?: unknown; cause?: unknown };
    if (candidate.status === 429 || candidate.kind === 'RateLimitExceeded' || candidate.error === 'RateLimitExceeded') {
      const headers = candidate.headers;
      const header = (name: string): string | undefined => {
        if (headers instanceof Headers) return headers.get(name) ?? undefined;
        if (!headers || typeof headers !== 'object') return undefined;
        const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
        return typeof value === 'string' ? value : undefined;
      };
      const deadlines: number[] = [];
      const rateLimitHeaders: Record<string, string> = {};
      for (const prefix of ['ratelimit', 'rate-limit']) {
        for (const field of ['limit', 'remaining', 'policy']) {
          const name = `${prefix}-${field}`;
          const value = header(name);
          if (value !== undefined) rateLimitHeaders[name] = value;
        }
      }
      for (const name of ['ratelimit-reset', 'rate-limit-reset']) {
        const value = header(name);
        if (value !== undefined) rateLimitHeaders[name] = value;
        if (value?.trim()) deadlines.push(Number(value) * 1000);
      }
      const retryAfter = header('retry-after');
      if (retryAfter !== undefined) rateLimitHeaders['retry-after'] = retryAfter;
      if (retryAfter?.trim()) {
        const seconds = Number(retryAfter);
        deadlines.push(Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter));
      }
      const future = deadlines.filter((value) => Number.isSafeInteger(value) && value > now && value < 8.64e15 - 1000);
      return { retryAt: future.length ? Math.max(...future) : null, headers: rateLimitHeaders };
    }
    current = candidate.cause;
  }
  return null;
};

/** Queue policy: add a one-second margin or fall back to bounded exponential backoff. */
export const getRateLimitRetryAt = (error: unknown, now: number, attempts: number): number | null => {
  const details = getRateLimitDetails(error, now);
  if (!details) return null;
  return details.retryAt !== null
    ? details.retryAt + 1000
    : now + Math.min(60_000 * 2 ** Math.min(attempts, 6), 3_600_000);
};

/** Returns a retry timestamp only for structured rate-limit errors, including SDK wrappers. */
export const getRateLimitRetryAt = (error: unknown, now: number, attempts: number): number | null => {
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
      for (const name of ['ratelimit-reset', 'rate-limit-reset']) {
        const value = header(name);
        if (value?.trim()) deadlines.push(Number(value) * 1000);
      }
      const retryAfter = header('retry-after');
      if (retryAfter?.trim()) {
        const seconds = Number(retryAfter);
        deadlines.push(Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter));
      }
      const future = deadlines.filter((value) => Number.isSafeInteger(value) && value > now && value < 8.64e15 - 1000);
      // Keep a small margin after the server's reset time. Without usable headers,
      // back off exponentially from one minute to one hour.
      return future.length
        ? Math.max(...future) + 1000
        : now + Math.min(60_000 * 2 ** Math.min(attempts, 6), 3_600_000);
    }
    current = candidate.cause;
  }
  return null;
};

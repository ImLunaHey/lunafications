export class ApiOperationError extends Error {
  constructor(readonly operation: string, readonly service: string, readonly cause: unknown) {
    super(`API operation failed: ${operation}`);
    this.name = 'ApiOperationError';
  }
}

export const runApiOperation = async <T,>(operation: string, service: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw new ApiOperationError(operation, service, error);
  }
};

/** Find the most specific operation while preserving the original error chain. */
export const getApiOperation = (error: unknown): { operation?: string; service?: string } => {
  let current = error;
  let context: { operation?: string; service?: string } = {};
  for (let depth = 0; depth < 10 && current && typeof current === 'object'; depth++) {
    const candidate = current as { operation?: unknown; service?: unknown; cause?: unknown };
    if (typeof candidate.operation === 'string' && typeof candidate.service === 'string') {
      context = { operation: candidate.operation, service: candidate.service };
    }
    current = candidate.cause;
  }
  return context;
};

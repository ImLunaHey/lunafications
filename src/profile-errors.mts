/** Only an explicit suspension response authorizes removing an account's stored data. */
export const isSuspendedAccountError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const response = error as { status?: unknown; error?: unknown };
  return response.status === 400 && response.error === 'AccountTakedown';
};

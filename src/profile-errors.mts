/** Match explicit unavailable-account responses, never generic lookup failures. */
export const isUnavailableAccountError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const response = error as { status?: unknown; error?: unknown; description?: unknown };
  if (response.status !== 400) return false;
  return response.error === 'AccountTakedown' ||
    response.error === 'AccountDeactivated' ||
    (response.error === 'InvalidRequest' && response.description === 'Profile not found');
};

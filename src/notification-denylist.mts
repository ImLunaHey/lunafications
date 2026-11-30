/** Add exact handles, *.domain patterns, or immutable DIDs here. Applies to both parties. */
export const notificationDenylist: readonly string[] = [
  '*.funlist.space',
  // 'spammer.example.com',
  // 'did:plc:example',
];

export const isDeniedAccount = (did: string, handle?: string, rules = notificationDenylist): boolean => {
  const normalized = handle?.trim().replace(/^@/, '').toLowerCase();
  return rules.some((rule) => {
    if (rule.startsWith('did:')) return rule === did;
    const pattern = rule.trim().replace(/^@/, '').toLowerCase();
    if (!normalized) return false;
    return pattern.startsWith('*.')
      ? normalized.endsWith(pattern.slice(1)) && normalized.length > pattern.length - 1
      : normalized === pattern;
  });
};

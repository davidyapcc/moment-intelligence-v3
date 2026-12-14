/** How far the buyer got with an eSIM, read from the provider's mirrored statuses (ADR 0015). */
export type EsimUsage = 'NOT_INSTALLED' | 'IN_USE' | 'UNKNOWN';

interface ProviderStatuses {
  providerOrderStatus: string | null;
  profileStatus: string | null;
}

const USED_ORDER_STATUSES = new Set(['ACTIVATED', 'INUSE', 'USED', 'TERMINATION']);
// Webhooks report SM-DP+ states (§5.5), order details another vocabulary (§5.2), so both are read.
const INSTALLED_PROFILES = new Set(['downloaded', 'installed', 'enabled', 'disabled', 'deleted', 'activated']);
const EMPTY_PROFILES = new Set(['released', 'ungenerated', 'nodownload', 'downloadfail', 'failed']);

export function esimUsage({ providerOrderStatus, profileStatus }: ProviderStatuses): EsimUsage {
  const profile = profileStatus?.toLowerCase() ?? '';
  if (USED_ORDER_STATUSES.has(providerOrderStatus ?? '') || INSTALLED_PROFILES.has(profile)) return 'IN_USE';
  if (providerOrderStatus === 'NOTACTIVE' || EMPTY_PROFILES.has(profile)) return 'NOT_INSTALLED';
  return 'UNKNOWN';
}

/** Groups the admin audit actions into a few kinds that people recognise. The order is the order on screen. */
export const ADMIN_CHANGE_KINDS = ['budgets', 'people', 'access', 'models', 'other'] as const;
export type AdminChangeKind = (typeof ADMIN_CHANGE_KINDS)[number];

/** The part of an action before the first dot. Everything that is not listed is `other`. */
const PREFIXES: Record<Exclude<AdminChangeKind, 'other'>, readonly string[]> = {
  budgets: ['budget', 'topup', 'finops', 'finops_anomaly', 'alerts'],
  people: ['user', 'users', 'team', 'bu', 'org', 'onboarding'],
  access: ['idp', 'auth', 'device', 'key', 'service_account', 'partner', 'access_review'],
  models: ['model', 'model_credential', 'gateway'],
};

export function adminChangeKindOf(action: string): AdminChangeKind {
  const prefix = action.split('.')[0];
  for (const kind of ADMIN_CHANGE_KINDS) {
    if (kind !== 'other' && PREFIXES[kind].includes(prefix)) return kind;
  }
  return 'other';
}

/**
 * The same rule for a database: which beginnings of `action` belong to the kind. For `other` it is the
 * beginnings that do not.
 */
export function adminChangeKindPrefixes(kind: AdminChangeKind): { exclude: boolean; prefixes: string[] } {
  const listed = kind === 'other' ? Object.values(PREFIXES).flat() : [...PREFIXES[kind]];
  return { exclude: kind === 'other', prefixes: listed.map((p) => `${p}.`) };
}

import type { IdpProvider, IdpSourceConfig, IdpSourceStatusItem, IdpSyncPlannedAction, IdpSyncPlannedActionType, IdpSyncResult } from '@agy/shared';
import { formatIdpProviderLabel } from '../../utils/format';
import type { Tone } from '../ui/tones';

export type DetailedIdpSyncResult = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

export interface TeamFlatOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount: number;
}

export interface BusinessUnitOption {
  buId: string;
  orgId: string;
  name: string;
  teams: Array<{ teamId: string; name: string; active: boolean; userCount?: number }>;
}

export function isLocalProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function sourceTypeLabel(provider: IdpProvider): string {
  return provider === 'saml_sso' ? 'SAML 2.0 sign-in' : formatIdpProviderLabel(provider);
}

/** Primary first, then by priority and name. */
export function sortSources(sources: readonly IdpSourceConfig[]): IdpSourceConfig[] {
  return [...sources].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.priority - b.priority || a.name.localeCompare(b.name),
  );
}

/** The tenant, domain or address a source talks to. */
export function sourceTarget(source: IdpSourceConfig, item: IdpSourceStatusItem | undefined): string {
  if (item?.tenantOrDomain) return item.tenantOrDomain;
  switch (source.provider) {
    case 'gcp_cloud_identity':
      return source.gcpDomain.trim() || source.gcpCustomerId.trim() || 'Google Workspace';
    case 'entra_id':
      return source.entraTenantId.trim() || source.entraIssuerUrl.trim() || 'Not set up yet';
    case 'generic_oidc':
      return source.oidcIssuerUrl.trim() || 'Not set up yet';
    case 'saml_sso':
      return source.samlEntityId?.trim() || source.samlSsoUrl?.trim() || 'Not set up yet';
    default:
      return 'Managed in this console';
  }
}

/** What a directory sync would do, or did, to one person. */
export const PLANNED_ACTIONS: Record<IdpSyncPlannedActionType, { label: string; tone: Tone }> = {
  create: { label: 'Add', tone: 'good' },
  reactivate: { label: 'Reactivate', tone: 'good' },
  update: { label: 'Update', tone: 'blue' },
  offboard: { label: 'Offboard', tone: 'bad' },
  skip_admin_suspended: { label: 'Stays suspended', tone: 'warn' },
  link_identity: { label: 'Link sign-in', tone: 'blue' },
  unlink_secondary_identity: { label: 'Unlink second source', tone: 'warn' },
  conflict_flagged: { label: 'Needs review', tone: 'warn' },
};

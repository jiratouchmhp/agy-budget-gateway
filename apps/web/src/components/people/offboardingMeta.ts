import type {
  UserStatus,
  UserStatusSource,
  UserTeamMembership,
  UserTeamMembershipSource,
} from '@agy/shared';
import { formatDateTime, formatRelativeTime } from '../../utils/format';
import type { Tone } from '../ui/tones';

export type OffboardingOrigin = 'manual' | 'scim' | 'idp';

export interface StatusSourceMeta {
  origin: OffboardingOrigin;
  label: 'Manual' | 'SCIM' | 'IdP sync';
  tone: Tone;
  title: string;
}

/** Determines whether a user's inactive state came from manual admin action, SCIM, or directory sync. */
export function resolveOffboardingOrigin(user: {
  statusSource?: UserStatusSource;
  offboardedReason?: string | null;
}): OffboardingOrigin {
  if (user.statusSource === 'admin') return 'manual';
  if (user.offboardedReason && /^scim/i.test(user.offboardedReason.trim())) return 'scim';
  return 'idp';
}

export function formatStatusSourceMeta(user: {
  statusSource?: UserStatusSource;
  offboardedReason?: string | null;
}): StatusSourceMeta {
  const origin = resolveOffboardingOrigin(user);
  switch (origin) {
    case 'manual':
      return {
        origin,
        label: 'Manual',
        tone: 'plain',
        title: 'Updated manually by an administrator',
      };
    case 'scim':
      return {
        origin,
        label: 'SCIM',
        tone: 'blue',
        title: 'Deprovisioned automatically via SCIM',
      };
    case 'idp':
      return {
        origin,
        label: 'IdP sync',
        tone: 'blue',
        title: 'Updated automatically by directory sync',
      };
  }
}

const KNOWN_REASON_LABELS: Readonly<Record<string, string>> = {
  scim_deleted: 'Removed via SCIM',
  scim_post_deactivated: 'Deactivated via SCIM',
  scim_put_deactivated: 'Deactivated via SCIM',
  scim_patch_deactivated: 'Deactivated via SCIM',
  user_bulk_offboarded: 'Bulk offboarded by administrator',
  user_bulk_suspended: 'Bulk suspended by administrator',
  user_offboarded: 'Offboarded by administrator',
  user_suspended: 'Suspended by administrator',
  admin_manual_revocation: 'Revoked manually by administrator',
};

/** Formats machine-stored offboarding/suspension reasons into clear human text. */
export function formatOffboardedReason(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const known = KNOWN_REASON_LABELS[trimmed.toLowerCase()];
  return known ?? trimmed;
}

/** Builds a rich hover tooltip combining source, relative/exact timestamp, and reason. */
export function buildOffboardedTooltip(user: {
  userStatus?: UserStatus;
  statusSource?: UserStatusSource;
  offboardedAt?: string | null;
  offboardedReason?: string | null;
}): string {
  const meta = formatStatusSourceMeta(user);
  const verb = user.userStatus === 'suspended' ? 'Suspended' : 'Offboarded';
  const parts: string[] = [`${verb} (${meta.label})`];
  if (user.offboardedAt) {
    parts.push(`${formatRelativeTime(user.offboardedAt)} (${formatDateTime(user.offboardedAt)})`);
  }
  const readableReason = formatOffboardedReason(user.offboardedReason);
  if (readableReason) {
    parts.push(`Reason: ${readableReason}`);
  }
  return parts.join(' · ');
}

export interface ResolvedSecondaryTeam {
  teamId: string;
  teamName: string;
  buName?: string;
  source?: UserTeamMembershipSource;
}

/** Resolves a person's secondary team memberships (excluding their primary home team). */
export function resolveSecondaryTeams(
  user: {
    teamId: string;
    secondaryTeamIds?: string[];
    memberships?: UserTeamMembership[];
  },
  teamNameById?: ReadonlyMap<string, string>,
): ResolvedSecondaryTeam[] {
  const byId = new Map<string, ResolvedSecondaryTeam>();

  for (const membership of user.memberships ?? []) {
    if (membership.membershipType !== 'secondary' || membership.teamId === user.teamId) continue;
    byId.set(membership.teamId, {
      teamId: membership.teamId,
      teamName: membership.teamName || teamNameById?.get(membership.teamId) || membership.teamId,
      buName: membership.buName,
      source: membership.source,
    });
  }

  for (const id of user.secondaryTeamIds ?? []) {
    if (!id || id === user.teamId || byId.has(id)) continue;
    byId.set(id, {
      teamId: id,
      teamName: teamNameById?.get(id) ?? id,
    });
  }

  return Array.from(byId.values());
}

/** True when a directory sync warning indicates a safety pause that an admin can explicitly override. */
export function isCircuitBreakerPausedWarning(rawWarning: string | null | undefined): boolean {
  if (!rawWarning) return false;
  return /circuit breaker|empty-directory|forceOffboard|>25%|100%/i.test(rawWarning);
}

/**
 * Strips raw developer query-parameter hints (`pass forceOffboard=true`) from safety pause warnings
 * so admins see actionable console guidance instead of internal API flags.
 */
export function sanitizeCircuitBreakerWarning(rawWarning: string): string {
  return rawWarning
    .replace(/\s*Inspect directory configuration or pass forceOffboard=true\.?/gi, '')
    .replace(/\s*Verify directory API permissions or pass forceOffboard=true\.?/gi, ' Verify directory API permissions, or review and confirm an override.')
    .replace(/\s*(?:or\s+)?pass\s+forceOffboard=true\.?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

import { getRoleCapabilities, type UserRole } from '@agy/shared';
import type { PortalCopy } from '../../i18n/portalCopy';
import type { TopUpDrawerTarget } from './types';

/** Why this person cannot give or ask for this extra budget, or null when they can. The server checks it again. */
export function whyNoTopUp(
  target: TopUpDrawerTarget | null,
  actor: { role: UserRole | null; userId: string | null; buId: string | null },
  t: PortalCopy['topUp'],
): string | null {
  if (!target) return null;
  if (actor.role === 'finops_viewer' || actor.role === 'security_auditor') return t.blockViewer;
  if (target.mode !== 'emergency' || !actor.role) return null;
  if (!getRoleCapabilities(actor.role).canIssueEmergencyTopUp) return t.blockRole;
  if (actor.role !== 'bu_admin') return null;
  if (target.scopeType === 'bu' && actor.buId && target.scopeId === actor.buId) return t.blockOwnUnit;
  if (target.scopeType === 'org' || target.scopeType === 'bu') return t.blockHigher;
  if (target.scopeType === 'user' && ((actor.userId && target.scopeId === actor.userId) || target.targetUserRole === 'org_admin')) return t.blockSelf;
  return null;
}

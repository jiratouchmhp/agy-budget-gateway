import {
  addDaysToDateKey,
  describeSecurityFinding,
  normalizeSecurityFindingCode,
  pickPrimarySecurityFindingCode,
  type InboxFact,
  type InboxItem,
  type InboxItemDetail,
  type InboxRecord,
  type InboxRoutine,
  type ModelArmorVerdict,
  type User,
} from '@agy/shared';
import type { SocFindingMetadataRow } from '../../db/repository.js';
import type { AppServices } from '../../routes/context.js';
import {
  canTriageSecurityFindings,
  DAY_MS,
  deriveNameFromEmail,
  formatDateKeyInTz,
  hydrateUsersIntoContext,
  MAX_DETAIL_RECORDS,
  resolveModelDisplayName,
  SECURITY_LOOKBACK_DAYS,
  type InboxSharedContext,
} from './context.js';

interface SecurityFindingRecordMeta {
  auditId: string;
  eventTs: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
  triageStatus: string | null;
}

export interface SecurityFindingGroup {
  id: string;
  userEmail: string;
  buId: string;
  teamId: string;
  findingCode: string;
  openRecords: SecurityFindingRecordMeta[];
  allAuditIds: string[];
  latestEventTs: string;
  hasBlocked: boolean;
  /** False when the source kept only the newest records, so they cannot be counted by day. */
  complete: boolean;
}

function isClosedTriageStatus(status: string | null | undefined): boolean {
  return status === 'resolved' || status === 'false_positive';
}

export async function loadSecurityFindingGroups(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
  options?: { userEmail?: string; findingCode?: string; includeClosed?: boolean },
): Promise<SecurityFindingGroup[]> {
  if (!canTriageSecurityFindings(authUser)) return [];
  const buId = authUser?.role === 'bu_admin' ? authUser.buId : undefined;
  const targetEmail = options?.userEmail?.trim().toLowerCase();
  const targetCode = options?.findingCode
    ? normalizeSecurityFindingCode(options.findingCode)
    : undefined;

  if (services.bqTelemetry.isSocEnabled) {
    const bqBuckets = await services.bqTelemetry.getGroupedSocFindingsLast7Days({
      buId,
      now: ctx.now,
    });
    const filteredBuckets = bqBuckets.filter((b) => {
      if (targetEmail && b.userEmail !== targetEmail) return false;
      if (targetCode && normalizeSecurityFindingCode(b.findingCode) !== targetCode) return false;
      return true;
    });
    const allAuditIds = Array.from(
      new Set(filteredBuckets.flatMap((b) => b.auditIds)),
    );
    const triageMap = await services.repo.getSocTriageMap(allAuditIds);

    const groups: SecurityFindingGroup[] = [];
    for (const b of filteredBuckets) {
      const code = normalizeSecurityFindingCode(b.findingCode);
      const recordsById = new Map(b.records.map((r) => [r.auditId, r]));
      const openRecords: SecurityFindingRecordMeta[] = [];
      for (const auditId of b.auditIds) {
        const triage = triageMap.get(auditId)?.triageStatus ?? null;
        if (isClosedTriageStatus(triage)) continue;
        const rec = recordsById.get(auditId);
        openRecords.push({
          auditId,
          eventTs: rec?.eventTs ?? b.latestEventTs,
          servedModel: rec?.servedModel ?? '',
          modelArmorVerdict: rec?.modelArmorVerdict ?? (b.hasBlocked ? 'BLOCKED' : 'MASKED'),
          triageStatus: triage,
        });
      }
      if (!options?.includeClosed && openRecords.length === 0) continue;
      openRecords.sort((a, c) => Date.parse(c.eventTs) - Date.parse(a.eventTs));
      groups.push({
        id: `security:${b.userEmail}:${code}`,
        userEmail: b.userEmail,
        buId: b.buId,
        teamId: b.teamId,
        findingCode: code,
        openRecords,
        allAuditIds: b.auditIds,
        latestEventTs: openRecords[0]?.eventTs ?? b.latestEventTs,
        hasBlocked: openRecords.some((r) => r.modelArmorVerdict === 'BLOCKED'),
        complete: openRecords.every((r) => recordsById.has(r.auditId)),
      });
    }
    return groups;
  }

  const sinceIso = new Date(ctx.now.getTime() - SECURITY_LOOKBACK_DAYS * DAY_MS).toISOString();
  const rows: SocFindingMetadataRow[] = await services.repo.listRecentSocFindingMetadata({
    sinceIso,
    buId,
    userEmail: targetEmail,
    includeClosed: options?.includeClosed ?? false,
    limit: 5_000,
  });

  const grouped = new Map<
    string,
    {
      userEmail: string;
      buId: string;
      teamId: string;
      findingCode: string;
      openRecords: SecurityFindingRecordMeta[];
      allAuditIds: string[];
    }
  >();

  for (const row of rows) {
    const email = row.userEmail.trim().toLowerCase();
    if (!email) continue;
    const code = pickPrimarySecurityFindingCode(row.detectedFindings, row.modelArmorVerdict);
    if (targetCode && code !== targetCode) continue;
    const key = `${email}:${code}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        userEmail: email,
        buId: row.buId,
        teamId: row.teamId,
        findingCode: code,
        openRecords: [],
        allAuditIds: [],
      };
      grouped.set(key, entry);
    }
    entry.allAuditIds.push(row.auditId);
    if (!isClosedTriageStatus(row.triageStatus)) {
      entry.openRecords.push({
        auditId: row.auditId,
        eventTs: row.eventTs,
        servedModel: row.servedModel,
        modelArmorVerdict: row.modelArmorVerdict,
        triageStatus: row.triageStatus,
      });
    }
  }

  const groups: SecurityFindingGroup[] = [];
  for (const entry of grouped.values()) {
    if (!options?.includeClosed && entry.openRecords.length === 0) continue;
    entry.openRecords.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
    groups.push({
      id: `security:${entry.userEmail}:${entry.findingCode}`,
      userEmail: entry.userEmail,
      buId: entry.buId,
      teamId: entry.teamId,
      findingCode: entry.findingCode,
      openRecords: entry.openRecords,
      allAuditIds: entry.allAuditIds,
      latestEventTs: entry.openRecords[0]?.eventTs ?? ctx.now.toISOString(),
      hasBlocked: entry.openRecords.some((r) => r.modelArmorVerdict === 'BLOCKED'),
      complete: true,
    });
  }
  return groups;
}

function buildSecurityItem(ctx: InboxSharedContext, group: SecurityFindingGroup): InboxItem {
  const desc = describeSecurityFinding(group.findingCode, group.hasBlocked ? 'BLOCKED' : 'MASKED');
  const user = ctx.userByEmail.get(group.userEmail);
  const personName = user?.displayName ?? deriveNameFromEmail(group.userEmail);
  const count = group.openRecords.length;

  const modelNames = Array.from(
    new Set(
      group.openRecords
        .map((r) => resolveModelDisplayName(r.servedModel, ctx.modelById))
        .filter((m) => m !== 'Model not recorded'),
    ),
  );
  const primaryModel = modelNames[0] ?? 'Model not recorded';

  // An attack names itself in the second line. A blocked secret needs its longer sentence.
  const isAttack = group.hasBlocked && !ROUTINE_CODES.has(group.findingCode);
  const title =
    count === 1
      ? group.hasBlocked
        ? (desc.blockedSingleTitle ?? desc.singleTitle)
        : desc.singleTitle
      : isAttack
        ? `${personName}: ${count} prompts blocked`
        : `${personName}: ${count} ${group.hasBlocked ? (desc.blockedPluralPhrase ?? desc.pluralPhrase) : desc.pluralPhrase}`;

  const detail =
    count === 1
      ? `${personName}, ${primaryModel}`
      : isAttack
        ? `${desc.shortLabel}, ${modelNames.length > 1 ? `${modelNames.length} models` : primaryModel}`
        : modelNames.length > 1
          ? `Latest on ${primaryModel} (${modelNames.length} models)`
          : `On ${primaryModel}`;

  return {
    id: group.id,
    kind: 'security',
    title,
    detail,
    urgent: group.hasBlocked && desc.urgentWhenBlocked,
    scopeType: user ? 'user' : null,
    scopeId: user?.userId ?? null,
    scopeName: personName,
    amountUsd: null,
    openedAt: group.latestEventTs,
    count,
    actions: ['resolve', 'open'],
    note: null,
    openPath: '/audit/security',
    openLabel: 'Open security findings',
  };
}

/** Open findings of one group for each of the last days, quiet days included. */
function countByDay(
  ctx: InboxSharedContext,
  group: SecurityFindingGroup,
): Array<{ date: string; masked: number; blocked: number }> {
  const days = Array.from({ length: SECURITY_LOOKBACK_DAYS + 1 }, (_, i) => ({
    date: addDaysToDateKey(ctx.todayKey, i - SECURITY_LOOKBACK_DAYS),
    masked: 0,
    blocked: 0,
  }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  for (const r of group.openRecords) {
    const day = byDate.get(formatDateKeyInTz(new Date(r.eventTs), ctx.timeZone));
    if (day) day[r.modelArmorVerdict === 'BLOCKED' ? 'blocked' : 'masked'] += 1;
  }
  // The window starts in the middle of its first day. Leave that day out when nothing happened on it.
  return days[0].masked + days[0].blocked === 0 ? days.slice(1) : days;
}

/** Items built from these are always about something that was already masked. */
const ROUTINE_CODES: ReadonlySet<string> = new Set([
  'API_KEY_SECRET',
  'PRIVATE_KEY_BLOCK',
  'CREDIT_CARD',
  'US_SSN',
  'EMAIL_ADDRESS',
  'PHONE_NUMBER',
  'MODEL_ARMOR_SDP',
]);

/**
 * A finding that needs no decision: the secret was masked before it left, nothing in the group was blocked, and
 * nobody has started to look into it.
 */
export function isRoutineGroup(group: SecurityFindingGroup): boolean {
  return (
    group.openRecords.length > 0 &&
    ROUTINE_CODES.has(group.findingCode) &&
    group.openRecords.every(
      (r) => r.modelArmorVerdict === 'MASKED' && r.triageStatus !== 'investigating',
    )
  );
}

function summarizeRoutine(groups: readonly SecurityFindingGroup[]): InboxRoutine | null {
  const routine = groups.filter(isRoutineGroup);
  if (routine.length === 0) return null;
  const types = new Map<string, { code: string; label: string; items: number }>();
  for (const g of routine) {
    const entry = types.get(g.findingCode) ?? {
      code: g.findingCode,
      label: describeSecurityFinding(g.findingCode).shortLabel,
      items: 0,
    };
    entry.items += 1;
    types.set(g.findingCode, entry);
  }
  return {
    items: routine.length,
    records: routine.reduce((n, g) => n + g.openRecords.length, 0),
    types: Array.from(types.values()).sort((a, b) => b.items - a.items),
  };
}

export async function markFindingsResolved(
  services: AppServices,
  auditIds: readonly string[],
  resolutionNote: string,
  updatedBy: string,
): Promise<void> {
  const BATCH_SIZE = 15;
  for (let i = 0; i < auditIds.length; i += BATCH_SIZE) {
    await Promise.all(
      auditIds
        .slice(i, i + BATCH_SIZE)
        .map((auditId) =>
          services.repo.upsertSocTriage(auditId, { triageStatus: 'resolved', resolutionNote, updatedBy }),
        ),
    );
  }
}

export async function listSecurityItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<{ items: InboxItem[]; routine: InboxRoutine | null }> {
  const groups = await loadSecurityFindingGroups(services, ctx, authUser);
  await hydrateUsersIntoContext(services, ctx, {
    emails: groups.map((g) => g.userEmail),
  });
  return { items: groups.map((g) => buildSecurityItem(ctx, g)), routine: summarizeRoutine(groups) };
}

export function parseSecurityItemSubId(subId: string): { userEmail: string; findingCode: string } | null {
  const lastColon = subId.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === subId.length - 1) return null;
  const userEmail = subId.slice(0, lastColon).trim().toLowerCase();
  const findingCode = normalizeSecurityFindingCode(subId.slice(lastColon + 1));
  if (!userEmail || !findingCode) return null;
  return { userEmail, findingCode };
}

export async function getSecurityItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (!canTriageSecurityFindings(authUser)) return null;
  const parsed = parseSecurityItemSubId(subId);
  if (!parsed) return null;

  const groups = await loadSecurityFindingGroups(services, ctx, authUser, {
    userEmail: parsed.userEmail,
    findingCode: parsed.findingCode,
    includeClosed: false,
  });
  const group = groups[0];
  if (!group || group.openRecords.length === 0) return null;
  await hydrateUsersIntoContext(services, ctx, { emails: [group.userEmail] });

  const item = buildSecurityItem(ctx, group);
  const desc = describeSecurityFinding(group.findingCode, group.hasBlocked ? 'BLOCKED' : 'MASKED');
  const user = ctx.userByEmail.get(group.userEmail);
  const personName = user?.displayName ?? deriveNameFromEmail(group.userEmail);

  const modelDisplayNames = Array.from(
    new Set(
      group.openRecords
        .map((r) => resolveModelDisplayName(r.servedModel, ctx.modelById))
        .filter((m) => m !== 'Model not recorded'),
    ),
  );

  const facts: InboxFact[] = [
    { label: 'Person', value: `${personName} (${group.userEmail})` },
    { label: 'Occurrences (last 7 days)', value: String(group.openRecords.length) },
    { label: 'Severity', value: group.hasBlocked ? 'High' : desc.severity },
    { label: 'Details', value: desc.explanation },
    {
      label: 'Models',
      value: modelDisplayNames.length > 0 ? modelDisplayNames.join(', ') : 'Model not recorded',
    },
  ];

  // Strictly metadata-only records: timestamp, person, finding label, model display name.
  // ZERO prompt or answer text.
  const records: InboxRecord[] = group.openRecords
    .slice(0, MAX_DETAIL_RECORDS)
    .map((r) => ({
      at: r.eventTs,
      who: personName,
      what: `${desc.shortLabel} (${r.modelArmorVerdict === 'BLOCKED' ? 'blocked' : 'masked'})`,
      where: resolveModelDisplayName(r.servedModel, ctx.modelById),
    }));

  return {
    item,
    headline: item.title,
    quote: null,
    facts,
    daily: [],
    dailyTitle: null,
    breakdown: [],
    breakdownTitle: null,
    effects: [],
    effectsTitle: null,
    records,
    maxApproveUsd: null,
    picture: group.complete ? { type: 'findings', days: countByDay(ctx, group) } : null,
  };
}

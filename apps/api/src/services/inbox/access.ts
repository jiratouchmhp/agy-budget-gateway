import type {
  AccessReviewCampaign,
  IdpSourceConfig,
  InboxFact,
  InboxItem,
  InboxItemDetail,
  InboxRecord,
  ProviderCredential,
  User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import {
  CREDENTIAL_EXPIRY_WINDOW_DAYS,
  DAY_MS,
  formatDateTimeShort,
  formatDayMonth,
  isEffectiveAdmin,
  MAX_DETAIL_RECORDS,
  MAX_INDIVIDUAL_IDENTITY_CONFLICTS,
  PROVIDER_DISPLAY_NAMES,
  resolveScopeDisplayName,
  ROLE_DISPLAY_NAMES,
  type InboxSharedContext,
} from './context.js';
import { newestTimestamp } from './budgets.js';

function hasActiveDirectoryReadFailure(source: IdpSourceConfig): boolean {
  if (!source.lastSyncFailedAt) return false;
  const failedMs = Date.parse(source.lastSyncFailedAt);
  if (!Number.isFinite(failedMs)) return false;
  if (!source.lastSyncAt) return true;
  const syncMs = Date.parse(source.lastSyncAt);
  if (!Number.isFinite(syncMs)) return true;
  return failedMs >= syncMs;
}

function isIdpSourceSyncFailed(source: IdpSourceConfig): boolean {
  if (!source.enabled) return false;
  if (hasActiveDirectoryReadFailure(source)) {
    return true;
  }
  if (source.lastOffboardSkippedReason && source.lastOffboardSkippedReason.trim().length > 0) {
    return true;
  }
  const syncMode = (source.lastSyncMode ?? '').toLowerCase();
  if (syncMode.includes('fail') || syncMode.includes('error')) {
    return true;
  }
  if (source.lastLiveTestStatus === 'failed') {
    const syncMs = source.lastSyncAt ? Date.parse(source.lastSyncAt) : NaN;
    const testMs = source.lastLiveTestAt ? Date.parse(source.lastLiveTestAt) : NaN;
    const recoveredByLaterLiveSync =
      source.lastSyncMode === 'directory_api_live' &&
      Number.isFinite(syncMs) &&
      Number.isFinite(testMs) &&
      syncMs > testMs;
    return !recoveredByLaterLiveSync;
  }
  return false;
}

function buildAccessReviewItem(
  ctx: InboxSharedContext,
  review: AccessReviewCampaign,
): InboxItem {
  const pending = Math.max(0, review.pendingItems ?? 0);
  const total = Math.max(pending, review.totalItems ?? pending);
  const decided = Math.max(0, total - pending);
  const leftText = `${pending} pending`;
  const dueText = review.dueDate ? `, due ${formatDayMonth(review.dueDate, ctx.timeZone)}` : '';
  const dueMs = review.dueDate ? Date.parse(review.dueDate) : NaN;
  const nowMs = ctx.now.getTime();
  const overdue = Number.isFinite(dueMs) && dueMs < nowMs;
  const urgent = Number.isFinite(dueMs) && dueMs - nowMs <= 2 * DAY_MS;

  return {
    id: `access:review:${review.reviewId}`,
    kind: 'access',
    title: `${review.name}: ${leftText}${dueText}`,
    detail: `${decided} of ${total} reviewed${overdue ? ' · Overdue' : ''}`,
    urgent,
    scopeType: review.scopeType,
    scopeId: review.scopeId,
    scopeName: resolveScopeDisplayName(ctx, review.scopeType, review.scopeId, review.name),
    amountUsd: null,
    openedAt: review.updatedAt || review.createdAt,
    count: pending,
    actions: ['open'],
    note: null,
    openPath: '/access/reviews',
    openLabel: 'Open access review',
  };
}

function buildSingleIdentityConflictItem(user: User): InboxItem {
  return {
    id: `access:conflict:${user.userId}`,
    kind: 'access',
    title: `${user.displayName} has a sign-in conflict`,
    detail:
      user.identityConflictDetail?.trim() ||
      'Two sign-in sources disagree about this person’s access.',
    urgent: false,
    scopeType: 'user',
    scopeId: user.userId,
    scopeName: user.displayName,
    amountUsd: null,
    openedAt: user.updatedAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildGroupedIdentityConflictsItem(users: readonly User[]): InboxItem {
  return {
    id: 'access:conflicts',
    kind: 'access',
    title: `${users.length} people have sign-in conflicts`,
    detail: 'Two sign-in sources disagree about their team or role.',
    urgent: false,
    scopeType: null,
    scopeId: null,
    scopeName: null,
    amountUsd: null,
    openedAt: newestTimestamp(users.map((u) => u.updatedAt)),
    count: users.length,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildFailedIdpSourceItem(
  ctx: InboxSharedContext,
  source: IdpSourceConfig,
): InboxItem {
  const readFailed = hasActiveDirectoryReadFailure(source);
  const skipReason = source.lastOffboardSkippedReason?.trim() || '';
  const isMissingGroup = /HTTP 404|not found or deleted|missing.*group/i.test(skipReason);
  const isSafetyStop =
    /safety cap|circuit breaker|>25%|100%|suddenly returned 0 members|empty-directory guard/i.test(
      skipReason,
    );
  const isLiveTestHardFail =
    source.lastLiveTestStatus === 'failed' || /fail|error/i.test(source.lastSyncMode ?? '');

  let title: string;
  let detail: string;
  let urgent: boolean;
  let openedAt: string;

  if (readFailed) {
    const since = formatDateTimeShort(source.lastSyncFailedAt!, ctx.timeZone);
    title = `${source.name}: Directory could not be read since ${since}`;
    detail =
      source.lastSyncError?.trim() ||
      'Check your directory credentials and permissions so departing users are removed on time.';
    urgent = true;
    openedAt = source.lastSyncFailedAt!;
  } else if (isMissingGroup) {
    title = `${source.name}: Mapped group could not be found`;
    detail = skipReason;
    urgent = true;
    openedAt = source.lastSyncAt || source.updatedAt || source.createdAt;
  } else if (isSafetyStop) {
    title = `${source.name}: Automatic offboarding paused by safety limit`;
    detail = skipReason;
    urgent = true;
    openedAt = source.lastSyncAt || source.updatedAt || source.createdAt;
  } else if (skipReason && !isLiveTestHardFail) {
    title = `${source.name} sync needs attention`;
    detail = skipReason;
    urgent = false;
    openedAt = source.lastSyncAt || source.updatedAt || source.createdAt;
  } else {
    title = isLiveTestHardFail
      ? `${source.name} directory sync failed`
      : `${source.name} sync needs attention`;
    detail =
      (source.lastLiveTestStatus === 'failed' ? source.lastLiveTestSummary?.trim() : null) ||
      skipReason ||
      'The last directory check did not complete.';
    urgent = isLiveTestHardFail;
    openedAt =
      source.lastLiveTestAt || source.lastSyncAt || source.updatedAt || source.createdAt;
  }

  return {
    id: `access:idp:${source.sourceId}`,
    kind: 'access',
    title,
    detail,
    urgent,
    scopeType: null,
    scopeId: null,
    scopeName: source.name,
    amountUsd: null,
    openedAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildExpiringCredentialItem(
  ctx: InboxSharedContext,
  cred: ProviderCredential,
): InboxItem {
  const expMs = Date.parse(cred.expiresAt!);
  const diffMs = expMs - ctx.now.getTime();
  const expired = diffMs <= 0;
  const daysLeft = expired ? 0 : Math.max(1, Math.ceil(diffMs / DAY_MS));
  const dueStr = formatDayMonth(cred.expiresAt!, ctx.timeZone);

  const title = expired
    ? `${cred.name} key has expired`
    : daysLeft === 1
      ? `${cred.name} key expires tomorrow`
      : `${cred.name} key expires in ${daysLeft} days`;
  const detail = expired
    ? `Expired on ${dueStr}. Rotate this key to keep models working.`
    : `Expires on ${dueStr}. Rotate before expiry.`;

  return {
    id: `access:credential:${cred.credentialId}`,
    kind: 'access',
    title,
    detail,
    urgent: expired || daysLeft <= 3,
    scopeType: null,
    scopeId: null,
    scopeName: cred.name,
    amountUsd: null,
    openedAt: cred.updatedAt || cred.createdAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/models/credentials',
    openLabel: 'Open provider keys',
  };
}

function filterExpiringCredentials(
  credentials: readonly ProviderCredential[],
  nowMs: number,
): ProviderCredential[] {
  const windowMs = CREDENTIAL_EXPIRY_WINDOW_DAYS * DAY_MS;
  return credentials.filter((c) => {
    if (c.status === 'disabled' || !c.expiresAt) return false;
    const expMs = Date.parse(c.expiresAt);
    return Number.isFinite(expMs) && expMs - nowMs <= windowMs;
  });
}

export async function listAccessItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const canActOnReviews =
    !authUser || authUser.role === 'org_admin' || authUser.role === 'bu_admin';
  const canActOnOrgAccess = isEffectiveAdmin(authUser);

  if (!canActOnReviews && !canActOnOrgAccess) return [];

  const items: InboxItem[] = [];

  const [reviews, conflictUsers, idpSources, credentials] = await Promise.all([
    canActOnReviews
      ? services.repo.listOpenAccessReviewsForInbox(
          authUser?.role === 'bu_admin' ? authUser.buId : undefined,
        )
      : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listIdentityConflictUsers() : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listIdpSources() : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listProviderCredentials() : Promise.resolve([]),
  ]);

  for (const review of reviews) {
    items.push(buildAccessReviewItem(ctx, review));
  }

  if (canActOnOrgAccess) {
    if (conflictUsers.length > MAX_INDIVIDUAL_IDENTITY_CONFLICTS) {
      items.push(buildGroupedIdentityConflictsItem(conflictUsers));
    } else {
      for (const user of conflictUsers) {
        items.push(buildSingleIdentityConflictItem(user));
      }
    }

    for (const source of idpSources) {
      if (isIdpSourceSyncFailed(source)) {
        items.push(buildFailedIdpSourceItem(ctx, source));
      }
    }

    const rawExpiringCreds = filterExpiringCredentials(credentials, ctx.now.getTime());
    let expiringCreds = rawExpiringCreds;
    if (services.config.modelGardenMaasOnly && rawExpiringCreds.length > 0) {
      const models = await services.repo.listModels();
      const activeBoundCredIds = new Set(
        models
          .filter((m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft' && m.credentialId)
          .map((m) => m.credentialId!),
      );
      expiringCreds = rawExpiringCreds.filter((c) => activeBoundCredIds.has(c.credentialId));
    }
    for (const cred of expiringCreds) {
      items.push(buildExpiringCredentialItem(ctx, cred));
    }
  }

  return items;
}

export async function getAccessItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (subId.startsWith('review:')) {
    const canActOnReviews =
      !authUser || authUser.role === 'org_admin' || authUser.role === 'bu_admin';
    if (!canActOnReviews) return null;
    const reviewId = subId.slice('review:'.length);
    const reviews = await services.repo.listOpenAccessReviewsForInbox(
      authUser?.role === 'bu_admin' ? authUser.buId : undefined,
    );
    const summary = reviews.find((r) => r.reviewId === reviewId);
    if (!summary) return null;

    const item = buildAccessReviewItem(ctx, summary);
    const full = await services.repo.getAccessReviewWithItems(reviewId);
    const pendingItems = (full?.items ?? [])
      .filter((i) => i.decision === 'pending')
      .filter((i) => authUser?.role !== 'bu_admin' || i.buId === authUser.buId);

    const total = summary.totalItems ?? pendingItems.length;
    const pending = summary.pendingItems ?? pendingItems.length;
    const decided = Math.max(0, total - pending);

    const facts: InboxFact[] = [
      { label: 'Review', value: summary.name },
      { label: 'Period', value: summary.quarterLabel },
      {
        label: 'Due date',
        value: summary.dueDate ? formatDayMonth(summary.dueDate, ctx.timeZone) : 'No due date set',
      },
      { label: 'Progress', value: `${decided} of ${total} reviewed` },
      { label: 'Remaining', value: `${pending} pending` },
    ];

    const records: InboxRecord[] = pendingItems.slice(0, MAX_DETAIL_RECORDS).map((i) => ({
      at: i.createdAt,
      who: i.displayName,
      what: ROLE_DISPLAY_NAMES[i.currentRole] ?? i.currentRole,
      where: i.userEmail,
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
      picture: total > 0 ? { type: 'progress', done: decided, total } : null,
    };
  }

  if (!isEffectiveAdmin(authUser)) return null;

  if (subId === 'conflicts') {
    const conflicts = await services.repo.listIdentityConflictUsers();
    if (conflicts.length === 0) return null;
    const item = buildGroupedIdentityConflictsItem(conflicts);
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Users affected', value: String(conflicts.length) },
        {
          label: 'Recommended action',
          value: 'Open sign-in settings to select the authoritative directory source for each user.',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: conflicts.slice(0, MAX_DETAIL_RECORDS).map((u) => ({
        at: u.updatedAt,
        who: u.displayName,
        what: u.identityConflictDetail?.trim() || 'Sign-in conflict',
        where: u.email,
      })),
      maxApproveUsd: null,
      picture: null,
    };
  }

  if (subId.startsWith('conflict:')) {
    const userId = subId.slice('conflict:'.length);
    const user = await services.repo.getUser(userId);
    if (!user || !user.identityConflict) return null;
    const item = buildSingleIdentityConflictItem(user);
    const teamName = ctx.teamById.get(user.teamId)?.name ?? 'No team assigned';
    const buName = ctx.buById.get(user.buId)?.name ?? 'No business unit assigned';
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Person', value: `${user.displayName} (${user.email})` },
        { label: 'Current placement', value: `${teamName} · ${buName}` },
        {
          label: 'Conflict detail',
          value:
            user.identityConflictDetail?.trim() ||
            'Two sign-in sources disagree about this person’s team or role.',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
      picture: null,
    };
  }

  if (subId.startsWith('idp:')) {
    const sourceId = subId.slice('idp:'.length);
    const source = await services.repo.getIdpSource(sourceId);
    if (!source || !isIdpSourceSyncFailed(source)) return null;
    const item = buildFailedIdpSourceItem(ctx, source);
    const readFailed = hasActiveDirectoryReadFailure(source);
    const facts: InboxFact[] = [{ label: 'Sign-in source', value: source.name }];
    if (readFailed) {
      facts.push(
        {
          label: 'Failing since',
          value: formatDateTimeShort(source.lastSyncFailedAt!, ctx.timeZone),
        },
        {
          label: 'Last successful sync',
          value: source.lastSyncAt
            ? formatDateTimeShort(source.lastSyncAt, ctx.timeZone)
            : 'Never',
        },
        {
          label: 'Reason',
          value: source.lastSyncError?.trim() || 'Directory could not be read.',
        },
      );
      if (source.lastOffboardSkippedReason?.trim()) {
        facts.push({
          label: 'Offboarding note',
          value: source.lastOffboardSkippedReason.trim(),
        });
      }
    } else {
      facts.push(
        {
          label: 'Last check',
          value: source.lastLiveTestAt
            ? formatDateTimeShort(source.lastLiveTestAt, ctx.timeZone)
            : source.lastSyncAt
              ? formatDateTimeShort(source.lastSyncAt, ctx.timeZone)
              : 'Not recorded',
        },
        { label: 'Details', value: item.detail },
      );
    }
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
      records: [],
      maxApproveUsd: null,
      picture: null,
    };
  }

  if (subId.startsWith('credential:')) {
    const credentialId = subId.slice('credential:'.length);
    const cred = await services.repo.getProviderCredential(credentialId);
    if (!cred || filterExpiringCredentials([cred], ctx.now.getTime()).length === 0) {
      return null;
    }
    const item = buildExpiringCredentialItem(ctx, cred);
    const boundModels = await services.repo.listModelsByCredential(cred.credentialId);
    if (
      services.config.modelGardenMaasOnly &&
      !boundModels.some((m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft')
    ) {
      return null;
    }
    const expMs = Date.parse(cred.expiresAt!);
    const expired = expMs <= ctx.now.getTime();
    const daysLeft = expired ? 0 : Math.max(1, Math.ceil((expMs - ctx.now.getTime()) / DAY_MS));
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Provider key', value: cred.name },
        { label: 'Provider', value: PROVIDER_DISPLAY_NAMES[cred.provider] ?? cred.provider },
        { label: 'Expires', value: formatDayMonth(cred.expiresAt!, ctx.timeZone) },
        {
          label: 'Status',
          value: expired
            ? 'Expired'
            : daysLeft === 1
              ? 'Expires tomorrow'
              : `Expires in ${daysLeft} days`,
        },
        {
          label: 'Models using this key',
          value:
            boundModels.length > 0
              ? boundModels.map((m) => m.displayName).join(', ')
              : 'None assigned yet',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
      picture: null,
    };
  }

  return null;
}

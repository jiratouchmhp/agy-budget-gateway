import { useCallback, useEffect, useMemo, useState } from 'react';
import { countOf, type IdpSourceConfig, type RolesMatrixResponse } from '@agy/shared';
import { Check, Eye, KeyRound, ShieldCheck, TriangleAlert, Users, UserMinus, UserCog, Settings2, Table2, type LucideIcon } from 'lucide-react';
import { getIdpSources, getRolesMatrix } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel, formatRoleLabel } from '../../utils/format';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid, InfoButton } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { FaceStack } from '../ui/Face';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { Notice, RefreshButton } from './controls';
import {
  AUTO_OFFBOARD_UNSUPPORTED_LABEL,
  AUTO_OFFBOARD_UNSUPPORTED_NOTE,
  resolveProviderAutoOffboarding,
} from './SyncRulesCard';
import {
  PERMISSIONS,
  ROLE_ORDER,
  ROLE_SCOPES,
  ROLE_SUMMARIES,
  SEPARATION_RULES,
  describeSignIn,
  isLocalProvider,
  plainText,
  type PermissionLevel,
} from './roleData';
import { useAccessSummary } from './useAccessSummary';

type RoleEntry = RolesMatrixResponse['roles'][number];
type RolesMatrixWithSupport = RolesMatrixResponse & { supportsAutoOffboarding?: boolean };

/** Computes the honest offboarding label and whether to show the unsupported-provider note. */
export function resolveRolesOffboarding(
  data: Pick<
    RolesMatrixWithSupport,
    'activeProvider' | 'autoOffboardEnabled' | 'syncIntervalMinutes' | 'supportsAutoOffboarding'
  >,
  sources?: readonly IdpSourceConfig[] | null,
): { label: string; showUnsupportedNote: boolean } {
  if (isLocalProvider(data.activeProvider)) {
    return { label: 'Manual', showUnsupportedNote: false };
  }
  const resolved = resolveProviderAutoOffboarding({
    provider: data.activeProvider,
    explicit: data.supportsAutoOffboarding,
    sources: sources ?? undefined,
  });
  if (resolved.local) {
    return { label: 'Manual', showUnsupportedNote: false };
  }
  if (!resolved.supported) {
    return { label: AUTO_OFFBOARD_UNSUPPORTED_LABEL, showUnsupportedNote: true };
  }
  if (resolved.mode === 'scim') {
    return { label: 'Via SCIM', showUnsupportedNote: false };
  }
  return {
    label: data.autoOffboardEnabled ? `Every ${data.syncIntervalMinutes} min` : 'Manual',
    showUnsupportedNote: false,
  };
}

const LEVELS: ReadonlyArray<{ id: PermissionLevel; label: string; color: string }> = [
  { id: 'full', label: 'All', color: 'var(--viz-1)' },
  { id: 'scoped', label: 'Scoped', color: 'var(--viz-2)' },
  { id: 'readonly', label: 'Read', color: 'var(--heat-2)' },
  { id: 'none', label: 'None', color: 'var(--line-strong)' },
];

function Permission({ level, label }: { level: PermissionLevel; label: string }) {
  if (level === 'none') {
    return (
      <span className="relative text-muted">
        <span aria-hidden="true">–</span>
        <span className="sr-only">None</span>
      </span>
    );
  }
  const Icon = level === 'readonly' ? Eye : Check;
  return (
    <span className="inline-flex items-center gap-1.5 text-small text-ink">
      <span
        aria-hidden="true"
        className={cn(
          'grid size-5 shrink-0 place-items-center rounded-full',
          level === 'full' && 'bg-plot-fill text-white',
          level === 'scoped' && 'bg-accent-subtle text-plot',
          level === 'readonly' && 'bg-well text-mid',
        )}
      >
        <Icon className="size-3" strokeWidth={level === 'readonly' ? 1.75 : 2.5} />
      </span>
      {label}
    </span>
  );
}

function Fact({
  icon,
  label,
  value,
  testId,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  testId?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <IconTile icon={icon} size="sm" />
      <div className="min-w-0">
        <dt className="truncate text-caption text-muted">{label}</dt>
        <dd data-testid={testId} title={value} className="truncate text-small font-semibold text-ink">
          {value}
        </dd>
      </div>
    </div>
  );
}

function RoleCard({
  entry,
  people,
  mine,
  showGroups,
  canOpenPeople,
}: {
  entry: RoleEntry;
  people: ReadonlyArray<{ name: string }>;
  mine: boolean;
  showGroups: boolean;
  canOpenPeople: boolean;
}) {
  const levels = PERMISSIONS.map((p) => p.resolve(entry).level);
  const count = countOf(entry.activeUserCount, 'user', 'users');
  return (
    <Card
      span={4}
      testId={`role-card-${entry.role}`}
      title={formatRoleLabel(entry.role)}
      finding={ROLE_SCOPES[entry.role] ?? plainText(entry.scope)}
      info={ROLE_SUMMARIES[entry.role] ?? plainText(entry.summary)}
      action={mine ? <Chip tone="blue">Your role</Chip> : undefined}
      className={cn(
        'sm:[&>div:first-child]:flex-nowrap sm:[&>div:first-child>div:first-child]:basis-0 sm:[&>div:first-child>div:last-child]:shrink-0',
        mine && 'border-plot/45',
      )}
    >
      <div className="flex min-h-[34px] items-center justify-between gap-3">
        <span data-testid={`role-count-${entry.role}`} className="font-mono-tabular text-lead font-semibold">
          {canOpenPeople ? (
            <Link
              to={{ page: 'people', params: { role: entry.role } }}
              data-testid={`btn-role-view-users-${entry.role}`}
              className={linkClass}
            >
              {count}
            </Link>
          ) : (
            <span className="text-ink">{count}</span>
          )}
        </span>
        {people.length > 0 ? <FaceStack people={people} total={entry.activeUserCount} max={4} size={30} /> : null}
      </div>
      <SplitBar
        className="mt-3.5"
        height={8}
        label={`Permissions granted to ${formatRoleLabel(entry.role)} across ${PERMISSIONS.length} areas`}
        parts={LEVELS.map((l) => {
          const n = levels.filter((x) => x === l.id).length;
          return { id: l.id, label: l.label, color: l.color, value: n, display: `${n} of ${levels.length}` };
        })}
      />
      <ul className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-caption text-mid">
        {LEVELS.filter((l) => l.id !== 'none' && levels.includes(l.id)).map((l) => (
          <li key={l.id} className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-[3px]" style={{ background: l.color }} />
            {l.label} {levels.filter((x) => x === l.id).length}
          </li>
        ))}
        {showGroups && entry.mappedGroupCount > 0 ? (
          <li className="ml-auto text-muted">{countOf(entry.mappedGroupCount, 'group', 'groups')}</li>
        ) : null}
      </ul>
    </Card>
  );
}

/** Top summary strip showing sign-in provider, role mode, offboarding cadence, and scope. */
export function RolesPostureStrip({
  data,
  sources,
  busy,
  canOpenPeople,
  canOpenSignIn,
  onRefresh,
}: {
  data: RolesMatrixWithSupport;
  sources?: readonly IdpSourceConfig[] | null;
  busy: boolean;
  canOpenPeople: boolean;
  canOpenSignIn: boolean;
  onRefresh: () => void;
}) {
  const managedHere = data.roleManagementMode === 'platform_managed';
  const offboarding = resolveRolesOffboarding(data, sources);
  return (
    <Card span={12} label="Role provisioning posture" testId="roles-posture-strip">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 lg:flex-nowrap">
        <dl className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-3 lg:flex-nowrap xl:gap-x-6">
          <Fact icon={KeyRound} label={describeSignIn(data.authPosture)} value={formatIdpProviderLabel(data.activeProvider)} />
          <Fact icon={UserCog} label="Roles" value={managedHere ? 'Managed in console' : 'Identity provider groups'} />
          <Fact
            icon={UserMinus}
            label="Offboarding"
            value={offboarding.label}
            testId="roles-offboarding-value"
          />
          <Fact icon={ShieldCheck} label="Scope" value={data.scopeLabel} />
        </dl>
        <div className="flex shrink-0 items-center gap-2">
          {canOpenPeople ? (
            <Link to={{ page: 'people' }} data-testid="btn-roles-open-people" className="ledger-btn-secondary">
              <Users className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
              People
            </Link>
          ) : null}
          {canOpenSignIn ? (
            <Link to={{ page: 'access' }} data-testid="btn-roles-configure-idp" className="ledger-btn-secondary">
              <Settings2 className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
              Sign-in
            </Link>
          ) : null}
          <RefreshButton
            testId="btn-roles-refresh"
            label="Refresh roles"
            busy={busy}
            onClick={onRefresh}
          />
        </div>
      </div>
      {offboarding.showUnsupportedNote ? (
        <div className="mt-3">
          <Notice tone="warn" icon={TriangleAlert} testId="roles-no-auto-offboard-note">
            {AUTO_OFFBOARD_UNSUPPORTED_NOTE}
          </Notice>
        </div>
      ) : null}
    </Card>
  );
}

export function AccessRolesView() {
  const { role: sessionRole, can } = useSession();
  const summary = useAccessSummary();
  const [data, setData] = useState<RolesMatrixWithSupport | null>(null);
  const [idpSources, setIdpSources] = useState<IdpSourceConfig[] | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canOpenSignIn = can.canManageIdentityAndSync || can.canViewIdentityReadOnly;

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const matrix = (await getRolesMatrix()) as RolesMatrixWithSupport;
      const isAlwaysSyncable =
        matrix.activeProvider === 'gcp_cloud_identity' || matrix.activeProvider === 'entra_id';
      const needsSources =
        typeof matrix.supportsAutoOffboarding !== 'boolean' &&
        !isLocalProvider(matrix.activeProvider) &&
        !(isAlwaysSyncable && matrix.autoOffboardEnabled) &&
        canOpenSignIn;
      const fetched = needsSources ? await getIdpSources().catch(() => null) : null;
      setIdpSources(fetched);
      setData(matrix);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load roles and permissions.');
    } finally {
      setBusy(false);
    }
  }, [canOpenSignIn]);

  useEffect(() => {
    void load();
  }, [load]);

  const roles = useMemo(() => {
    const byRole = new Map((data?.roles ?? []).map((r) => [r.role, r]));
    return ROLE_ORDER.map((id) => byRole.get(id)).filter((r): r is RoleEntry => Boolean(r));
  }, [data?.roles]);

  if (!data) {
    return error ? (
      <LoadError what="Roles and permissions" detail={error} onRetry={() => void load()} />
    ) : (
      <div className="space-y-[18px]" aria-busy="true">
        <Skeleton className="h-[74px] w-full rounded-2xl" />
        <Skeleton className="h-[324px] w-full rounded-2xl" />
        <Skeleton className="h-[640px] w-full rounded-2xl" />
      </div>
    );
  }

  const myRole = data.currentUserRole ?? sessionRole;
  const managedHere = data.roleManagementMode === 'platform_managed';
  const canOpenPeople = sessionRole !== 'security_auditor';
  const peopleIn = new Map((summary.data?.roles ?? []).map((r) => [r.role, r.people.map((p) => ({ name: p.displayName }))]));

  return (
    <div className="space-y-[18px]" data-testid="roles-permissions-page">
      <Grid>
        <RolesPostureStrip
          data={data}
          sources={idpSources}
          busy={busy}
          canOpenPeople={canOpenPeople}
          canOpenSignIn={can.canManageIdentityAndSync || can.canViewIdentityReadOnly}
          onRefresh={() => {
            void load();
            summary.reload();
          }}
        />
      </Grid>

      <div data-testid="roles-summary-table" role="group" aria-label="Roles">
        <Grid>
          {roles.map((entry) => (
            <RoleCard
              key={entry.role}
              entry={entry}
              people={peopleIn.get(entry.role) ?? []}
              mine={entry.role === myRole}
              showGroups={!managedHere}
              canOpenPeople={canOpenPeople}
            />
          ))}
        </Grid>
      </div>

      <Grid>
        <Card
          span={12}
          flush
          icon={Table2}
          title="Permissions"
          info="Permissions are enforced on every API request."
          testId="roles-permissions-matrix-card"
          action={<Legend className="hidden lg:flex" items={LEVELS} />}
        >
          <Table bare label="Role permissions matrix" minWidth={980} testId="roles-permissions-table">
            <thead>
              <tr>
                <Th className="w-[26%]">Area</Th>
                {roles.map((entry) => (
                  <Th key={entry.role} className={entry.role === myRole ? 'text-plot' : undefined}>
                    {formatRoleLabel(entry.role)}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PERMISSIONS.map((row) => (
                <tr key={row.id} data-testid={`matrix-row-${row.id}`}>
                  <th scope="row">
                    <span className="flex items-center justify-between gap-2 font-medium text-ink">
                      {row.label}
                      <InfoButton label={`About ${row.label}`} text={row.description} />
                    </span>
                  </th>
                  {roles.map((entry) => (
                    <td key={entry.role} className={cn('whitespace-nowrap', entry.role === myRole && 'bg-accent-subtle/40')}>
                      <Permission {...row.resolve(entry)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>

        <Card
          span={12}
          icon={ShieldCheck}
          tone="good"
          title="Built-in safeguards"
          info="Enforced automatically so no single account can bypass approvals or modify its own spending limits."
          testId="roles-sod-card"
        >
          <ul className="grid gap-x-8 gap-y-1 md:grid-cols-2">
            {data.segregationOfDuties.map((rule) => {
              const title = SEPARATION_RULES[rule.id]?.title ?? plainText(rule.title);
              return (
                <li key={rule.id} data-testid={`sod-rule-${rule.id}`} className="flex items-center gap-2.5 py-1.5">
                  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-good-soft text-good" aria-hidden="true">
                    <Check className="size-3" strokeWidth={2.5} />
                  </span>
                  <span className="text-body text-ink">{title}</span>
                  <InfoButton label={`About ${title}`} text={SEPARATION_RULES[rule.id]?.description ?? plainText(rule.description)} />
                </li>
              );
            })}
          </ul>
        </Card>
      </Grid>
    </div>
  );
}

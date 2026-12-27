import { useEffect, useState } from 'react';
import {
  describePeopleNeedingALook,
  resolvePersonBudgetStatus,
  type PaginatedUsersResponse,
  type ScopeType,
} from '@agy/shared';
import { Gauge, UserPlus } from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatCapMoney, personalCapPercent, type DirectoryPerson } from '../budgets/budgetsUtils';
import { capColor } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { DonutChart, formatMoney, formatPercentWhole } from '../viz';

const STATUS_WORDS = { healthy: 'On track', alert: 'Near limit', downgraded: 'Downgraded', blocked: 'Limit reached' } as const;

/** Loads one thing for a card, and lets the card show its own error. */
function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>, key: string) {
  const [state, setState] = useState<{ key: string; data: T | null; error: string | null }>({ key: '', data: null, error: null });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ key, data, error: null });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setState({ key, data: null, error: err instanceof Error ? err.message : 'Try again in a moment.' });
      });
    return () => controller.abort();
    // `key` stands for everything `load` depends on.
  }, [key, tries]);
  return { ...state, retry: () => setTries((n) => n + 1) };
}

export interface PeopleScope {
  scopeType?: ScopeType;
  scopeId?: string;
  buId?: string;
  teamId?: string;
}

function CapRing({ person, onSelect }: { person: DirectoryPerson; onSelect: (person: DirectoryPerson) => void }) {
  const status = resolvePersonBudgetStatus(person.effectiveStatus ?? person.status, person.status);
  const hasDailyCap = person.dailyLimitUsd !== null && person.dailyLimitUsd !== undefined;
  const pct = personalCapPercent(person);
  const effectivePct = pct ?? 0;
  const color = capColor(effectivePct, { warn: person.policy.alertPct1, cheaper: person.policy.downgradePct });
  return (
    <button
      type="button"
      data-testid={`people-ring-${person.userId}`}
      title={
        hasDailyCap
          ? `${person.email} · ${formatMoney(person.dailySpendUsd)} / ${formatCapMoney(person.dailyLimitUsd)} today`
          : person.email
      }
      onClick={() => onSelect(person)}
      className="group min-w-0 rounded-xl px-1 py-2 text-center transition-colors hover:bg-row-hover"
    >
      <span className="pointer-events-none mx-auto block w-[78px] transition-transform duration-200 group-hover:scale-105">
        <DonutChart
          label={`${person.displayName}, share of daily allowance used`}
          height={78}
          thickness={7}
          total={100}
          format={formatPercentWhole}
          parts={[{ id: 'used', label: 'Used', value: Math.min(100, effectivePct), color }]}
          centre={
            <b className="text-body font-semibold text-ink">
              {pct === null ? 'No cap' : effectivePct > 0 && effectivePct < 1 ? '<1%' : `${Math.round(effectivePct)}%`}
            </b>
          }
        />
      </span>
      <span className="mt-2 block truncate text-small font-semibold text-ink">{person.displayName}</span>
      <span className="block truncate font-mono-tabular text-caption text-muted">
        {hasDailyCap
          ? `${formatMoney(person.dailySpendUsd)} / ${formatCapMoney(person.dailyLimitUsd)} today`
          : STATUS_WORDS[status]}
      </span>
    </button>
  );
}

export function NeedsALookCard({ scope, version, onSelect, onSeeAll, connectLink }: { scope: PeopleScope; version: number; onSelect: (person: DirectoryPerson) => void; onSeeAll: () => void; connectLink: boolean }) {
  const { capabilities: c } = useSession();
  const { data, error, retry } = useLoaded<PaginatedUsersResponse>(
    (signal) => getPaginatedUsers({ buId: scope.buId, teamId: scope.teamId, userStatus: 'active', sortBy: 'utilization_desc', page: 1, pageSize: 4 }, { signal }),
    `${scope.buId}:${scope.teamId}:${version}`,
  );
  const idpConnected =
    c.oidcSsoReady ||
    c.authMode === 'gcp_identity' ||
    (c.activeIdpProvider !== 'standalone_local' && c.activeIdpProvider !== 'self_serve');
  if (data && data.facets.total === 1 && !scope.buId && !scope.teamId) {
    return (
      <Card span={5} wide testId="people-needs-look">
        <EmptyArt
          size="sm"
          scene="list"
          title="One person has an account"
          detail={
            connectLink
              ? idpConnected
                ? 'Sync your sign-in directory or add people below to bring in the rest.'
                : 'Connect a sign-in source or add people below to bring in the rest.'
              : 'People appear here when they get access.'
          }
          action={
            connectLink ? (
              <Link to={{ page: 'access' }} className="ledger-btn-secondary">
                <UserPlus className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                {idpConnected ? 'Sync directory' : 'Connect sign-in'}
              </Link>
            ) : undefined
          }
        />
      </Card>
    );
  }
  const look = data ? data.facets.alert + data.facets.downgraded + data.facets.blocked : 0;
  const shown = data
    ? data.items.filter((p) => {
        const hasDaily = p.dailyLimitUsd !== null && p.dailyLimitUsd !== undefined;
        const uncapped = Boolean(p.monthlyUncapped || p.policy.monthlyUncapped);
        const st = resolvePersonBudgetStatus(p.effectiveStatus ?? p.status, p.status);
        return hasDaily || !uncapped || st !== 'healthy';
      })
    : [];
  const gridCols =
    shown.length >= 4
      ? 'grid-cols-2 sm:grid-cols-4'
      : shown.length === 3
        ? 'grid-cols-3'
        : shown.length === 2
          ? 'mx-auto w-full max-w-[300px] grid-cols-2'
          : 'mx-auto w-full max-w-[160px] grid-cols-1';
  return (
    <Card
      span={5}
      wide
      icon={Gauge}
      tone={look > 0 ? 'warn' : 'good'}
      title="Users near daily limit"
      finding={data ? describePeopleNeedingALook(data.facets) : null}
      info="Active users closest to their daily allowance today. Select a person to edit their allowance."
      testId="people-needs-look"
      action={
        look > 4 ? (
          <button type="button" data-testid="people-see-closest" onClick={onSeeAll} className={linkClass}>
            View all
          </button>
        ) : undefined
      }
    >
      {error ? (
        <LoadError what="Users near limit" detail={error} onRetry={retry} />
      ) : !data ? (
        <Skeleton className="h-[150px] w-full" />
      ) : data.items.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No active users here" />
      ) : shown.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No personal caps set" />
      ) : (
        <div className={`my-auto grid gap-x-1 gap-y-2 ${gridCols}`}>
          {shown.map((p) => (
            <CapRing key={p.userId} person={p} onSelect={onSelect} />
          ))}
        </div>
      )}
    </Card>
  );
}

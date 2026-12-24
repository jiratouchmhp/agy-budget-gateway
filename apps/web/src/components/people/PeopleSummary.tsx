import { useEffect, useState } from 'react';
import {
  describePeopleNeedingALook,
  describePeopleSpread,
  resolvePersonBudgetStatus,
  type PaginatedUsersResponse,
  type PeopleSpread,
  type ScopeType,
} from '@agy/shared';
import { Gauge, UserPlus, Users } from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { getSeries } from '../../api/series';
import { Link } from '../../router';
import { useSession } from '../../session';
import { usedPercent, type DirectoryPerson } from '../budgets/budgetsUtils';
import { capColor } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { DonutChart, PeopleDots, formatMoney, formatPercentWhole } from '../viz';
import { describeSpendRange, spendPresets, writeSpendRange, type SpendRange } from './peopleFilters';

const CHART_HEIGHT = 184;
const STATUS_WORDS = { healthy: 'Fine', alert: 'Close to cap', downgraded: 'Cheaper model', blocked: 'Stopped' } as const;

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
  const uncapped = Boolean(person.monthlyUncapped || person.policy.monthlyUncapped);
  const pct = uncapped ? 0 : usedPercent(person);
  const color = capColor(pct, { warn: person.policy.alertPct1, cheaper: person.policy.downgradePct });
  return (
    <button
      type="button"
      data-testid={`people-ring-${person.userId}`}
      title={person.email}
      onClick={() => onSelect(person)}
      className="group min-w-0 rounded-xl px-1 py-2 text-center transition-colors hover:bg-row-hover"
    >
      <span className="pointer-events-none mx-auto block w-[78px] transition-transform duration-200 group-hover:scale-105">
        <DonutChart
          label={`${person.displayName}, share of cap used`}
          height={78}
          thickness={7}
          total={100}
          format={formatPercentWhole}
          parts={[{ id: 'used', label: 'Used', value: Math.min(100, pct), color }]}
          centre={<b className="text-body font-semibold text-ink">{uncapped ? 'No cap' : pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`}</b>}
        />
      </span>
      <span className="mt-2 block truncate text-small font-semibold text-ink">{person.displayName}</span>
      <span className="block text-caption text-muted">{STATUS_WORDS[status]}</span>
    </button>
  );
}

function NeedsALookCard({ scope, version, onSelect, onSeeAll, connectLink }: { scope: PeopleScope; version: number; onSelect: (person: DirectoryPerson) => void; onSeeAll: () => void; connectLink: boolean }) {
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
        const uncapped = Boolean(p.monthlyUncapped || p.policy.monthlyUncapped);
        const st = resolvePersonBudgetStatus(p.effectiveStatus ?? p.status, p.status);
        return !uncapped || st !== 'healthy';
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
      title="Who needs a look"
      finding={data ? describePeopleNeedingALook(data.facets) : null}
      info="Active people who have used the most of their personal cap this month. Select one to change the cap."
      testId="people-needs-look"
      action={
        look > 4 ? (
          <button type="button" data-testid="people-see-closest" onClick={onSeeAll} className={linkClass}>
            See all
          </button>
        ) : undefined
      }
    >
      {error ? (
        <LoadError what="People close to a cap" detail={error} onRetry={retry} />
      ) : !data ? (
        <Skeleton className="h-[150px] w-full" />
      ) : data.items.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No active people here" />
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

/** Which groups of dots a range covers, so the chart shows what the list is filtered by. */
function binsInRange(bins: PeopleSpread['bins'], range: SpendRange | null): [number, number] | null {
  if (!range) return null;
  const inside = bins.flatMap((b, i) => {
    const middle = Math.sqrt(Math.max(b.fromUsd, 1e-9) * b.toUsd);
    return middle >= (range.fromUsd ?? 0) && middle < (range.toUsd ?? Infinity) ? [i] : [];
  });
  return inside.length > 0 ? [inside[0], inside[inside.length - 1]] : null;
}

function SpreadCard({ scope, version, range, onRange }: { scope: PeopleScope; version: number; range: SpendRange | null; onRange: (range: SpendRange | null) => void }) {
  const { data, error, retry } = useLoaded(
    (signal) => getSeries(['people_spread'], { range: 'mtd', scopeType: scope.scopeType, scopeId: scope.scopeId }, signal).then((r) => r.peopleSpread ?? null),
    `${scope.scopeType}:${scope.scopeId}:${version}`,
  );
  const bins = data?.bins ?? [];
  const presets = data ? spendPresets(data.medianUsd, data.activeCount) : [];
  const chosen = range ? writeSpendRange(range) : 'all';
  const finding = data ? describePeopleSpread(data) : null;
  return (
    <Card
      span={7}
      wide
      icon={Users}
      title="Every dot is a person"
      finding={
        data && data.activeCount <= 1
          ? data.activeCount === 1
            ? '1 active person this month.'
            : null
          : `Further right means more spend this month.${finding ? ` ${finding}` : ''}`
      }
      info="One dot for each person who used it this month. The large dots are the highest spenders. Select a group of dots or a range to filter the list below."
      testId="people-spread"
    >
      {error ? (
        <LoadError what="Spend by person" detail={error} onRetry={retry} />
      ) : !data ? (
        <Skeleton className="h-[232px] w-full" />
      ) : data.activeCount === 0 ? (
        <EmptyArt size="sm" title="Nobody has used it this month" detail="A dot appears with each person’s first request." />
      ) : data.activeCount === 1 && data.top.length === 1 ? (
        <div className="my-auto flex flex-wrap items-center justify-between gap-4 rounded-xl bg-well/60 px-4 py-4">
          <div className="min-w-0">
            <p className="text-small font-semibold text-ink">{data.top[0].displayName}</p>
            <p className="text-caption text-muted">Comparison dots appear once two or more people have spend.</p>
          </div>
          <p className="font-mono-tabular text-title font-semibold text-secondary-ink">{formatMoney(data.top[0].spendUsd)}</p>
        </div>
      ) : (
        <PeopleDots
          label="People by spend this month"
          height={CHART_HEIGHT}
          bins={bins}
          top={data.top}
          selected={binsInRange(bins, range)}
          onSelect={(bin, i) => {
            // The last group is open at the top, so the highest spender is always in it.
            const next: SpendRange = { fromUsd: bin.fromUsd, toUsd: i === bins.length - 1 ? null : bin.toUsd };
            onRange(chosen === writeSpendRange(next) ? null : next);
          }}
          header={
            presets.length > 0 ? (
              <Segmented
                label="Filter by spend this month"
                testId="people-spend-presets"
                value={chosen}
                onChange={(id) => onRange(presets.find((p) => writeSpendRange(p) === id) ?? null)}
                options={[{ id: 'all', label: 'All' }, ...presets.map((p) => ({ id: writeSpendRange(p), label: describeSpendRange(p) }))]}
              />
            ) : undefined
          }
          table={{
            columns: ['Spend this month', 'People'],
            rows: bins.filter((b) => b.count > 0).map((b) => [`${formatMoney(b.fromUsd)} to ${formatMoney(b.toUsd)}`, b.count]),
          }}
        />
      )}
    </Card>
  );
}

/** Who is close to a cap, and how spend is spread over everyone. */
export function PeopleSummary({
  scope,
  version,
  range,
  onRange,
  onSelectPerson,
  onSeeClosest,
  canConnect,
}: {
  scope: PeopleScope;
  version: number;
  range: SpendRange | null;
  onRange: (range: SpendRange | null) => void;
  onSelectPerson: (person: DirectoryPerson) => void;
  onSeeClosest: () => void;
  canConnect: boolean;
}) {
  return (
    <>
      <NeedsALookCard scope={scope} version={version} onSelect={onSelectPerson} onSeeAll={onSeeClosest} connectLink={canConnect} />
      <SpreadCard scope={scope} version={version} range={range} onRange={onRange} />
    </>
  );
}

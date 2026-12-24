import type { ReactNode } from 'react';
import { ChevronRight, Clock, Shuffle } from 'lucide-react';
import {
  normalizeClientSurface,
  type ChildSpendRow,
  type KindSpendRow,
  type ModelUsageRow,
  type ScopeType,
  type ScopeUsageRow,
  type SurfaceUsageRow,
} from '@agy/shared';
import type { AttributionDimensionRow } from '../../api/client';
import { Link, useRoute } from '../../router';
import type { RouteParams } from '../../routes';
import { useSession } from '../../session';
import { formatProviderLabel } from '../../utils/format';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { Face, VendorMark } from '../ui/Face';
import { Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { Sparkline, formatCount, formatMoney } from '../viz';
import { formatClientSurfaceLabel, formatShare, formatTokenCount } from './costsUtils';
import { CapCell, ShareBar } from './parts';
import { dayAndMonth, limitsOf, type Limits } from './periods';

export type ChildSort = 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';

/** `undefined` is still loading, `null` is not known, for example with a filter on. */
export type Trends = ReadonlyMap<string, readonly number[]> | null | undefined;

export function TrendCell({ trends, id, name, color, className = 'w-[72px] min-[1400px]:w-[104px]' }: { trends: Trends; id: string; name: string; color: string; className?: string }) {
  if (trends === undefined) return <Skeleton className="h-7 w-[72px] min-[1400px]:w-[104px]" />;
  const values = trends?.get(id);
  if (!values || values.length < 2 || !values.some((v) => v > 0)) return <span className="text-caption text-muted">No spend</span>;
  return (
    <div className={className}>
      <Sparkline values={values} color={color} label={`Spend by day, ${name}`} />
    </div>
  );
}

export function StatusChip({ usedPct, capUsd, outlook, limits }: { usedPct: number; capUsd: number | null; outlook?: ChildSpendRow; limits: Limits }) {
  if (capUsd === null) return <Chip>No cap</Chip>;
  if (usedPct >= limits.stop) return <Chip tone="bad">Cap reached</Chip>;
  if (outlook?.stopsOn)
    return (
      <Chip tone="warn" icon={Clock}>
        Full on {dayAndMonth(outlook.stopsOn)}
      </Chip>
    );
  if (usedPct >= limits.cheaper) return <Chip tone="hot">Close to the cap</Chip>;
  if (outlook?.cheaperFrom)
    return (
      <Chip tone="warn" icon={Shuffle}>
        Cheaper from {dayAndMonth(outlook.cheaperFrom)}
      </Chip>
    );
  if (usedPct >= limits.warn) return <Chip tone="warn">Past {Math.round(limits.warn)}%</Chip>;
  return <Chip tone="good">On track</Chip>;
}

const CAP_LABEL = { now: 'Cap used', month: 'Cap used', other: 'Cap used this month', filtered: 'Cap used by everything' } as const;

const nameLink = 'inline-flex max-w-full items-center gap-1 rounded font-semibold text-secondary-ink hover:text-plot hover:underline max-sm:-my-2 max-sm:min-h-10';

export function ChildrenTable({
  label,
  rows,
  trends,
  outlooks,
  capPeriod,
  sort,
  onSort,
  onOpen,
  footer,
}: {
  /** "Unit", "Team" or "Person". */
  label: string;
  rows: readonly ScopeUsageRow[];
  trends: Trends;
  outlooks: ReadonlyMap<string, ChildSpendRow>;
  /** The cap counts all usage, while a filter shows only a part. `now`: the figures are this month's, so cap, outlook and spend belong together. */
  capPeriod: 'now' | 'other' | 'month' | 'filtered';
  sort: ChildSort;
  onSort: (sort: ChildSort) => void;
  onOpen: (scopeType: ScopeType, scopeId: string) => void;
  footer?: ReactNode;
}) {
  const { route } = useRoute();
  const { tree } = useSession();
  useColorVersion();
  // Dates in the outlook are about this month, whatever period the figures cover.
  const showStatus = capPeriod === 'now' || capPeriod === 'other';
  const people = rows.some((r) => r.scopeType === 'user');
  const { month, range, source, kind, app, chart } = route.params;
  const keep: RouteParams = { month, range, source, kind, app, chart };
  const sorted = (id: ChildSort) => (sort === id ? (id === 'name_asc' ? 'asc' : 'desc') : null);
  return (
    <Table
      bare
      label={`Spend by ${label.toLowerCase()}`}
      minWidth={people ? 760 : 790}
      className="max-[1399px]:[&_td]:px-1.5! max-[1399px]:[&_th]:px-1.5! max-[1399px]:[&_tr>:first-child]:pl-3.5! max-[1399px]:[&_tr>:last-child]:pr-3.5!"
      footer={footer}
    >
      <thead>
        <tr>
          <Th sorted={sorted('name_asc')} onSort={() => onSort('name_asc')}>
            {label}
          </Th>
          {trends === null ? null : <Th>Trend</Th>}
          <Th align="right" sorted={sorted('spend_desc')} onSort={() => onSort('spend_desc')}>
            Spend
          </Th>
          <Th className="w-[116px] min-[1400px]:w-[19%]">{CAP_LABEL[capPeriod]}</Th>
          {showStatus ? <Th>Status</Th> : null}
          {people ? null : <Th align="right">Active</Th>}
          <Th align="right" sorted={sorted('requests_desc')} onSort={() => onSort('requests_desc')}>
            Requests
          </Th>
          <Th align="right" sorted={sorted('tokens_desc')} onSort={() => onSort('tokens_desc')}>
            Tokens
          </Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const opens = row.scopeType !== 'surface';
          const type = row.scopeType as ScopeType;
          const color = row.scopeType === 'user' ? 'var(--viz-1)' : colorFor('unit', row.scopeId);
          const outlook = outlooks.get(row.scopeId);
          const cap = row.monthlyUncapped || !row.effectiveLimitUsd ? null : row.effectiveLimitUsd;
          // The report rounds the share, which would show the first cents of a new installation as 0%.
          const ownPct = cap ? (100 * row.totalUsd) / cap : 0;
          const usedPct = capPeriod === 'month' || (capPeriod === 'now' && !row.utilizationPct) ? ownPct : (row.utilizationPct ?? 0);
          const limits = limitsOf(tree, row.scopeId);
          const detail =
            row.scopeType === 'user'
              ? row.subtitle
              : [row.costCenter, row.subtitle?.split(' · ').find((s) => /team/i.test(s))].filter(Boolean).join(' · ');
          return (
            <tr
              key={row.scopeId}
              data-testid={`costs-child-row-${row.scopeId}`}
              onClick={() => opens && onOpen(type, row.scopeId)}
              className={opens ? 'cursor-pointer' : undefined}
            >
              <td>
                <div className="flex items-center gap-2.5">
                  {row.scopeType === 'user' ? (
                    <Face name={row.scopeName} />
                  ) : (
                    <span aria-hidden="true" style={{ background: color }} className="size-[9px] shrink-0 rounded-[3px]" />
                  )}
                  <div className="min-w-0">
                    {opens ? (
                      <Link
                        to={{ page: 'costs', view: 'overview', params: { ...keep, scopeType: type, scopeId: row.scopeId } }}
                        onClick={(e) => e.stopPropagation()}
                        className={nameLink}
                      >
                        <span className="truncate">{row.scopeName}</span>
                        <ChevronRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                      </Link>
                    ) : (
                      <span className="font-semibold text-secondary-ink">{row.scopeName}</span>
                    )}
                    {detail ? (
                      <p title={detail} className="max-w-[165px] truncate text-caption text-muted min-[1400px]:max-w-[230px]">
                        {detail}
                      </p>
                    ) : null}
                  </div>
                </div>
              </td>
              {trends === null ? null : (
                <td>
                  <TrendCell trends={trends} id={row.scopeId} name={row.scopeName} color={color} />
                </td>
              )}
              <td className="text-right font-mono-tabular whitespace-nowrap">
                <span className="font-semibold text-secondary-ink">{formatMoney(row.totalUsd)}</span>
                {row.cacheSavingsUsd > 0 ? <span className="block text-caption text-good">{formatMoney(row.cacheSavingsUsd)} saved</span> : null}
              </td>
              <td>
                <CapCell
                  name={row.scopeName}
                  usedPct={usedPct}
                  capUsd={cap}
                  limits={limits}
                  projectedPct={capPeriod === 'now' && cap && outlook?.projectedEndUsd ? (100 * outlook.projectedEndUsd) / cap : null}
                />
              </td>
              {showStatus ? (
                <td>
                  <StatusChip usedPct={usedPct} capUsd={cap} outlook={outlook} limits={limits} />
                </td>
              ) : null}
              {people ? null : (
                <td className="text-right font-mono-tabular whitespace-nowrap">
                  {row.activeUsersCount === undefined ? 'Not known' : `${formatCount(row.activeUsersCount)} of ${formatCount(row.provisionedUsersCount ?? row.activeUsersCount)}`}
                </td>
              )}
              <td className="text-right font-mono-tabular whitespace-nowrap">
                {formatCount(row.requestCount)}
                {row.blockedCount > 0 ? <span className="block text-caption text-bad">{formatCount(row.blockedCount)} stopped</span> : null}
              </td>
              <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                {formatTokenCount(row.totalTokens)}
                {row.cacheHitRatePct > 0 ? <span className="block text-caption text-muted">{formatShare(row.cacheHitRatePct)} cache</span> : null}
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

export const trendsById = (rows: readonly KindSpendRow[] | undefined): ReadonlyMap<string, readonly number[]> => new Map((rows ?? []).map((r) => [r.id, r.values]));

export function ModelsTable({ rows, trends, canViewRequests, footer }: { rows: readonly ModelUsageRow[]; trends: Trends; canViewRequests: boolean; footer?: ReactNode }) {
  const { route } = useRoute();
  const { scopeType, scopeId, month, range } = route.params;
  return (
    <Table bare label="Spend by model" minWidth={820} footer={footer}>
      <thead>
        <tr>
          <Th>Model</Th>
          {trends === null ? null : <Th>Trend</Th>}
          <Th className="w-[22%]">Share of spend</Th>
          <Th align="right">Spend</Th>
          <Th align="right">Requests</Th>
          <Th align="right">Tokens</Th>
          <Th align="right">From cache</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((m) => (
          <tr key={m.modelId}>
            <td>
              <div className="flex items-center gap-2.5">
                <VendorMark provider={m.provider} />
                <div className="min-w-0">
                  {canViewRequests ? (
                    <Link to={{ page: 'costs', view: 'requests', params: { scopeType, scopeId, month, range, kind: m.modelId } }} className={nameLink}>
                      {m.displayName}
                    </Link>
                  ) : (
                    <span className="font-semibold text-secondary-ink">{m.displayName}</span>
                  )}
                  <p className="text-caption text-muted">{formatProviderLabel(m.provider)}</p>
                </div>
              </div>
            </td>
            {trends === null ? null : (
              <td>
                <TrendCell trends={trends} id={m.modelId} name={m.displayName} color={colorFor('vendor', m.provider)} />
              </td>
            )}
            <td>
              <ShareBar pct={m.sharePct} color={colorFor('vendor', m.provider)} />
            </td>
            <td className="text-right font-mono-tabular font-semibold whitespace-nowrap text-secondary-ink">{formatMoney(m.totalUsd)}</td>
            <td className="text-right font-mono-tabular">{formatCount(m.requestCount)}</td>
            <td className="text-right font-mono-tabular text-mid">{formatTokenCount(m.totalTokens)}</td>
            <td className="text-right font-mono-tabular text-mid">{m.totalInputTokens > 0 ? formatShare(m.cacheHitRatePct) : 'Not used'}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

export function AppsTable({ rows, trends, picked, onPick }: { rows: readonly SurfaceUsageRow[]; trends: Trends; picked: string | null; onPick: (app: string) => void }) {
  return (
    <Table bare label="Spend by client app" minWidth={700}>
      <thead>
        <tr>
          <Th>Client app</Th>
          {trends === null ? null : <Th>Trend</Th>}
          <Th className="w-[26%]">Share of spend</Th>
          <Th align="right">Spend</Th>
          <Th align="right">Requests</Th>
          <Th align="right">Tokens</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => {
          const id = normalizeClientSurface(s.clientSurface);
          const name = formatClientSurfaceLabel(s.clientSurface);
          return (
            <tr key={s.clientSurface} data-testid={`costs-app-row-${id}`} data-selected={picked === s.clientSurface} onClick={() => onPick(s.clientSurface)} className="cursor-pointer">
              <td>
                <button
                  type="button"
                  aria-pressed={picked === s.clientSurface}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPick(s.clientSurface);
                  }}
                  className={nameLink}
                >
                  {name}
                </button>
              </td>
              {trends === null ? null : (
                <td>
                  <TrendCell trends={trends} id={id} name={name} color="var(--viz-1)" />
                </td>
              )}
              <td>
                <ShareBar pct={s.sharePct} />
              </td>
              <td className="text-right font-mono-tabular font-semibold whitespace-nowrap text-secondary-ink">{formatMoney(s.totalUsd)}</td>
              <td className="text-right font-mono-tabular">{formatCount(s.requestCount)}</td>
              <td className="text-right font-mono-tabular text-mid">{formatTokenCount(s.totalTokens)}</td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

export function AttributionTable({ label, rows }: { label: string; rows: readonly AttributionDimensionRow[] }) {
  return (
    <Table bare label={`Spend by ${label.toLowerCase()}`} minWidth={620}>
      <thead>
        <tr>
          <Th>{label}</Th>
          <Th className="w-[28%]">Share of spend</Th>
          <Th align="right">Spend</Th>
          <Th align="right">Requests</Th>
          <Th align="right">Active people</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td className="font-code font-medium text-ink">{r.label}</td>
            <td>
              <ShareBar pct={r.sharePct} />
            </td>
            <td className="text-right font-mono-tabular font-semibold whitespace-nowrap text-secondary-ink">{formatMoney(r.totalUsd)}</td>
            <td className="text-right font-mono-tabular">{formatCount(r.requestCount)}</td>
            <td className="text-right font-mono-tabular text-mid">{formatCount(r.activeUsersCount)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

import type { ModelCatalogEntry } from '@agy/shared';
import { Check, CircleAlert, CloudOff, FileText, X } from 'lucide-react';
import { useRoute } from '../../../router';
import { cn } from '../../../utils/cn';
import { formatLatency, formatProviderLabel, formatRelativeTime, formatTierLabel } from '../../../utils/format';
import { ToggleSwitch } from '../../settings/SettingsShared';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { MenuButton, type MenuItem } from '../../ui/Menu';
import { Table, Th } from '../../ui/Table';
import { formatMoney } from '../../viz';
import {
  backendName,
  connectionHealthOf,
  lifecycleOf,
  needsSync,
  needsVerificationBeforeEnable,
  shortRate,
  whoCanUse,
} from './modelText';
import type { ModelCatalogState } from './useModelCatalog';

/** On narrower screens the spend stands next to its share, so that the switch stays in view. */
const WIDE_ONLY = 'max-[1379px]:hidden';

/** Three small bars on one scale for the whole table, so models can be compared at a glance. */
function PriceBars({ model, top }: { model: ModelCatalogEntry; top: number }) {
  const rates = [
    { usd: model.inputUsdPer1m, color: 'var(--viz-1)' },
    { usd: model.cachedInputUsdPer1m, color: 'var(--heat-2)' },
    { usd: model.outputUsdPer1m, color: 'var(--viz-2)' },
  ];
  return (
    <div className="flex items-end gap-1">
      <span aria-hidden="true" className="flex h-[26px] items-end gap-1">
        {rates.map((r) => (
          <i
            key={r.color}
            style={{ height: Math.max(2, 26 * Math.sqrt(top > 0 ? r.usd / top : 0)), background: r.color }}
            className="anim-grow-y w-3.5 rounded-t-[3px]"
          />
        ))}
      </span>
      <span className="ml-1.5 font-mono-tabular text-small whitespace-nowrap text-mid">
        {rates.map((r) => shortRate(r.usd)).join(', ')}
        {model.longContextMultiplier > 1 ? (
          <span className="block text-caption text-muted">×{model.longContextMultiplier.toFixed(1)} for long prompts</span>
        ) : null}
      </span>
    </div>
  );
}

function ConnectionHealthCell({ model }: { model: ModelCatalogEntry }) {
  const health = connectionHealthOf(model);
  const when = model.lastLiveTestAt ? formatRelativeTime(model.lastLiveTestAt) : null;
  const icon =
    health.label === 'Connected'
      ? Check
      : health.label === 'Failed'
        ? X
        : health.label === 'Drifted'
          ? CloudOff
          : health.label === 'Draft'
            ? FileText
            : health.label === 'Unverified'
              ? CircleAlert
              : undefined;
  const tooltip = [health.detail, model.lastLiveTestRemediation].filter(Boolean).join(' — ') || undefined;
  return (
    <span className="block" title={tooltip}>
      <Chip tone={health.tone} icon={icon} data-testid={`model-health-${model.modelId}`}>
        {health.label}
      </Chip>
      {when ? (
        <span className="mt-0.5 block text-caption whitespace-nowrap text-muted">
          {when}
          {typeof model.lastLiveTestLatencyMs === 'number' ? `, ${formatLatency(model.lastLiveTestLatencyMs)}` : ''}
        </span>
      ) : null}
      {health.label === 'Failed' && model.lastLiveTestError ? (
        <span className="mt-0.5 block max-w-[180px] truncate text-caption text-bad" title={tooltip}>
          {model.lastLiveTestError}
        </span>
      ) : null}
    </span>
  );
}

export function CatalogTable({
  models,
  catalog,
  onOpen,
  onDelete,
}: {
  models: readonly ModelCatalogEntry[];
  catalog: ModelCatalogState;
  onOpen: (modelId: string) => void;
  onDelete: (model: ModelCatalogEntry) => void;
}) {
  const { navigate } = useRoute();
  const { canManage, canOpenTest, usage, usageError, teamNames } = catalog;
  const top = Math.max(0, ...(catalog.models ?? []).map((m) => m.outputUsdPer1m));
  const mostSpend = Math.max(0, ...[...(usage?.values() ?? [])].map((u) => u.spendPct));

  function menuFor(m: ModelCatalogEntry): MenuItem[] {
    const lifecycle = lifecycleOf(m);
    const items: MenuItem[] = [
      { id: 'details', label: canManage ? 'Edit model settings' : 'View details', onSelect: () => onOpen(m.modelId) },
    ];
    if (canOpenTest && m.enabled && lifecycle !== 'draft' && m.lastLiveTestStatus !== 'failed') {
      items.push({
        id: 'test',
        label: 'Test this model',
        onSelect: () => navigate({ page: 'guardrails', view: 'simulator', params: { item: m.modelId } }),
      });
    }
    if (!canManage) return items;
    items.push({
      id: 'routing',
      label: 'Configure routing & fallbacks',
      onSelect: () => navigate({ page: 'models', view: 'routing' }),
    });
    if (lifecycle === 'draft') {
      items.push({ id: 'verify', label: 'Verify and publish', onSelect: () => onOpen(m.modelId) });
    } else {
      if (lifecycle === 'pilot') {
        items.push({
          id: 'promote',
          label: needsVerificationBeforeEnable(m) ? 'Verify to promote to all users' : 'Promote to all users',
          disabled: catalog.promotingId === m.modelId,
          onSelect: () => void catalog.promote(m),
        });
      }
      if (needsSync(m)) {
        items.push({ id: 'sync', label: 'Sync to gateway', disabled: catalog.syncingId === m.modelId, onSelect: () => void catalog.sync(m) });
      }
      items.push({
        id: 'toggle',
        label: m.enabled ? 'Disable' : needsVerificationBeforeEnable(m) ? 'Verify to enable' : 'Enable',
        disabled: catalog.switchingId === m.modelId,
        onSelect: () => void catalog.switchModel(m),
      });
    }
    items.push({ id: 'delete', label: 'Delete model', danger: true, onSelect: () => onDelete(m) });
    return items;
  }

  return (
    <Table label="Models" minWidth={900} testId="models-table">
      <thead>
        <tr>
          <Th>Model</Th>
          <Th title="Input, cached input, and output USD per 1M tokens">
            <span className="block">Price (1M)</span>
            <span
              data-testid="catalog-price-legend"
              className="mt-0.5 flex items-center gap-1 font-normal text-caption whitespace-nowrap text-muted"
            >
              <span className="inline-flex items-center gap-1">
                <i aria-hidden="true" className="inline-block size-2 rounded-[2px] bg-[var(--viz-1)]" />
                in
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1">
                <i aria-hidden="true" className="inline-block size-2 rounded-[2px] bg-[var(--heat-2)]" />
                cached
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1">
                <i aria-hidden="true" className="inline-block size-2 rounded-[2px] bg-[var(--viz-2)]" />
                out
              </span>
            </span>
          </Th>
          <Th className="w-[13%]">Share of spend</Th>
          <Th align="right" className={WIDE_ONLY}>
            Spend
          </Th>
          <Th>Cache hit rate</Th>
          <Th>Access</Th>
          <Th>Connection</Th>
          <Th>Enabled</Th>
          <Th aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {models.map((m) => {
          const lifecycle = lifecycleOf(m);
          const used = usage?.get(m.modelId);
          const waiting = usage === null && !usageError;
          const blank = <span className="text-muted">{waiting ? '…' : usageError ? '–' : '0%'}</span>;
          return (
            <tr
              key={m.modelId}
              data-testid={`model-row-${m.modelId}`}
              onClick={() => onOpen(m.modelId)}
              className={cn('cursor-pointer', !m.enabled && lifecycle !== 'draft' && '[&_i]:opacity-40')}
            >
              <td>
                <div className="flex items-center gap-2.5">
                  <VendorMark provider={m.provider} />
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpen(m.modelId);
                      }}
                      className="rounded text-left text-body font-semibold whitespace-nowrap text-ink hover:text-plot max-sm:-my-2 max-sm:inline-flex max-sm:min-h-10 max-sm:items-center"
                    >
                      {m.displayName}
                    </button>
                    <p className="text-caption whitespace-nowrap text-muted" title={backendName(m)}>
                      {formatProviderLabel(m.provider)}, {formatTierLabel(m.tier)}
                    </p>
                    {m.deprecationNotice ? <p className="max-w-[230px] text-caption text-warn">{m.deprecationNotice}</p> : null}
                  </div>
                </div>
              </td>
              <td>
                <PriceBars model={m} top={top} />
              </td>
              <td>
                {used ? (
                  <>
                    <span className="flex justify-between gap-2 font-mono-tabular text-small text-mid">
                      {used.spendPct > 0 && used.spendPct < 1 ? 'under 1' : Math.round(used.spendPct)}%
                      <b className="font-semibold text-ink min-[1380px]:hidden">{formatMoney(used.spendUsd)}</b>
                    </span>
                    <span className="mt-1 block h-2 overflow-hidden rounded-full bg-well">
                      <i
                        style={{ width: `${mostSpend > 0 ? (100 * used.spendPct) / mostSpend : 0}%` }}
                        className="anim-grow-x block h-full rounded-full bg-[var(--viz-1)]"
                      />
                    </span>
                  </>
                ) : (
                  blank
                )}
              </td>
              <td className={cn(WIDE_ONLY, 'text-right font-mono-tabular font-semibold whitespace-nowrap')}>
                {used ? formatMoney(used.spendUsd) : <span className="font-normal text-muted">{waiting ? '…' : usageError ? '–' : formatMoney(0)}</span>}
              </td>
              <td>
                {used && used.cachePct !== null ? (
                  <span className="flex items-center gap-2 font-mono-tabular text-small">
                    <span className="h-2 w-11 overflow-hidden rounded-full bg-well">
                      <i style={{ width: `${used.cachePct}%` }} className="anim-grow-x block h-full rounded-full bg-[var(--good-fill)]" />
                    </span>
                    {Math.round(used.cachePct)}%
                  </span>
                ) : (
                  <span className="text-muted">{waiting ? '…' : '–'}</span>
                )}
              </td>
              <td className="text-small">
                <span className="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
                  {lifecycle === 'pilot' ? <Chip tone="blue">Pilot</Chip> : null}
                  {lifecycle === 'deprecated' ? <Chip tone="warn">Deprecated</Chip> : null}
                  {lifecycle === 'draft' ? (
                    <span className="text-muted">Not published</span>
                  ) : (
                    <span className="text-ink">{whoCanUse(m, teamNames)}</span>
                  )}
                </span>
              </td>
              <td>
                <ConnectionHealthCell model={m} />
              </td>
              <td onClick={(e) => e.stopPropagation()}>
                {canManage ? (
                  <ToggleSwitch
                    id={`model-switch-${m.modelId}`}
                    testId={`model-switch-${m.modelId}`}
                    label={`${m.displayName} on or off`}
                    checked={m.enabled && lifecycle !== 'draft'}
                    disabled={catalog.switchingId === m.modelId}
                    onChange={() => void catalog.switchModel(m)}
                  />
                ) : (
                  <span className={m.enabled ? 'text-small text-ink' : 'text-small text-muted'}>{m.enabled ? 'On' : 'Off'}</span>
                )}
              </td>
              <td className="text-right" onClick={(e) => e.stopPropagation()}>
                <MenuButton label={`Actions for ${m.displayName}`} icon items={menuFor(m)} testId={`model-actions-${m.modelId}`} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

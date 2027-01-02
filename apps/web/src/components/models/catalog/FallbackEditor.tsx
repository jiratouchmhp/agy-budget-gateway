import { Fragment, type ReactNode } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, Route, RotateCcw, X } from 'lucide-react';
import { isModelSelectableForRouting, type ModelCatalogEntry } from '@agy/shared';
import { Link, useRouter, type RouterValue } from '../../../router';
import { routeHref } from '../../../routes';
import { formatTierLabel } from '../../../utils/format';
import { VendorMark } from '../../ui/Face';
import { linkClass } from '../../ui/Page';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { DrawerSection } from './DrawerSection';

const iconButton =
  'grid size-10 place-items-center rounded-lg border border-line text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-35 sm:size-7';

function SafeRoutingLink({ children }: { children: ReactNode }) {
  let router: RouterValue | null = null;
  try {
    router = useRouter();
  } catch {
    router = null;
  }
  const to = { page: 'models' as const, view: 'routing' as const };
  if (router) {
    return (
      <Link to={to} data-testid="fallback-editor-routing-link" className={linkClass}>
        {children}
      </Link>
    );
  }
  return (
    <a href={routeHref(to)} data-testid="fallback-editor-routing-link" className={linkClass}>
      {children}
    </a>
  );
}

/** Which models take over after an error, in order. */
export function FallbackEditor({
  model,
  models,
  value,
  onChange,
  globalFallbackNames,
}: {
  model: ModelCatalogEntry;
  models: readonly ModelCatalogEntry[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
  globalFallbackNames?: readonly string[];
}) {
  const byId = new Map(models.map((m) => [m.modelId, m]));
  const nameOf = (id: string) => byId.get(id)?.displayName ?? id;
  const move = (from: number, to: number) => {
    const next = [...value];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  return (
    <DrawerSection
      icon={Route}
      title="Error failover chain"
      info="Tried in order when this model returns an error or rate limit. Slow responses do not trigger failover."
      testId="model-fallback-chain-editor"
    >
      {value.length > 0 ? (
        <>
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <p className="flex flex-wrap items-center gap-1.5 text-caption text-mid">
              <span className="font-medium text-ink">{model.displayName}</span>
              {value.map((id) => (
                <Fragment key={id}>
                  <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" />
                  <span className="font-medium text-plot">{nameOf(id)}</span>
                </Fragment>
              ))}
            </p>
            <button
              type="button"
              data-testid="fallback-editor-reset-global"
              onClick={() => onChange([])}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption font-medium text-mid transition-colors hover:bg-well hover:text-ink"
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              Use global chain
            </button>
          </div>
          <ol className="mb-2.5 divide-y divide-line rounded-xl border border-line bg-card">
            {value.map((id, i) => (
              <li key={id} data-testid={`fallback-model-item-${id}`} className="flex items-center gap-2 px-3 py-2 text-small">
                <span className="w-4 font-mono-tabular text-muted">{i + 1}</span>
                <VendorMark provider={byId.get(id)?.provider ?? 'custom_openai'} size={24} />
                <span className="min-w-0 flex-1 font-medium text-ink">{nameOf(id)}</span>
                <button type="button" aria-label={`Move ${nameOf(id)} up`} disabled={i === 0} onClick={() => move(i, i - 1)} className={iconButton}>
                  <ArrowUp className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={`Move ${nameOf(id)} down`}
                  disabled={i === value.length - 1}
                  onClick={() => move(i, i + 1)}
                  className={iconButton}
                >
                  <ArrowDown className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${nameOf(id)}`}
                  onClick={() => onChange(value.filter((x) => x !== id))}
                  className={`${iconButton} hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad`}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <div
          data-testid="fallback-editor-global-hint"
          className="mb-2.5 rounded-xl border border-line bg-paper px-3 py-2.5 text-small"
        >
          <p className="font-medium text-ink">Using global error failover chain</p>
          {globalFallbackNames && globalFallbackNames.length > 0 ? (
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-mid">
              {globalFallbackNames.map((name, idx) => (
                <Fragment key={`${name}-${idx}`}>
                  {idx > 0 ? <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" /> : null}
                  <span className="font-medium text-plot">{name}</span>
                </Fragment>
              ))}
            </p>
          ) : (
            <p className="mt-0.5 text-caption text-muted">
              Add a backup below to customize this model, or set an org-wide chain.
            </p>
          )}
          <p className="mt-1.5 text-caption">
            <SafeRoutingLink>Manage routing &amp; fallbacks →</SafeRoutingLink>
          </p>
        </div>
      )}
      {value.length < 16 ? (
        <SearchableSelect
          id="model-add-fallback-select"
          testId="model-add-fallback-select"
          ariaLabel="Add a failover model"
          value=""
          placeholder={
            value.length === 0 ? 'Add custom backup for this model...' : 'Add another backup model...'
          }
          searchPlaceholder="Search backup models..."
          onChange={(nextId) => {
            if (nextId && !value.includes(nextId)) onChange([...value, nextId]);
          }}
          options={models
            .filter((m) => m.modelId !== model.modelId && !value.includes(m.modelId) && isModelSelectableForRouting(m))
            .map((m) => ({
              value: m.modelId,
              label: `${m.displayName} (${formatTierLabel(m.tier)})`,
              searchText: `${m.modelId} ${m.provider}`,
            }))}
        />
      ) : null}
    </DrawerSection>
  );
}

import type { ReactNode } from 'react';
import { CircleAlert, Info, RefreshCw } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { InfoButton } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import type { Tone } from '../../ui/tones';
import { readinessName, readinessText } from './modelText';
import type { ModelCatalogState } from './useModelCatalog';

function Notice({ tone, title, children, action, testId }: { tone: Tone; title?: string; children?: ReactNode; action: ReactNode; testId?: string }) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="anim-rise flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-line bg-card px-4 py-3 shadow-[var(--elevation-card)]"
    >
      <IconTile icon={tone === 'plain' ? Info : CircleAlert} tone={tone} size="sm" />
      <div className="min-w-0 flex-1 basis-60 text-small text-mid">
        {title ? <p className="text-body font-semibold text-ink">{title}</p> : null}
        {children}
      </div>
      {action}
    </div>
  );
}

/** Only shown when something about the catalog needs a look. */
export function CatalogNotices({ catalog }: { catalog: ModelCatalogState }) {
  const { drifted, canManage, readiness, refreshing, reload, syncAll, syncingAll } = catalog;
  const failures = (readiness?.checks ?? []).filter((c) => c.status === 'fail');
  const warnings = (readiness?.checks ?? []).filter((c) => c.status === 'warn');
  const recheck = (
    <button type="button" onClick={() => void reload()} disabled={refreshing} className="ledger-btn-secondary">
      <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
      {refreshing ? 'Checking…' : 'Check again'}
    </button>
  );
  return (
    <>
      {drifted.length > 0 && canManage ? (
        <Notice
          tone="warn"
          title={`The gateway does not know ${pluralize(drifted.length, 'model')} yet`}
          action={
            <button
              type="button"
              id="btn-sync-all-drifted"
              data-testid="btn-sync-all-drifted"
              disabled={syncingAll}
              onClick={() => void syncAll()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={cn('size-3.5', syncingAll && 'animate-spin')} aria-hidden="true" />
              {syncingAll ? 'Sending…' : 'Send all'}
            </button>
          }
        />
      ) : null}
      {failures.length > 0 ? (
        <Notice tone="bad" title={`${pluralize(failures.length, 'check')} failed`} testId="models-readiness-checks-panel" action={recheck}>
          <ul className="mt-1 space-y-1">
            {failures.map((c) => (
              <li key={c.id} data-testid={`models-readiness-check-${c.id}`}>
                <strong className="font-medium text-ink">{readinessName(c.id, c.label)}:</strong> {readinessText(c.id, c.detail, c.status)}
              </li>
            ))}
          </ul>
        </Notice>
      ) : warnings.length > 0 ? (
        <Notice tone="plain" testId="models-readiness-checks-panel" action={recheck}>
          <span className="flex flex-wrap items-center gap-x-1 text-body text-ink">
            {readinessText(warnings[0].id, warnings[0].detail, warnings[0].status)}
            {warnings.length > 1 ? (
              <span className="inline-flex items-center text-small text-mid">
                {pluralize(warnings.length - 1, 'more note')}
                <InfoButton
                  label="Other notes about the setup"
                  text={
                    <ul className="space-y-1.5">
                      {warnings.slice(1).map((c) => (
                        <li key={c.id}>
                          <b className="font-semibold text-ink">{readinessName(c.id, c.label)}:</b> {readinessText(c.id, c.detail, c.status)}
                        </li>
                      ))}
                    </ul>
                  }
                />
              </span>
            ) : null}
          </span>
        </Notice>
      ) : null}
    </>
  );
}

import { AlertCircle, RefreshCw } from 'lucide-react';

export function LoadingLedger({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading data">
      <div className="ledger-surface grid grid-cols-1 divide-y divide-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="space-y-2.5 p-5">
            <div className="h-3 w-24 animate-pulse rounded bg-surface-subtle" />
            <div className="h-7 w-32 animate-pulse rounded bg-surface-subtle" />
            <div className="h-2 w-full animate-pulse rounded bg-surface-subtle" />
          </div>
        ))}
      </div>
      <div className="ledger-surface overflow-hidden">
        <div className="border-b border-border bg-surface-subtle px-4 py-3">
          <div className="h-3 w-48 animate-pulse rounded bg-border/60" />
        </div>
        <div className="divide-y divide-border">
          {Array.from({ length: rows }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 px-4 py-3.5">
              <div className="h-3.5 w-44 animate-pulse rounded bg-surface-subtle" />
              <div className="h-3.5 flex-1 animate-pulse rounded bg-surface-subtle" />
              <div className="h-3.5 w-24 animate-pulse rounded bg-surface-subtle" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  title = 'Unable to reach Control Plane API',
}: {
  message: string;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <div
      role="alert"
      data-testid="error-banner"
      className="ledger-surface flex flex-col items-start justify-between gap-4 border-status-blocked-border bg-status-blocked-bg/50 p-5 sm:flex-row sm:items-center"
    >
      <div className="flex items-start gap-3">
        <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-status-blocked" />
        <div>
          <h3 className="text-sm font-semibold text-ink-primary">{title}</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">{message}</p>
        </div>
      </div>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          data-testid="error-retry-btn"
          className="ledger-btn-secondary shrink-0"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <p className="text-sm font-medium text-ink-primary">{title}</p>
      <p className="mt-1 max-w-md text-xs leading-relaxed text-ink-muted">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

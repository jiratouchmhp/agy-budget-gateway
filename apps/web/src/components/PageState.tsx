import { AlertCircle } from 'lucide-react';
import { RefreshCwIcon } from './icons/ShadcnIcons';

export function LoadingLedger({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading data">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="ledger-surface space-y-3 p-6">
            <div className="h-3.5 w-28 animate-pulse rounded-md bg-well" />
            <div className="h-8 w-36 animate-pulse rounded-md bg-blue-1/60" />
            <div className="h-2 w-full animate-pulse rounded-full bg-well" />
          </div>
        ))}
      </div>
      <div className="ledger-surface overflow-hidden">
        <div className="border-b border-line bg-well/60 px-5 py-3.5">
          <div className="h-3.5 w-48 animate-pulse rounded-md bg-line" />
        </div>
        <div className="divide-y divide-line">
          {Array.from({ length: rows }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 px-5 py-3.5">
              <div className="h-3.5 w-44 animate-pulse rounded-md bg-well" />
              <div className="h-3.5 flex-1 animate-pulse rounded-md bg-well" />
              <div className="h-3.5 w-24 animate-pulse rounded-md bg-blue-1/50" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function deriveErrorBannerTitle(message: string): string {
  const text = (message ?? '').trim();
  if (!text) return 'Could not load this view';
  if (/\b404\b|not found|does not exist|not enrolled/i.test(text)) {
    return 'Not found';
  }
  if (
    /\b(401|403)\b|forbidden|unauthorized|permission|access denied|insufficient|session expired/i.test(
      text,
    )
  ) {
    return 'Access restricted';
  }
  if (/\b400\b|invalid request|bad request|validation/i.test(text)) {
    return 'Invalid request';
  }
  if (
    /\b(502|503|504)\b|failed to fetch|networkerror|network error|econnrefused|timed out|timeout|unreachable/i.test(
      text,
    )
  ) {
    return 'Could not reach the server';
  }
  return 'Could not load this view';
}

export function ErrorBanner({
  message,
  onRetry,
  title,
}: {
  message: string;
  onRetry?: () => void;
  title?: string;
}) {
  const resolvedTitle = title ?? deriveErrorBannerTitle(message);
  return (
    <div
      role="alert"
      data-testid="error-banner"
      className="ledger-surface flex flex-col items-start justify-between gap-4 border-status-blocked-border bg-status-blocked-bg/50 p-5 sm:flex-row sm:items-center"
    >
      <div className="flex items-start gap-3">
        <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-status-blocked" strokeWidth={1.75} aria-hidden="true" />
        <div>
          <h3 className="text-body font-semibold text-ink">{resolvedTitle}</h3>
          <p className="mt-0.5 text-small leading-relaxed text-mid">{message}</p>
        </div>
      </div>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          data-testid="error-retry-btn"
          className="ledger-btn-secondary shrink-0"
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          Try again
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
      <p className="text-body font-semibold text-ink">{title}</p>
      <p className="mt-1 max-w-md text-small leading-relaxed text-muted">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

import React from 'react';
import { AlertCircle, RotateCw } from 'lucide-react';
import { IconTile } from './ui/Chip';
import { EmptyArt } from './ui/EmptyArt';

export function LoadingLedger({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading data">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="ledger-surface space-y-3 p-6">
            <div className="h-3.5 w-28 animate-pulse rounded-lg bg-well" />
            <div className="h-8 w-36 animate-pulse rounded-lg bg-blue-1/60" />
            <div className="h-2 w-full animate-pulse rounded-full bg-well" />
          </div>
        ))}
      </div>
      <div className="ledger-surface overflow-hidden">
        <div className="border-b border-line bg-well/60 px-5 py-3.5">
          <div className="h-3.5 w-48 animate-pulse rounded-lg bg-line" />
        </div>
        <div className="divide-y divide-line">
          {Array.from({ length: rows }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 px-5 py-3.5">
              <div className="h-3.5 w-44 animate-pulse rounded-lg bg-well" />
              <div className="h-3.5 flex-1 animate-pulse rounded-lg bg-well" />
              <div className="h-3.5 w-24 animate-pulse rounded-lg bg-blue-1/50" />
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
        <IconTile icon={AlertCircle} tone="bad" />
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
          <RotateCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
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
  return <EmptyArt scene="list" title={title} detail={description} action={action} />;
}

const CHUNK_LOAD_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\w-]+ failed|Loading CSS chunk [\w-]+ failed/i;

/** Detects browser errors caused by stale split bundles after an application update. */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'ChunkLoadError' || CHUNK_LOAD_ERROR_RE.test(error.message);
}

export interface PageErrorBoundaryProps {
  children: React.ReactNode;
  variant?: 'app' | 'page' | 'screen';
  title?: string;
  resetKey?: string;
  onReset?: () => void;
  onReload?: () => void;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface PageErrorBoundaryState {
  hasError: boolean;
  isChunkError: boolean;
}

/**
 * Catches unexpected rendering or lazy-chunk errors without exposing raw exception text or stack traces.
 */
export class PageErrorBoundary extends React.Component<
  PageErrorBoundaryProps,
  PageErrorBoundaryState
> {
  state: PageErrorBoundaryState = { hasError: false, isChunkError: false };

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { hasError: true, isChunkError: isChunkLoadError(error) };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.props.onError?.(error, info);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[PageErrorBoundary]', error, info.componentStack);
    }
  }

  componentDidUpdate(prevProps: PageErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, isChunkError: false });
    }
  }

  private handleReset = () => {
    this.setState({ hasError: false, isChunkError: false });
    this.props.onReset?.();
  };

  private handleReload = () => {
    if (this.props.onReload) {
      this.props.onReload();
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const { variant = 'page', title } = this.props;
    const isChunk = this.state.isChunkError;
    const heading = isChunk
      ? 'This screen needs a reload'
      : (title ??
        (variant === 'app'
          ? 'The console stopped working'
          : variant === 'screen'
            ? 'This screen stopped working'
            : 'This page stopped working'));
    const body = isChunk
      ? 'A newer version of this app may have been released while your tab was open. Nothing was changed. Reload the page to load the latest files.'
      : 'Nothing was changed. Try loading again or reload the page. If the problem keeps happening, contact your administrator.';

    const card = (
      <div
        role="alert"
        data-testid={isChunk ? 'chunk-load-error-boundary' : 'page-error-boundary'}
        className="ledger-surface p-6"
      >
        <div className="flex items-start gap-3">
          <IconTile icon={AlertCircle} tone="bad" />
          <div className="min-w-0">
            <h1 className="text-title font-semibold text-ink">{heading}</h1>
            <p className="mt-1 max-w-[72ch] text-body text-mid">{body}</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {!isChunk ? (
                <button
                  type="button"
                  data-testid="error-boundary-retry"
                  onClick={this.handleReset}
                  className="ledger-btn-secondary"
                >
                  <RotateCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Try again
                </button>
              ) : null}
              <button
                type="button"
                data-testid="error-boundary-reload"
                onClick={this.handleReload}
                className={isChunk ? 'ledger-btn-primary' : 'ledger-btn-secondary'}
              >
                <RotateCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                Reload page
              </button>
            </div>
          </div>
        </div>
      </div>
    );

    if (variant === 'app' || variant === 'screen') {
      return (
        <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center bg-canvas px-6 py-10">
          {card}
        </div>
      );
    }
    return card;
  }
}

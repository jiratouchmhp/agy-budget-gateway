import { useCallback, useEffect, useRef, useState } from 'react';
import type { EvalRunDetail, EvalSuite, ModelCatalogEntry } from '@agy/shared';
import { getModels } from '../../../api/client';
import {
  cancelEvalRun,
  caseFilesOmitted,
  createTrialDetailCache,
  deleteEvalSuite,
  getEvalOverview,
  getEvalRunDetail,
  getEvalStarterTasks,
  getEvalSuite,
  isEvalRunActive,
  recheckEvalRun,
  resumeEvalRun,
  suiteNeedsFullCases,
  type EvalOverviewApiResponse,
  type EvalStarterTasksResponse,
  type EvalTrialDetail,
  type TrialDetailCache,
} from '../../../api/evals';
import { useToast } from '../../ToastProvider';

export const POLL_MS = 5000;

const DEFAULT_EVAL_PATH = '/models/evaluations';

/** Reads the requested evaluation run ID from `?run=` (preferred) or legacy `?evalRun=`. */
export function readRunIdFromSearch(search: string, fallbackEvalRun?: string | null): string | null {
  const sp = new URLSearchParams(search);
  const fromRun = sp.get('run')?.trim();
  if (fromRun) return fromRun;
  const fromEvalRun = sp.get('evalRun')?.trim();
  if (fromEvalRun) return fromEvalRun;
  return fallbackEvalRun?.trim() || null;
}

/** Builds a shareable absolute URL containing `?run=<runId>` while preserving other query filters. */
export function buildRunShareUrl(runId: string, href?: string): string {
  const fallbackOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost';
  const fallbackPath =
    typeof window !== 'undefined' && window.location?.pathname
      ? window.location.pathname
      : DEFAULT_EVAL_PATH;
  const fallbackSearch =
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? window.location.search
      : '';
  const base =
    href ??
    (typeof window !== 'undefined' && typeof window.location?.href === 'string' && window.location.href
      ? window.location.href
      : `${fallbackOrigin}${fallbackPath}${fallbackSearch}`);
  const url = new URL(base, fallbackOrigin);
  url.searchParams.set('run', runId);
  url.searchParams.delete('evalRun');
  return url.toString();
}

/** Syncs `?run=<runId>` via the supplied router callback, falling back to `history.replaceState` outside RouterProvider. */
export function syncRunIdInUrl(runId: string | null, onSync?: (runId: string | null) => void): void {
  if (onSync) {
    onSync(runId);
    return;
  }
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') {
    return;
  }
  const origin = window.location.origin || 'http://localhost';
  const pathname = window.location.pathname || DEFAULT_EVAL_PATH;
  const search = typeof window.location.search === 'string' ? window.location.search : '';
  const hash = typeof window.location.hash === 'string' ? window.location.hash : '';
  const prev = `${pathname}${search}${hash}`;
  const url = new URL(prev, origin);
  if (runId) {
    url.searchParams.set('run', runId);
    url.searchParams.delete('evalRun');
  } else {
    url.searchParams.delete('run');
    url.searchParams.delete('evalRun');
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (next === prev) return;
  window.history.replaceState(null, '', next);
}

const reason = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

/** Something on the page still changes: attempts are running, or saved answers are being tested again. */
const isMoving = (run: EvalRunDetail) => isEvalRunActive(run.status) || run.trials.some((t) => t.recheckState);

const COULD_NOT = {
  cancel: 'Could not cancel the run',
  resume: 'Could not continue the run',
  recheck: 'Could not test the answers again',
} as const;

/** Loads the page, follows a run while it is going, and holds what a person can do to it. */
export function useEvaluations({
  initialOverview,
  initialRun,
  initialCompareRun = null,
  initialModels,
  requestedRunId,
  onSyncRunId,
}: {
  initialOverview: EvalOverviewApiResponse | null;
  initialRun: EvalRunDetail | null;
  initialCompareRun?: EvalRunDetail | null;
  initialModels: readonly ModelCatalogEntry[];
  requestedRunId: string | null;
  /** Optional router-backed URL sync (keeps `route.params.run` aligned with `?run=`). */
  onSyncRunId?: (runId: string | null) => void;
}) {
  const { pushToast } = useToast();
  const [overview, setOverview] = useState(initialOverview);
  const [run, setRun] = useState<EvalRunDetail | null>(initialRun ?? initialOverview?.latestRunDetail ?? null);
  const [compareRunId, setCompareRunId] = useState<string | null>(initialCompareRun?.runId ?? null);
  const [compareRun, setCompareRun] = useState<EvalRunDetail | null>(initialCompareRun);
  const [comparing, setComparing] = useState(false);
  const [models, setModels] = useState(initialModels);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState<keyof typeof COULD_NOT | null>(null);
  const shown = useRef(run?.runId ?? null);
  shown.current = run?.runId ?? null;
  const openReqRef = useRef(0);
  const compareRunIdRef = useRef(compareRunId);
  compareRunIdRef.current = compareRunId;
  const compareReqRef = useRef(0);
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const requestedRunIdRef = useRef(requestedRunId);
  requestedRunIdRef.current = requestedRunId;
  const onSyncRunIdRef = useRef(onSyncRunId);
  onSyncRunIdRef.current = onSyncRunId;
  const trialCacheRef = useRef<TrialDetailCache | null>(null);
  if (!trialCacheRef.current) trialCacheRef.current = createTrialDetailCache();
  const inFlightSuitesRef = useRef(new Map<string, Promise<EvalSuite>>());
  const inFlightStarterRef = useRef<Promise<EvalStarterTasksResponse> | null>(null);

  const fail = useCallback(
    (title: string, err: unknown) => pushToast({ variant: 'error', title, description: reason(err) }),
    [pushToast],
  );

  const clearComparison = useCallback(() => {
    compareReqRef.current += 1;
    compareRunIdRef.current = null;
    setCompareRunId(null);
    setCompareRun(null);
    setComparing(false);
  }, []);

  /** Puts a newer copy of a run on the page and in the list, preserving cached attempt payloads. */
  const keep = useCallback(
    (detail: EvalRunDetail) => {
      const merged = trialCacheRef.current!.applyToRun(detail);
      if (shown.current !== merged.runId) {
        openReqRef.current += 1;
        setOpening(false);
      }
      shown.current = merged.runId;
      setRun(merged);
      syncRunIdInUrl(merged.runId, onSyncRunIdRef.current);
      if (compareRunIdRef.current === merged.runId) clearComparison();
      setOverview((prev) => {
        if (!prev) return prev;
        const known = prev.recentRuns.some((r) => r.runId === merged.runId);
        return {
          ...prev,
          latestRunDetail:
            prev.latestRunDetail?.runId === merged.runId ? merged : prev.latestRunDetail,
          recentRuns: known
            ? prev.recentRuns.map((r) => (r.runId === merged.runId ? merged : r))
            : [merged, ...prev.recentRuns],
        };
      });
    },
    [clearComparison],
  );

  const open = useCallback(
    async (id: string) => {
      if (!id) return;
      if (id === shown.current) {
        openReqRef.current += 1;
        setOpening(false);
        return;
      }
      const req = ++openReqRef.current;
      setOpening(true);
      try {
        const detail = await getEvalRunDetail(id);
        if (openReqRef.current !== req) return;
        const merged = trialCacheRef.current!.applyToRun(detail);
        shown.current = merged.runId;
        setRun(merged);
        syncRunIdInUrl(merged.runId, onSyncRunIdRef.current);
        if (compareRunIdRef.current === merged.runId) clearComparison();
      } catch (err) {
        if (openReqRef.current !== req) return;
        fail('Could not open this run', err);
      } finally {
        if (openReqRef.current === req) setOpening(false);
      }
    },
    [clearComparison, fail],
  );

  const refreshRun = useCallback(async () => {
    const currentId = shown.current;
    if (!currentId) return;
    try {
      const detail = await getEvalRunDetail(currentId);
      if (shown.current !== currentId) return;
      keep(detail);
    } catch {
      // Leave the current run visible when a background refresh fails.
    }
  }, [keep]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const targetRunId = requestedRunIdRef.current;
      const [next, catalog] = await Promise.all([
        getEvalOverview(),
        getModels().catch(() => [] as ModelCatalogEntry[]),
      ]);
      const wanted =
        targetRunId && targetRunId !== next.latestRunDetail?.runId
          ? await getEvalRunDetail(targetRunId).catch(() => null)
          : null;
      const cache = trialCacheRef.current!;
      const hydratedOverview: EvalOverviewApiResponse = next.latestRunDetail
        ? { ...next, latestRunDetail: cache.applyToRun(next.latestRunDetail) }
        : next;
      const hydratedWanted = wanted ? cache.applyToRun(wanted) : null;
      const chosen = hydratedWanted ?? hydratedOverview.latestRunDetail;
      setOverview(hydratedOverview);
      setModels(catalog);
      shown.current = chosen?.runId ?? null;
      setRun(chosen);
      if (chosen) syncRunIdInUrl(chosen.runId, onSyncRunIdRef.current);
    } catch (err) {
      setError(reason(err));
    }
  }, []);

  const didLoadRef = useRef(false);
  useEffect(() => {
    if (initialOverview === null && !didLoadRef.current) {
      didLoadRef.current = true;
      void load();
    }
  }, [initialOverview, load]);

  const prevRequestedRunIdRef = useRef(requestedRunId);
  useEffect(() => {
    const prev = prevRequestedRunIdRef.current;
    prevRequestedRunIdRef.current = requestedRunId;
    if (
      requestedRunId &&
      requestedRunId !== prev &&
      overviewRef.current !== null &&
      requestedRunId !== shown.current
    ) {
      void open(requestedRunId);
    }
  }, [requestedRunId, open]);

  const runId = run?.runId ?? null;
  useEffect(() => {
    if (runId) syncRunIdInUrl(runId, onSyncRunIdRef.current);
  }, [runId]);

  const active = run !== null && isMoving(run);
  useEffect(() => {
    if (!runId || !active) return;
    let stopped = false;
    let waiting = false;
    const timer = setInterval(async () => {
      if (waiting || document.visibilityState === 'hidden') return;
      waiting = true;
      try {
        const detail = await getEvalRunDetail(runId);
        if (stopped || shown.current !== runId) return;
        keep(detail);
        if (!isMoving(detail)) {
          // The new prices help estimate the next run.
          const next = await getEvalOverview().catch(() => null);
          if (!stopped && next) setOverview(next);
        }
      } catch {
        // The next tick tries again.
      } finally {
        waiting = false;
      }
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [runId, active, keep]);

  const compare = useCallback(
    async (id: string | null) => {
      const nextId = id?.trim() || null;
      if (!nextId || nextId === shown.current) {
        clearComparison();
        return;
      }
      const req = ++compareReqRef.current;
      compareRunIdRef.current = nextId;
      setCompareRunId(nextId);
      setComparing(true);
      try {
        const detail = await getEvalRunDetail(nextId);
        if (compareReqRef.current !== req || shown.current === nextId) return;
        setCompareRun(trialCacheRef.current!.applyToRun(detail));
      } catch (err) {
        if (compareReqRef.current !== req) return;
        compareRunIdRef.current = null;
        setCompareRunId(null);
        setCompareRun(null);
        fail('Could not load run to compare', err);
      } finally {
        if (compareReqRef.current === req) setComparing(false);
      }
    },
    [clearComparison, fail],
  );

  async function act(kind: keyof typeof COULD_NOT, maxBudgetUsd?: number) {
    if (!runId) return;
    setBusy(kind);
    try {
      if (kind === 'resume') {
        const nextCap =
          typeof maxBudgetUsd === 'number' && Number.isFinite(maxBudgetUsd) ? maxBudgetUsd : undefined;
        await resumeEvalRun(runId, nextCap);
      } else if (kind === 'cancel') {
        await cancelEvalRun(runId);
      } else {
        await recheckEvalRun(runId);
      }
      keep(await getEvalRunDetail(runId));
    } catch (err) {
      fail(COULD_NOT[kind], err);
    } finally {
      setBusy(null);
    }
  }

  async function removeSuite(suiteId: string): Promise<boolean> {
    try {
      const res = await deleteEvalSuite(suiteId);
      setOverview((prev) => prev && { ...prev, suites: prev.suites.filter((s) => s.suiteId !== suiteId) });
      pushToast({ variant: 'success', title: res.archived ? 'Task set hidden' : 'Task set deleted' });
      return true;
    } catch (err) {
      fail('Could not remove the task set', err);
      return false;
    }
  }

  function saveSuite(suite: EvalSuite) {
    setOverview((prev) => {
      if (!prev) return prev;
      const exists = prev.suites.some((s) => s.suiteId === suite.suiteId);
      return {
        ...prev,
        suites: exists
          ? prev.suites.map((s) => (s.suiteId === suite.suiteId ? suite : s))
          : [suite, ...prev.suites],
      };
    });
  }

  /** Fetches a single attempt's full diff, output text, and turns on demand and caches it for instant reopen. */
  const loadTrialDetail = useCallback(async (targetRunId: string, trialId: string): Promise<EvalTrialDetail> => {
    const cache = trialCacheRef.current!;
    const loaded = await cache.load(targetRunId, trialId);
    setRun((prev) => (prev && prev.runId === targetRunId ? cache.applyToRun(prev, loaded) : prev));
    setOverview((prev) =>
      prev?.latestRunDetail?.runId === targetRunId
        ? { ...prev, latestRunDetail: cache.applyToRun(prev.latestRunDetail, loaded) }
        : prev,
    );
    return loaded;
  }, []);

  /** Fetches full redacted cases for a saved suite when the overview list omitted its files. */
  const ensureSuiteLoaded = useCallback(async (suiteId: string): Promise<EvalSuite> => {
    const existing = overviewRef.current?.suites.find((s) => s.suiteId === suiteId);
    if (existing && !suiteNeedsFullCases(existing)) return existing;
    const pending = inFlightSuitesRef.current.get(suiteId);
    if (pending) return pending;
    const promise = getEvalSuite(suiteId)
      .then((full) => {
        saveSuite(full);
        return full;
      })
      .finally(() => {
        inFlightSuitesRef.current.delete(suiteId);
      });
    inFlightSuitesRef.current.set(suiteId, promise);
    return promise;
  }, []);

  /** Fetches full redacted starter tasks (including workspace files) once when omitted from overview. */
  const ensureStarterTasksLoaded = useCallback(async (): Promise<EvalStarterTasksResponse | null> => {
    const current = overviewRef.current;
    if (!current?.starterKitCases?.some(caseFilesOmitted)) return null;
    if (inFlightStarterRef.current) return inFlightStarterRef.current;
    const promise = getEvalStarterTasks()
      .then((res) => {
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                starterSuiteName: res.starterSuiteName,
                starterKitCaseCount: res.starterKitCaseCount,
                starterKitCases: res.starterKitCases,
              }
            : prev,
        );
        return res;
      })
      .finally(() => {
        inFlightStarterRef.current = null;
      });
    inFlightStarterRef.current = promise;
    return promise;
  }, []);

  function saveExplanation(trialId: string, explanation: string) {
    if (shown.current) {
      trialCacheRef.current!.patchExplanation(shown.current, trialId, explanation);
    }
    setRun(
      (prev) =>
        prev && { ...prev, trials: prev.trials.map((t) => (t.trialId === trialId ? { ...t, explanation } : t)) },
    );
  }

  return {
    overview,
    setOverview,
    run,
    compareRunId,
    compareRun,
    comparing,
    models,
    error,
    opening,
    busy,
    load,
    refreshRun,
    keep,
    open,
    compare,
    clearComparison,
    cancel: () => act('cancel'),
    resume: (maxBudgetUsd?: number) => act('resume', maxBudgetUsd),
    recheck: () => act('recheck'),
    removeSuite,
    saveSuite,
    saveExplanation,
    loadTrialDetail,
    ensureSuiteLoaded,
    ensureStarterTasksLoaded,
  };
}

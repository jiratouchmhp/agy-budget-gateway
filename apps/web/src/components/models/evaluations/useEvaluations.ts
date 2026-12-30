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
  initialModels,
  requestedRunId,
}: {
  initialOverview: EvalOverviewApiResponse | null;
  initialRun: EvalRunDetail | null;
  initialModels: readonly ModelCatalogEntry[];
  requestedRunId: string | null;
}) {
  const { pushToast } = useToast();
  const [overview, setOverview] = useState(initialOverview);
  const [run, setRun] = useState<EvalRunDetail | null>(initialRun ?? initialOverview?.latestRunDetail ?? null);
  const [models, setModels] = useState(initialModels);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState<keyof typeof COULD_NOT | null>(null);
  const shown = useRef(run?.runId ?? null);
  shown.current = run?.runId ?? null;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const trialCacheRef = useRef<TrialDetailCache | null>(null);
  if (!trialCacheRef.current) trialCacheRef.current = createTrialDetailCache();
  const inFlightSuitesRef = useRef(new Map<string, Promise<EvalSuite>>());
  const inFlightStarterRef = useRef<Promise<EvalStarterTasksResponse> | null>(null);

  const fail = useCallback(
    (title: string, err: unknown) => pushToast({ variant: 'error', title, description: reason(err) }),
    [pushToast],
  );

  /** Puts a newer copy of a run on the page and in the list, preserving cached attempt payloads. */
  const keep = useCallback((detail: EvalRunDetail) => {
    const merged = trialCacheRef.current!.applyToRun(detail);
    setRun(merged);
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
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [next, catalog] = await Promise.all([
        getEvalOverview(),
        getModels().catch(() => [] as ModelCatalogEntry[]),
      ]);
      const wanted =
        requestedRunId && requestedRunId !== next.latestRunDetail?.runId
          ? await getEvalRunDetail(requestedRunId).catch(() => null)
          : null;
      const cache = trialCacheRef.current!;
      const hydratedOverview: EvalOverviewApiResponse = next.latestRunDetail
        ? { ...next, latestRunDetail: cache.applyToRun(next.latestRunDetail) }
        : next;
      const hydratedWanted = wanted ? cache.applyToRun(wanted) : null;
      setOverview(hydratedOverview);
      setModels(catalog);
      setRun(hydratedWanted ?? hydratedOverview.latestRunDetail);
    } catch (err) {
      setError(reason(err));
    }
  }, [requestedRunId]);

  useEffect(() => {
    if (initialOverview === null) void load();
  }, [initialOverview, load]);

  const runId = run?.runId ?? null;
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
          if (next) setOverview(next);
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

  async function open(id: string) {
    if (!id || id === runId) return;
    setOpening(true);
    try {
      const detail = await getEvalRunDetail(id);
      setRun(trialCacheRef.current!.applyToRun(detail));
    } catch (err) {
      fail('Could not open this run', err);
    } finally {
      setOpening(false);
    }
  }

  async function act(kind: keyof typeof COULD_NOT) {
    if (!runId) return;
    setBusy(kind);
    try {
      await { cancel: cancelEvalRun, resume: resumeEvalRun, recheck: recheckEvalRun }[kind](runId);
      keep(await getEvalRunDetail(runId));
    } catch (err) {
      fail(COULD_NOT[kind], err);
    } finally {
      setBusy(null);
    }
  }

  async function removeSuite(suiteId: string) {
    try {
      await deleteEvalSuite(suiteId);
      setOverview((prev) => prev && { ...prev, suites: prev.suites.filter((s) => s.suiteId !== suiteId) });
      pushToast({ variant: 'success', title: 'Task set deleted' });
    } catch (err) {
      fail('Could not delete the task set', err);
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
    models,
    error,
    opening,
    busy,
    load,
    keep,
    open,
    cancel: () => act('cancel'),
    resume: () => act('resume'),
    recheck: () => act('recheck'),
    removeSuite,
    saveSuite,
    saveExplanation,
    loadTrialDetail,
    ensureSuiteLoaded,
    ensureStarterTasksLoaded,
  };
}

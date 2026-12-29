import { useCallback, useEffect, useRef, useState } from 'react';
import type { EvalRunDetail, EvalSuite, ModelCatalogEntry } from '@agy/shared';
import { getModels } from '../../../api/client';
import {
  cancelEvalRun,
  deleteEvalSuite,
  getEvalOverview,
  getEvalRunDetail,
  isEvalRunActive,
  recheckEvalRun,
  resumeEvalRun,
  type EvalOverviewApiResponse,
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

  const fail = useCallback(
    (title: string, err: unknown) => pushToast({ variant: 'error', title, description: reason(err) }),
    [pushToast],
  );

  /** Puts a newer copy of a run on the page and in the list. */
  const keep = useCallback((detail: EvalRunDetail) => {
    setRun(detail);
    setOverview((prev) => {
      if (!prev) return prev;
      const known = prev.recentRuns.some((r) => r.runId === detail.runId);
      return {
        ...prev,
        recentRuns: known
          ? prev.recentRuns.map((r) => (r.runId === detail.runId ? detail : r))
          : [detail, ...prev.recentRuns],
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
      setOverview(next);
      setModels(catalog);
      setRun(wanted ?? next.latestRunDetail);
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
      setRun(await getEvalRunDetail(id));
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
    setOverview(
      (prev) => prev && { ...prev, suites: [suite, ...prev.suites.filter((s) => s.suiteId !== suite.suiteId)] },
    );
  }

  function saveExplanation(trialId: string, explanation: string) {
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
  };
}

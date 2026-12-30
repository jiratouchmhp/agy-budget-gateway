import { useEffect, useMemo, useState } from 'react';
import type { CreateEvalCaseInput, EvalSuite, EvalTaskSet } from '@agy/shared';
import { getEvalSuite, type EvalOverviewApiResponse } from '../../../api/evals';
import { useToast } from '../../ToastProvider';
import type { LogSource, LogTasks } from './LogTasksPanel';
import { sameTasks, toDraft, type TaskDraft } from './launcherModel';

/** A ready-made set, or the person's own mix of tasks. */
export type LaunchSet = EvalTaskSet | 'own';

export interface TaskGroup {
  tasks: TaskDraft[];
  /** As typed. Empty until somebody gives the set a name. */
  name: string;
  /** Set while these are exactly the tasks of a saved set, so that set is used and not copied. */
  suiteId: string | null;
  /** Where past work came from, and why the person needed to see it. */
  logs: { source: LogSource; accessReason: string } | null;
  /** Holds redacted prompts, so models outside Google Cloud need a confirmation. */
  hasPrompts: boolean;
}

const READY_MADE = ['full', 'quick'] as const;

const group = (tasks: readonly CreateEvalCaseInput[], name: string): TaskGroup => ({
  tasks: tasks.map((t) => toDraft(t)),
  name,
  suiteId: null,
  logs: null,
  hasPrompts: false,
});

/** True when a list is a ready-made set that nobody changed. */
const isWhole = (tasks: readonly TaskDraft[], set: readonly TaskDraft[]) =>
  set.length > 0 &&
  tasks.length === set.length &&
  tasks.every((t, i) => t.localId === set[i].localId && t.selected && !t.edited);

/** Holds the tasks of the next run: a ready-made set, a saved set, or a mix that is saved when the run starts. */
export function useLaunchTasks({
  overview,
  initialSuiteId,
  initialTaskSet,
}: {
  overview: EvalOverviewApiResponse & { starterSuiteName?: string };
  initialSuiteId: string | null;
  initialTaskSet: EvalTaskSet | null;
}) {
  const { pushToast } = useToast();
  const starterName = overview.starterSuiteName || 'Starter tasks';
  const [ready, setReady] = useState(() => {
    const cases = overview.starterKitCases ?? [];
    return {
      full: group(cases.filter((c) => c.taskSet !== 'quick'), starterName),
      quick: group(cases.filter((c) => c.taskSet === 'quick'), 'Quick check'),
    };
  });

  /** The overview lists most saved sets without their tasks. */
  function loaded(suiteId: string): EvalSuite | null {
    const isFull = (cases: EvalSuite['cases']) =>
      Boolean(cases?.length) &&
      !cases!.some((c) => (c as { filesOmitted?: boolean }).filesOmitted);
    const fromSuites = overview.suites.find((s) => s.suiteId === suiteId && isFull(s.cases));
    if (fromSuites) return fromSuites;
    const latest = overview.latestRunDetail;
    const latestLight = Boolean((latest as { isLightweight?: boolean } | null)?.isLightweight);
    if (latest?.suiteId === suiteId && !latestLight && isFull(latest.cases)) {
      return { ...latest.suite, cases: latest.cases };
    }
    return null;
  }

  /** A saved set that equals a ready-made one opens as that, so the run gets its newest hidden tests. */
  function place(suite: EvalSuite): { set: LaunchSet; own: TaskGroup | null } {
    const cases = [...(suite.cases ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
    const same = READY_MADE.find((k) => sameTasks(cases, ready[k].tasks));
    if (same) return { set: same, own: null };
    return {
      set: 'own',
      own: {
        ...group(cases, suite.name),
        suiteId: suite.suiteId,
        logs: suite.sourceMode === 'scratch' ? null : { source: suite.sourceMode, accessReason: '' },
        hasPrompts: suite.containsSocPrompt || suite.sourceMode === 'logs_soc',
      },
    };
  }

  const [first] = useState((): { set: LaunchSet; own: TaskGroup | null; opening: string | null } => {
    const wanted = initialTaskSet ? null : initialSuiteId;
    const suite = wanted ? loaded(wanted) : null;
    if (suite) return { ...place(suite), opening: null };
    if (initialTaskSet === 'quick' && ready.quick.tasks.length > 0) return { set: 'quick', own: null, opening: null };
    return ready.full.tasks.length > 0
      ? { set: 'full', own: null, opening: wanted }
      : { set: 'own', own: group([], ''), opening: wanted };
  });
  const [set, setSet] = useState(first.set);
  const [own, setOwn] = useState(first.own);
  /** The saved set whose tasks are on their way. */
  const [opening, setOpening] = useState(first.opening);

  const current = set === 'own' ? (own ?? ready.full) : ready[set];
  const chosen = useMemo(() => current.tasks.filter((t) => t.selected), [current.tasks]);

  async function open(suiteId: string) {
    setOpening(suiteId);
    try {
      const next = place(loaded(suiteId) ?? (await getEvalSuite(suiteId)));
      setOwn((prev) => next.own ?? prev);
      setSet(next.set);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not open the saved tasks',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setOpening(null);
    }
  }

  // The launcher was opened for a saved set whose tasks are not here yet.
  useEffect(() => {
    if (first.opening) void open(first.opening);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Any change makes this a set of its own, unless it ends up as a whole ready-made set again. */
  function edit(change: (tasks: TaskDraft[]) => TaskDraft[]) {
    const tasks = change(current.tasks);
    const whole = READY_MADE.find((k) => isWhole(tasks, ready[k].tasks));
    if (whole) {
      setOwn(null);
      setSet(whole);
      return;
    }
    setOwn({ ...current, name: set === 'own' ? current.name : '', tasks, suiteId: null });
    setSet('own');
  }

  /** Changes the current group without making it another set. */
  function patch(change: (current: TaskGroup) => TaskGroup) {
    if (set === 'own') setOwn((prev) => prev && change(prev));
    else setReady((prev) => ({ ...prev, [set]: change(prev[set]) }));
  }

  const isPartOfFull =
    chosen.length > 0 && chosen.every((t) => !t.edited && ready.full.tasks.some((r) => r.localId === t.localId));

  return {
    set,
    /** Goes to a ready-made set, or back to the person's own mix. */
    choose: setSet,
    ready,
    own,
    current,
    chosen,
    opening,
    open,
    edit,
    /** Shows the result of a free check next to its task. */
    keepCheck: (localId: string, validation: TaskDraft['validation']) =>
      patch((g) => ({ ...g, tasks: g.tasks.map((t) => (t.localId === localId ? { ...t, validation } : t)) })),
    takeLogTasks: (from: LogTasks) => {
      setOwn({
        tasks: from.tasks,
        name: from.name,
        suiteId: null,
        logs: { source: from.source, accessReason: from.accessReason },
        hasPrompts: from.source === 'logs_soc',
      });
      setSet('own');
    },
    rename: (name: string) => patch((g) => ({ ...g, name, suiteId: null })),
    giveReason: (accessReason: string) => patch((g) => ({ ...g, logs: g.logs && { ...g.logs, accessReason } })),
    /** The set is saved now. Starting again after an error uses it instead of saving a second one. */
    keepSaved: (suiteId: string) => patch((g) => ({ ...g, suiteId })),
    /** What the set is called when it is saved. */
    name:
      current.name.trim() ||
      (isPartOfFull ? `${starterName}, ${chosen.length} of ${ready.full.tasks.length}` : 'Own tasks'),
  };
}

export type LaunchTasks = ReturnType<typeof useLaunchTasks>;

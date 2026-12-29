import type { PipelineError } from './errors.ts';

export type ImportRecord = Record<string, unknown>;

export type Stage = 'setup' | 'process' | 'teardown';

export type PluginMode = 'callback' | 'async';

export type ErrorPolicy = 'stop' | 'continue';

export type Callback<T> = (err: unknown, result?: T) => void;

export interface TimerScheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PluginContext {
  pluginName: string;
  runId: string;
  state: Record<string, unknown>;
  signal: AbortSignal;
}

export interface ProcessContext extends PluginContext {
  recordIndex: number;
  attempt: number;
}

export interface CallbackPlugin {
  name: string;
  mode?: 'callback';
  retries?: number;
  retryDelayMs?: number;
  concurrency?: number;
  setup?(ctx: PluginContext, done: Callback<void>): void;
  process(record: ImportRecord, ctx: ProcessContext, done: Callback<ImportRecord | null>): void;
  teardown?(ctx: PluginContext, done: Callback<void>): void;
}

export interface AsyncPlugin {
  name: string;
  mode?: 'async';
  retries?: number;
  retryDelayMs?: number;
  concurrency?: number;
  setup?(ctx: PluginContext): Promise<void> | void;
  process(record: ImportRecord, ctx: ProcessContext): Promise<ImportRecord | null> | ImportRecord | null;
  teardown?(ctx: PluginContext): Promise<void> | void;
}

export interface LegacyPlugin {
  name: string;
  retries?: number;
  retryDelayMs?: number;
  concurrency?: number;
  setup?(ctx: { pluginName: string; state: Record<string, unknown> }, done: Callback<void>): void;
  process(
    record: ImportRecord,
    ctx: { pluginName: string; state: Record<string, unknown> },
    done: Callback<ImportRecord | null>,
  ): void;
  teardown?(ctx: { pluginName: string; state: Record<string, unknown> }, done: Callback<void>): void;
}

export type Plugin = CallbackPlugin | AsyncPlugin | LegacyPlugin;

export type WarningReason = 'duplicate-callback' | 'late-settlement';

export interface PipelineWarning {
  plugin: string;
  stage: Stage;
  recordIndex: number | null;
  reason: WarningReason;
  error?: unknown;
}

export interface PipelineOptions {
  concurrency?: number;
  onError?: ErrorPolicy;
  stepTimeoutMs?: number | null;
  runTimeoutMs?: number | null;
  teardownTimeoutMs?: number | null;
  keyField?: string | null;
  scheduler?: TimerScheduler;
  onWarning?: (warning: PipelineWarning) => void;
}

export interface RunOptions {
  signal?: AbortSignal;
  concurrency?: number;
  onError?: ErrorPolicy;
  stepTimeoutMs?: number | null;
  runTimeoutMs?: number | null;
  teardownTimeoutMs?: number | null;
  keyField?: string | null;
  onItem?: (item: ItemResult) => void;
}

export type RunStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out';

export type ItemStatus = 'ok' | 'skipped' | 'error' | 'cancelled' | 'timed_out';

export interface ItemResult {
  index: number;
  status: ItemStatus;
  record: ImportRecord | null;
  error?: PipelineError;
  plugin?: string;
}

export interface StageFailure {
  plugin: string;
  stage: 'setup' | 'teardown';
  error: PipelineError;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  items: ItemResult[];
  setupError: StageFailure | null;
  teardownErrors: StageFailure[];
  warnings: PipelineWarning[];
}

export interface Pipeline {
  run(records: ImportRecord[], options?: RunOptions): Promise<RunResult>;
}

export interface CatalogSummary {
  imported: ImportRecord[];
  skipped: number;
}

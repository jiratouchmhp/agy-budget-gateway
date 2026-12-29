import type { Stage } from './types.ts';

export type PipelineErrorCode =
  | 'INVALID_CONFIG'
  | 'PLUGIN_ERROR'
  | 'STEP_TIMEOUT'
  | 'RUN_TIMEOUT'
  | 'CANCELLED';

export interface PipelineErrorDetails {
  plugin?: string;
  stage?: Stage;
  recordIndex?: number;
  cause?: unknown;
}

export class PipelineError extends Error {
  readonly code: PipelineErrorCode;
  readonly plugin?: string;
  readonly stage?: Stage;
  readonly recordIndex?: number;
  override readonly cause?: unknown;

  constructor(code: PipelineErrorCode, message: string, details: PipelineErrorDetails = {}) {
    super(message);
    this.name = 'PipelineError';
    this.code = code;
    if (details.plugin !== undefined) this.plugin = details.plugin;
    if (details.stage !== undefined) this.stage = details.stage;
    if (details.recordIndex !== undefined) this.recordIndex = details.recordIndex;
    if ('cause' in details) this.cause = details.cause;
  }
}

export function wrapPluginError(
  err: unknown,
  details: { plugin: string; stage: Stage; recordIndex?: number },
): PipelineError {
  const message = err instanceof Error ? err.message : String(err);
  return new PipelineError('PLUGIN_ERROR', message, { ...details, cause: err });
}

/** Starts the Cloud Run job that runs evaluations. */

import type { FetchImpl } from './litellmClient.js';

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const SECRET_MANAGER_BASE_URL = 'https://secretmanager.googleapis.com/v1';
const JOB_NAME_RE = /^projects\/([a-z0-9.:-]+)\/locations\/[a-z0-9-]+\/jobs\/[a-z0-9-]+$/;
const FULL_SECRET_RE = /^projects\/([a-z0-9.:-]+)\/secrets\/(agy-[A-Za-z0-9_-]{1,251})$/;
const SHORT_SECRET_RE = /^agy-[A-Za-z0-9_-]{1,251}$/;
const SECRET_VERSION_RE =
  /^(projects\/[a-z0-9.:-]+\/secrets\/agy-[A-Za-z0-9_-]{1,251})\/versions\/([0-9]+)$/;

export type EvalRunTokenDelivery = 'secret_key_ref' | 'secret_ref_env' | 'env';

export interface StartEvalRunnerInput {
  runId: string;
  /**
   * The raw run token. When `EVAL_RUN_TOKEN_SECRET` (`tokenSecret`) is configured, the token is
   * stored in an ephemeral Secret Manager version and referenced by version so plaintext never
   * appears in `containerOverrides.env` or Cloud Run Admin Activity Audit Logs. Plaintext env
   * delivery is kept only as a fallback when no secret is configured (e.g. local dev).
   */
  token: string;
  taskCount: number;
}

export interface EvalRunnerJobOptions {
  fetchImpl?: FetchImpl;
  tokenFetcher?: () => Promise<string>;
  /**
   * Secret Manager secret (`projects/<project>/secrets/agy-<name>` or short `agy-<name>`) used
   * to store ephemeral per-run token versions. Defaults to `process.env.EVAL_RUN_TOKEN_SECRET`.
   */
  tokenSecret?: string;
  /**
   * How the runner receives the ephemeral Secret Manager version when `tokenSecret` is set:
   * - `secret_key_ref` (default): Cloud Run `valueSource.secretKeyRef` on `EVAL_RUN_TOKEN`
   * - `secret_ref_env`: passes `EVAL_RUN_TOKEN_SECRET=<version-name>` for Workload Identity fetch
   * - `env`: legacy plaintext `EVAL_RUN_TOKEN` fallback
   */
  tokenDelivery?: EvalRunTokenDelivery;
  /**
   * When true (or `EVAL_RUN_TOKEN_REQUIRE_SECRET=true`), refuse to pass plaintext tokens in
   * `containerOverrides.env` when `tokenSecret` is unset.
   */
  requireSecret?: boolean;
}

type CloudRunEnvOverride =
  | { name: string; value: string }
  | { name: string; valueSource: { secretKeyRef: { secret: string; version: string } } };

function redactToken(text: string, token: string): string {
  if (!token) return text;
  const b64 = Buffer.from(token, 'utf8').toString('base64');
  return text.replaceAll(token, '[token]').replaceAll(b64, '[token]');
}

function normalizeTokenDelivery(raw: string | undefined, hasSecret: boolean): EvalRunTokenDelivery {
  const value = raw?.trim().toLowerCase();
  if (value === 'secret_key_ref' || value === 'secret_ref_env' || value === 'env') return value;
  return hasSecret ? 'secret_key_ref' : 'env';
}

export class EvalRunnerJob {
  private readonly jobName: string;
  private readonly jobProject: string;
  private readonly fetchImpl: FetchImpl;
  private readonly tokenFetcher?: () => Promise<string>;
  private readonly tokenSecret: string;
  private readonly tokenSecretError: string | null;
  private readonly tokenDelivery: EvalRunTokenDelivery;
  private readonly requireSecret: boolean;

  constructor(jobName: string, options: EvalRunnerJobOptions = {}) {
    const match = JOB_NAME_RE.exec(jobName);
    this.jobName = match ? jobName : '';
    this.jobProject = match ? match[1] : '';
    if (jobName && !this.jobName) {
      console.error('[EvalRunnerJob] EVAL_RUNNER_JOB must look like projects/../locations/../jobs/..');
    }
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.tokenFetcher = options.tokenFetcher;
    this.requireSecret =
      options.requireSecret ?? process.env.EVAL_RUN_TOKEN_REQUIRE_SECRET?.trim().toLowerCase() === 'true';

    const rawSecret = (options.tokenSecret ?? process.env.EVAL_RUN_TOKEN_SECRET ?? '').trim();
    const resolved = this.resolveTokenSecret(rawSecret);
    this.tokenSecret = resolved.secret;
    this.tokenSecretError = resolved.error;
    if (this.tokenSecretError) {
      console.error(`[EvalRunnerJob] ${this.tokenSecretError}`);
    }
    this.tokenDelivery = normalizeTokenDelivery(
      options.tokenDelivery ?? process.env.EVAL_RUN_TOKEN_DELIVERY,
      this.tokenSecret !== '',
    );
  }

  private resolveTokenSecret(raw: string): { secret: string; error: string | null } {
    if (!raw) return { secret: '', error: null };
    const full = FULL_SECRET_RE.exec(raw);
    if (full) {
      if (this.jobProject && full[1] !== this.jobProject) {
        return {
          secret: '',
          error: `EVAL_RUN_TOKEN_SECRET project must match EVAL_RUNNER_JOB project (${this.jobProject}).`,
        };
      }
      return { secret: raw, error: null };
    }
    if (SHORT_SECRET_RE.test(raw)) {
      if (!this.jobProject) return { secret: '', error: null };
      return { secret: `projects/${this.jobProject}/secrets/${raw}`, error: null };
    }
    return {
      secret: '',
      error: 'EVAL_RUN_TOKEN_SECRET must be agy-<name> or projects/<project>/secrets/agy-<name>.',
    };
  }

  public get isConfigured(): boolean {
    return this.jobName !== '';
  }

  /** Returns the execution name. Throws with a readable reason when the job does not start. */
  public async start(input: StartEvalRunnerInput): Promise<string | null> {
    if (!this.jobName) throw new Error('The test runner is not set up.');
    if (this.tokenSecretError) throw new Error(this.tokenSecretError);
    const useSecret = this.tokenSecret !== '' && this.tokenDelivery !== 'env';
    if (!useSecret && this.requireSecret) {
      throw new Error('EVAL_RUN_TOKEN_SECRET is required to start the test runner.');
    }

    const accessToken = await this.getAccessToken();
    let createdVersionName: string | null = null;
    let tokenEnv: CloudRunEnvOverride;

    if (useSecret) {
      const added = await this.addSecretVersion(this.tokenSecret, input.token, accessToken);
      createdVersionName = added.versionName;
      tokenEnv =
        this.tokenDelivery === 'secret_ref_env'
          ? { name: 'EVAL_RUN_TOKEN_SECRET', value: added.versionName }
          : {
              name: 'EVAL_RUN_TOKEN',
              valueSource: { secretKeyRef: { secret: added.secret, version: added.version } },
            };
    } else {
      tokenEnv = { name: 'EVAL_RUN_TOKEN', value: input.token };
    }

    let res: Response;
    try {
      res = await this.fetchImpl(`https://run.googleapis.com/v2/${this.jobName}:run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          overrides: {
            taskCount: input.taskCount,
            containerOverrides: [
              {
                env: [{ name: 'EVAL_RUN_ID', value: input.runId }, tokenEnv],
              },
            ],
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      if (createdVersionName) await this.destroySecretVersionBestEffort(createdVersionName, accessToken);
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(redactToken(message, input.token).slice(0, 300));
    }

    const body = (await res.json().catch(() => null)) as {
      metadata?: { name?: unknown };
      error?: { message?: unknown };
    } | null;
    if (!res.ok) {
      if (createdVersionName) await this.destroySecretVersionBestEffort(createdVersionName, accessToken);
      const detail = typeof body?.error?.message === 'string' ? `: ${body.error.message}` : '';
      throw new Error(redactToken(`Cloud Run answered ${res.status}${detail}`, input.token).slice(0, 300));
    }
    return typeof body?.metadata?.name === 'string' ? body.metadata.name : null;
  }

  private async addSecretVersion(
    secretName: string,
    token: string,
    accessToken: string,
  ): Promise<{ secret: string; version: string; versionName: string }> {
    const res = await this.fetchImpl(`${SECRET_MANAGER_BASE_URL}/${secretName}:addVersion`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payload: { data: Buffer.from(token, 'utf8').toString('base64') },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => null)) as {
      name?: unknown;
      error?: { message?: unknown };
    } | null;
    if (!res.ok) {
      const detail = typeof body?.error?.message === 'string' ? `: ${body.error.message}` : '';
      throw new Error(redactToken(`Secret Manager answered ${res.status}${detail}`, token).slice(0, 300));
    }
    const versionName = typeof body?.name === 'string' ? body.name.trim() : '';
    const match = SECRET_VERSION_RE.exec(versionName);
    if (!match) {
      throw new Error('Secret Manager returned an unexpected secret version name.');
    }
    return { secret: match[1], version: match[2], versionName };
  }

  private async destroySecretVersionBestEffort(versionName: string, accessToken: string): Promise<void> {
    try {
      await this.fetchImpl(`${SECRET_MANAGER_BASE_URL}/${versionName}:destroy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort cleanup; never mask the original RunJob failure.
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.tokenFetcher) return this.tokenFetcher();
    const res = await this.fetchImpl(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(2_500),
    });
    const body = res.ok ? ((await res.json()) as { access_token?: string }) : null;
    if (!body?.access_token) throw new Error('Could not get a Google Cloud access token.');
    return body.access_token;
  }
}

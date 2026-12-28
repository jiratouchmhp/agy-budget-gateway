/** Starts the Cloud Run job that runs evaluations. */

import type { FetchImpl } from './litellmClient.js';

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const JOB_NAME_RE = /^projects\/[a-z0-9.:-]+\/locations\/[a-z0-9-]+\/jobs\/[a-z0-9-]+$/;

export interface StartEvalRunnerInput {
  runId: string;
  /** The raw run token. It goes to the job and is never logged. */
  token: string;
  taskCount: number;
}

export class EvalRunnerJob {
  private readonly jobName: string;
  private readonly fetchImpl: FetchImpl;
  private readonly tokenFetcher?: () => Promise<string>;

  constructor(
    jobName: string,
    options: { fetchImpl?: FetchImpl; tokenFetcher?: () => Promise<string> } = {},
  ) {
    this.jobName = JOB_NAME_RE.test(jobName) ? jobName : '';
    if (jobName && !this.jobName) {
      console.error('[EvalRunnerJob] EVAL_RUNNER_JOB must look like projects/../locations/../jobs/..');
    }
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.tokenFetcher = options.tokenFetcher;
  }

  public get isConfigured(): boolean {
    return this.jobName !== '';
  }

  /** Returns the execution name. Throws with a readable reason when the job does not start. */
  public async start(input: StartEvalRunnerInput): Promise<string | null> {
    if (!this.jobName) throw new Error('The test runner is not set up.');
    const accessToken = await this.getAccessToken();
    const res = await this.fetchImpl(`https://run.googleapis.com/v2/${this.jobName}:run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overrides: {
          taskCount: input.taskCount,
          containerOverrides: [
            {
              env: [
                { name: 'EVAL_RUN_ID', value: input.runId },
                { name: 'EVAL_RUN_TOKEN', value: input.token },
              ],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as {
      metadata?: { name?: unknown };
      error?: { message?: unknown };
    } | null;
    if (!res.ok) {
      const detail = typeof body?.error?.message === 'string' ? `: ${body.error.message}` : '';
      throw new Error(
        `Cloud Run answered ${res.status}${detail}`.replaceAll(input.token, '[token]').slice(0, 300),
      );
    }
    return typeof body?.metadata?.name === 'string' ? body.metadata.name : null;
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

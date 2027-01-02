// Client for the three runner routes on the Gateway relay.
import { setTimeout as sleep } from 'node:timers/promises';
import { createTlsFetch } from './tls.mjs';

export class RunOverError extends Error {}

const RETRYABLE = new Set([408, 425, 429]);
const RUN_OVER = new Set([401, 403, 404, 410]);

export function createProtocolClient({
  gatewayUrl,
  runId,
  token,
  workerId,
  harnessVersion = null,
  tlsConfig = null,
  fetchImpl = tlsConfig?.enabled ? createTlsFetch(tlsConfig) : fetch,
  retryDelaysMs = [1000, 2000, 5000, 10_000, 20_000, 30_000, 60_000],
}) {
  const base = gatewayUrl.replace(/\/+$/, '');

  async function post(route, body, { delays = retryDelaysMs, timeoutMs = 30_000 } = {}) {
    for (let i = 0; ; i += 1) {
      let failure;
      try {
        const res = await fetchImpl(`${base}/agy-broker/evals/${route}`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', 'x-agy-eval-run-token': token },
          body: JSON.stringify({ runId, workerId, ...body }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return await res.json();
        await res.body?.cancel();
        failure = Object.assign(new Error(`${route} answered HTTP ${res.status}`), {
          status: res.status,
        });
        if (RUN_OVER.has(res.status)) throw new RunOverError(failure.message);
        if (res.status < 500 && !RETRYABLE.has(res.status)) {
          throw Object.assign(failure, { final: true });
        }
      } catch (err) {
        if (err instanceof RunOverError || err.final) throw err;
        failure = err;
      }
      if (i >= delays.length) throw failure;
      await sleep(delays[i]);
    }
  }

  return {
    claim: () => post('claim', { harnessVersion }),
    heartbeat: (trialId, spending) =>
      post('heartbeat', { trialId, ...(spending ? { spending } : {}) }, { delays: [2000] }),
    async result(trialId, result, { quick = false } = {}) {
      const options = quick ? { delays: [500], timeoutMs: 3000 } : {};
      try {
        return await post('result', { trialId, ...result }, options);
      } catch (err) {
        // A rejected body must not lose the score, so send it once more without the files.
        if (err.status !== 400 && err.status !== 413 && err.status !== 422) throw err;
        const note = 'The changed files could not be stored.';
        const errorDetail = [result.errorDetail, note].filter(Boolean).join(' ').slice(0, 4000);
        return post('result', { trialId, ...result, files: [], diff: '', errorDetail }, options);
      }
    },
  };
}

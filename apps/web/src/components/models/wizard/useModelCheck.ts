import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCandidateTestResponse } from '@agy/shared';
import { testCandidateModel } from '../../../api/client';
import type { Tone } from '../../ui/tones';
import { DEFAULT_PROBE_PROMPT } from './constants';
import {
  canonicalizeHeaderRows,
  deploymentBackendFor,
  formatCountdown,
  hashSecretFull,
  normalizeDedicatedEndpointDns,
  parseExtraHeaders,
} from './logic';
import type { WizardForm, WizardStep } from './types';

/**
 * Routing & auth fingerprint (matching backend `MODEL_ROUTING_FIELDS` + `modelId`).
 * Metadata-only edits (display name, tier, pricing, downgrade target) do NOT invalidate a passed check,
 * while ANY edit to routing, auth, headers, or the full `oneTimeKey` (including middle characters) ALWAYS does.
 */
export function fingerprintOf(form: WizardForm): string {
  const key = form.oneTimeKey.trim();
  const external = form.sourceChoice === 'external_provider_key';
  const dedicated = form.sourceChoice === 'vertex_dedicated_endpoint';
  const apiBaseNormalized = dedicated
    ? normalizeDedicatedEndpointDns(form.apiBase)
    : external
      ? form.apiBase.trim().replace(/\/+$/, '')
      : '';
  return JSON.stringify([
    form.sourceChoice,
    deploymentBackendFor(form.sourceChoice, form.provider),
    form.provider,
    form.publisherId.trim().toLowerCase(),
    form.modelId.trim().toLowerCase(),
    form.upstreamModelId.trim(),
    external ? '' : form.vertexProject.trim().toLowerCase(),
    external ? '' : form.vertexLocation.trim().toLowerCase(),
    dedicated ? form.vertexEndpointId.trim() : '',
    apiBaseNormalized,
    external && form.provider === 'azure_openai' ? form.apiVersion.trim() : '',
    external && form.provider === 'aws_bedrock' ? form.awsRegion.trim().toLowerCase() : '',
    form.wireProtocol,
    external && !(form.provider === 'custom_openai' && form.allowKeylessAuth) ? form.credentialId.trim() : '',
    external && form.provider === 'custom_openai' ? Boolean(form.allowKeylessAuth) : false,
    external ? canonicalizeHeaderRows(form.extraHeaders) : '',
    external ? form.authHeaderName.trim().toLowerCase() : '',
    external ? form.authHeaderPrefix : '',
    external ? hashSecretFull(key) : '',
  ]);
}

function requestFor(form: WizardForm, probePrompt: string, keysAllowed: boolean): Record<string, unknown> {
  const price = (text: string, fallback: number) => (Number.isFinite(Number(text)) ? Number(text) : fallback);
  const payload: Record<string, unknown> = {
    modelId: form.modelId.trim().toLowerCase(),
    displayName: form.displayName.trim() || form.modelId.trim(),
    provider: form.provider,
    publisherId: form.publisherId.trim() || null,
    tier: form.tier,
    deploymentBackend: deploymentBackendFor(form.sourceChoice, form.provider),
    wireProtocol: form.wireProtocol,
    inputUsdPer1m: price(form.inputUsd, 2),
    outputUsdPer1m: price(form.outputUsd, 10),
    cachedInputUsdPer1m: price(form.cachedUsd, 0),
    thinkingOutputUsdPer1m: price(form.thinkingUsd, 10),
    longContextThreshold: Math.round(Number(form.longThreshold) || 1_000_000),
    longContextMultiplier: Math.max(1, Number(form.longMultiplier) || 1),
    probePrompt: probePrompt.trim() || DEFAULT_PROBE_PROMPT,
    upstreamModelId: form.upstreamModelId.trim() || null,
  };
  if (form.sourceChoice === 'external_provider_key') {
    const keyless = form.provider === 'custom_openai' && form.allowKeylessAuth;
    const { headers } = parseExtraHeaders(form.extraHeaders);
    payload.apiBase = form.apiBase.trim() || null;
    payload.apiVersion = form.provider === 'azure_openai' ? form.apiVersion.trim() || null : null;
    payload.awsRegion = form.provider === 'aws_bedrock' ? form.awsRegion.trim() || null : null;
    payload.extraHeaders = headers;
    payload.authHeaderName = form.authHeaderName.trim() || null;
    payload.authHeaderPrefix = form.authHeaderPrefix !== '' ? form.authHeaderPrefix : null;
    payload.allowKeylessAuth = keyless;
    payload.credentialId = keyless ? null : form.credentialId.trim() || null;
    if (!keyless && keysAllowed && form.oneTimeKey.trim()) payload.inlineApiKey = form.oneTimeKey.trim();
    return payload;
  }
  const dedicated = form.sourceChoice === 'vertex_dedicated_endpoint';
  if (dedicated) {
    payload.vertexEndpointId = form.vertexEndpointId.trim() || null;
    const dedicatedDns = normalizeDedicatedEndpointDns(form.apiBase);
    payload.apiBase = dedicatedDns || null;
  }
  payload.vertexProject = form.vertexProject.trim() || null;
  payload.vertexLocation = form.vertexLocation.trim() || (dedicated ? 'us-central1' : 'global');
  return payload;
}

export type CheckState = 'running' | 'passed' | 'failed' | 'changed' | 'expired' | 'error' | 'waiting';

/** The live test in step 4, and whether its result still counts. */
export function useModelCheck({
  open,
  step,
  form,
  keysAllowed,
}: {
  open: boolean;
  step: WizardStep;
  form: WizardForm;
  keysAllowed: boolean;
}) {
  const [probePrompt, setProbePrompt] = useState(DEFAULT_PROBE_PROMPT);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ModelCandidateTestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testedFingerprint, setTestedFingerprint] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [draftChosen, setDraftChosen] = useState(false);
  const autoRunFor = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fingerprint = useMemo(() => fingerprintOf(form), [form]);
  const stale = Boolean(testedFingerprint && testedFingerprint !== fingerprint);

  const expiresAt = result?.verificationExpiresAt ?? null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const remainingSec = Number.isFinite(expiresMs) ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000)) : 0;
  const expired = Number.isFinite(expiresMs) && expiresMs <= nowMs;

  const passed = Boolean(
    result && !stale && !expired && result.preFlightStatus === 'completed' && result.verificationToken,
  );

  useEffect(() => {
    if (!open || !expiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [open, expiresAt]);

  useEffect(() => {
    if (stale) setDraftChosen(false);
  }, [stale]);

  // Abort any in-flight check when the wizard closes or unmounts.
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      requestIdRef.current += 1;
      setRunning(false);
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open]);

  const run = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++requestIdRef.current;

    autoRunFor.current = fingerprint;
    setRunning(true);
    setError(null);
    setDraftChosen(false);
    try {
      const res = await testCandidateModel(requestFor(form, probePrompt, keysAllowed), {
        signal: controller.signal,
      });
      if (reqId !== requestIdRef.current || controller.signal.aborted) return;
      setResult(res);
      setTestedFingerprint(fingerprint);
      setNowMs(Date.now());
    } catch (err) {
      if (reqId !== requestIdRef.current || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Could not run verification checks.');
      setResult(null);
      setTestedFingerprint(null);
    } finally {
      if (reqId === requestIdRef.current) {
        setRunning(false);
      }
    }
  }, [fingerprint, form, probePrompt, keysAllowed]);

  // Runs by itself when step 4 opens without a result for the current settings.
  useEffect(() => {
    if (!open || step !== 4 || running) return;
    if ((!result || stale) && autoRunFor.current !== fingerprint) void run();
  }, [open, step, running, result, stale, fingerprint, run]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestIdRef.current += 1;
    setRunning(false);
    setProbePrompt(DEFAULT_PROBE_PROMPT);
    setResult(null);
    setError(null);
    setTestedFingerprint(null);
    setDraftChosen(false);
    autoRunFor.current = null;
  }, []);

  const count = (status: string) => result?.checks.filter((c) => c.status === status).length ?? 0;
  const counts = {
    pass: count('pass'),
    warn: count('warn'),
    fail: count('fail'),
    skipped: count('skipped'),
    total: result?.totalChecks ?? result?.checks.length ?? 0,
  };

  const state: CheckState = running
    ? 'running'
    : passed
      ? 'passed'
      : error
        ? 'error'
        : stale
          ? 'changed'
          : expired
            ? 'expired'
            : result
              ? 'failed'
              : 'waiting';

  return {
    state,
    summary: summaryOf(state, counts, remainingSec),
    running,
    result,
    error,
    passed,
    expired,
    stale,
    token: passed ? (result?.verificationToken ?? null) : null,
    remaining: formatCountdown(remainingSec),
    counts,
    probePrompt,
    setProbePrompt,
    draftChosen,
    setDraftChosen,
    run,
    reset,
  };
}

export type ModelCheck = ReturnType<typeof useModelCheck>;

function summaryOf(
  state: CheckState,
  counts: { pass: number; warn: number; total: number },
  remainingSec: number,
): { tone: Tone; chip: string; title: string; detail: string } {
  switch (state) {
    case 'running':
      return { tone: 'blue', chip: 'Running', title: 'Testing model connection', detail: 'Sending a live verification prompt.' };
    case 'passed':
      return {
        tone: 'good',
        chip: 'Passed',
        title:
          counts.warn > 0
            ? `${counts.pass} of ${counts.total} checks passed (${counts.warn} ${counts.warn === 1 ? 'warning' : 'warnings'})`
            : `${counts.pass} of ${counts.total} checks passed`,
        detail: `Valid for ${formatCountdown(remainingSec)}`,
      };
    case 'error':
      return { tone: 'bad', chip: 'Failed', title: 'Verification checks failed to run', detail: 'Try again in the Checks step.' };
    case 'failed':
      return { tone: 'bad', chip: 'Failed', title: 'Some checks failed', detail: 'Resolve the issues below and re-run checks.' };
    case 'changed':
      return { tone: 'warn', chip: 'Re-check', title: 'Configuration changed', detail: 'Re-run checks before enabling.' };
    case 'expired':
      return { tone: 'warn', chip: 'Re-check', title: 'Verification expired', detail: 'Re-run checks before enabling.' };
    case 'waiting':
      return { tone: 'plain', chip: 'Not run yet', title: 'Not tested yet', detail: 'Runs in the Checks step.' };
  }
}

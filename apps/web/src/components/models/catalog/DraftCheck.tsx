import { useEffect, useMemo, useState } from 'react';
import type { ModelCandidateTestCheck, ModelCandidateTestResponse, ModelCatalogEntry } from '@agy/shared';
import { ClipboardCheck, Clock, RefreshCw, ShieldCheck } from 'lucide-react';
import { promoteModelLifecycle, testCandidateModel } from '../../../api/client';
import { useSession } from '../../../session';
import { cn } from '../../../utils/cn';
import { useToast } from '../../ToastProvider';
import { Chip, IconTile } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  extractModelGardenTargetFromModel,
  type DetectedEnablementAction,
  type EnableModelGardenTarget,
} from '../EnableModelGardenDialog';
import type { ModelWizardTeamOption } from '../ModelOnboardingWizard';
import { CheckRow, extractCheckErrorCode, type RichCheck } from '../wizard/CheckRow';
import { formatCountdown, hashSecretFull } from '../wizard/logic';
import { SecretInput } from '../wizard/parts';
import { DEFAULT_TEST_PROMPT, backendOf, egressOf, wireProtocolOf } from './modelText';

/** Detects whether a failed draft pre-flight check can be fixed directly via Model Garden enablement. */
export function resolveDraftCheckEnablementAction(
  model: ModelCatalogEntry,
  check: ModelCandidateTestCheck,
  defaultProjectId?: string | null,
): { action: DetectedEnablementAction; target: EnableModelGardenTarget } | null {
  if (check.status !== 'fail' && check.status !== 'warn') return null;
  const action = detectModelGardenEnablementAction({
    errorCode: extractCheckErrorCode(check as RichCheck),
    detail: check.detail,
    remediation: check.remediation,
    publisher: model.publisherId,
    provider: model.provider,
  });
  if (!action) return null;
  const target = extractModelGardenTargetFromModel(model, action, defaultProjectId);
  if (!target) return null;
  return {
    action,
    target: {
      ...target,
      requiredActionMessage: check.remediation ?? check.detail,
    },
  };
}

/** A draft must pass its check before people can use it. */
export function DraftCheck({
  model,
  teams,
  onTurnedOn,
}: {
  model: ModelCatalogEntry;
  teams: readonly ModelWizardTeamOption[];
  onTurnedOn: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const [stage, setStage] = useState<'active' | 'pilot'>('active');
  const [pilotTeams, setPilotTeams] = useState<string[]>(
    model.pilotTeamIds?.length ? model.pilotTeamIds : teams[0] ? [teams[0].teamId] : [],
  );
  const [agreed, setAgreed] = useState(Boolean(model.complianceApprovedAt));
  const [inlineApiKey, setInlineApiKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelCandidateTestResponse | null>(null);
  const [testedSpec, setTestedSpec] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [enableTarget, setEnableTarget] = useState<EnableModelGardenTarget | null>(null);

  const external = egressOf(model) === 'external_egress';
  const showInlineKeyInput =
    external && !model.allowKeylessAuth && Boolean(capabilities.allowManagedVaultApiKeys ?? true);

  const specKey = useMemo(
    () =>
      JSON.stringify([
        model.modelId,
        model.provider,
        model.publisherId ?? '',
        backendOf(model),
        wireProtocolOf(model),
        model.upstreamModelId ?? '',
        model.vertexProject ?? '',
        model.vertexLocation ?? '',
        model.vertexEndpointId ?? '',
        model.apiBase ?? '',
        model.apiVersion ?? '',
        model.awsRegion ?? '',
        model.credentialId ?? '',
        model.extraHeaders ?? null,
        model.authHeaderName ?? '',
        model.authHeaderPrefix ?? '',
        Boolean(model.allowKeylessAuth),
        hashSecretFull(inlineApiKey.trim()),
      ]),
    [model, inlineApiKey],
  );

  const stale = Boolean(testedSpec && testedSpec !== specKey);
  const expiresAt = result?.verificationExpiresAt ?? null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const remainingSec = Number.isFinite(expiresMs) ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000)) : 0;
  const expired = Number.isFinite(expiresMs) && expiresMs <= nowMs;

  useEffect(() => {
    if (!expiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  useEffect(() => {
    return () => setInlineApiKey('');
  }, []);

  const mustAgree = external && !model.complianceApprovedAt;
  const passed = Boolean(
    result && !stale && !expired && result.preFlightStatus === 'completed' && result.verificationToken,
  );
  const ready = passed && !testing && !saving && (!mustAgree || agreed) && (stage !== 'pilot' || pilotTeams.length > 0);

  async function check() {
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      const res = await testCandidateModel({
        modelId: model.modelId,
        displayName: model.displayName,
        provider: model.provider,
        publisherId: model.publisherId ?? null,
        tier: model.tier,
        deploymentBackend: backendOf(model),
        wireProtocol: wireProtocolOf(model),
        upstreamModelId: model.upstreamModelId ?? null,
        vertexProject: model.vertexProject ?? null,
        vertexLocation: model.vertexLocation ?? null,
        vertexEndpointId: model.vertexEndpointId ?? null,
        apiBase: model.apiBase ?? null,
        apiVersion: model.apiVersion ?? null,
        awsRegion: model.awsRegion ?? null,
        extraHeaders: model.extraHeaders ?? null,
        authHeaderName: model.authHeaderName ?? null,
        authHeaderPrefix: model.authHeaderPrefix ?? null,
        allowKeylessAuth: Boolean(model.allowKeylessAuth),
        credentialId: model.credentialId ?? null,
        ...(showInlineKeyInput && inlineApiKey.trim() ? { inlineApiKey: inlineApiKey.trim() } : {}),
        inputUsdPer1m: model.inputUsdPer1m,
        outputUsdPer1m: model.outputUsdPer1m,
        cachedInputUsdPer1m: model.cachedInputUsdPer1m,
        thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
        longContextThreshold: model.longContextThreshold,
        longContextMultiplier: model.longContextMultiplier,
        probePrompt: DEFAULT_TEST_PROMPT,
      });
      setResult(res);
      setTestedSpec(specKey);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not run connection check.');
      setTestedSpec(null);
    } finally {
      setTesting(false);
    }
  }

  async function turnOn() {
    if (!ready || !result?.verificationToken) return;
    setSaving(true);
    try {
      await promoteModelLifecycle(model.modelId, {
        lifecycleStatus: stage,
        verificationToken: result.verificationToken,
        ...(stage === 'pilot' ? { pilotTeamIds: pilotTeams } : {}),
        ...(mustAgree ? { complianceAcknowledged: true } : {}),
        ...(showInlineKeyInput && inlineApiKey.trim() ? { inlineApiKey: inlineApiKey.trim() } : {}),
      });
      setInlineApiKey('');
      pushToast({
        variant: 'success',
        title: stage === 'active' ? `${model.displayName} enabled for all users` : `${model.displayName} enabled for pilot teams`,
      });
      setResult(null);
      setTestedSpec(null);
      await onTurnedOn();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not enable model', description: err instanceof Error ? err.message : 'Please try again.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-2xl border border-status-alert-border bg-warn-soft/40 p-4 text-small">
      <div className="flex flex-wrap items-center gap-3">
        <IconTile icon={ClipboardCheck} tone="warn" />
        <div className="min-w-0 flex-1 basis-44">
          <p className="text-body font-semibold text-ink">Verify draft before publishing</p>
          <p className="text-mid">Tests routing, credentials, and a live model response through the gateway.</p>
        </div>
        <button type="button" disabled={testing} onClick={() => void check()} className="ledger-btn-secondary">
          <RefreshCw className={cn('size-3.5', testing && 'animate-spin')} aria-hidden="true" />
          {testing ? 'Checking…' : 'Run connection check'}
        </button>
      </div>

      {showInlineKeyInput ? (
        <div className="rounded-xl border border-line bg-card p-3">
          <label htmlFor="draft-inline-api-key" className="ledger-label">
            One-time API key (optional, for legacy encrypted vault drafts)
          </label>
          <SecretInput
            id="draft-inline-api-key"
            testId="draft-inline-api-key"
            placeholder="Leave blank if using Secret Manager or a saved vault credential"
            value={inlineApiKey}
            onChange={setInlineApiKey}
          />
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-bad">
          {error}
        </p>
      ) : result ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {passed && expiresAt ? (
              <Chip tone="good" icon={Clock} className="font-mono-tabular">
                Verified · Valid for {formatCountdown(remainingSec)}
              </Chip>
            ) : expired ? (
              <Chip tone="warn" icon={Clock}>
                Verification expired — re-run connection check
              </Chip>
            ) : stale ? (
              <Chip tone="warn">Settings changed — re-run connection check</Chip>
            ) : null}
          </div>
          <ul className="anim-fade divide-y divide-line rounded-xl border border-line bg-card">
            {result.checks.map((c) => {
              const fix = resolveDraftCheckEnablementAction(model, c, capabilities.gcpProjectId);
              return (
                <CheckRow
                  key={c.id}
                  check={c}
                  action={
                    fix ? (
                      <button
                        type="button"
                        data-testid="btn-draft-enable-model-garden"
                        onClick={() => setEnableTarget(fix.target)}
                        className="ledger-btn-primary ledger-btn-sm"
                      >
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                        {fix.action.buttonLabel}
                      </button>
                    ) : undefined
                  }
                />
              );
            })}
          </ul>
        </div>
      ) : null}

      {passed ? (
        <div className="anim-fade space-y-3 border-t border-line pt-3">
          <Segmented
            label="Access scope"
            value={stage}
            onChange={setStage}
            options={[
              { id: 'active', label: 'All users' },
              { id: 'pilot', label: 'Pilot teams' },
            ]}
          />
          {stage === 'pilot' ? (
            teams.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-line bg-card p-2.5">
                {teams.map((t) => (
                  <label key={t.teamId} className="flex cursor-pointer items-center gap-2 py-1 text-ink">
                    <input
                      type="checkbox"
                      checked={pilotTeams.includes(t.teamId)}
                      onChange={(e) =>
                        setPilotTeams((list) =>
                          e.target.checked ? [...new Set([...list, t.teamId])] : list.filter((id) => id !== t.teamId),
                        )
                      }
                      className="size-4 accent-plot"
                    />
                    <span>{t.name}</span>
                    {t.buName ? <span className="text-caption text-muted">{t.buName}</span> : null}
                  </label>
                ))}
              </div>
            ) : (
              <p className="text-caption font-medium text-warn">
                No teams exist yet. Select All users or create a team before starting a pilot.
              </p>
            )
          ) : null}
          {mustAgree ? (
            <label className="flex cursor-pointer items-start gap-2 text-ink">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-plot" />
              <span>I understand that prompts for this model leave Google Cloud and go to an external provider.</span>
            </label>
          ) : null}
          <button
            type="button"
            id="btn-confirm-promote-draft"
            data-testid="btn-confirm-promote-draft"
            disabled={!ready}
            onClick={() => void turnOn()}
            className="ledger-btn-secondary border-plot text-plot"
          >
            {saving ? 'Enabling…' : stage === 'active' ? 'Enable for all users' : 'Enable for pilot teams'}
          </button>
        </div>
      ) : null}

      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget}
        onClose={() => setEnableTarget(null)}
        afterEnabledActionLabel="Re-test now"
        onAfterEnabledAction={async () => {
          setEnableTarget(null);
          await check();
        }}
      />
    </section>
  );
}

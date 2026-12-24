import { useState } from 'react';
import type { ModelCandidateTestResponse, ModelCatalogEntry } from '@agy/shared';
import { ClipboardCheck, RefreshCw } from 'lucide-react';
import { promoteModelLifecycle, testCandidateModel } from '../../../api/client';
import { cn } from '../../../utils/cn';
import { useToast } from '../../ToastProvider';
import { IconTile } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import type { ModelWizardTeamOption } from '../ModelOnboardingWizard';
import { CheckRow } from '../wizard/CheckRow';
import { DEFAULT_TEST_PROMPT, backendOf, egressOf, wireProtocolOf } from './modelText';

/** A draft must pass its check before people can use it. */
export function DraftCheck({ model, teams, onTurnedOn }: { model: ModelCatalogEntry; teams: readonly ModelWizardTeamOption[]; onTurnedOn: () => Promise<void> }) {
  const { pushToast } = useToast();
  const [stage, setStage] = useState<'active' | 'pilot'>('active');
  const [pilotTeams, setPilotTeams] = useState<string[]>(
    model.pilotTeamIds?.length ? model.pilotTeamIds : teams[0] ? [teams[0].teamId] : [],
  );
  const [agreed, setAgreed] = useState(Boolean(model.complianceApprovedAt));
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelCandidateTestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const mustAgree = egressOf(model) === 'external_egress' && !model.complianceApprovedAt;
  const passed = Boolean(result && result.preFlightStatus === 'completed' && result.verificationToken);
  const ready = passed && !testing && !saving && (!mustAgree || agreed) && (stage !== 'pilot' || pilotTeams.length > 0);

  async function check() {
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      setResult(
        await testCandidateModel({
          modelId: model.modelId,
          displayName: model.displayName,
          provider: model.provider,
          tier: model.tier,
          deploymentBackend: backendOf(model),
          wireProtocol: wireProtocolOf(model),
          upstreamModelId: model.upstreamModelId ?? null,
          vertexProject: model.vertexProject ?? null,
          vertexLocation: model.vertexLocation ?? null,
          vertexEndpointId: model.vertexEndpointId ?? null,
          apiBase: model.apiBase ?? null,
          credentialId: model.credentialId ?? null,
          inputUsdPer1m: model.inputUsdPer1m,
          outputUsdPer1m: model.outputUsdPer1m,
          cachedInputUsdPer1m: model.cachedInputUsdPer1m,
          thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
          longContextThreshold: model.longContextThreshold,
          longContextMultiplier: model.longContextMultiplier,
          probePrompt: DEFAULT_TEST_PROMPT,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The check could not run.');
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
      });
      pushToast({
        variant: 'success',
        title: stage === 'active' ? `${model.displayName} is now on for everyone` : `${model.displayName} is now on for the pilot`,
      });
      setResult(null);
      await onTurnedOn();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not turn on the model', description: err instanceof Error ? err.message : 'Please try again.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-2xl border border-status-alert-border bg-warn-soft/40 p-4 text-small">
      <div className="flex flex-wrap items-center gap-3">
        <IconTile icon={ClipboardCheck} tone="warn" />
        <div className="min-w-0 flex-1 basis-44">
          <p className="text-body font-semibold text-ink">Check this draft to turn it on</p>
          <p className="text-mid">Tests access, prices and a real answer.</p>
        </div>
        <button type="button" disabled={testing} onClick={() => void check()} className="ledger-btn-secondary">
          <RefreshCw className={cn('size-3.5', testing && 'animate-spin')} aria-hidden="true" />
          {testing ? 'Checking…' : 'Run the check'}
        </button>
      </div>

      {error ? (
        <p role="alert" className="text-bad">
          {error}
        </p>
      ) : result ? (
        <ul className="anim-fade divide-y divide-line rounded-xl border border-line bg-card">
          {result.checks.map((c) => (
            <CheckRow key={c.id} check={c} />
          ))}
        </ul>
      ) : null}

      {passed ? (
        <div className="anim-fade space-y-3 border-t border-line pt-3">
          <Segmented
            label="Who can use it"
            value={stage}
            onChange={setStage}
            options={[
              { id: 'active', label: 'Everyone' },
              { id: 'pilot', label: 'Pilot teams' },
            ]}
          />
          {stage === 'pilot' && teams.length > 0 ? (
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-line bg-card p-2.5">
              {teams.map((t) => (
                <label key={t.teamId} className="flex cursor-pointer items-center gap-2 py-1 text-ink">
                  <input
                    type="checkbox"
                    checked={pilotTeams.includes(t.teamId)}
                    onChange={(e) =>
                      setPilotTeams((list) => (e.target.checked ? [...new Set([...list, t.teamId])] : list.filter((id) => id !== t.teamId)))
                    }
                    className="size-4 accent-plot"
                  />
                  <span>{t.name}</span>
                  {t.buName ? <span className="text-caption text-muted">{t.buName}</span> : null}
                </label>
              ))}
            </div>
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
            {saving ? 'Turning on…' : stage === 'active' ? 'Turn on for everyone' : 'Turn on for pilot teams'}
          </button>
        </div>
      ) : null}
    </section>
  );
}

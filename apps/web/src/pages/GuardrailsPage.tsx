import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { OpsSettings } from '@agy/shared';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { getOpsSettings } from '../api/client';
import { FindingsCard } from '../components/guardrails/FindingsCard';
import { GuardrailEfficacyCard } from '../components/guardrails/GuardrailEfficacyCard';
import { GuardrailsToolsView } from '../components/guardrails/GuardrailsToolsView';
import { ProtectionCard } from '../components/guardrails/ProtectionCard';
import { ModelTest } from '../components/models/ModelTest';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { Card, Grid } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { LoadError, Skeleton, ViewTabs, linkClass } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { Link, useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

/** Read-only prompt protection summary shown to security auditors who cannot read raw org ops settings. */
function AuditorProtectionSummaryCard({ canSimulate }: { canSimulate: boolean }) {
  return (
    <Card
      span={4}
      wide
      icon={ShieldCheck}
      tone="blue"
      title="Prompt protection"
      finding="Read-only audit visibility across Model Armor screening."
      info="Google Cloud Model Armor screens prompts for prompt injection, personal data, and secrets before reaching models. Organization admins configure mode and template rules."
      testId="prompt-protection-card"
      action={<Chip tone="plain">Read-only</Chip>}
    >
      <div className="flex flex-1 flex-col justify-between gap-4">
        <p className="text-small leading-relaxed text-mid">
          Review live prompt findings beside this panel, inspect 30-day Model Armor verdicts below, or test data masking rules directly in the Policy simulator.
        </p>
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3 text-small">
          {canSimulate ? (
            <Link
              to={{ page: 'guardrails', view: 'simulator' }}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Open Policy simulator
            </Link>
          ) : null}
          <Link
            to={{ page: 'audit', view: 'security' }}
            className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap`}
          >
            Security findings
            <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </Card>
  );
}

export function GuardrailsPage() {
  const { route } = useRoute();
  const { access, can, capabilities, role, tree } = useSession();

  const views = useMemo(() => allowedViews('guardrails', access), [access]);
  const effectiveView = resolveActiveView(route, views, 'protection');

  const canEdit =
    can.canManageSettingsAndGuardrails || (!role && capabilities.authMode === 'dev_open');
  const canLoadOpsSettings =
    can.canManageSettingsAndGuardrails ||
    can.canViewSettingsReadOnly ||
    (!role && capabilities.authMode === 'dev_open');
  const org = tree?.organizations[0] ?? null;

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    if (!canLoadOpsSettings) return;
    setError(null);
    try {
      setSettings(await getOpsSettings());
    } catch (err) {
      setError(messageOf(err));
    }
  }, [canLoadOpsSettings]);

  useEffect(() => {
    if (effectiveView === 'protection' && canLoadOpsSettings) {
      void loadSettings();
    }
  }, [effectiveView, canLoadOpsSettings, loadSettings]);

  const card = settings ? { settings, canEdit, onSaved: setSettings, onStale: loadSettings } : null;
  const protectionSpan = can.canViewSocPromptAudit ? 4 : 12;

  return (
    <div className="space-y-[18px]" data-testid="guardrails-page">
      <PageBar title="Guardrails" />
      <ViewTabs page="guardrails" views={views} active={effectiveView} />
      {!canEdit && effectiveView !== 'simulator' ? <ReadOnlyNotice /> : null}

      {effectiveView === 'simulator' ? (
        <ModelTest />
      ) : effectiveView === 'tools' ? (
        <GuardrailsToolsView org={org} canEdit={canEdit} />
      ) : (
        <Grid>
          {canLoadOpsSettings ? (
            card ? (
              <ProtectionCard {...card} span={protectionSpan} />
            ) : error ? (
              <div data-span={protectionSpan} style={{ '--span': protectionSpan } as CSSProperties}>
                <LoadError what="Prompt protection" detail={error} onRetry={() => void loadSettings()} />
              </div>
            ) : (
              <Skeleton
                className={
                  protectionSpan === 12
                    ? 'h-[260px] rounded-2xl [--span:12]'
                    : 'h-[372px] rounded-2xl [--span:4]'
                }
              />
            )
          ) : (
            <AuditorProtectionSummaryCard
              canSimulate={views.some((v) => v.id === 'simulator')}
            />
          )}

          {can.canViewSocPromptAudit ? (
            <FindingsCard protectionOff={settings?.modelArmorMode === 'disabled'} />
          ) : null}

          <GuardrailEfficacyCard
            mode="safety"
            protectionOff={settings?.modelArmorMode === 'disabled'}
          />
        </Grid>
      )}
    </div>
  );
}

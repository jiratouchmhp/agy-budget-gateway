import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { ModelArmorTemplateInspectionResponse, OpsSettings } from '@agy/shared';
import { ArrowRight, Eye, ShieldCheck, ShieldOff } from 'lucide-react';
import { getModelArmorTemplate, getOpsSettings } from '../api/client';
import { FindingsCard } from '../components/guardrails/FindingsCard';
import { GuardrailEfficacyCard } from '../components/guardrails/GuardrailEfficacyCard';
import { GuardrailsToolsView } from '../components/guardrails/GuardrailsToolsView';
import {
  countEnabledModelArmorFilters,
  ModelArmorFiltersCard,
} from '../components/guardrails/ModelArmorFiltersCard';
import { ProtectionCard } from '../components/guardrails/ProtectionCard';
import { ModelTest } from '../components/models/ModelTest';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { Card, Grid, Outlook } from '../components/ui/Card';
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
          Review live prompt findings beside this panel, inspect active Model Armor template filters below, or test prompt screening directly in the Policy simulator.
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
  const canInspectTemplate =
    canLoadOpsSettings || role === 'security_auditor';
  const canOpenSimulator = views.some((v) => v.id === 'simulator');
  const org = tree?.organizations[0] ?? null;

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [templateInspection, setTemplateInspection] =
    useState<ModelArmorTemplateInspectionResponse | null>(null);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    if (!canLoadOpsSettings) return;
    setError(null);
    try {
      setSettings(await getOpsSettings());
    } catch (err) {
      setError(messageOf(err));
    }
  }, [canLoadOpsSettings]);

  const loadTemplateInspection = useCallback(
    async (opts?: { templateId?: string; force?: boolean }) => {
      if (!canInspectTemplate) return;
      setTemplateLoading(true);
      setTemplateError(null);
      try {
        const res = await getModelArmorTemplate({
          includeList: true,
          templateId: opts?.templateId,
          force: opts?.force,
        });
        setTemplateInspection(res);
      } catch (err) {
        setTemplateError(messageOf(err));
      } finally {
        setTemplateLoading(false);
      }
    },
    [canInspectTemplate],
  );

  useEffect(() => {
    if (effectiveView === 'protection') {
      if (canLoadOpsSettings) void loadSettings();
      if (canInspectTemplate) void loadTemplateInspection();
    }
  }, [effectiveView, canLoadOpsSettings, canInspectTemplate, loadSettings, loadTemplateInspection]);

  const card = settings
    ? {
        settings,
        canEdit,
        onSaved: setSettings,
        onStale: loadSettings,
        templateInspection,
        templateLoading,
        onRefreshTemplate: (templateId?: string) =>
          void loadTemplateInspection({ templateId, force: true }),
      }
    : null;
  const protectionSpan = can.canViewSocPromptAudit ? 4 : 12;

  const protectionOff = settings?.modelArmorMode === 'disabled';
  const filterCounts =
    templateInspection?.status === 'live'
      ? countEnabledModelArmorFilters(templateInspection)
      : null;

  const posture = useMemo(() => {
    const loc = templateInspection?.location;
    const filterSummary = filterCounts
      ? `${filterCounts.enabled} of ${filterCounts.total} filters enabled`
      : null;

    if (protectionOff) {
      return {
        icon: ShieldOff,
        tone: 'bad' as const,
        title: 'Protection off',
        detail: 'Prompts reach models without Model Armor screening.',
      };
    }
    if (settings?.modelArmorMode === 'observe_only') {
      const parts = [loc, filterSummary ?? 'Logging findings without blocking'].filter(Boolean);
      return {
        icon: Eye,
        tone: 'warn' as const,
        title: 'Monitor only',
        detail: parts.join(' · '),
      };
    }
    if (settings?.modelArmorMode === 'enforce_mask') {
      const parts = [
        loc,
        filterSummary ??
          (templateInspection?.status === 'local_dev'
            ? 'Local pattern screening active'
            : 'Masking sensitive data and blocking attacks'),
      ].filter(Boolean);
      return {
        icon: ShieldCheck,
        tone: 'good' as const,
        title: 'Mask and block active',
        detail: parts.join(' · '),
      };
    }
    // Security auditor (settings not loaded) or initial loading
    const parts = [
      loc,
      filterSummary ??
        (templateInspection?.status === 'local_dev'
          ? 'Local prompt screening active'
          : 'Review active Model Armor filters and recent prompt findings'),
    ].filter(Boolean);
    return {
      icon: ShieldCheck,
      tone: (templateInspection?.status === 'live' ? 'good' : 'blue') as 'good' | 'blue',
      title:
        templateInspection?.status === 'live'
          ? 'Mask and block active'
          : 'Prompt protection posture',
      detail: parts.join(' · '),
    };
  }, [protectionOff, settings?.modelArmorMode, templateInspection, filterCounts]);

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
        <>
          <Outlook
            icon={posture.icon}
            tone={posture.tone}
            title={posture.title}
            detail={posture.detail}
            testId="guardrails-protection-outlook"
            action={
              canOpenSimulator ? (
                <Link
                  to={{ page: 'guardrails', view: 'simulator' }}
                  className="ledger-btn-secondary"
                >
                  Test in Policy simulator
                </Link>
              ) : null
            }
          />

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
              <AuditorProtectionSummaryCard canSimulate={canOpenSimulator} />
            )}

            {can.canViewSocPromptAudit ? (
              <FindingsCard protectionOff={protectionOff} />
            ) : null}

            {canInspectTemplate ? (
              <ModelArmorFiltersCard
                inspection={templateInspection}
                loading={templateLoading}
                error={templateError}
                protectionOff={protectionOff}
                onRefresh={() => void loadTemplateInspection({ force: true })}
              />
            ) : null}

            <GuardrailEfficacyCard mode="safety" protectionOff={protectionOff} />
          </Grid>
        </>
      )}
    </div>
  );
}

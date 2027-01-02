import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { OpsSettings } from '@agy/shared';
import { AlertTriangle, ArrowRight, Eye, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react';
import {
  getModelArmorTemplate,
  getOpsSettings,
  type ModelArmorTemplateInspection,
} from '../api/client';
import { FindingsCard } from '../components/guardrails/FindingsCard';
import { GuardrailEfficacyCard } from '../components/guardrails/GuardrailEfficacyCard';
import { GuardrailsToolsView } from '../components/guardrails/GuardrailsToolsView';
import { LaptopSafetyCard } from '../components/guardrails/LaptopSafetyCard';
import {
  countEnabledModelArmorFilters,
  isModelArmorLiveVerified,
  ModelArmorFiltersCard,
} from '../components/guardrails/ModelArmorFiltersCard';
import { ProtectionCard } from '../components/guardrails/ProtectionCard';
import { ModelTest } from '../components/models/ModelTest';
import { SIMULATOR_TEST_LABEL_NOTE } from '../components/models/test/useModelTest';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { LoadError, Skeleton, ViewTabs, linkClass } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import type { Tone } from '../components/ui/tones';
import { Link, useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

export interface GuardrailsPosture {
  icon: LucideIcon;
  tone: Tone;
  title: string;
  detail: string;
}

/** Resolves the plain-English reason when the live Model Armor template check is not verified. */
export function getModelArmorIssueReason(
  inspection: ModelArmorTemplateInspection | null | undefined,
  templateError?: string | null,
  hasTemplate = false,
): string {
  const apiReason = inspection?.reason?.trim() || inspection?.note?.trim();
  if (apiReason) return apiReason;
  if (templateError?.trim()) return templateError.trim();
  if (inspection?.status === 'needs_access') {
    return 'Could not check Model Armor right now. Check API access and permissions.';
  }
  if (inspection?.status === 'local_dev') {
    return 'Live Model Armor check is not available in local mode.';
  }
  if (!hasTemplate) {
    return 'No Model Armor template is configured yet.';
  }
  return 'Model Armor template could not be verified.';
}

/**
 * Computes the header status for Prompt protection.
 * Shows green only when enforcement mode is mask and block and the live Model Armor template check succeeded.
 */
export function resolveGuardrailsPosture({
  mode,
  templateInspection,
  templateLoading = false,
  templateError = null,
}: {
  mode: OpsSettings['modelArmorMode'] | undefined;
  templateInspection: ModelArmorTemplateInspection | null;
  templateLoading?: boolean;
  templateError?: string | null;
}): GuardrailsPosture {
  const loc = templateInspection?.location;
  const liveVerified = isModelArmorLiveVerified(templateInspection);
  const filterCounts =
    liveVerified && templateInspection
      ? countEnabledModelArmorFilters(templateInspection)
      : null;
  const filterSummary = filterCounts
    ? `${filterCounts.enabled} of ${filterCounts.total} filters enabled`
    : null;
  const hasTemplate = Boolean(templateInspection?.templateId?.trim());
  const issueReason = getModelArmorIssueReason(templateInspection, templateError, hasTemplate);
  const issueDetail = [loc, issueReason].filter(Boolean).join(' · ');

  if (mode === 'disabled') {
    return {
      icon: ShieldOff,
      tone: 'bad',
      title: 'Protection off',
      detail: 'Prompts reach models without Model Armor screening.',
    };
  }

  if (mode === 'observe_only') {
    if (liveVerified) {
      return {
        icon: Eye,
        tone: 'warn',
        title: 'Monitor only',
        detail: [loc, filterSummary ?? 'Logging findings without blocking'].filter(Boolean).join(' · '),
      };
    }
    if (templateLoading && !templateInspection && !templateError) {
      return {
        icon: ShieldCheck,
        tone: 'blue',
        title: 'Checking prompt protection',
        detail: 'Verifying the configured Model Armor template.',
      };
    }
    const title =
      templateInspection?.status === 'unconfigured'
        ? hasTemplate
          ? 'Monitor only not active'
          : 'Monitor only not set up'
        : templateInspection?.status === 'needs_access'
          ? 'Monitor only not active'
          : 'Monitor only not verified';
    return {
      icon: AlertTriangle,
      tone: 'warn',
      title,
      detail: issueDetail,
    };
  }

  if (mode === 'enforce_mask') {
    if (liveVerified) {
      return {
        icon: ShieldCheck,
        tone: 'good',
        title: 'Mask and block active',
        detail: [loc, filterSummary ?? 'Masking sensitive data and blocking attacks']
          .filter(Boolean)
          .join(' · '),
      };
    }
    if (templateLoading && !templateInspection && !templateError) {
      return {
        icon: ShieldCheck,
        tone: 'blue',
        title: 'Checking prompt protection',
        detail: 'Verifying the configured Model Armor template.',
      };
    }
    const title =
      templateInspection?.status === 'unconfigured'
        ? hasTemplate
          ? 'Mask and block not active'
          : 'Model Armor not set up'
        : templateInspection?.status === 'needs_access'
          ? 'Mask and block not active'
          : 'Mask and block not verified';
    return {
      icon: AlertTriangle,
      tone: 'warn',
      title,
      detail: issueDetail,
    };
  }

  // Security auditor (settings not loaded) or initial loading when mode is unavailable.
  if (!templateInspection && !templateError) {
    return {
      icon: ShieldCheck,
      tone: 'blue',
      title: 'Checking prompt protection',
      detail: 'Verifying the configured Model Armor template and enforcement mode.',
    };
  }
  if (liveVerified) {
    return {
      icon: AlertTriangle,
      tone: 'warn',
      title: 'Enforcement mode unavailable',
      detail: [
        loc,
        filterSummary,
        'Template is reachable, but the enforcement mode could not be confirmed.',
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }
  return {
    icon: AlertTriangle,
    tone: 'warn',
    title:
      templateInspection?.status === 'unconfigured' && !hasTemplate
        ? 'Model Armor not set up'
        : 'Prompt protection not verified',
    detail: issueDetail,
  };
}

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
  const { access, can, capabilities, role, tree, treeError, reloadTree } = useSession();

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
    useState<ModelArmorTemplateInspection | null>(null);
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
    if ((effectiveView === 'protection' || effectiveView === 'tools') && canLoadOpsSettings) {
      void loadSettings();
    }
    if (effectiveView === 'protection' && canInspectTemplate) {
      void loadTemplateInspection();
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

  const effectiveMode = settings?.modelArmorMode ?? templateInspection?.modelArmorMode;
  const protectionOff = effectiveMode === 'disabled';

  const posture = useMemo(
    () =>
      resolveGuardrailsPosture({
        mode: effectiveMode,
        templateInspection,
        templateLoading,
        templateError,
      }),
    [effectiveMode, templateInspection, templateLoading, templateError],
  );

  return (
    <div className="space-y-[18px]" data-testid="guardrails-page">
      <PageBar title="Guardrails" />
      <ViewTabs page="guardrails" views={views} active={effectiveView} />
      {!canEdit && effectiveView !== 'simulator' ? <ReadOnlyNotice /> : null}

      {effectiveView === 'simulator' ? (
        <div className="space-y-3">
          <p data-testid="simulator-test-label-note" className="text-small text-muted">
            {SIMULATOR_TEST_LABEL_NOTE}
          </p>
          <ModelTest />
        </div>
      ) : effectiveView === 'tools' ? (
        <div className="space-y-[18px]">
          {treeError && !org ? (
            <LoadError
              what="Organization policy"
              detail={treeError}
              onRetry={() => void reloadTree()}
            />
          ) : (
            <GuardrailsToolsView org={org} canEdit={canEdit} />
          )}
          {canLoadOpsSettings ? (
            <Grid>
              {settings ? (
                <LaptopSafetyCard
                  settings={settings}
                  canEdit={canEdit}
                  onSaved={setSettings}
                  onStale={loadSettings}
                  orgAllowedMcpServers={org?.policy.allowedMcpServers ?? []}
                />
              ) : error ? (
                <div data-span={12} style={{ '--span': 12 } as CSSProperties}>
                  <LoadError
                    what="Laptop safety"
                    detail={error}
                    onRetry={() => void loadSettings()}
                  />
                </div>
              ) : (
                <div
                  data-testid="laptop-safety-skeleton"
                  data-span={12}
                  style={{ '--span': 12 } as CSSProperties}
                >
                  <Skeleton className="h-[260px] rounded-2xl" />
                </div>
              )}
            </Grid>
          ) : null}
        </div>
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

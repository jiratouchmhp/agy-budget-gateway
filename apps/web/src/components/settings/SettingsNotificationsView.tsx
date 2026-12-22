import { useEffect, useState } from 'react';
import type { EmailTransport, OpsSettings, TestEmailResponse } from '@agy/shared';
import {
  ApiError,
  sendTestEmail,
  testAlertWebhook,
  updateOpsSettings,
} from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  ReadOnlySettingRows,
  SettingsSection,
  useUnsavedChangesGuard,
} from './SettingsShared';

function describeEmailTransport(
  transport: EmailTransport | undefined,
): { label: string; tone: 'healthy' | 'alert'; hint: string } | null {
  switch (transport) {
    case 'smtp':
      return {
        label: 'Mail server configured',
        tone: 'healthy',
        hint: 'Budget alerts are emailed through your mail server.',
      };
    case 'webhook':
      return {
        label: 'Email service configured',
        tone: 'healthy',
        hint: 'Budget alerts are delivered through your email webhook service.',
      };
    case 'none':
      return {
        label: 'Email not configured',
        tone: 'alert',
        hint: 'No mail server is configured in deployment settings, so alert emails cannot be sent yet.',
      };
    default:
      return null;
  }
}

export function SettingsNotificationsView({
  settings,
  canEdit,
  onSaved,
  onReload,
}: {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (updated: OpsSettings) => Promise<void>;
  onReload: () => Promise<void>;
}) {
  const { capabilities } = useSession();
  const { pushToast } = useToast();

  const [slackUrl, setSlackUrl] = useState(settings.slackWebhookUrl ?? '');
  const [teamsUrl, setTeamsUrl] = useState(settings.teamsWebhookUrl ?? '');
  const [emailsRaw, setEmailsRaw] = useState(settings.alertEmailRecipients.join(', '));

  const [savingWebhooks, setSavingWebhooks] = useState(false);
  const [savingEmail, setSavingEmail] = useState(false);

  const [testingChannel, setTestingChannel] = useState<'slack' | 'teams' | null>(null);
  const [webhookResults, setWebhookResults] = useState<
    Partial<Record<'slack' | 'teams', { ok: boolean; message: string }>>
  >({});

  const [sendingEmail, setSendingEmail] = useState(false);
  const [testEmailResult, setTestEmailResult] = useState<Pick<
    TestEmailResponse,
    'ok' | 'message' | 'recipients'
  > | null>(null);

  useEffect(() => {
    setSlackUrl(settings.slackWebhookUrl ?? '');
    setTeamsUrl(settings.teamsWebhookUrl ?? '');
    setEmailsRaw(settings.alertEmailRecipients.join(', '));
  }, [settings]);

  const webhooksDirty =
    slackUrl.trim() !== (settings.slackWebhookUrl ?? '') ||
    teamsUrl.trim() !== (settings.teamsWebhookUrl ?? '');
  const emailDirty = emailsRaw.trim() !== settings.alertEmailRecipients.join(', ');
  const transportStatus = describeEmailTransport(capabilities.emailTransport);

  useUnsavedChangesGuard(canEdit && (webhooksDirty || emailDirty));

  async function savePatch(
    patch: Parameters<typeof updateOpsSettings>[0],
    successTitle: string,
    setBusy: (b: boolean) => void,
  ) {
    if (!canEdit) return;
    setBusy(true);
    try {
      const updated = await updateOpsSettings({
        ...patch,
        expectedUpdatedAt: settings.updatedAt,
      });
      await onSaved(updated);
      pushToast({ variant: 'success', title: successTitle });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        pushToast({
          variant: 'warning',
          title: 'Settings changed elsewhere',
          description: 'Reloaded the latest saved values. Review and save again.',
        });
        await onReload();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save notification settings',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTestWebhook(channel: 'slack' | 'teams') {
    if (!canEdit) return;
    const url = (channel === 'slack' ? slackUrl : teamsUrl).trim();
    if (!url) {
      pushToast({
        variant: 'warning',
        title: `Enter a ${channel === 'slack' ? 'Slack' : 'Microsoft Teams'} webhook address first`,
      });
      return;
    }
    setTestingChannel(channel);
    try {
      const res = await testAlertWebhook({ channel, webhookUrl: url });
      setWebhookResults((prev) => ({ ...prev, [channel]: { ok: res.ok, message: res.message } }));
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Test message delivered' : 'Webhook test failed',
        description: res.message,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook test failed.';
      setWebhookResults((prev) => ({ ...prev, [channel]: { ok: false, message: msg } }));
      pushToast({ variant: 'error', title: 'Webhook test failed', description: msg });
    } finally {
      setTestingChannel(null);
    }
  }

  async function handleSendTestEmail() {
    if (!canEdit) return;
    setSendingEmail(true);
    setTestEmailResult(null);
    try {
      const res = await sendTestEmail();
      setTestEmailResult({
        ok: res.ok,
        message: res.message,
        recipients: res.recipients ?? [],
      });
    } catch (err) {
      setTestEmailResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Could not send test email.',
        recipients: [],
      });
    } finally {
      setSendingEmail(false);
    }
  }

  return (
    <div className="space-y-8">
      {/* Chat webhooks: Slack & Microsoft Teams */}
      <SettingsSection
        title="Slack and Microsoft Teams"
        hint="Posts budget threshold warnings directly into a team channel when spending crosses 70%, 85%, 90%, or 100% of a cap."
        canEdit={canEdit}
        dirty={webhooksDirty}
        saving={savingWebhooks}
        saveLabel="Save webhooks"
        onSave={() =>
          void savePatch(
            {
              slackWebhookUrl: slackUrl.trim() || null,
              teamsWebhookUrl: teamsUrl.trim() || null,
            },
            'Chat webhooks saved',
            setSavingWebhooks,
          )
        }
        onReset={() => {
          setSlackUrl(settings.slackWebhookUrl ?? '');
          setTeamsUrl(settings.teamsWebhookUrl ?? '');
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Slack webhook',
                hint: 'Incoming webhook for Slack alerts.',
                value: settings.slackWebhookUrl ? 'Configured' : 'Not set up',
              },
              {
                label: 'Microsoft Teams webhook',
                hint: 'Incoming webhook for Teams alerts.',
                value: settings.teamsWebhookUrl ? 'Configured' : 'Not set up',
              },
            ]}
          />
        ) : (
          <div className="space-y-5 max-w-2xl">
            <div>
              <label htmlFor="ops-slack" className="ledger-label whitespace-normal">
                Slack incoming webhook
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="ops-slack"
                  type="url"
                  placeholder="https://hooks.slack.com/services/…"
                  value={slackUrl}
                  onChange={(e) => setSlackUrl(e.target.value)}
                  className="ledger-input font-code"
                />
                <button
                  type="button"
                  id="btn-test-slack-webhook"
                  disabled={testingChannel !== null || !slackUrl.trim()}
                  onClick={() => void handleTestWebhook('slack')}
                  className="ledger-btn-secondary shrink-0"
                >
                  {testingChannel === 'slack' ? 'Sending…' : 'Send test'}
                </button>
              </div>
              {webhookResults.slack ? (
                <p
                  role="status"
                  className={cn(
                    'mt-1.5 text-small',
                    webhookResults.slack.ok ? 'text-positive' : 'text-status-blocked',
                  )}
                >
                  {webhookResults.slack.message}
                </p>
              ) : (
                <p className="ledger-hint">Must be an https:// address.</p>
              )}
            </div>

            <div>
              <label htmlFor="ops-teams" className="ledger-label whitespace-normal">
                Microsoft Teams webhook
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="ops-teams"
                  type="url"
                  placeholder="https://outlook.office.com/webhook/…"
                  value={teamsUrl}
                  onChange={(e) => setTeamsUrl(e.target.value)}
                  className="ledger-input font-code"
                />
                <button
                  type="button"
                  id="btn-test-teams-webhook"
                  disabled={testingChannel !== null || !teamsUrl.trim()}
                  onClick={() => void handleTestWebhook('teams')}
                  className="ledger-btn-secondary shrink-0"
                >
                  {testingChannel === 'teams' ? 'Sending…' : 'Send test'}
                </button>
              </div>
              {webhookResults.teams ? (
                <p
                  role="status"
                  className={cn(
                    'mt-1.5 text-small',
                    webhookResults.teams.ok ? 'text-positive' : 'text-status-blocked',
                  )}
                >
                  {webhookResults.teams.message}
                </p>
              ) : (
                <p className="ledger-hint">Must be an https:// address.</p>
              )}
            </div>
          </div>
        )}
      </SettingsSection>

      {/* Email delivery */}
      <SettingsSection
        title="Email delivery"
        hint="Sends budget alerts and delivery notifications to the saved addresses below."
        canEdit={canEdit}
        dirty={emailDirty}
        saving={savingEmail}
        saveLabel="Save recipients"
        extraAction={
          transportStatus ? (
            <span data-testid="ops-email-status">
              <StatusTag label={transportStatus.label} tone={transportStatus.tone} />
            </span>
          ) : null
        }
        onSave={() => {
          const recipients = emailsRaw
            .split(/[,\n]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          void savePatch(
            { alertEmailRecipients: recipients },
            'Alert email recipients saved',
            setSavingEmail,
          );
        }}
        onReset={() => setEmailsRaw(settings.alertEmailRecipients.join(', '))}
        testId="ops-email-settings"
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Mail delivery status',
                hint: transportStatus?.hint,
                value: transportStatus?.label ?? 'Unknown',
              },
              {
                label: 'Recipients',
                value:
                  settings.alertEmailRecipients.length > 0
                    ? settings.alertEmailRecipients.join(', ')
                    : 'No recipients saved',
              },
            ]}
          />
        ) : (
          <div className="max-w-2xl space-y-3">
            <div>
              <label htmlFor="ops-emails" className="ledger-label whitespace-normal">
                Alert email recipients
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="ops-emails"
                  type="text"
                  placeholder="finops@example.com, platform-ops@example.com"
                  value={emailsRaw}
                  onChange={(e) => {
                    setEmailsRaw(e.target.value);
                    setTestEmailResult(null);
                  }}
                  className="ledger-input font-code"
                />
                <button
                  type="button"
                  id="btn-send-test-email"
                  data-testid="btn-send-test-email"
                  disabled={sendingEmail || emailDirty}
                  onClick={() => void handleSendTestEmail()}
                  className="ledger-btn-secondary shrink-0"
                >
                  {sendingEmail ? 'Sending…' : 'Send test email'}
                </button>
              </div>
              <p className="ledger-hint">
                {emailDirty
                  ? 'Save recipients first so the test email goes to the saved addresses.'
                  : (transportStatus?.hint ?? 'Separate multiple addresses with commas.')}
              </p>
            </div>

            {testEmailResult ? (
              <div
                role="status"
                data-testid="ops-test-email-result"
                className={cn(
                  'border-l-2 pl-3 text-body',
                  testEmailResult.ok
                    ? 'border-positive-fill text-positive'
                    : 'border-status-blocked text-status-blocked',
                )}
              >
                <p>{testEmailResult.message}</p>
                {testEmailResult.ok && testEmailResult.recipients.length > 0 ? (
                  <p className="mt-0.5 text-small text-mid">
                    Sent to {testEmailResult.recipients.join(', ')}.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </SettingsSection>

      {/* Which events notify */}
      <SettingsSection
        title="Which events send notifications"
        hint="Notifications go to your saved channels and also appear in Inbox."
        canEdit={false}
      >
        <ul className="divide-y divide-line border-y border-line text-body">
          <li className="flex flex-wrap items-baseline justify-between gap-2 py-3">
            <span className="font-medium text-ink">Budget threshold warnings</span>
            <span className="text-small text-mid">70%, 85%, and 90% of any cap</span>
          </li>
          <li className="flex flex-wrap items-baseline justify-between gap-2 py-3">
            <span className="font-medium text-ink">Cap reached</span>
            <span className="text-small text-mid">100% of a personal, team, unit, or org cap</span>
          </li>
          <li className="flex flex-wrap items-baseline justify-between gap-2 py-3">
            <span className="font-medium text-ink">Unusual hourly spend or request spikes</span>
            <span className="text-small text-mid">Thresholds configured in Guardrails</span>
          </li>
          <li className="flex flex-wrap items-baseline justify-between gap-2 py-3">
            <span className="font-medium text-ink">Extra budget requests</span>
            <span className="text-small text-mid">Appears in Inbox for team, unit, or org admins</span>
          </li>
        </ul>
      </SettingsSection>
    </div>
  );
}

import { useState } from 'react';
import { DEFAULT_BUDGET_THRESHOLDS, describeAlertRecipients, type OpsSettings, type TestEmailResponse } from '@agy/shared';
import { BellRing, Inbox, Mail, MessagesSquare, Slack, TriangleAlert, Zap, type LucideIcon } from 'lucide-react';
import { sendTestEmail, testAlertWebhook } from '../../api/client';
import { useSession } from '../../session';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { Link } from '../../router';
import { Field, OnOff, SettingsCard, TestResult } from './SettingsCard';
import { Invalid, httpsAddress, useSettings, useSettingsCard } from './settingsStore';

const CHAT = {
  slack: { name: 'Slack', icon: Slack, field: 'slackWebhookUrl', input: 'ops-slack', example: 'https://hooks.slack.com/services/…' },
  teams: {
    name: 'Microsoft Teams',
    icon: MessagesSquare,
    field: 'teamsWebhookUrl',
    input: 'ops-teams',
    example: 'https://outlook.office.com/webhook/…',
  },
} as const satisfies Record<string, { name: string; icon: LucideIcon; field: keyof OpsSettings; input: string; example: string }>;

function ChatCard({ channel }: { channel: keyof typeof CHAT }) {
  const { settings } = useSettings();
  const { name, icon, field, input, example } = CHAT[channel];
  const saved = settings[field] ?? '';
  const card = useSettingsCard(channel, { url: saved });
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const url = card.value.url.trim();

  async function test() {
    setTesting(true);
    try {
      const { ok, message } = await testAlertWebhook({ channel, webhookUrl: url });
      setResult({ ok, message });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : 'The test message could not be sent.' });
    } finally {
      setTesting(false);
    }
  }

  return (
    <SettingsCard
      state={card}
      icon={icon}
      tone={saved ? 'blue' : 'plain'}
      title={name}
      finding={saved ? 'Connected' : 'Off'}
      info={`Create an incoming webhook in ${name} and paste its URL here. Budget alerts will be posted to that channel.`}
      facts={[{ label: 'Channel', value: <OnOff on={Boolean(saved)} off="Not configured" /> }]}
      onSave={() => void card.submit(() => ({ [field]: httpsAddress(url) }), `${name} saved`)}
      form={
        <Field label="Webhook URL" htmlFor={input} hint="Must start with https://. Leave blank to disable.">
          <input
            id={input}
            type="url"
            placeholder={example}
            value={card.value.url}
            onChange={(e) => {
              card.set({ url: e.target.value });
              setResult(null);
            }}
            className="ledger-input font-code"
          />
        </Field>
      }
    >
      {card.canEdit && (saved || card.editing) ? (
        <div className="order-1 space-y-3">
          <button
            type="button"
            id={`btn-test-${channel}-webhook`}
            disabled={testing || !url}
            aria-busy={testing || undefined}
            onClick={() => void test()}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Send test
          </button>
          {result ? <TestResult ok={result.ok}>{result.message}</TestResult> : null}
        </div>
      ) : null}
    </SettingsCard>
  );
}

const TRANSPORT = {
  smtp: { label: 'Mail server', ok: true },
  webhook: { label: 'Email service', ok: true },
  none: { label: 'Not configured', ok: false },
} as const;

function EmailCard() {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const transport = capabilities.emailTransport ? TRANSPORT[capabilities.emailTransport] : null;
  const recipients = settings.alertEmailRecipients;
  const card = useSettingsCard('email', { emails: recipients.join(', ') });
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Pick<TestEmailResponse, 'ok' | 'message' | 'recipients'> | null>(null);

  async function sendTest() {
    setSending(true);
    setResult(null);
    try {
      const { ok, message, recipients: sentTo } = await sendTestEmail();
      setResult({ ok, message, recipients: sentTo ?? [] });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : 'The test email could not be sent.', recipients: [] });
    } finally {
      setSending(false);
    }
  }

  return (
    <SettingsCard
      state={card}
      icon={Mail}
      tone={transport?.ok && recipients.length > 0 ? 'blue' : 'plain'}
      testId="ops-email-settings"
      title="Email"
      finding={describeAlertRecipients(recipients.length, transport ? transport.ok : null)}
      info="Budget alerts are sent to these recipients. Mail server credentials are configured in deployment settings."
      facts={[
        {
          label: 'Delivery method',
          value: (
            <span data-testid="ops-email-status">
              {transport ? <Chip tone={transport.ok ? 'good' : 'warn'}>{transport.label}</Chip> : 'Unknown'}
            </span>
          ),
        },
        {
          label: 'Recipients',
          stacked: recipients.length > 0,
          value:
            recipients.length > 0 ? (
              <ul className="space-y-0.5 text-small font-medium text-ink">
                {recipients.map((addr) => (
                  <li key={addr} title={addr} className="truncate">
                    {addr}
                  </li>
                ))}
              </ul>
            ) : (
              'None configured'
            ),
        },
      ]}
      onSave={() =>
        void card.submit(
          () => {
            const alertEmailRecipients = card.value.emails
              .split(/[,\n]+/)
              .map((s) => s.trim())
              .filter(Boolean);
            const wrong = alertEmailRecipients.find((s) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
            if (wrong) throw new Invalid(`"${wrong}" is not an email address.`);
            return { alertEmailRecipients };
          },
          'Email addresses saved',
        )
      }
      form={
        <Field label="Email addresses" htmlFor="ops-emails" hint={card.dirty ? 'Save first, then send a test.' : 'Separate addresses with commas.'}>
          <input
            id="ops-emails"
            type="text"
            placeholder="finops@example.com, platform@example.com"
            value={card.value.emails}
            onChange={(e) => {
              card.set({ emails: e.target.value });
              setResult(null);
            }}
            className="ledger-input"
          />
        </Field>
      }
    >
      {card.canEdit ? (
        <div className="order-1 space-y-3">
          <button
            type="button"
            id="btn-send-test-email"
            data-testid="btn-send-test-email"
            disabled={sending || card.dirty}
            aria-busy={sending || undefined}
            onClick={() => void sendTest()}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Send test email
          </button>
          {result ? (
            <TestResult ok={result.ok} testId="ops-test-email-result">
              <p>{result.message}</p>
              {result.ok && result.recipients.length > 0 ? <p>Sent to {result.recipients.join(', ')}.</p> : null}
            </TestResult>
          ) : null}
        </div>
      ) : null}
    </SettingsCard>
  );
}

const EVENTS: ReadonlyArray<{ icon: LucideIcon; title: string }> = [
  { icon: TriangleAlert, title: 'Budget alert' },
  { icon: BellRing, title: 'Limit reached' },
  { icon: Zap, title: 'Spend anomaly' },
  { icon: Inbox, title: 'Budget top-up request' },
];

/** What triggers notifications: organization budget thresholds and system events. */
function EventsCard() {
  const { tree } = useSession();
  const policy = tree?.organizations[0]?.policy;
  const alert1 = policy?.alertPct1 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct1;
  const alert2 = policy?.alertPct2 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct2;
  const downgrade = policy?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
  const stop = policy?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;
  const marks = [
    { at: alert1, label: 'First alert', color: 'var(--warn-fill)' },
    { at: alert2, label: 'Second alert', color: 'var(--warn-fill)' },
    { at: downgrade, label: 'Auto-downgrade', color: 'var(--hot-fill)' },
    { at: stop, label: 'Hard stop', color: 'var(--bad-fill)' },
  ];
  return (
    <Card
      span={12}
      icon={BellRing}
      title="Alert triggers"
      finding={`First alert at **${alert1}%**`}
      info="Default organization budget thresholds. Business units, teams, and users with custom overrides follow their own thresholds. Every alert also appears in the Inbox."
      action={
        <Link to={{ page: 'budgets', view: 'policies' }} className={linkClass}>
          Budget policies
        </Link>
      }
    >
      <div className="pt-2 pb-5">
        <div className="relative h-2.5 rounded-full bg-well">
          <span
            className="anim-grow-x absolute inset-0 rounded-full"
            style={{
              background: `linear-gradient(90deg, var(--viz-1) 0 ${marks[0].at}%, var(--warn-fill) ${marks[0].at}% ${marks[2].at}%, var(--hot-fill) ${marks[2].at}%)`,
            }}
          />
          {marks.map((m) => (
            <span
              key={m.label}
              aria-hidden="true"
              style={{ left: `${m.at}%`, background: m.color }}
              className="absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-card shadow-ledger"
            />
          ))}
        </div>
        <ol className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-4">
          {marks.map((m) => (
            <li key={m.label} className="flex items-center gap-2 text-small text-mid">
              <span aria-hidden="true" style={{ background: m.color }} className="size-2.5 shrink-0 rounded-full" />
              <span>
                <b className="font-mono-tabular font-semibold text-ink">{m.at}%</b> {m.label}
              </span>
            </li>
          ))}
        </ol>
      </div>
      <ul className="grid gap-3 border-t border-line pt-4 sm:grid-cols-2 xl:grid-cols-4">
        {EVENTS.map((e) => (
          <li key={e.title} className="flex items-center gap-3">
            <IconTile icon={e.icon} tone="plain" size="sm" />
            <span className="min-w-0 text-small font-semibold text-ink">{e.title}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function SettingsNotificationsView() {
  return (
    <Grid>
      <EmailCard />
      <ChatCard channel="slack" />
      <ChatCard channel="teams" />
      <EventsCard />
    </Grid>
  );
}

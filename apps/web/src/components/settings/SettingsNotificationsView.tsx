import { useState, type KeyboardEvent } from 'react';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  describeAlertRecipients,
  type OpsSettings,
  type TestEmailResponse,
} from '@agy/shared';
import {
  BellRing,
  Inbox,
  Mail,
  MessagesSquare,
  Send,
  Slack,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { sendTestEmail, testAlertWebhook } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { Field, OnOff, TestResult } from './SettingsCard';
import { httpsAddress, useSettings, useSettingsCard } from './settingsStore';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EVENTS: ReadonlyArray<{ icon: LucideIcon; title: string }> = [
  { icon: TriangleAlert, title: 'Budget alert' },
  { icon: BellRing, title: 'Limit reached' },
  { icon: Zap, title: 'Spend anomaly' },
  { icon: Inbox, title: 'Budget top-up request' },
];

/** Top full-width visual threshold bar: what triggers notifications across all channels. */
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
      wide
      icon={BellRing}
      testId="ops-alert-triggers-card"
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

const TRANSPORT = {
  smtp: { label: 'Mail server', ok: true },
  webhook: { label: 'Email service', ok: true },
  none: { label: 'Not configured', ok: false },
} as const;

function parseEmails(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\n\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function EmailCard() {
  const { settings, canEdit } = useSettings();
  const { capabilities } = useSession();
  const transport = capabilities.emailTransport ? TRANSPORT[capabilities.emailTransport] : null;
  const transportMissing = capabilities.emailTransport === 'none';

  const savedList = settings.alertEmailRecipients;
  const card = useSettingsCard('email', { emails: savedList.join(', ') });
  const chips = parseEmails(card.value.emails);

  const [draftInput, setDraftInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Pick<TestEmailResponse, 'ok' | 'message' | 'recipients'> | null>(null);

  function addDraftTokens(raw: string) {
    const tokens = parseEmails(raw);
    if (tokens.length === 0) return;
    const bad = tokens.find((t) => !EMAIL_RE.test(t));
    if (bad) {
      setInputError(`"${bad}" is not a valid email address.`);
      return;
    }
    const merged = Array.from(new Set([...chips, ...tokens]));
    card.set({ emails: merged.join(', ') });
    setDraftInput('');
    setInputError(null);
    setResult(null);
  }

  function removeEmail(addr: string) {
    const next = chips.filter((c) => c !== addr);
    card.set({ emails: next.join(', ') });
    setResult(null);
  }

  function onInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addDraftTokens(draftInput);
    } else if (e.key === 'Backspace' && !draftInput && chips.length > 0) {
      removeEmail(chips[chips.length - 1]);
    }
  }

  async function saveEmails(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit || card.saving) return;
    const pending = draftInput.trim();
    const combined = pending ? Array.from(new Set([...chips, ...parseEmails(pending)])) : chips;
    const bad = combined.find((s) => !EMAIL_RE.test(s));
    if (bad) {
      setInputError(`"${bad}" is not a valid email address.`);
      return;
    }
    setDraftInput('');
    setInputError(null);
    await card.submit(() => ({ alertEmailRecipients: combined }), 'Email recipients saved');
  }

  async function sendTest() {
    if (transportMissing) return;
    setSending(true);
    setResult(null);
    try {
      const { ok, message, recipients: sentTo } = await sendTestEmail();
      setResult({ ok, message, recipients: sentTo ?? [] });
    } catch (err) {
      setResult({
        ok: false,
        message: err instanceof Error ? err.message : 'The test email could not be sent.',
        recipients: [],
      });
    } finally {
      setSending(false);
    }
  }

  const hasUnsavedInput = card.dirty || Boolean(draftInput.trim());

  return (
    <Card
      span={4}
      icon={Mail}
      tone={transport?.ok && savedList.length > 0 ? 'blue' : 'plain'}
      testId="ops-email-settings"
      title="Email"
      finding={describeAlertRecipients(savedList.length, transport ? transport.ok : null)}
      info="Budget alerts are sent to these recipients. Mail server credentials are configured in deployment settings."
      action={
        <div className="flex items-center gap-1.5">
          {hasUnsavedInput ? <Chip tone="warn">Unsaved</Chip> : null}
          <span data-testid="ops-email-status">
            {transport ? (
              <Chip tone={transport.ok ? 'good' : 'warn'}>{transport.label}</Chip>
            ) : (
              <Chip tone="plain">Unknown</Chip>
            )}
          </span>
        </div>
      }
    >
      <form noValidate onSubmit={(e) => void saveEmails(e)} className="flex flex-1 flex-col gap-3.5">
        {transportMissing ? (
          <p
            data-testid="ops-email-transport-note"
            className="rounded-xl border border-status-alert-border bg-warn-soft/45 px-3 py-2 text-caption text-ink"
          >
            Mail delivery is not configured in deployment settings yet. Add recipients now; test delivery activates once SMTP or an email webhook is configured.
          </p>
        ) : null}

        <div className="space-y-2">
          <label htmlFor="ops-emails" className="ledger-label mb-0">
            Recipients
          </label>
          {canEdit ? (
            <div className="rounded-xl border border-line bg-paper p-2 transition-colors focus-within:border-plot focus-within:ring-2 focus-within:ring-plot/25">
              {chips.length > 0 ? (
                <ul className="mb-1.5 flex flex-wrap gap-1.5" data-testid="ops-email-chips">
                  {chips.map((addr) => (
                    <li
                      key={addr}
                      className="inline-flex max-w-full items-center gap-1 rounded-lg border border-line bg-card py-0.5 pr-1 pl-2 text-caption font-medium text-ink"
                    >
                      <span className="truncate" title={addr}>
                        {addr}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${addr}`}
                        onClick={() => removeEmail(addr)}
                        className="grid size-4 shrink-0 place-items-center rounded text-muted hover:bg-well hover:text-ink"
                      >
                        <X className="size-3" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <input
                id="ops-emails"
                data-testid="ops-emails"
                type="text"
                placeholder={chips.length > 0 ? 'Add another email…' : 'finops@example.com (press Enter)'}
                value={draftInput}
                onChange={(e) => {
                  setDraftInput(e.target.value);
                  setInputError(null);
                  setResult(null);
                }}
                onKeyDown={onInputKeyDown}
                onBlur={() => {
                  if (draftInput.trim()) addDraftTokens(draftInput);
                }}
                className="w-full bg-transparent px-1 py-1 text-small text-ink placeholder:text-muted focus:outline-none"
              />
            </div>
          ) : savedList.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5">
              {savedList.map((addr) => (
                <li
                  key={addr}
                  className="rounded-lg border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink"
                >
                  {addr}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-small text-muted">No recipients configured.</p>
          )}
          {inputError ? <p className="text-caption text-bad">{inputError}</p> : null}
        </div>

        {card.error ? (
          <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
            {card.error}
          </p>
        ) : null}

        {result ? (
          <TestResult ok={result.ok} testId="ops-test-email-result">
            <p>{result.message}</p>
            {result.ok && result.recipients.length > 0 ? <p>Sent to {result.recipients.join(', ')}.</p> : null}
          </TestResult>
        ) : null}

        {canEdit ? (
          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
            <button
              type="button"
              id="btn-send-test-email"
              data-testid="btn-send-test-email"
              disabled={sending || transportMissing || hasUnsavedInput || savedList.length === 0}
              title={
                transportMissing
                  ? 'Configure an email transport in deployment settings to send test emails.'
                  : hasUnsavedInput
                    ? 'Save recipient changes before sending a test email.'
                    : savedList.length === 0
                      ? 'Add and save at least one recipient first.'
                      : undefined
              }
              aria-busy={sending || undefined}
              onClick={() => void sendTest()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Send className="size-3" strokeWidth={1.75} aria-hidden="true" />
              {sending ? 'Sending…' : 'Send test email'}
            </button>
            <div className="flex items-center gap-1.5">
              {hasUnsavedInput ? (
                <button
                  type="button"
                  disabled={card.saving}
                  onClick={() => {
                    setDraftInput('');
                    setInputError(null);
                    card.cancel();
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Cancel
                </button>
              ) : null}
              <button
                type="submit"
                data-testid="btn-save-email-recipients"
                disabled={!hasUnsavedInput || card.saving}
                aria-busy={card.saving || undefined}
                className="ledger-btn-primary ledger-btn-sm"
              >
                {card.saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

const CHAT = {
  slack: {
    name: 'Slack',
    icon: Slack,
    field: 'slackWebhookUrl',
    input: 'ops-slack',
    example: 'https://hooks.slack.com/services/…',
  },
  teams: {
    name: 'Microsoft Teams',
    icon: MessagesSquare,
    field: 'teamsWebhookUrl',
    input: 'ops-teams',
    example: 'https://outlook.office.com/webhook/…',
  },
} as const satisfies Record<
  string,
  { name: string; icon: LucideIcon; field: keyof OpsSettings; input: string; example: string }
>;

function ChatCard({ channel }: { channel: keyof typeof CHAT }) {
  const { settings, canEdit } = useSettings();
  const { name, icon, field, input, example } = CHAT[channel];
  const saved = settings[field] ?? '';
  const card = useSettingsCard(channel, { url: saved });
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const url = card.value.url.trim();
  const canTest = Boolean(url) && /^https:\/\//i.test(url);

  async function test() {
    setTesting(true);
    try {
      const { ok, message } = await testAlertWebhook({ channel, webhookUrl: url });
      setResult({ ok, message });
    } catch (err) {
      setResult({
        ok: false,
        message: err instanceof Error ? err.message : 'The test message could not be sent.',
      });
    } finally {
      setTesting(false);
    }
  }

  return (
    <Card
      span={4}
      icon={icon}
      tone={saved ? 'blue' : 'plain'}
      testId={`ops-${channel}-settings`}
      title={name}
      finding={saved ? 'Connected' : 'Off'}
      info={`Create an incoming webhook in ${name} and paste its URL here. You can send a test before saving.`}
      action={
        <div className="flex items-center gap-1.5">
          {card.dirty ? <Chip tone="warn">Unsaved</Chip> : null}
          <OnOff on={Boolean(saved)} off="Off" />
        </div>
      }
    >
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!canEdit || !card.dirty || card.saving) return;
          void card.submit(() => ({ [field]: httpsAddress(url) }), `${name} saved`);
        }}
        className="flex flex-1 flex-col gap-3.5"
      >
        {canEdit ? (
          <Field
            label="Incoming webhook URL"
            htmlFor={input}
            hint="Must start with https://. Leave blank to disable."
          >
            <input
              id={input}
              data-testid={input}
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
        ) : (
          <p className="text-small text-mid">
            {saved ? 'Incoming webhook configured.' : 'Not configured.'}
          </p>
        )}

        {card.error ? (
          <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
            {card.error}
          </p>
        ) : null}

        {result ? <TestResult ok={result.ok}>{result.message}</TestResult> : null}

        {canEdit ? (
          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
            <button
              type="button"
              id={`btn-test-${channel}-webhook`}
              data-testid={`btn-test-${channel}-webhook`}
              disabled={testing || !canTest}
              aria-busy={testing || undefined}
              onClick={() => void test()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Send className="size-3" strokeWidth={1.75} aria-hidden="true" />
              {testing ? 'Sending…' : 'Send test'}
            </button>
            <div className="flex items-center gap-1.5">
              {card.dirty ? (
                <button
                  type="button"
                  disabled={card.saving}
                  onClick={() => {
                    card.cancel();
                    setResult(null);
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Cancel
                </button>
              ) : null}
              <button
                type="submit"
                data-testid={`btn-save-${channel}-webhook`}
                disabled={!card.dirty || card.saving}
                aria-busy={card.saving || undefined}
                className="ledger-btn-primary ledger-btn-sm"
              >
                {card.saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

export function SettingsNotificationsView() {
  return (
    <Grid>
      <EventsCard />
      <EmailCard />
      <ChatCard channel="slack" />
      <ChatCard channel="teams" />
    </Grid>
  );
}

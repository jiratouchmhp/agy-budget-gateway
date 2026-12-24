import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { FastifyBaseLogger } from 'fastify';
import {
  isSafeHttpsIssuerUrl,
  type BudgetAlertEvent,
  type ComponentHealthCheck,
  type EmailTransport,
  type FinOpsAnomaly,
  type OpsSettings,
  type TestEmailResponse,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { assertSafeModelApiBaseWithDns } from './modelOnboardingService.js';

export type AlertCategory =
  | 'budget_threshold'
  | 'finops_anomaly'
  | 'topup'
  | 'hourly_runaway'
  | 'test';
export type AlertSeverity = 'info' | 'warning' | 'critical';

type DispatchLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
type DispatchServices = Pick<AppServices, 'repo' | 'config'>;

export interface AlertDispatchInput {
  category: AlertCategory;
  severity: AlertSeverity;
  title: string;
  summary: string;
  /** Plain-text body for Slack, email fallback, and PagerDuty */
  text: string;
  /** Rich markdown body for Microsoft Teams MessageCard */
  markdownBody?: string;
  /** Optional HTML body for email webhook relays */
  htmlBody?: string;
  /** Optional Teams theme hex color (6 hex chars without '#') */
  themeColor?: string;
  /** Optional deduplication key for PagerDuty / external alert relays */
  dedupKey?: string;
  /** Structured alert metadata */
  metadata?: Record<string, unknown>;
  /** Override email recipients (defaults to opsSettings.alertEmailRecipients) */
  emailRecipients?: string[];
}

export interface AlertChannelResult {
  channel: 'slack' | 'teams' | 'email_webhook' | 'email_smtp' | 'pagerduty';
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
  statusCode?: number;
  /** Addresses the mail server turned down while it accepted the others. */
  refusedRecipients?: string[];
}

export interface AlertDispatchResult {
  channels: AlertChannelResult[];
}

export interface AlertDispatchOptions {
  log?: DispatchLog;
  opsSettings?: OpsSettings;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Channels that already carried this alert (`slack`, `teams`, `email`, `pagerduty`). */
  skipChannels?: readonly string[];
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  /** How long to wait for each answer from the mail server. */
  timeoutMs?: number;
}

export interface SmtpMessage {
  to: string[];
  subject: string;
  text: string;
}

export interface SmtpDelivery {
  accepted: string[];
  rejected: Array<{ address: string; reason: string }>;
}

const EMAIL_SIMPLE_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const WEBHOOK_TIMEOUT_MS = 5_000;
const SMTP_ANSWER_TIMEOUT_MS = 8_000;
/** Pub/Sub waits 30 seconds for the whole request, so one email must not take longer than this. */
const SMTP_TOTAL_TIMEOUT_MS = 20_000;

function sanitizeHeaderValue(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, ' ').trim();
}

function sanitizeEnvelopeAddress(raw: string): string | null {
  const cleaned = sanitizeHeaderValue(raw).replace(/[<>]/g, '').trim();
  if (!cleaned || !EMAIL_SIMPLE_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function normalizeRecipients(raw: readonly unknown[]): string[] {
  return Array.from(
    new Set(
      raw
        .map((r) => sanitizeEnvelopeAddress(String(r ?? '')))
        .filter((r): r is string => r !== null),
    ),
  );
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function themeColorForSeverity(severity: AlertSeverity): string {
  switch (severity) {
    case 'critical':
      return 'D93025';
    case 'warning':
      return 'F29900';
    case 'info':
      return '2E6FFF';
  }
}

function pagerDutySeverity(severity: AlertSeverity): 'info' | 'warning' | 'critical' {
  return severity;
}

function logWarn(
  log: DispatchLog | undefined,
  meta: Record<string, unknown>,
  message: string,
): void {
  if (log) {
    log.warn(meta, message);
  } else {
    console.warn(`[AlertDispatcher] ${message}`, meta);
  }
}

// ---------------------------------------------------------------------------
// Mail client
// ---------------------------------------------------------------------------

interface SmtpReply {
  code: number;
  text: string;
}

function formatReply(reply: SmtpReply): string {
  return `${reply.code} ${reply.text.replace(/\s*\n\s*/g, ' ')}`.trim();
}

class SmtpReplyError extends Error {
  constructor(public readonly reply: SmtpReply) {
    super(formatReply(reply));
    this.name = 'SmtpReplyError';
  }
}

function tlsOptionsForHost(host: string, checkCertificate: boolean): tls.ConnectionOptions {
  return {
    // A certificate name check needs a host name. Node rejects IP addresses here.
    ...(net.isIP(host) ? {} : { servername: host }),
    rejectUnauthorized:
      checkCertificate && process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
  };
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/** One conversation with a mail server: queues its answers and turns a lost connection into an error. */
class SmtpSession {
  private socket!: net.Socket;
  private buffer = '';
  private lines: string[] = [];
  private readonly replies: SmtpReply[] = [];
  private reader: { resolve: (reply: SmtpReply) => void; reject: (err: Error) => void } | null =
    null;
  private failure: Error | null = null;

  constructor(
    socket: net.Socket,
    private readonly answerTimeoutMs: number,
  ) {
    this.listenTo(socket);
  }

  public get encrypted(): boolean {
    return this.socket instanceof tls.TLSSocket;
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString('utf8');
    let end = this.buffer.indexOf('\n');
    while (end !== -1) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end + 1);
      this.lines.push(line.slice(4));
      // "250-" means that more lines follow. "250 " (or a bare "250") ends the answer.
      if (/^\d{3}(?: |$)/.test(line)) {
        this.deliver({ code: Number(line.slice(0, 3)), text: this.lines.join('\n').trim() });
        this.lines = [];
      }
      end = this.buffer.indexOf('\n');
    }
  };

  private readonly onTimeout = (): void => {
    this.close(new Error('The mail server did not answer in time'));
  };

  private listenTo(socket: net.Socket): void {
    this.socket = socket;
    this.buffer = '';
    this.lines = [];
    socket.setTimeout(this.answerTimeoutMs);
    socket.on('data', this.onData);
    socket.on('timeout', this.onTimeout);
    socket.on('error', (err) => this.close(err));
    socket.on('close', () => this.close(new Error('The mail server closed the connection')));
  }

  private deliver(reply: SmtpReply): void {
    const reader = this.reader;
    this.reader = null;
    if (reader) reader.resolve(reply);
    else this.replies.push(reply);
  }

  public async read(): Promise<SmtpReply> {
    const queued = this.replies.shift();
    if (queued) return queued;
    if (this.failure) throw this.failure;
    return new Promise((resolve, reject) => {
      this.reader = { resolve, reject };
    });
  }

  public async send(line: string): Promise<SmtpReply> {
    if (this.failure) throw this.failure;
    this.socket.write(`${line}\r\n`, 'utf8');
    return this.read();
  }

  /** Sends a line and fails unless the server answers with one of `expected`. */
  public async command(line: string, ...expected: number[]): Promise<SmtpReply> {
    const reply = await this.send(line);
    if (!expected.includes(reply.code)) throw new SmtpReplyError(reply);
    return reply;
  }

  public async startTls(host: string, checkCertificate: boolean): Promise<void> {
    const plain = this.socket;
    plain.off('data', this.onData);
    plain.off('timeout', this.onTimeout);
    plain.setTimeout(0);
    // Anything the server said before encryption started could have been added by someone else.
    this.replies.length = 0;
    const secure = tls.connect({ ...tlsOptionsForHost(host, checkCertificate), socket: plain });
    this.listenTo(secure);
    await new Promise<void>((resolve, reject) => {
      this.reader = { resolve: () => reject(new Error('Unexpected answer during encryption')), reject };
      secure.once('secureConnect', () => {
        this.reader = null;
        resolve();
      });
    });
  }

  public close(err: Error = new Error('The connection is closed')): void {
    if (this.failure) return;
    this.failure = err;
    const reader = this.reader;
    this.reader = null;
    this.socket.destroy();
    reader?.reject(err);
  }
}

/** Mail headers are ASCII only, so names in Thai or other scripts must be encoded (RFC 2047). */
function encodeHeaderText(raw: string): string {
  const clean = sanitizeHeaderValue(raw);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let word = '';
  for (const char of clean) {
    if (Buffer.byteLength(word + char, 'utf8') > 45) {
      words.push(word);
      word = '';
    }
    word += char;
  }
  words.push(word);
  return words
    .map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

function buildMailData(from: string, to: string[], message: SmtpMessage): string {
  const plainBody =
    /^[\x09\x0a\x0d\x20-\x7e]*$/.test(message.text) &&
    message.text.split('\n').every((line) => line.length <= 900);
  const body = plainBody
    ? message.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')
    : (Buffer.from(message.text, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
  return [
    `From: <${from}>`,
    `To: ${to.map((address) => `<${address}>`).join(',\r\n ')}`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    `Content-Transfer-Encoding: ${plainBody ? '7bit' : 'base64'}`,
    '',
    body,
  ].join('\r\n');
}

async function signIn(
  session: SmtpSession,
  serverFeatures: string,
  user: string,
  pass: string,
): Promise<void> {
  const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  const methods = /^AUTH[ =](.*)$/im.exec(serverFeatures)?.[1].toUpperCase() ?? '';
  if (methods.includes('LOGIN') && !methods.includes('PLAIN')) {
    await session.command('AUTH LOGIN', 334);
    await session.command(encode(user), 334);
    await session.command(encode(pass), 235);
    return;
  }
  await session.command(`AUTH PLAIN ${encode(`\u0000${user}\u0000${pass}`)}`, 235);
}

/**
 * Small mail client on Node's own `net` and `tls`, so the platform needs no extra package.
 * Uses TLS from the start on port 465 and upgrades with STARTTLS wherever the server offers it.
 *
 * Resolves with the addresses the server accepted. One address that no longer exists does not stop
 * the message for everyone else. Rejects when the server accepted nobody.
 */
export async function sendSmtpMail(
  config: SmtpConfig,
  message: SmtpMessage,
): Promise<SmtpDelivery> {
  const from = sanitizeEnvelopeAddress(config.from);
  if (!from) {
    throw new Error('The sender address is missing or is not a valid email address');
  }
  const recipients = normalizeRecipients(message.to);
  if (recipients.length === 0) {
    throw new Error('There is no valid recipient address');
  }

  // A company relay without a sign-in often has a self-made certificate. Refusing it would gain
  // nothing, because the same relay without any encryption is accepted. A password needs more.
  const login = config.user && config.pass ? { user: config.user, pass: config.pass } : null;
  const checkCertificate = login !== null;

  const socket = config.secure
    ? tls.connect({
        host: config.host,
        port: config.port,
        ...tlsOptionsForHost(config.host, checkCertificate),
      })
    : net.createConnection({ host: config.host, port: config.port });
  const session = new SmtpSession(socket, config.timeoutMs ?? SMTP_ANSWER_TIMEOUT_MS);
  const deadline = setTimeout(
    () => session.close(new Error('The mail server took too long to accept the message')),
    SMTP_TOTAL_TIMEOUT_MS,
  );

  try {
    const greeting = await session.read();
    if (greeting.code !== 220) throw new SmtpReplyError(greeting);

    // Relays such as Google Workspace check that this is a real domain, so use the sender's own.
    const hello = `EHLO ${from.split('@')[1]}`;
    let features = (await session.command(hello, 250)).text;
    if (!session.encrypted && /^STARTTLS\b/im.test(features)) {
      await session.command('STARTTLS', 220);
      await session.startTls(config.host, checkCertificate);
      features = (await session.command(hello, 250)).text;
    }

    if (login) {
      if (!session.encrypted && !isLoopbackHost(config.host)) {
        throw new Error(
          'The mail server does not offer an encrypted connection, so the password was not sent',
        );
      }
      await signIn(session, features, login.user, login.pass);
    }

    await session.command(`MAIL FROM:<${from}>`, 250);
    const delivery: SmtpDelivery = { accepted: [], rejected: [] };
    for (const address of recipients) {
      const reply = await session.send(`RCPT TO:<${address}>`);
      if (reply.code === 250 || reply.code === 251) {
        delivery.accepted.push(address);
      } else {
        delivery.rejected.push({ address, reason: formatReply(reply) });
      }
    }
    if (delivery.accepted.length === 0) {
      throw new Error(`The mail server refused every recipient: ${delivery.rejected[0].reason}`);
    }

    await session.command('DATA', 354);
    await session.command(`${buildMailData(from, recipients, message)}\r\n.`, 250);
    await session.command('QUIT', 221, 250).catch(() => undefined);
    return delivery;
  } finally {
    clearTimeout(deadline);
    session.close();
  }
}

// ---------------------------------------------------------------------------
// Email set-up
// ---------------------------------------------------------------------------

type EmailSetup =
  | { transport: 'webhook'; url: string; token: string; from: string }
  | { transport: 'smtp'; smtp: SmtpConfig }
  | { transport: 'none'; reason: 'email_transport_unconfigured' | 'unsafe_webhook_url' };

function resolveSmtpConfigFromEnv(env: NodeJS.ProcessEnv): SmtpConfig | null {
  const host = (env.SMTP_HOST ?? '').trim();
  if (!host) return null;
  const parsedPort = Number.parseInt((env.SMTP_PORT ?? '587').trim(), 10);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 587;
  const secureEnv = (env.SMTP_SECURE ?? '').trim().toLowerCase();
  const secure =
    secureEnv === 'true' || secureEnv === '1' || (secureEnv === '' && port === 465);
  const user = (env.SMTP_USER ?? '').trim() || undefined;
  const pass = (env.SMTP_PASS ?? '').trim() || undefined;
  // Many providers use the sender's address as the user name. An invented sender would be refused.
  const from = (env.SMTP_FROM ?? '').trim() || (user && sanitizeEnvelopeAddress(user)) || '';
  return { host, port, secure, user, pass, from };
}

function resolveEmailSetup(env: NodeJS.ProcessEnv): EmailSetup {
  const url = (env.ALERT_EMAIL_WEBHOOK_URL ?? '').trim();
  if (url && isSafeHttpsIssuerUrl(url)) {
    return {
      transport: 'webhook',
      url,
      token: (env.ALERT_EMAIL_WEBHOOK_TOKEN ?? env.ALERT_EMAIL_WEBHOOK_API_KEY ?? '').trim(),
      from: (env.SMTP_FROM ?? '').trim(),
    };
  }
  const smtp = resolveSmtpConfigFromEnv(env);
  if (smtp) return { transport: 'smtp', smtp };
  return { transport: 'none', reason: url ? 'unsafe_webhook_url' : 'email_transport_unconfigured' };
}

/** How emails leave this installation. `none` means that nobody receives any. */
export function getEmailTransport(env: NodeJS.ProcessEnv = process.env): EmailTransport {
  return resolveEmailSetup(env).transport;
}

interface EmailResult {
  channel: AlertChannelResult;
  /** Addresses the mail server or email service accepted. */
  accepted: string[];
  rejected: SmtpDelivery['rejected'];
  error?: unknown;
}

async function sendEmail(
  setup: Exclude<EmailSetup, { transport: 'none' }>,
  recipients: string[],
  input: AlertDispatchInput,
  options: { fetchImpl: typeof fetch; log?: DispatchLog },
): Promise<EmailResult> {
  if (setup.transport === 'webhook') {
    const channel = await postJsonWebhook({
      fetchImpl: options.fetchImpl,
      channel: 'email_webhook',
      url: setup.url,
      headers: setup.token ? { Authorization: `Bearer ${setup.token}` } : undefined,
      payload: {
        // Without a sender the email service uses its own. An invented one would be refused.
        ...(setup.from ? { from: setup.from } : {}),
        to: recipients,
        subject: input.title,
        text: input.text,
        html:
          input.htmlBody ??
          `<h3>${escapeHtml(input.title)}</h3><p>${escapeHtml(input.text).replace(/\n/g, '<br/>')}</p>`,
        category: input.category,
        severity: input.severity,
        summary: input.summary,
        dedupKey: input.dedupKey ?? null,
        metadata: input.metadata ?? {},
      },
      category: input.category,
      log: options.log,
    });
    return { channel, accepted: channel.status === 'sent' ? recipients : [], rejected: [] };
  }

  try {
    const { accepted, rejected } = await sendSmtpMail(setup.smtp, {
      to: recipients,
      subject: input.title,
      text: input.text,
    });
    if (rejected.length > 0) {
      logWarn(
        options.log,
        { channel: 'email_smtp', category: input.category, rejected },
        'The mail server refused some recipients',
      );
    }
    return {
      channel: {
        channel: 'email_smtp',
        status: 'sent',
        ...(rejected.length > 0 ? { refusedRecipients: rejected.map((r) => r.address) } : {}),
      },
      accepted,
      rejected,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logWarn(
      options.log,
      {
        channel: 'email_smtp',
        category: input.category,
        recipientCount: recipients.length,
        err: reason,
      },
      'SMTP alert email delivery failed',
    );
    return {
      channel: { channel: 'email_smtp', status: 'failed', reason },
      accepted: [],
      rejected: [],
      error,
    };
  }
}

const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
]);
const ADDRESS_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN']);

/** Says in one full sentence why nobody got the email. */
function explainEmailFailure(
  setup: Exclude<EmailSetup, { transport: 'none' }>,
  result: EmailResult,
): string {
  const reason = describeEmailFailure(setup, result).trim();
  return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}

function describeEmailFailure(
  setup: Exclude<EmailSetup, { transport: 'none' }>,
  result: EmailResult,
): string {
  if (setup.transport === 'webhook') {
    return result.channel.statusCode
      ? `The email service answered with an error (HTTP ${result.channel.statusCode})`
      : `The email service could not be reached: ${result.channel.reason ?? 'unknown reason'}`;
  }
  const { host, port } = setup.smtp;
  const { error } = result;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  if (CONNECTION_ERRORS.has(code)) return `Could not connect to ${host} on port ${port}`;
  if (ADDRESS_ERRORS.has(code)) return `The mail server address ${host} was not found`;
  if (/CERT|VERIFY_LEAF/.test(code)) {
    return `The security certificate of ${host} is not trusted: ${(error as Error).message}`;
  }
  if (code.startsWith('ERR_SSL') || code === 'EPROTO') {
    return `The encrypted connection to ${host} on port ${port} failed. Check the port: 465 is for encryption from the start, 587 for everything else`;
  }
  if (error instanceof SmtpReplyError) {
    return [530, 534, 535].includes(error.reply.code)
      ? `The mail server did not accept the user name or password: ${error.message}`
      : `The mail server answered: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const EMAIL_STATE_ACTION = 'alerts.email_state';

/** Returns since when alert emails have been failing, or null while they work. */
async function readEmailProblem(
  services: Pick<AppServices, 'repo'>,
): Promise<{ since: string; reason: string } | null> {
  const { events } = await services.repo.listAdminAuditEvents({
    action: EMAIL_STATE_ACTION,
    limit: 1,
  });
  const { problem } = JSON.parse(events[0]?.afterJson ?? '{}') as { problem?: string | null };
  return problem ? { since: events[0].eventTs, reason: problem } : null;
}

let lastEmailStateSave: Promise<void> = Promise.resolve();

/**
 * Saves the moment when emails stop working and when they work again, so System Health does not call
 * email healthy after the mail password has expired. An unchanged state is not saved again.
 */
function recordEmailState(
  services: Pick<AppServices, 'repo'>,
  problem: string | null,
  log?: DispatchLog,
): Promise<void> {
  // One at a time: several emails can fail at the same moment, and that is one event.
  lastEmailStateSave = lastEmailStateSave.then(async () => {
    try {
      const known = await readEmailProblem(services);
      if ((known !== null) === (problem !== null)) return;
      await services.repo.recordAdminAuditEvent({
        actorEmail: 'alert-emails@system',
        actorRole: 'system',
        action: EMAIL_STATE_ACTION,
        targetType: 'ops_settings',
        targetId: 'alert_email',
        summary: problem ? `Alert emails stopped working. ${problem}` : 'Alert emails work again.',
        afterJson: JSON.stringify({ problem }),
      });
    } catch (err) {
      logWarn(
        log,
        { err: err instanceof Error ? err.message : String(err) },
        'The outcome of an alert email could not be saved',
      );
    }
  });
  return lastEmailStateSave;
}

function countRecipients(count: number): string {
  return `${count} ${count === 1 ? 'recipient' : 'recipients'}`;
}

/**
 * Sends a real email to the saved recipients, through the same code as every alert, and reports
 * what happened.
 */
export async function sendTestEmail(
  services: DispatchServices,
  options: Omit<AlertDispatchOptions, 'skipChannels'> = {},
): Promise<TestEmailResponse> {
  const setup = resolveEmailSetup(options.env ?? process.env);
  const opsSettings = options.opsSettings ?? (await services.repo.getOpsSettings());
  const recipients = normalizeRecipients(opsSettings.alertEmailRecipients ?? []);

  if (setup.transport === 'none') {
    return {
      ok: false,
      transport: 'none',
      recipients: [],
      message:
        setup.reason === 'unsafe_webhook_url'
          ? 'Email is not set up yet. The email webhook must be a public address that starts with https://.'
          : 'Email is not set up yet. Add a mail server or an email webhook to the deployment settings, then try again.',
    };
  }
  if (recipients.length === 0) {
    return {
      ok: false,
      transport: setup.transport,
      recipients: [],
      message: 'No recipients are saved yet. Add at least one email address, save, then try again.',
    };
  }

  const title = 'Test email from Antigravity budget alerts';
  const result = await sendEmail(
    setup,
    recipients,
    {
      category: 'test',
      severity: 'info',
      title,
      summary: title,
      text:
        'This is a test. If you can read it, budget and spend alerts can reach this address.\n\n' +
        `Sent from ${consoleLink(services, opsSettings)}`,
    },
    { fetchImpl: options.fetchImpl ?? fetch, log: options.log },
  );

  if (result.accepted.length === 0) {
    const reason = explainEmailFailure(setup, result);
    await recordEmailState(services, reason, options.log);
    return {
      ok: false,
      transport: setup.transport,
      recipients: [],
      message: `The test email was not sent. ${reason}`,
    };
  }
  await recordEmailState(services, null, options.log);
  const acceptedBy = setup.transport === 'smtp' ? 'The mail server' : 'The email service';
  if (result.rejected.length > 0) {
    return {
      ok: false,
      transport: setup.transport,
      recipients: result.accepted,
      message:
        `${acceptedBy} accepted the test for ${result.accepted.length} of ${countRecipients(recipients.length)}. ` +
        `It refused ${result.rejected.map((r) => `${r.address} (${r.reason})`).join(', ')}.`,
    };
  }
  return {
    ok: true,
    transport: setup.transport,
    recipients: result.accepted,
    message: `${acceptedBy} accepted the test for ${countRecipients(result.accepted.length)}. It can take a few minutes to arrive.`,
  };
}

// ---------------------------------------------------------------------------
// System Health
// ---------------------------------------------------------------------------

/** Pub/Sub gives up on an alert after about 15 minutes, so a longer wait means that it got lost. */
const COLLECTION_OVERDUE_MS = 20 * 60_000;
/** An older alert cannot arrive any more, and nothing needs fixing because of it. */
const COLLECTION_FORGOTTEN_MS = 7 * 24 * 60 * 60_000;

/**
 * Says in plain words whether alert emails can be sent, and whether the alerts that the gateway raises
 * arrive here. An alert that someone acknowledged in the console no longer counts as missing.
 */
export async function describeAlertDelivery(
  services: Pick<AppServices, 'repo' | 'budgetEngine'>,
  opsSettings: OpsSettings,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<Pick<ComponentHealthCheck, 'status' | 'detail'>> {
  const nowMs = (options.now ?? new Date()).getTime();
  const [{ alerts: collected }, raised, emailProblem] = await Promise.all([
    services.repo.listBudgetAlerts({ limit: 500 }),
    services.budgetEngine.listRecentRedisAlerts(200),
    readEmailProblem(services),
  ]);
  const latest = (alerts: BudgetAlertEvent[]) =>
    new Date(Math.max(...alerts.map((alert) => Date.parse(alert.eventTs)))).toISOString();

  const collectedIds = new Set(collected.map((alert) => alert.alertId));
  const missing = raised.filter((alert) => {
    const ageMs = nowMs - Date.parse(alert.eventTs);
    return (
      !alert.acknowledged &&
      !collectedIds.has(alert.alertId) &&
      ageMs > COLLECTION_OVERDUE_MS &&
      ageMs < COLLECTION_FORGOTTEN_MS
    );
  });

  const recipientCount = normalizeRecipients(opsSettings.alertEmailRecipients ?? []).length;
  let status: ComponentHealthCheck['status'] = 'healthy';
  let emailText = `Alert emails go to ${countRecipients(recipientCount)}.`;
  if (getEmailTransport(options.env ?? process.env) === 'none') {
    status = 'unconfigured';
    emailText = 'Email is not set up, so no alert emails are sent.';
  } else if (recipientCount === 0) {
    status = 'unconfigured';
    emailText = 'Email is set up, but no recipients are saved, so no alert emails are sent.';
  } else if (emailProblem) {
    status = 'degraded';
    emailText = `Alert emails have failed since ${emailProblem.since}. ${emailProblem.reason} After fixing this, send a test email from the settings page.`;
  }

  let collectionText = 'No alert has been collected yet.';
  if (missing.length > 0) {
    status = 'degraded';
    collectionText =
      missing.length === 1
        ? `The alert from ${latest(missing)} was never collected from the gateway, so nobody got an email about it. Check the alert subscription.`
        : `${missing.length} alerts were never collected from the gateway, so nobody got an email about them. The latest is from ${latest(missing)}. Check the alert subscription.`;
  } else if (collected.length > 0) {
    collectionText = `The last alert collected is from ${latest(collected)}.`;
  }
  return { status, detail: `${emailText} ${collectionText}` };
}

// ---------------------------------------------------------------------------
// Fan-out to every channel
// ---------------------------------------------------------------------------

async function postJsonWebhook(params: {
  fetchImpl: typeof fetch;
  channel: AlertChannelResult['channel'];
  url: string;
  payload: unknown;
  headers?: Record<string, string>;
  category: AlertCategory;
  log?: DispatchLog;
}): Promise<AlertChannelResult> {
  if (!isSafeHttpsIssuerUrl(params.url)) {
    logWarn(
      params.log,
      { channel: params.channel, category: params.category },
      'Alert webhook blocked by SSRF URL policy (must be public HTTPS)',
    );
    return { channel: params.channel, status: 'skipped', reason: 'unsafe_webhook_url' };
  }
  const dnsSafe = await assertSafeModelApiBaseWithDns(params.url, {
    allowPrivateVpc: false,
    allowedPrivateHosts: [],
    skipDnsLookup: process.env.NODE_ENV === 'test',
  });
  if (!dnsSafe.ok) {
    logWarn(
      params.log,
      { channel: params.channel, category: params.category, err: dnsSafe.error },
      'Alert webhook blocked by SSRF DNS resolution policy',
    );
    return { channel: params.channel, status: 'skipped', reason: 'unsafe_webhook_dns' };
  }
  try {
    const res = await params.fetchImpl(params.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(params.headers ?? {}),
      },
      body: JSON.stringify(params.payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!res.ok) {
      logWarn(
        params.log,
        { channel: params.channel, category: params.category, statusCode: res.status },
        'Alert webhook returned non-2xx status',
      );
      return {
        channel: params.channel,
        status: 'failed',
        statusCode: res.status,
        reason: `http_${res.status}`,
      };
    }
    return { channel: params.channel, status: 'sent', statusCode: res.status };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logWarn(
      params.log,
      { channel: params.channel, category: params.category, err: errMsg },
      'Alert webhook delivery failed',
    );
    return { channel: params.channel, status: 'failed', reason: errMsg };
  }
}

/**
 * Unified alert fan-out across Slack, Microsoft Teams, Email (HTTP Email Webhook or zero-dep SMTP),
 * and PagerDuty / generic alert webhooks. Never throws; logs structured warnings on failure or
 * unconfigured email transports.
 */
export async function dispatchAlert(
  services: DispatchServices,
  input: AlertDispatchInput,
  options: AlertDispatchOptions = {},
): Promise<AlertDispatchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const log = options.log;
  const channels: AlertChannelResult[] = [];
  const alreadyDelivered = new Set((options.skipChannels ?? []).map((c) => c.trim().toLowerCase()));

  let opsSettings: OpsSettings | null = options.opsSettings ?? null;
  if (!opsSettings) {
    try {
      opsSettings = await services.repo.getOpsSettings();
    } catch (err) {
      logWarn(
        log,
        { category: input.category, err: err instanceof Error ? err.message : String(err) },
        'Failed to load ops settings during alert dispatch',
      );
      return { channels };
    }
  }

  const deliveries: Array<Promise<AlertChannelResult>> = [];
  const themeColor = input.themeColor ?? themeColorForSeverity(input.severity);

  // 1. Slack incoming webhook
  const slackUrl = (opsSettings.slackWebhookUrl ?? '').trim();
  if (slackUrl) {
    if (alreadyDelivered.has('slack')) {
      channels.push({ channel: 'slack', status: 'skipped', reason: 'already_delivered' });
    } else {
      deliveries.push(
        postJsonWebhook({
          fetchImpl,
          channel: 'slack',
          url: slackUrl,
          payload: { text: input.text },
          category: input.category,
          log,
        }),
      );
    }
  }

  // 2. Microsoft Teams MessageCard webhook
  const teamsUrl = (opsSettings.teamsWebhookUrl ?? '').trim();
  if (teamsUrl) {
    if (alreadyDelivered.has('teams')) {
      channels.push({ channel: 'teams', status: 'skipped', reason: 'already_delivered' });
    } else {
      deliveries.push(
        postJsonWebhook({
          fetchImpl,
          channel: 'teams',
          url: teamsUrl,
          payload: {
            '@type': 'MessageCard',
            '@context': 'http://schema.org/extensions',
            summary: input.summary,
            themeColor,
            title: input.title,
            text: input.markdownBody ?? input.text,
          },
          category: input.category,
          log,
        }),
      );
    }
  }

  // 3. Email recipients (HTTP Email Webhook OR zero-dependency SMTP)
  const recipients = normalizeRecipients(
    input.emailRecipients ?? opsSettings.alertEmailRecipients ?? [],
  );
  if (recipients.length > 0) {
    const setup = resolveEmailSetup(env);
    if (alreadyDelivered.has('email')) {
      channels.push({
        channel: setup.transport === 'smtp' ? 'email_smtp' : 'email_webhook',
        status: 'skipped',
        reason: 'already_delivered',
      });
    } else if (setup.transport === 'none') {
      logWarn(
        log,
        {
          event: setup.reason,
          category: input.category,
          recipientCount: recipients.length,
        },
        setup.reason,
      );
      channels.push({ channel: 'email_webhook', status: 'skipped', reason: setup.reason });
    } else {
      deliveries.push(
        sendEmail(setup, recipients, input, { fetchImpl, log }).then(async (result) => {
          const problem = result.accepted.length === 0 ? explainEmailFailure(setup, result) : null;
          await recordEmailState(services, problem, log);
          return result.channel;
        }),
      );
    }
  }

  // 4. Generic PagerDuty / Alert Webhook
  const pagerDutyUrl = (env.ALERT_PAGERDUTY_WEBHOOK_URL ?? '').trim();
  if (pagerDutyUrl && alreadyDelivered.has('pagerduty')) {
    channels.push({ channel: 'pagerduty', status: 'skipped', reason: 'already_delivered' });
  } else if (pagerDutyUrl) {
    const routingKey = (env.ALERT_PAGERDUTY_ROUTING_KEY ?? '').trim();
    const sourceHost = (
      opsSettings.controlPlaneHost ||
      services.config.controlPlaneHost ||
      'agy-control-plane'
    ).trim();
    const pdPayload: Record<string, unknown> = {
      ...(routingKey ? { routing_key: routingKey } : {}),
      event_action: 'trigger',
      ...(input.dedupKey ? { dedup_key: input.dedupKey } : {}),
      payload: {
        summary: input.summary,
        severity: pagerDutySeverity(input.severity),
        source: sourceHost,
        component: 'agy-control-plane',
        group: input.category,
        custom_details: {
          title: input.title,
          text: input.text,
          ...(input.metadata ?? {}),
        },
      },
    };
    deliveries.push(
      postJsonWebhook({
        fetchImpl,
        channel: 'pagerduty',
        url: pagerDutyUrl,
        payload: pdPayload,
        category: input.category,
        log,
      }),
    );
  }

  if (deliveries.length > 0) {
    const results = await Promise.all(deliveries);
    channels.push(...results);
  }

  return { channels };
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function formatDay(isoDate: string): string {
  return new Date(`${isoDate.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function consoleLink(services: DispatchServices, opsSettings: OpsSettings, query = ''): string {
  const host = (opsSettings.controlPlaneHost || services.config.controlPlaneHost || '')
    .trim()
    .replace(/\/+$/, '');
  return query ? `${host}/?${query}` : host;
}

function inboxItemLink(services: DispatchServices, opsSettings: OpsSettings, itemId: string): string {
  const host = (opsSettings.controlPlaneHost || services.config.controlPlaneHost || '')
    .trim()
    .replace(/\/+$/, '');
  const encoded = encodeURIComponent(itemId).replace(/%3A/g, ':');
  const path = `/inbox?item=${encoded}`;
  return host ? `${host}${path}` : path;
}

function describeBudgetEffect(
  alert: BudgetAlertEvent,
  opsSettings: OpsSettings,
  watchOnly: boolean,
): string {
  if (watchOnly) {
    return 'This budget only watches spend, so requests are not changed or stopped.';
  }
  switch (alert.actionTaken) {
    case 'BLOCK':
      return 'New requests are stopped until the budget resets or someone raises it.';
    case 'DOWNGRADE':
      return opsSettings.autoDowngradeEnabled
        ? 'New requests now go to a lower-cost model.'
        : 'Requests continue as before, because switching to a lower-cost model is turned off.';
    case 'NOTIFY':
      return 'Requests continue as before. This is an early warning.';
  }
}

export async function dispatchBudgetAlertNotification(
  services: DispatchServices,
  alert: BudgetAlertEvent,
  options: AlertDispatchOptions & { emailRecipients?: string[] } = {},
): Promise<AlertDispatchResult> {
  const severity: AlertSeverity =
    alert.actionTaken === 'BLOCK' || alert.thresholdPct >= 100
      ? 'critical'
      : alert.actionTaken === 'DOWNGRADE' || alert.thresholdPct >= 85
        ? 'warning'
        : 'info';

  const daily = alert.scopeType === 'user_daily';
  const policyScope =
    alert.scopeType === 'org_monthly'
      ? 'org'
      : alert.scopeType === 'bu_monthly'
        ? 'bu'
        : alert.scopeType === 'team_monthly'
          ? 'team'
          : 'user';
  let opsSettings: OpsSettings;
  let watchOnly = false;
  try {
    const [settings, policy] = await Promise.all([
      options.opsSettings ?? services.repo.getOpsSettings(),
      services.repo.getBudgetPolicy(policyScope, alert.scopeId),
    ]);
    opsSettings = settings;
    watchOnly = policy?.enforcementMode === 'shadow';
  } catch (err) {
    logWarn(
      options.log,
      { alertId: alert.alertId, err: err instanceof Error ? err.message : String(err) },
      'Failed to load settings for a budget alert',
    );
    return { channels: [] };
  }

  const who = alert.scopeName || alert.scopeId;
  const budget = daily ? 'daily budget' : 'monthly budget';
  const title =
    alert.actualPct >= 100
      ? `${who} has used the whole ${budget}`
      : `${who} has used ${Math.floor(alert.actualPct)}% of the ${budget}`;
  const lines = [
    `${who} has spent ${formatUsd(alert.spendUsd)} of the ${formatUsd(alert.effectiveLimitUsd)} ${budget} (${alert.actualPct.toFixed(1)}%).`,
    describeBudgetEffect(alert, opsSettings, watchOnly),
    ...(alert.userEmail && policyScope !== 'user' ? [`Latest request from: ${alert.userEmail}`] : []),
    ...(alert.requestedModel && alert.requestedModel !== 'unknown'
      ? [`Model requested: ${alert.requestedModel}`]
      : []),
    `See it in the Inbox: ${inboxItemLink(services, opsSettings, `budget:${policyScope}:${alert.scopeId}`)}`,
  ];

  return dispatchAlert(
    services,
    {
      category: 'budget_threshold',
      severity,
      title,
      summary: title,
      text: `${title}\n\n${lines.join('\n')}`,
      markdownBody: lines.join('\n\n'),
      dedupKey: `budget:${alert.alertId}`,
      emailRecipients: options.emailRecipients,
      metadata: {
        alertId: alert.alertId,
        scopeType: alert.scopeType,
        scopeId: alert.scopeId,
        scopeName: alert.scopeName,
        thresholdPct: alert.thresholdPct,
        actualPct: alert.actualPct,
        spendUsd: alert.spendUsd,
        effectiveLimitUsd: alert.effectiveLimitUsd,
        requestedModel: alert.requestedModel,
        actionTaken: alert.actionTaken,
        userEmail: alert.userEmail,
      },
    },
    { ...options, opsSettings },
  );
}

function readAnomalyDetail(anomaly: FinOpsAnomaly): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(anomaly.detailJson ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function anomalyMetadata(anomaly: FinOpsAnomaly): Record<string, unknown> {
  return {
    anomalyId: anomaly.anomalyId,
    anomalyType: anomaly.anomalyType,
    scopeType: anomaly.scopeType,
    scopeId: anomaly.scopeId,
    scopeName: anomaly.scopeName,
    observedUsd: anomaly.observedUsd,
    baselineUsd: anomaly.baselineUsd,
    zScore: anomaly.zScore,
    severity: anomaly.severity,
    detectedAt: anomaly.detectedAt,
  };
}

async function sendSpendMessage(
  services: DispatchServices,
  message: {
    category: 'finops_anomaly' | 'hourly_runaway';
    severity: AlertSeverity;
    title: string;
    lines: string[];
    anomalyId: string;
    metadata: Record<string, unknown>;
  },
  options: AlertDispatchOptions & { emailRecipients?: string[] },
): Promise<AlertDispatchResult> {
  let opsSettings: OpsSettings;
  try {
    opsSettings = options.opsSettings ?? (await services.repo.getOpsSettings());
  } catch (err) {
    logWarn(
      options.log,
      { anomalyId: message.anomalyId, err: err instanceof Error ? err.message : String(err) },
      'Failed to load settings for a spend alert',
    );
    return { channels: [] };
  }
  const lines = [
    ...message.lines,
    `Review it: ${inboxItemLink(services, opsSettings, `spend:${message.anomalyId}`)}`,
  ];
  return dispatchAlert(
    services,
    {
      category: message.category,
      severity: message.severity,
      title: message.title,
      summary: message.title,
      text: `${message.title}\n\n${lines.join('\n')}`,
      markdownBody: lines.join('\n\n'),
      dedupKey: `anomaly:${message.anomalyId}`,
      emailRecipients: options.emailRecipients,
      metadata: message.metadata,
    },
    { ...options, opsSettings },
  );
}

/** Tells people that one person spent more in an hour than the organization allows. */
export function dispatchRunawayNotification(
  services: DispatchServices,
  anomaly: FinOpsAnomaly,
  options: AlertDispatchOptions & { emailRecipients?: string[] } = {},
): Promise<AlertDispatchResult> {
  const { requestedModel: model } = readAnomalyDetail(anomaly);
  const who = anomaly.scopeName || anomaly.scopeId;
  const observed = formatUsd(anomaly.observedUsd);
  const hour = new Date(anomaly.detectedAt).toISOString().slice(11, 13);
  return sendSpendMessage(
    services,
    {
      category: 'hourly_runaway',
      severity: anomaly.severity,
      title: `${who} spent ${observed} in one hour`,
      lines: [
        `${who} spent ${observed} in the hour from ${hour}:00 UTC on ${formatDay(anomaly.detectedAt)}. The alert level is ${formatUsd(anomaly.baselineUsd)} an hour.`,
        'A script or an agent may be repeating the same request.',
        ...(typeof model === 'string' && model !== '' && model !== 'unknown'
          ? [`Model requested: ${model}`]
          : []),
      ],
      anomalyId: anomaly.anomalyId,
      metadata: anomalyMetadata(anomaly),
    },
    options,
  );
}

const SCOPE_KINDS: Record<FinOpsAnomaly['scopeType'], string> = {
  org: 'organization',
  bu: 'business unit',
  team: 'team',
  user: '',
};
/** A longer list would hide the point. The console has all of them. */
const MAX_LISTED_RISES = 10;
const MAX_NAMED_SCOPES = 5;

/** A person's name already comes with an email address, so only groups need to be explained. */
function nameWithKind(anomaly: FinOpsAnomaly): string {
  const name = anomaly.scopeName || anomaly.scopeId;
  const kind = SCOPE_KINDS[anomaly.scopeType];
  return kind ? `${name} (${kind})` : name;
}

function readRise(anomaly: FinOpsAnomaly): { spent: string; sentence: string } {
  const detail = readAnomalyDetail(anomaly);
  const day = formatDay(typeof detail.date === 'string' ? detail.date : anomaly.detectedAt);
  const dayKind = detail.dayBucket === 'weekend' ? 'weekend day' : 'weekday';
  const times = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : 0;
  const spent = `${nameWithKind(anomaly)} spent ${formatUsd(anomaly.observedUsd)} on ${day}`;
  return {
    spent,
    sentence:
      `${spent}. A normal ${dayKind} is about ${formatUsd(anomaly.baselineUsd)}` +
      (times >= 1.1 ? `, so this is ${times.toFixed(1)} times as much.` : '.'),
  };
}

export interface SpendRiseNews {
  /** The people, teams or units that started it, largest rise first. Never empty. */
  causes: FinOpsAnomaly[];
  /** The smallest team, unit or organization that holds all the causes, when there are several. */
  group: FinOpsAnomaly | null;
  /** Other totals that are unusual on the same day because of this. */
  alsoHigher: FinOpsAnomaly[];
}

/** Tells people about unusual daily spend in one message, however many totals it lifted. */
export function dispatchSpendRiseNotification(
  services: DispatchServices,
  { causes, group, alsoHigher }: SpendRiseNews,
  options: AlertDispatchOptions & { emailRecipients?: string[] } = {},
): Promise<AlertDispatchResult> {
  const main = group ?? causes[0];
  const others = causes.filter((cause) => cause !== main);
  const lines = [readRise(main).sentence];

  if (others.length > 0) {
    lines.push(
      group ? 'Where it comes from:' : 'Also unusual:',
      ...others.slice(0, MAX_LISTED_RISES).map((cause) => `- ${readRise(cause).sentence}`),
    );
    if (others.length > MAX_LISTED_RISES) {
      lines.push(`- ${others.length - MAX_LISTED_RISES} more. The console lists all of them.`);
    }
  }
  if (alsoHigher.length > 0) {
    const names = alsoHigher.slice(0, MAX_NAMED_SCOPES).map(nameWithKind);
    const more = alsoHigher.length - names.length;
    lines.push(
      `Also higher than normal that day: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
    );
  }
  lines.push('This is reported once. The console keeps the amounts up to date while it lasts.');

  const and =
    !group && others.length > 0
      ? `, and ${others.length} more ${others.length === 1 ? 'rise' : 'rises'}`
      : '';
  return sendSpendMessage(
    services,
    {
      category: 'finops_anomaly',
      severity: [main, ...causes].some((rise) => rise.severity === 'critical')
        ? 'critical'
        : 'warning',
      title: `Unusual spend: ${readRise(main).spent}${and}`,
      lines,
      anomalyId: main.anomalyId,
      metadata: {
        ...anomalyMetadata(main),
        anomalyIds: [main, ...others].map((rise) => rise.anomalyId),
      },
    },
    options,
  );
}

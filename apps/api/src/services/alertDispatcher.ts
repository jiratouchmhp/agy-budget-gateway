import net from 'node:net';
import tls from 'node:tls';
import type { FastifyBaseLogger } from 'fastify';
import {
  isSafeHttpsIssuerUrl,
  type BudgetAlertEvent,
  type FinOpsAnomaly,
  type OpsSettings,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';

export type AlertCategory = 'budget_threshold' | 'finops_anomaly' | 'topup' | 'hourly_runaway';
export type AlertSeverity = 'info' | 'warning' | 'critical';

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
}

export interface AlertDispatchResult {
  channels: AlertChannelResult[];
}

export interface AlertDispatchOptions {
  log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  opsSettings?: OpsSettings;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  timeoutMs?: number;
}

export interface SmtpMessage {
  to: string[];
  subject: string;
  text: string;
}

const EMAIL_SIMPLE_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const WEBHOOK_TIMEOUT_MS = 5_000;
const SMTP_TIMEOUT_MS = 8_000;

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
  log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'> | undefined,
  meta: Record<string, unknown>,
  message: string,
): void {
  if (log) {
    log.warn(meta, message);
  } else {
    console.warn(`[AlertDispatcher] ${message}`, meta);
  }
}

/**
 * Lightweight zero-dependency RFC 5321 SMTP client built on Node `net`/`tls`.
 * Supports implicit TLS (port 465 / SMTP_SECURE=true), opportunistic STARTTLS upgrade,
 * AUTH PLAIN / LOGIN when credentials are provided, and CRLF dot-stuffing.
 */
export async function sendSmtpMail(config: SmtpConfig, message: SmtpMessage): Promise<void> {
  const fromAddr = sanitizeEnvelopeAddress(config.from);
  if (!fromAddr) {
    throw new Error(`Invalid SMTP_FROM address: '${config.from}'`);
  }
  const recipients = message.to
    .map((addr) => sanitizeEnvelopeAddress(addr))
    .filter((addr): addr is string => addr !== null);
  if (recipients.length === 0) {
    throw new Error('No valid email recipients provided for SMTP delivery');
  }

  const timeoutMs = config.timeoutMs ?? SMTP_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let socket: net.Socket | tls.TLSSocket;
    let buffer = '';
    let pendingResolver: ((res: { code: number; lines: string[] }) => void) | null = null;
    let pendingRejecter: ((err: Error) => void) | null = null;
    let currentLines: string[] = [];

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (pendingRejecter && err) {
        const rej = pendingRejecter;
        pendingRejecter = null;
        pendingResolver = null;
        rej(err);
      }
      try {
        socket?.destroy();
      } catch {
        // ignore close errors
      }
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const attachDataHandlers = (sock: net.Socket | tls.TLSSocket) => {
      sock.setTimeout(timeoutMs);
      sock.on('timeout', () => {
        finish(new Error(`SMTP connection timed out after ${timeoutMs}ms`));
      });
      sock.on('error', (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });
      sock.on('close', () => {
        if (!settled && pendingRejecter) {
          finish(new Error('SMTP connection closed unexpectedly'));
        }
      });
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (true) {
          const idx = buffer.indexOf('\r\n');
          const lfIdx = idx === -1 ? buffer.indexOf('\n') : idx;
          if (lfIdx === -1) break;
          const step = idx !== -1 ? 2 : 1;
          const line = buffer.slice(0, lfIdx);
          buffer = buffer.slice(lfIdx + step);
          currentLines.push(line);
          if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
            const code = Number.parseInt(line.slice(0, 3), 10);
            const lines = currentLines;
            currentLines = [];
            const resFn = pendingResolver;
            pendingResolver = null;
            pendingRejecter = null;
            if (resFn) {
              resFn({ code, lines });
            }
          }
        }
      });
    };

    const readResponse = (): Promise<{ code: number; lines: string[] }> =>
      new Promise((res, rej) => {
        if (settled) {
          rej(new Error('SMTP socket already closed'));
          return;
        }
        pendingResolver = res;
        pendingRejecter = rej;
      });

    const sendCommand = async (cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> => {
      const respPromise = readResponse();
      socket.write(`${cmd}\r\n`, 'utf8');
      const resp = await respPromise;
      if (!expectedCodes.includes(resp.code)) {
        throw new Error(`SMTP command failed (${resp.code}): ${resp.lines.join(' | ')}`);
      }
      return resp;
    };

    const runSession = async () => {
      try {
        const greeting = await readResponse();
        if (greeting.code !== 220) {
          throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.lines.join(' | ')}`);
        }

        let ehlo = await sendCommand('EHLO agy-control-plane.local', [250]);
        const capabilities = ehlo.lines.join('\n').toUpperCase();

        if (!config.secure && capabilities.includes('STARTTLS')) {
          await sendCommand('STARTTLS', [220]);
          const plainSocket = socket;
          plainSocket.removeAllListeners('data');
          plainSocket.removeAllListeners('error');
          plainSocket.removeAllListeners('timeout');
          plainSocket.removeAllListeners('close');

          const tlsSocket = tls.connect({
            socket: plainSocket,
            servername: config.host,
            rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
          });
          socket = tlsSocket;
          buffer = '';
          currentLines = [];
          attachDataHandlers(tlsSocket);

          await new Promise<void>((tlsResolve, tlsReject) => {
            tlsSocket.once('secureConnect', () => tlsResolve());
            tlsSocket.once('error', (err) => tlsReject(err));
          });

          ehlo = await sendCommand('EHLO agy-control-plane.local', [250]);
        }

        if (config.user && config.pass) {
          const authCaps = ehlo.lines.join('\n').toUpperCase();
          if (authCaps.includes('AUTH') && authCaps.includes('LOGIN') && !authCaps.includes('PLAIN')) {
            await sendCommand('AUTH LOGIN', [334]);
            await sendCommand(Buffer.from(config.user, 'utf8').toString('base64'), [334]);
            await sendCommand(Buffer.from(config.pass, 'utf8').toString('base64'), [235]);
          } else {
            const plainToken = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, 'utf8').toString(
              'base64',
            );
            await sendCommand(`AUTH PLAIN ${plainToken}`, [235]);
          }
        }

        await sendCommand(`MAIL FROM:<${fromAddr}>`, [250]);
        for (const rcpt of recipients) {
          await sendCommand(`RCPT TO:<${rcpt}>`, [250, 251]);
        }
        await sendCommand('DATA', [354]);

        const safeSubject = sanitizeHeaderValue(message.subject);
        const normalizedBody = message.text
          .replace(/\r?\n/g, '\r\n')
          .replace(/(^|\r\n)\./g, '$1..');
        const mimePayload = [
          `From: <${fromAddr}>`,
          `To: ${recipients.map((r) => `<${r}>`).join(', ')}`,
          `Subject: ${safeSubject}`,
          `Date: ${new Date().toUTCString()}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=UTF-8',
          '',
          normalizedBody,
          '.',
        ].join('\r\n');

        const dataResp = await sendCommand(mimePayload, [250]);
        if (dataResp.code !== 250) {
          throw new Error(`SMTP DATA rejected (${dataResp.code})`);
        }
        await sendCommand('QUIT', [221, 250]).catch(() => {});
        finish();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    socket = config.secure
      ? tls.connect({
          host: config.host,
          port: config.port,
          servername: config.host,
          rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
        })
      : net.createConnection({ host: config.host, port: config.port });

    attachDataHandlers(socket);
    void runSession();
  });
}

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
  const from = (env.SMTP_FROM ?? '').trim() || 'noreply@agy-control-plane.local';
  return { host, port, secure, user, pass, from };
}

async function postJsonWebhook(params: {
  fetchImpl: typeof fetch;
  channel: AlertChannelResult['channel'];
  url: string;
  payload: unknown;
  headers?: Record<string, string>;
  category: AlertCategory;
  log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
}): Promise<AlertChannelResult> {
  if (!isSafeHttpsIssuerUrl(params.url)) {
    logWarn(
      params.log,
      { channel: params.channel, category: params.category },
      'Alert webhook blocked by SSRF URL policy (must be public HTTPS)',
    );
    return { channel: params.channel, status: 'skipped', reason: 'unsafe_webhook_url' };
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
  services: Pick<AppServices, 'repo' | 'config'>,
  input: AlertDispatchInput,
  options: AlertDispatchOptions = {},
): Promise<AlertDispatchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const log = options.log;
  const channels: AlertChannelResult[] = [];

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

  // 2. Microsoft Teams MessageCard webhook
  const teamsUrl = (opsSettings.teamsWebhookUrl ?? '').trim();
  if (teamsUrl) {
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

  // 3. Email recipients (HTTP Email Webhook OR zero-dependency SMTP)
  const rawRecipients = input.emailRecipients ?? opsSettings.alertEmailRecipients ?? [];
  const recipients = Array.from(
    new Set(
      rawRecipients
        .map((r) => sanitizeEnvelopeAddress(String(r ?? '')))
        .filter((r): r is string => r !== null),
    ),
  );
  if (recipients.length > 0) {
    const emailWebhookUrl = (env.ALERT_EMAIL_WEBHOOK_URL ?? '').trim();
    const smtpCfg = resolveSmtpConfigFromEnv(env);

    if (emailWebhookUrl) {
      const webhookToken = (
        env.ALERT_EMAIL_WEBHOOK_TOKEN ??
        env.ALERT_EMAIL_WEBHOOK_API_KEY ??
        ''
      ).trim();
      const fromAddr = (env.SMTP_FROM ?? '').trim() || 'noreply@agy-control-plane.local';
      const htmlBody =
        input.htmlBody ??
        `<h3>${escapeHtml(input.title)}</h3><p>${escapeHtml(input.text).replace(/\n/g, '<br/>')}</p>`;
      deliveries.push(
        postJsonWebhook({
          fetchImpl,
          channel: 'email_webhook',
          url: emailWebhookUrl,
          headers: webhookToken ? { Authorization: `Bearer ${webhookToken}` } : undefined,
          payload: {
            from: fromAddr,
            to: recipients,
            subject: input.title,
            text: input.text,
            html: htmlBody,
            category: input.category,
            severity: input.severity,
            summary: input.summary,
            dedupKey: input.dedupKey ?? null,
            metadata: input.metadata ?? {},
          },
          category: input.category,
          log,
        }),
      );
    } else if (smtpCfg) {
      deliveries.push(
        sendSmtpMail(smtpCfg, {
          to: recipients,
          subject: input.title,
          text: input.text,
        })
          .then(
            (): AlertChannelResult => ({
              channel: 'email_smtp',
              status: 'sent',
            }),
          )
          .catch((err): AlertChannelResult => {
            const errMsg = err instanceof Error ? err.message : String(err);
            logWarn(
              log,
              {
                channel: 'email_smtp',
                category: input.category,
                recipientCount: recipients.length,
                err: errMsg,
              },
              'SMTP alert email delivery failed',
            );
            return { channel: 'email_smtp', status: 'failed', reason: errMsg };
          }),
      );
    } else {
      logWarn(
        log,
        {
          event: 'email_transport_unconfigured',
          category: input.category,
          recipientCount: recipients.length,
        },
        'email_transport_unconfigured',
      );
      channels.push({
        channel: 'email_webhook',
        status: 'skipped',
        reason: 'email_transport_unconfigured',
      });
    }
  }

  // 4. Generic PagerDuty / Alert Webhook
  const pagerDutyUrl = (env.ALERT_PAGERDUTY_WEBHOOK_URL ?? '').trim();
  if (pagerDutyUrl) {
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

export async function dispatchBudgetAlertNotification(
  services: Pick<AppServices, 'repo' | 'config'>,
  alert: BudgetAlertEvent,
  options: AlertDispatchOptions & { emailRecipients?: string[] } = {},
): Promise<AlertDispatchResult> {
  const severity: AlertSeverity =
    alert.actionTaken === 'BLOCK' || alert.thresholdPct >= 100
      ? 'critical'
      : alert.actionTaken === 'DOWNGRADE' || alert.thresholdPct >= 85
        ? 'warning'
        : 'info';
  const scopeLabel = `${alert.scopeType}:${alert.scopeName || alert.scopeId}`;
  const title = `AI Budget Alert (${alert.actualPct.toFixed(1)}% / ${alert.actionTaken}) — ${scopeLabel}`;
  const summary = `Budget threshold ${alert.thresholdPct}% crossed on ${scopeLabel} ($${alert.spendUsd.toFixed(2)} / $${alert.effectiveLimitUsd.toFixed(2)})`;
  const text =
    `${title}\n` +
    `Spend: $${alert.spendUsd.toFixed(2)} of $${alert.effectiveLimitUsd.toFixed(2)} (${alert.actualPct.toFixed(1)}%, threshold ${alert.thresholdPct}%)\n` +
    `Action: ${alert.actionTaken} | Model: ${alert.requestedModel}` +
    (alert.userEmail ? ` | User: ${alert.userEmail}` : '');
  const markdownBody =
    `**Scope:** ${scopeLabel}\n\n` +
    `**Spend:** $${alert.spendUsd.toFixed(2)} / $${alert.effectiveLimitUsd.toFixed(2)} (${alert.actualPct.toFixed(1)}%)\n\n` +
    `**Threshold:** ${alert.thresholdPct}% | **Action:** ${alert.actionTaken}\n\n` +
    `**Model:** ${alert.requestedModel}` +
    (alert.userEmail ? `\n\n**User:** ${alert.userEmail}` : '');

  return dispatchAlert(
    services,
    {
      category: 'budget_threshold',
      severity,
      title,
      summary,
      text,
      markdownBody,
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
    options,
  );
}

export async function dispatchAnomalyAlertNotification(
  services: Pick<AppServices, 'repo' | 'config'>,
  anomaly: FinOpsAnomaly,
  options: AlertDispatchOptions & { emailRecipients?: string[] } = {},
): Promise<AlertDispatchResult> {
  const isRunaway = anomaly.anomalyType === 'hourly_runaway';
  const kindLabel = isRunaway ? 'Hourly Runaway Spend Burst' : 'Seasonal Daily Spend Spike';
  const scopeLabel = `${anomaly.scopeType}:${anomaly.scopeName || anomaly.scopeId}`;
  const title = `FinOps ${kindLabel} (${anomaly.severity.toUpperCase()}) — ${scopeLabel}`;
  const summary = `${kindLabel} on ${scopeLabel}: $${anomaly.observedUsd.toFixed(2)} observed vs $${anomaly.baselineUsd.toFixed(2)} baseline (z=${anomaly.zScore.toFixed(2)})`;
  const text =
    `${title}\n` +
    `Observed: $${anomaly.observedUsd.toFixed(2)} | Baseline: $${anomaly.baselineUsd.toFixed(2)} | Z-Score: ${anomaly.zScore.toFixed(2)}\n` +
    `Detected At: ${anomaly.detectedAt} | Anomaly ID: ${anomaly.anomalyId}`;
  const markdownBody =
    `**Type:** ${kindLabel}\n\n` +
    `**Scope:** ${scopeLabel}\n\n` +
    `**Observed Spend:** $${anomaly.observedUsd.toFixed(2)} (Baseline: $${anomaly.baselineUsd.toFixed(2)})\n\n` +
    `**Z-Score:** ${anomaly.zScore.toFixed(2)} | **Severity:** ${anomaly.severity.toUpperCase()}\n\n` +
    `**Anomaly ID:** ${anomaly.anomalyId}`;

  return dispatchAlert(
    services,
    {
      category: isRunaway ? 'hourly_runaway' : 'finops_anomaly',
      severity: anomaly.severity,
      title,
      summary,
      text,
      markdownBody,
      dedupKey: `anomaly:${anomaly.anomalyId}`,
      emailRecipients: options.emailRecipients,
      metadata: {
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
      },
    },
    options,
  );
}

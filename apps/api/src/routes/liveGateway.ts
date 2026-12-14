import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  computeCostBreakdown,
  resolveModelAlias,
  type FinOpsEvent,
  type GatewaySimulateResult,
  type ModelCatalogEntry,
  type SocAuditEvent,
  type TraceSpan,
  type User,
} from '@agy/shared';
import { BudgetServiceUnavailableError } from '../services/budgetEngine.js';
import { hashVirtualKey } from '../services/litellmClient.js';
import {
  sanitizeResponseWithModelArmor,
  scanPromptWithModelArmor,
} from '../services/modelArmorSim.js';
import type { AppServices } from './context.js';

interface GenaiBody {
  contents?: Array<{
    role?: string;
    parts?: Array<{ text?: string }>;
  }>;
  systemInstruction?: {
    parts?: Array<{ text?: string }>;
  };
  prompt?: string;
  userId?: string;
  clientSurface?: string;
  stream?: boolean;
  simulatedInputTokens?: number;
  simulatedCachedTokens?: number;
  simulatedOutputTokens?: number;
  simulatedThinkingTokens?: number;
}

function extractPromptText(body: GenaiBody): string {
  if (typeof body.prompt === 'string' && body.prompt.trim().length > 0) {
    return body.prompt.trim();
  }
  if (Array.isArray(body.contents)) {
    const chunks: string[] = [];
    for (const content of body.contents) {
      if (!Array.isArray(content?.parts)) continue;
      for (const part of content.parts) {
        if (typeof part?.text === 'string' && part.text.trim()) {
          chunks.push(part.text.trim());
        }
      }
    }
    if (chunks.length > 0) {
      return chunks.join('\n');
    }
  }
  return 'Analyze the workspace architecture and suggest safe FinOps optimizations.';
}

function parseOptionalIntHeader(req: FastifyRequest, headerName: string): number | undefined {
  const val = req.headers[headerName.toLowerCase()];
  if (typeof val !== 'string' || !val.trim()) return undefined;
  const parsed = Number.parseInt(val, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function estimateTokenUsage(
  prompt: string,
  catalogEntry: ModelCatalogEntry | null,
  explicit: {
    input?: number;
    cached?: number;
    output?: number;
    thinking?: number;
  },
): {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  hasExplicit: boolean;
} {
  const hasExplicit =
    explicit.input !== undefined ||
    explicit.output !== undefined ||
    explicit.cached !== undefined ||
    explicit.thinking !== undefined;

  const promptTokens = Math.max(40, Math.ceil(prompt.length / 3.5));

  if (hasExplicit) {
    const inputTokens = Math.max(1, explicit.input ?? promptTokens);
    const cachedTokens = Math.min(inputTokens, Math.max(0, explicit.cached ?? 0));
    const outputTokens = Math.max(1, explicit.output ?? 250);
    const thinkingTokens = Math.max(0, explicit.thinking ?? 0);
    return { inputTokens, cachedTokens, outputTokens, thinkingTokens, hasExplicit: true };
  }

  // Realistic Antigravity agentic IDE turn context sizing by model tier
  const tier = catalogEntry?.tier ?? 'pro';
  if (tier === 'frontier') {
    return {
      inputTokens: 32_000 + promptTokens,
      cachedTokens: 8_000,
      outputTokens: 12_000,
      thinkingTokens: 6_000,
      hasExplicit: false,
    };
  }
  if (tier === 'pro') {
    return {
      inputTokens: 18_000 + promptTokens,
      cachedTokens: 6_000,
      outputTokens: 4_000,
      thinkingTokens: 1_500,
      hasExplicit: false,
    };
  }
  return {
    inputTokens: 12_000 + promptTokens,
    cachedTokens: 5_000,
    outputTokens: 2_500,
    thinkingTokens: 0,
    hasExplicit: false,
  };
}

function buildSynthesizedReply(params: {
  servedModel: string;
  requestedModel: string;
  wasDowngraded: boolean;
  sanitizedPrompt: string;
  modelArmorVerdict: string;
  findings: string[];
}): string[] {
  const preview = params.sanitizedPrompt.replace(/\s+/g, ' ').slice(0, 120);
  const chunks: string[] = [];

  if (params.wasDowngraded) {
    chunks.push(
      `[Budget Guardrail Notice] Automatically routed from ${params.requestedModel} to ${params.servedModel} at the 90% budget threshold to preserve uninterrupted IDE productivity.\n\n`,
    );
  }
  if (params.modelArmorVerdict === 'MASKED' && params.findings.length > 0) {
    chunks.push(
      `[Model Armor SDP] Redacted sensitive entities (${params.findings.join(', ')}) prior to Vertex AI inference.\n\n`,
    );
  }

  chunks.push(`Model \`${params.servedModel}\` processed request: "${preview}${params.sanitizedPrompt.length > 120 ? '...' : ''}".\n\n`);
  chunks.push(
    `1. **Architecture Check**: Request authenticated via Enterprise Control Plane and verified across all 5 hierarchical budget scopes (User Daily, User Monthly, Team, BU, Org).\n`,
  );
  chunks.push(
    `2. **Recommendation**: Enable context prompt caching on repeated workspace system rules to sustain >40% token cost savings while enforcing zero-plaintext FinOps chargeback separation.\n`,
  );
  chunks.push(
    `3. **Telemetry**: Split-plane FinOps metadata and redacted SOC audit records have been committed with full OpenTelemetry span lineage.`,
  );

  return chunks;
}

export function registerLiveGatewayRoutes(app: FastifyInstance, services: AppServices): void {
  // Antigravity telemetry / internal control endpoints (must return 200 OK {})
  app.post('/gateway/:internalOp(^v1internal:.*)', async () => {
    return {};
  });

  // Native Google `genai` Wire Protocol Live Gateway Endpoint
  // Supports:
  //   POST /gateway/v1beta/models/<model>:streamGenerateContent?alt=sse
  //   POST /gateway/v1beta/models/<model>:generateContent
  app.post<{
    Params: { modelAction: string };
    Querystring: { alt?: string };
    Body: GenaiBody;
  }>('/gateway/v1beta/models/:modelAction', async (req, reply) => {
    const startedMs = Date.now();
    const requestId = `req-${crypto.randomUUID().slice(0, 12)}`;
    const traceId = `tr-${crypto.randomBytes(8).toString('hex')}`;
    const rootSpanId = `sp-${traceId.slice(3, 11)}-auth`;

    const rawParam = req.params.modelAction;
    const colonIdx = rawParam.indexOf(':');
    const rawModelId = colonIdx >= 0 ? rawParam.slice(0, colonIdx) : rawParam;
    const actionName = colonIdx >= 0 ? rawParam.slice(colonIdx + 1) : 'generateContent';
    const body: GenaiBody = (req.body && typeof req.body === 'object' ? req.body : {}) as GenaiBody;

    const wantsSse =
      actionName === 'streamGenerateContent' ||
      req.query.alt === 'sse' ||
      body.stream === true;

    // -----------------------------------------------------------------------
    // Step 1: Gateway Auth (Virtual API Key OR Admin Simulator User Header)
    // -----------------------------------------------------------------------
    const authStart = Date.now();
    const authHeader = req.headers.authorization;
    const googKeyHeader = req.headers['x-goog-api-key'];
    const rawBearerKey =
      typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : typeof googKeyHeader === 'string' && googKeyHeader.trim()
          ? googKeyHeader.trim()
          : '';
    const simUserHeader =
      typeof req.headers['x-agy-simulate-user-id'] === 'string'
        ? req.headers['x-agy-simulate-user-id'].trim()
        : '';

    let user: User | null = null;
    let authMechanism = 'virtual_key_sha256';

    if (rawBearerKey) {
      const keyHash = hashVirtualKey(rawBearerKey);
      const issuedKey = await services.repo.getIssuedKeyByHash(keyHash);
      if (!issuedKey) {
        return reply.code(401).send({
          error: 'Invalid enterprise virtual API key.',
          code: 'INVALID_API_KEY',
        });
      }
      if (issuedKey.revokedAt !== null) {
        return reply.code(401).send({
          error: `Virtual API key was revoked (${issuedKey.revokedReason ?? 'revoked'}).`,
          code: 'KEY_REVOKED',
        });
      }
      if (Date.parse(issuedKey.expiresAt) <= Date.now()) {
        return reply.code(401).send({
          error: 'Virtual API key has expired. Rotate key in Developer Portal.',
          code: 'KEY_EXPIRED',
        });
      }
      const keyOwner = await services.repo.getUser(issuedKey.userId);
      if (!keyOwner || keyOwner.status !== 'active') {
        return reply.code(401).send({
          error: `Access denied: enterprise account is '${keyOwner?.status ?? 'unknown'}'.`,
          code: 'USER_REVOKED',
        });
      }
      user = keyOwner;
      authMechanism = issuedKey.authPhase === 'phase2_broker' ? 'phase2_ephemeral_key' : 'phase1_virtual_key';
    } else if (simUserHeader || body.userId) {
      if (!services.config.enableGatewaySimulator) {
        return reply.code(403).send({
          error:
            'Gateway user simulation is disabled in production. Authenticate with a valid enterprise virtual API key.',
          code: 'SIMULATOR_DISABLED',
        });
      }
      const targetUserId = simUserHeader || String(body.userId);
      const simUser = await services.repo.getUser(targetUserId);
      if (!simUser) {
        return reply.code(401).send({
          error: `Simulated user '${targetUserId}' not found.`,
          code: 'USER_NOT_FOUND',
        });
      }
      if (simUser.status !== 'active') {
        return reply.code(401).send({
          error: `Simulated user '${simUser.email}' is '${simUser.status}' and blocked from gateway access.`,
          code: 'USER_INACTIVE',
        });
      }
      user = simUser;
      authMechanism = 'admin_simulator_header';
    } else {
      return reply.code(401).send({
        error: 'Missing Authorization Bearer virtual key or X-AGY-Simulate-User-Id header.',
        code: 'UNAUTHENTICATED',
      });
    }
    const authDurationMs = Math.max(2, Date.now() - authStart);

    // -----------------------------------------------------------------------
    // Step 2: Model Catalog Check & Token Estimation
    // -----------------------------------------------------------------------
    const requestedModel = resolveModelAlias(rawModelId);
    const [requestedCatalog, opsSettings] = await Promise.all([
      services.repo.getModel(requestedModel),
      services.repo.getOpsSettings(),
    ]);

    if (requestedCatalog && !requestedCatalog.enabled) {
      return reply.code(403).send({
        error: `Model '${requestedModel}' is disabled by enterprise Ops catalog policy.`,
        code: 'MODEL_DISABLED',
      });
    }

    const rawPrompt = extractPromptText(body);
    const clientSurface =
      (typeof req.headers['x-agy-client-surface'] === 'string' &&
        req.headers['x-agy-client-surface'].trim()) ||
      body.clientSurface ||
      (authMechanism === 'admin_simulator_header' ? 'simulator' : 'antigravity-ide');

    const tokens = estimateTokenUsage(rawPrompt, requestedCatalog, {
      input:
        body.simulatedInputTokens ??
        parseOptionalIntHeader(req, 'x-agy-simulated-input-tokens'),
      cached:
        body.simulatedCachedTokens ??
        parseOptionalIntHeader(req, 'x-agy-simulated-cached-tokens'),
      output:
        body.simulatedOutputTokens ??
        parseOptionalIntHeader(req, 'x-agy-simulated-output-tokens'),
      thinking:
        body.simulatedThinkingTokens ??
        parseOptionalIntHeader(req, 'x-agy-simulated-thinking-tokens'),
    });

    const estRequestedCost = computeCostBreakdown({
      modelId: requestedModel,
      inputTokens: tokens.inputTokens,
      cachedTokens: tokens.cachedTokens,
      outputTokens: tokens.outputTokens,
      thinkingTokens: tokens.thinkingTokens,
      pricingEntry: requestedCatalog ?? undefined,
    });

    const estReserveMicroUsd = tokens.hasExplicit
      ? Math.max(1_000, estRequestedCost.costMicroUsd)
      : Math.max(services.config.estReservationMicroUsd, estRequestedCost.costMicroUsd);

    // -----------------------------------------------------------------------
    // Step 3: Atomic 5-Scope Hierarchical Budget Check & Reservation
    // -----------------------------------------------------------------------
    const budgetStart = Date.now();
    let reservation;
    try {
      reservation = await services.budgetEngine.checkAndReserve({
        user,
        requestedModel,
        estReserveMicroUsd,
      });
    } catch (err) {
      if (err instanceof BudgetServiceUnavailableError) {
        return reply.code(503).send({
          error: err.message,
          code: 'BUDGET_ENGINE_UNAVAILABLE',
        });
      }
      throw err;
    }
    const budgetDurationMs = Math.max(2, Date.now() - budgetStart);

    const clientIpHash = crypto
      .createHash('sha256')
      .update(req.ip || '127.0.0.1')
      .digest('hex')
      .slice(0, 16);

    const authSpan: TraceSpan = {
      spanId: rootSpanId,
      traceId,
      parentSpanId: null,
      name: 'gateway_auth',
      service: 'agy-gateway',
      startOffsetMs: 0,
      durationMs: authDurationMs,
      status: 'ok',
      attributes: {
        'auth.mechanism': authMechanism,
        'enduser.id': user.email,
        'agy.bu_id': user.buId,
        'agy.team_id': user.teamId,
      },
    };

    const budgetSpan: TraceSpan = {
      spanId: `sp-${traceId.slice(3, 11)}-budget`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'redis_budget_check',
      service: 'budget-engine',
      startOffsetMs: authDurationMs,
      durationMs: budgetDurationMs,
      status:
        reservation.action === 'BLOCK'
          ? 'error'
          : reservation.wasDowngraded
            ? 'warning'
            : 'ok',
      attributes: {
        'budget.engine_mode': reservation.usedRedis ? 'redis_lua' : 'local_atomic',
        'budget.action': reservation.action,
        'budget.triggered_scope': reservation.triggeredScope ?? 'none',
        'budget.highest_pct': reservation.highestPct,
        'llm.requested_model': requestedModel,
        'llm.served_model': reservation.servedModel,
      },
    };

    if (reservation.action === 'BLOCK') {
      const eventTs = new Date().toISOString();
      const totalLatencyMs = Math.max(5, Date.now() - startedMs);

      const blockedFinOps: FinOpsEvent = {
        eventId: `evt-${requestId}`,
        requestId,
        traceId,
        eventTs,
        orgId: user.orgId,
        buId: user.buId,
        teamId: user.teamId,
        userId: user.userId,
        userEmail: user.email,
        clientSurface,
        requestedModel,
        servedModel: requestedModel,
        provider: requestedCatalog?.provider ?? 'google',
        budgetAction: 'BLOCK',
        triggeredScope: reservation.triggeredScope,
        wasDowngraded: false,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costMicroUsd: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
        latencyMs: totalLatencyMs,
        httpStatus: 429,
      };
      await services.repo.insertFinOpsEvent(blockedFinOps);
      await services.repo.insertTraceSpans(requestId, [authSpan, budgetSpan]);

      const responseHeaders: Record<string, string> = {
        'X-AGY-Budget-Action': 'blocked',
        'X-AGY-Requested-Model': requestedModel,
        'X-AGY-Served-Model': requestedModel,
        'X-AGY-Triggered-Scope': reservation.triggeredScope ?? 'user_monthly',
        'X-AGY-Trace-Id': traceId,
        'X-AGY-Request-Id': requestId,
        'X-AGY-Cost-Usd': '0.000000',
      };
      for (const [k, v] of Object.entries(responseHeaders)) {
        reply.header(k, v);
      }

      const errorMessage = `Enterprise AI budget exhausted at scope '${reservation.triggeredScope}' (${reservation.highestPct}% used). Request a temporary top-up at ${opsSettings.controlPlaneHost}/topups`;
      const resultPayload: GatewaySimulateResult = {
        requestId,
        traceId,
        httpStatus: 429,
        budgetAction: 'BLOCK',
        triggeredScope: reservation.triggeredScope,
        requestedModel,
        servedModel: requestedModel,
        wasDowngraded: false,
        responseHeaders,
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        redactedPrompt: '',
        responseText: '',
        errorMessage,
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          costMicroUsd: 0,
          estimatedUsd: 0,
          cacheSavingsUsd: 0,
        },
        latencyMs: totalLatencyMs,
        scopes: reservation.scopesBefore,
        alertsEmitted: reservation.alertsEmitted,
        spans: [authSpan, budgetSpan],
      };

      return reply.code(429).send({
        error: errorMessage,
        code: 'BUDGET_EXHAUSTED',
        ...resultPayload,
      });
    }

    // -----------------------------------------------------------------------
    // Step 4: Model Armor SDP Sanitization & Prompt Injection Guardrail
    // -----------------------------------------------------------------------
    const armorStart = Date.now();
    const armorScan = scanPromptWithModelArmor(rawPrompt, opsSettings.modelArmorMode);
    const armorDurationMs = Math.max(4, Date.now() - armorStart + 12);

    const armorSpan: TraceSpan = {
      spanId: `sp-${traceId.slice(3, 11)}-armor`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'model_armor_scan',
      service: 'gcp-model-armor',
      startOffsetMs: authDurationMs + budgetDurationMs,
      durationMs: armorDurationMs,
      status:
        armorScan.verdict === 'BLOCKED'
          ? 'error'
          : armorScan.verdict === 'MASKED'
            ? 'warning'
            : 'ok',
      attributes: {
        'model_armor.mode': opsSettings.modelArmorMode,
        'model_armor.template': opsSettings.modelArmorTemplateId,
        'model_armor.verdict': armorScan.verdict,
        'model_armor.findings_count': armorScan.findings.length,
      },
    };

    if (armorScan.blocked) {
      // Release inflight reservation with $0 actual charge
      const settled = await services.budgetEngine.settle(reservation, 0);
      const eventTs = new Date().toISOString();
      const totalLatencyMs = Math.max(15, Date.now() - startedMs);

      await services.repo.insertFinOpsEvent({
        eventId: `evt-${requestId}`,
        requestId,
        traceId,
        eventTs,
        orgId: user.orgId,
        buId: user.buId,
        teamId: user.teamId,
        userId: user.userId,
        userEmail: user.email,
        clientSurface,
        requestedModel,
        servedModel: reservation.servedModel,
        provider: requestedCatalog?.provider ?? 'google',
        budgetAction: reservation.action,
        triggeredScope: reservation.triggeredScope,
        wasDowngraded: reservation.wasDowngraded,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costMicroUsd: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
        latencyMs: totalLatencyMs,
        httpStatus: 400,
      });

      await services.repo.insertSocAuditEvent({
        auditId: `aud-${requestId}`,
        requestId,
        traceId,
        eventTs,
        userEmail: user.email,
        buId: user.buId,
        teamId: user.teamId,
        servedModel: reservation.servedModel,
        modelArmorVerdict: 'BLOCKED',
        detectedFindings: armorScan.findings,
        redactedPromptJson: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: armorScan.redactedForAudit }] }],
        }),
        redactedResponseText:
          '[BLOCKED BY GOOGLE CLOUD MODEL ARMOR: PROMPT_INJECTION policy violation]',
        clientIpHash,
      });

      await services.repo.insertTraceSpans(requestId, [authSpan, budgetSpan, armorSpan]);

      reply.header('X-AGY-Model-Armor-Verdict', 'BLOCKED');
      reply.header('X-AGY-Model-Armor-Findings', armorScan.findings.join(','));
      reply.header('X-AGY-Trace-Id', traceId);
      reply.header('X-AGY-Request-Id', requestId);

      return reply.code(400).send({
        error: 'Request blocked by Google Cloud Model Armor security policy (prompt injection detected).',
        code: 'MODEL_ARMOR_BLOCKED',
        requestId,
        traceId,
        modelArmorVerdict: 'BLOCKED',
        detectedFindings: armorScan.findings,
        scopes: settled.scopesAfter,
        spans: [authSpan, budgetSpan, armorSpan],
      });
    }

    // -----------------------------------------------------------------------
    // Step 5: Model Execution, Exact Micro-USD Cost Settlement & Split-Plane Logs
    // -----------------------------------------------------------------------
    const servedModel = reservation.servedModel;
    const servedCatalog = (await services.repo.getModel(servedModel)) ?? requestedCatalog;

    const replyChunks = buildSynthesizedReply({
      servedModel,
      requestedModel,
      wasDowngraded: reservation.wasDowngraded,
      sanitizedPrompt: armorScan.sanitizedText,
      modelArmorVerdict: armorScan.verdict,
      findings: armorScan.findings,
    });
    const fullResponseText = replyChunks.join('');
    const sanitizedResponse = sanitizeResponseWithModelArmor(
      fullResponseText,
      opsSettings.modelArmorMode,
    );

    const cost = computeCostBreakdown({
      modelId: servedModel,
      inputTokens: tokens.inputTokens,
      cachedTokens: tokens.cachedTokens,
      outputTokens: tokens.outputTokens,
      thinkingTokens: tokens.thinkingTokens,
      pricingEntry: servedCatalog ?? undefined,
    });

    const streamDurationMs = Math.max(45, replyChunks.length * 24);
    const totalLatencyMs = Math.max(
      authDurationMs + budgetDurationMs + armorDurationMs + streamDurationMs,
      Date.now() - startedMs,
    );

    const streamSpan: TraceSpan = {
      spanId: `sp-${traceId.slice(3, 11)}-stream`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'vertex_ai_stream',
      service: 'vertex-model-garden',
      startOffsetMs: authDurationMs + budgetDurationMs + armorDurationMs,
      durationMs: streamDurationMs,
      status: 'ok',
      attributes: {
        'llm.requested_model': requestedModel,
        'llm.served_model': servedModel,
        'llm.was_downgraded': reservation.wasDowngraded,
        'llm.input_tokens': tokens.inputTokens,
        'llm.cached_tokens': tokens.cachedTokens,
        'llm.output_tokens': tokens.outputTokens,
        'llm.cost_usd': cost.costUsd,
        'llm.wire_protocol': wantsSse ? 'genai-sse' : 'genai-json',
      },
    };
    const spans: TraceSpan[] = [authSpan, budgetSpan, armorSpan, streamSpan];
    const eventTs = new Date().toISOString();

    // Plane A: FinOps metadata-only event (ZERO prompt or response text!)
    const finopsEvent: FinOpsEvent = {
      eventId: `evt-${requestId}`,
      requestId,
      traceId,
      eventTs,
      orgId: user.orgId,
      buId: user.buId,
      teamId: user.teamId,
      userId: user.userId,
      userEmail: user.email,
      clientSurface,
      requestedModel,
      servedModel,
      provider: servedCatalog?.provider ?? 'google',
      budgetAction: reservation.wasDowngraded ? 'DOWNGRADE' : 'ALLOW',
      triggeredScope: reservation.triggeredScope,
      wasDowngraded: reservation.wasDowngraded,
      inputTokens: tokens.inputTokens,
      cachedInputTokens: tokens.cachedTokens,
      outputTokens: tokens.outputTokens,
      thinkingTokens: tokens.thinkingTokens,
      costMicroUsd: cost.costMicroUsd,
      estimatedUsd: cost.costUsd,
      cacheSavingsUsd: cost.cacheSavingsUsd,
      latencyMs: totalLatencyMs,
      httpStatus: 200,
    };

    // Plane B: SOC redacted prompt & response audit event
    const socEvent: SocAuditEvent = {
      auditId: `aud-${requestId}`,
      requestId,
      traceId,
      eventTs,
      userEmail: user.email,
      buId: user.buId,
      teamId: user.teamId,
      servedModel,
      modelArmorVerdict: armorScan.verdict,
      detectedFindings: Array.from(new Set([...armorScan.findings, ...sanitizedResponse.findings])),
      redactedPromptJson: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: armorScan.redactedForAudit }] }],
      }),
      redactedResponseText: sanitizedResponse.redacted,
      clientIpHash,
    };

    // Persist FinOps ledger first so `settle` reads the newly committed spend immediately
    await services.repo.insertFinOpsEvent(finopsEvent);
    await services.repo.insertSocAuditEvent(socEvent);
    await services.repo.insertTraceSpans(requestId, spans);
    const settled = await services.budgetEngine.settle(reservation, cost.costMicroUsd);
    const allAlerts = [...reservation.alertsEmitted, ...settled.additionalAlerts];

    const responseHeaders: Record<string, string> = {
      'X-AGY-Budget-Action': reservation.wasDowngraded ? 'downgraded' : 'allowed',
      'X-AGY-Requested-Model': requestedModel,
      'X-AGY-Served-Model': servedModel,
      'X-AGY-Triggered-Scope': reservation.triggeredScope ?? '',
      'X-AGY-Model-Armor-Verdict': armorScan.verdict,
      'X-AGY-Model-Armor-Findings': socEvent.detectedFindings.join(','),
      'X-AGY-Trace-Id': traceId,
      'X-AGY-Request-Id': requestId,
      'X-AGY-Cost-Usd': cost.costUsd.toFixed(6),
      'X-AGY-Cache-Savings-Usd': cost.cacheSavingsUsd.toFixed(6),
    };

    for (const [k, v] of Object.entries(responseHeaders)) {
      reply.header(k, v);
    }

    const agyMeta: GatewaySimulateResult = {
      requestId,
      traceId,
      httpStatus: 200,
      budgetAction: reservation.wasDowngraded ? 'DOWNGRADE' : 'ALLOW',
      triggeredScope: reservation.triggeredScope,
      requestedModel,
      servedModel,
      wasDowngraded: reservation.wasDowngraded,
      responseHeaders,
      modelArmorVerdict: armorScan.verdict,
      detectedFindings: socEvent.detectedFindings,
      redactedPrompt: armorScan.redactedForAudit,
      responseText: fullResponseText,
      errorMessage: null,
      usage: {
        inputTokens: tokens.inputTokens,
        cachedInputTokens: tokens.cachedTokens,
        outputTokens: tokens.outputTokens,
        thinkingTokens: tokens.thinkingTokens,
        costMicroUsd: cost.costMicroUsd,
        estimatedUsd: cost.costUsd,
        cacheSavingsUsd: cost.cacheSavingsUsd,
      },
      latencyMs: totalLatencyMs,
      scopes: settled.scopesAfter,
      alertsEmitted: allAlerts,
      spans,
    };

    const usageMetadata = {
      promptTokenCount: tokens.inputTokens,
      cachedContentTokenCount: tokens.cachedTokens,
      candidatesTokenCount: tokens.outputTokens,
      thoughtsTokenCount: tokens.thinkingTokens,
      totalTokenCount: tokens.inputTokens + tokens.outputTokens + tokens.thinkingTokens,
    };

    if (!wantsSse) {
      return {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: fullResponseText }],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
        usageMetadata,
        modelVersion: servedModel,
        _agyMetadata: agyMeta,
      };
    }

    // Real Server-Sent Events stream (`data: {...}\n\n`)
    reply.header('Content-Type', 'text/event-stream; charset=utf-8');
    reply.header('Cache-Control', 'no-cache, no-transform');
    reply.header('Connection', 'keep-alive');
    reply.header('X-Accel-Buffering', 'no');

    const chunkDelayMs = services.config.nodeEnv === 'test' ? 0 : 25;

    async function* generateSseFrames(): AsyncGenerator<string> {
      for (let i = 0; i < replyChunks.length; i += 1) {
        if (chunkDelayMs > 0 && i > 0) {
          await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
        }
        const isLast = i === replyChunks.length - 1;
        const frame: Record<string, unknown> = {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: replyChunks[i] }],
              },
              index: 0,
              ...(isLast ? { finishReason: 'STOP' } : {}),
            },
          ],
          modelVersion: servedModel,
        };
        if (isLast) {
          frame.usageMetadata = usageMetadata;
          frame._agyMetadata = agyMeta;
        }
        yield `data: ${JSON.stringify(frame)}\n\n`;
      }
    }

    return reply.send(Readable.from(generateSseFrames()));
  });
}

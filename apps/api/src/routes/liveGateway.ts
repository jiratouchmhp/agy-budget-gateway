import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  GatewaySimulateRequestSchema,
  computeCostBreakdown,
  isModelVisibleToUser,
  resolveModelAlias,
  type BudgetDecision,
  type EnforcementScope,
  type FinOpsEvent,
  type GatewaySimulateDeclaredTool,
  type GatewaySimulateResult,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelRouteSyncStatus,
  type SocAuditEvent,
  type TraceSpan,
  type User,
} from '@agy/shared';
import { BudgetServiceUnavailableError } from '../services/budgetEngine.js';
import { hashVirtualKey, type InvokeModelProbeInput } from '../services/litellmClient.js';
import {
  sanitizeResponseWithModelArmor,
  scanPromptWithModelArmor,
} from '../services/modelArmorSim.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  resolveAllowlistedServiceAccountUser,
  type AppServices,
} from './context.js';
import {
  readRelaySecretHeader,
  resolveBrokerRelaySecret,
  timingSafeRelaySecretMatch,
} from './internalTelemetry.js';

interface GenaiBody {
  contents?: Array<{
    role?: string;
    parts?: Array<{ text?: string }>;
  }>;
  systemInstruction?: {
    parts?: Array<{ text?: string }>;
  };
  tools?: unknown[];
  declaredTools?: GatewaySimulateDeclaredTool[];
  maxOutputTokens?: number;
  generationConfig?: {
    maxOutputTokens?: number;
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

interface NormalizedDeclaredTool {
  toolName: string;
  rawName: string;
  mcpServer: string | null;
}

function normalizeServerLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .slice(0, 64);
  return cleaned || null;
}

function parseMcpServerFromToolName(rawName: string): { cleanName: string; mcpServer: string | null } {
  const clean = rawName.trim();
  const mcpMatch = /^mcp__([A-Za-z0-9._-]+)__(.+)$/i.exec(clean);
  if (mcpMatch) {
    return {
      cleanName: mcpMatch[2].trim() || clean,
      mcpServer: normalizeServerLabel(mcpMatch[1]),
    };
  }
  return { cleanName: clean, mcpServer: null };
}

function extractLocalDeclaredToolsAndSchemaTokens(body: GenaiBody): {
  declaredTools: NormalizedDeclaredTool[];
  toolSchemaEstTokens: number;
} {
  const declaredTools: NormalizedDeclaredTool[] = [];

  if (Array.isArray(body.declaredTools)) {
    for (const item of body.declaredTools) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string') continue;
      const rawName = item.name.trim();
      if (!rawName) continue;
      const parsed = parseMcpServerFromToolName(rawName);
      const explicitServer = normalizeServerLabel(item.mcpServer);
      declaredTools.push({
        toolName: parsed.cleanName,
        rawName,
        mcpServer: explicitServer ?? parsed.mcpServer,
      });
    }
  }

  if (declaredTools.length === 0 && Array.isArray(body.tools)) {
    for (const entry of body.tools) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const entryServer = normalizeServerLabel(rec.mcp_server ?? rec.server_label);
      const fnDecls = rec.functionDeclarations ?? rec.function_declarations;
      if (Array.isArray(fnDecls)) {
        for (const fd of fnDecls) {
          if (!fd || typeof fd !== 'object') continue;
          const fdRec = fd as Record<string, unknown>;
          const rawName = typeof fdRec.name === 'string' ? fdRec.name.trim() : '';
          if (!rawName) continue;
          const parsed = parseMcpServerFromToolName(rawName);
          const srv =
            normalizeServerLabel(fdRec.mcp_server ?? fdRec.server_label) ??
            entryServer ??
            parsed.mcpServer;
          declaredTools.push({
            toolName: parsed.cleanName,
            rawName,
            mcpServer: srv,
          });
        }
        continue;
      }
      const fnObj = rec.function;
      if (fnObj && typeof fnObj === 'object') {
        const fnRec = fnObj as Record<string, unknown>;
        const rawName = typeof fnRec.name === 'string' ? fnRec.name.trim() : '';
        if (!rawName) continue;
        const parsed = parseMcpServerFromToolName(rawName);
        const srv =
          normalizeServerLabel(fnRec.mcp_server ?? fnRec.server_label) ??
          entryServer ??
          parsed.mcpServer;
        declaredTools.push({
          toolName: parsed.cleanName,
          rawName,
          mcpServer: srv,
        });
        continue;
      }
      if (typeof rec.name === 'string' && rec.name.trim()) {
        const rawName = rec.name.trim();
        const parsed = parseMcpServerFromToolName(rawName);
        declaredTools.push({
          toolName: parsed.cleanName,
          rawName,
          mcpServer: entryServer ?? parsed.mcpServer,
        });
      }
    }
  }

  let toolSchemaEstTokens = 0;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const serializedBytes = Buffer.byteLength(JSON.stringify(body.tools), 'utf8');
    toolSchemaEstTokens = Math.max(1, Math.ceil(serializedBytes / 4));
  } else if (declaredTools.length > 0) {
    const syntheticSchema = [
      {
        functionDeclarations: declaredTools.map((t) => ({
          name:
            t.mcpServer && !t.rawName.toLowerCase().startsWith('mcp__')
              ? `mcp__${t.mcpServer}__${t.rawName}`
              : t.rawName,
          description: `Declared tool ${t.toolName}${t.mcpServer ? ` (MCP server: ${t.mcpServer})` : ''}`,
          parameters: { type: 'OBJECT', properties: {} },
        })),
      },
    ];
    const serializedBytes = Buffer.byteLength(JSON.stringify(syntheticSchema), 'utf8');
    toolSchemaEstTokens = Math.max(1, Math.ceil(serializedBytes / 4));
  }

  return { declaredTools, toolSchemaEstTokens };
}

/**
 * Matches a tool name against `blockedTools` rules (exact match or `*`/`?` glob patterns),
 * mirroring `gateway/callbacks.py::_matches_blocked_tool_pattern`.
 */
function matchesBlockedToolPattern(
  tool: NormalizedDeclaredTool,
  patterns: ReadonlySet<string>,
): string | null {
  if (patterns.size === 0) return null;
  const candidateSet = new Set<string>();
  const addCandidate = (raw: string) => {
    const clean = raw.trim().toLowerCase();
    if (!clean) return;
    candidateSet.add(clean);
    if (clean.startsWith('default_api:')) {
      candidateSet.add(clean.slice('default_api:'.length));
    } else if (clean.startsWith('functions.')) {
      candidateSet.add(clean.slice('functions.'.length));
    }
  };
  addCandidate(tool.rawName);
  addCandidate(tool.toolName);
  if (tool.mcpServer && !tool.rawName.toLowerCase().startsWith('mcp__')) {
    addCandidate(`mcp__${tool.mcpServer}__${tool.toolName}`);
  }
  const candidates = Array.from(candidateSet);
  const sortedPatterns = Array.from(patterns).sort();
  for (const pat of sortedPatterns) {
    if (!pat) continue;
    for (const cand of candidates) {
      if (pat === cand) return pat;
      if (pat.endsWith('*') && !pat.slice(0, -1).includes('*') && !pat.includes('?')) {
        if (cand.startsWith(pat.slice(0, -1))) return pat;
      } else if (pat.includes('*') || pat.includes('?')) {
        const normalizedPat = pat.replace(/\*+/g, '*');
        const escaped = normalizedPat
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.');
        if (new RegExp(`^${escaped}$`).test(cand)) return pat;
      }
    }
  }
  return null;
}

interface EffectiveLocalGovernancePolicy {
  allowedMcpServers: Set<string> | null;
  blockedMcpServers: Set<string>;
  blockedTools: Set<string>;
  maxToolSchemaEstTokens: number | null;
  maxInputTokensPerRequest: number | null;
  maxCostUsdPerRequest: number | null;
}

async function resolveEffectiveLocalGovernancePolicy(
  services: AppServices,
  user: User,
): Promise<EffectiveLocalGovernancePolicy> {
  const [orgPolicy, buPolicy, teamPolicy, userPolicy] = await Promise.all([
    services.repo.getBudgetPolicy('org', user.orgId),
    services.repo.getBudgetPolicy('bu', user.buId),
    services.repo.getBudgetPolicy('team', user.teamId),
    services.repo.getBudgetPolicy('user', user.userId),
  ]);

  let allowedMcpServers: Set<string> | null = null;
  const blockedMcpServers = new Set<string>();
  const blockedTools = new Set<string>();
  let maxToolSchemaEstTokens: number | null = null;
  let maxInputTokensPerRequest: number | null = null;
  let maxCostUsdPerRequest: number | null = null;

  for (const pol of [orgPolicy, buPolicy, teamPolicy, userPolicy]) {
    if (!pol) continue;
    if (Array.isArray(pol.allowedMcpServers) && pol.allowedMcpServers.length > 0) {
      const scopeSet = new Set(
        pol.allowedMcpServers.map((s) => s.trim().toLowerCase()).filter(Boolean),
      );
      if (scopeSet.size > 0) {
        if (allowedMcpServers === null) {
          allowedMcpServers = scopeSet;
        } else {
          const intersection = new Set<string>();
          for (const srv of allowedMcpServers) {
            if (scopeSet.has(srv)) intersection.add(srv);
          }
          allowedMcpServers = intersection;
        }
      }
    }
    if (Array.isArray(pol.blockedMcpServers)) {
      for (const s of pol.blockedMcpServers) {
        const norm = s.trim().toLowerCase();
        if (norm) blockedMcpServers.add(norm);
      }
    }
    if (Array.isArray(pol.blockedTools)) {
      for (const t of pol.blockedTools) {
        const norm = t.trim().toLowerCase();
        if (norm) blockedTools.add(norm);
      }
    }
    if (typeof pol.maxToolSchemaEstTokens === 'number' && pol.maxToolSchemaEstTokens > 0) {
      maxToolSchemaEstTokens =
        maxToolSchemaEstTokens === null
          ? pol.maxToolSchemaEstTokens
          : Math.min(maxToolSchemaEstTokens, pol.maxToolSchemaEstTokens);
    }
    if (typeof pol.maxInputTokensPerRequest === 'number' && pol.maxInputTokensPerRequest > 0) {
      maxInputTokensPerRequest =
        maxInputTokensPerRequest === null
          ? pol.maxInputTokensPerRequest
          : Math.min(maxInputTokensPerRequest, pol.maxInputTokensPerRequest);
    }
    if (typeof pol.maxCostUsdPerRequest === 'number' && pol.maxCostUsdPerRequest > 0) {
      maxCostUsdPerRequest =
        maxCostUsdPerRequest === null
          ? pol.maxCostUsdPerRequest
          : Math.min(maxCostUsdPerRequest, pol.maxCostUsdPerRequest);
    }
  }

  return {
    allowedMcpServers,
    blockedMcpServers,
    blockedTools,
    maxToolSchemaEstTokens,
    maxInputTokensPerRequest,
    maxCostUsdPerRequest,
  };
}

async function resolveOptionalAuthenticatedCaller(
  req: FastifyRequest,
  services: AppServices,
): Promise<{ user: User | null; denied?: { statusCode: number; code: string; error: string } }> {
  const existing = getAuthenticatedUser(req);
  if (existing) {
    return { user: existing };
  }
  const iap = getIapIdentity(req);
  if (iap) {
    const byEmail = await services.repo.getUserByEmail(iap.email);
    const matched =
      byEmail ??
      resolveAllowlistedServiceAccountUser(services, {
        email: iap.email,
        subject: iap.subject,
        provider: 'gcp_cloud_identity',
      });
    if (!matched) {
      return {
        user: null,
        denied: {
          statusCode: 403,
          code: 'USER_NOT_ENROLLED',
          error: 'Authenticated IAP identity is not enrolled.',
        },
      };
    }
    if (matched.status !== 'active') {
      return {
        user: null,
        denied: {
          statusCode: 403,
          code: 'USER_INACTIVE',
          error: `Access denied: enterprise account is '${matched.status}'`,
        },
      };
    }
    return { user: matched };
  }
  return { user: null };
}

function checkSimulatorCallerScope(
  caller: User,
  targetUser: User,
): { allowed: true } | { allowed: false; code: string; error: string } {
  if (caller.role === 'org_admin') {
    return { allowed: true };
  }
  if (caller.role === 'security_auditor') {
    if (targetUser.userId !== caller.userId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_USER_SCOPE',
        error: 'Security auditors can only run policy simulations as their own account.',
      };
    }
    return { allowed: true };
  }
  if (caller.role === 'bu_admin') {
    if (targetUser.buId !== caller.buId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_BU_SCOPE',
        error: 'BU admins can only run gateway tests for users in their own business unit.',
      };
    }
    return { allowed: true };
  }
  if (caller.role === 'team_manager') {
    if (targetUser.teamId !== caller.teamId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_TEAM_SCOPE',
        error: 'Team managers can only run gateway tests for users in their own team.',
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    code: 'FORBIDDEN_ROLE',
    error: `Role '${caller.role}' is not permitted to run gateway policy simulations.`,
  };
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

function parseBoolHeader(raw: string | string[] | undefined): boolean {
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase() ?? '';
  return val === 'true' || val === '1';
}

function sanitizeAuditHeaderValue(raw: string | string[] | undefined, maxLen = 200): string | null {
  const val = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  const cleaned = val.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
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

async function checkGatewayModelVisibility(
  services: AppServices,
  user: User,
  requestedModel: string,
  requestedCatalog: ModelCatalogEntry | null,
): Promise<{ allowed: true } | { allowed: false; code: string; error: string }> {
  if (!requestedCatalog) {
    return { allowed: true };
  }
  if (!requestedCatalog.enabled) {
    return {
      allowed: false,
      code: 'MODEL_DISABLED',
      error: `Model '${requestedModel}' is disabled by enterprise Ops catalog policy.`,
    };
  }
  const lifecycle = requestedCatalog.lifecycleStatus ?? 'active';
  if (lifecycle === 'draft') {
    return {
      allowed: false,
      code: 'MODEL_DRAFT_NOT_AVAILABLE',
      error: `Model '${requestedModel}' is in draft status and not available for inference.`,
    };
  }

  const [orgPolicy, buPolicy, teamPolicy, userPolicy, servedSet] = await Promise.all([
    services.repo.getBudgetPolicy('org', user.orgId),
    services.repo.getBudgetPolicy('bu', user.buId),
    services.repo.getBudgetPolicy('team', user.teamId),
    services.repo.getBudgetPolicy('user', user.userId),
    services.litellmClient.isRemote
      ? services.litellmClient.listServedModels().catch(() => null)
      : Promise.resolve(null),
  ]);

  let effectiveAllowedSet: Set<string> | null = null;
  for (const rawList of [
    orgPolicy?.allowedModelIds,
    buPolicy?.allowedModelIds,
    teamPolicy?.allowedModelIds,
    userPolicy?.allowedModelIds,
  ]) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const norm = new Set(rawList.map((id) => resolveModelAlias(id.trim())).filter(Boolean));
    if (norm.size === 0) continue;
    if (effectiveAllowedSet === null) {
      effectiveAllowedSet = norm;
    } else {
      const next = new Set<string>();
      for (const id of effectiveAllowedSet) {
        if (norm.has(id)) next.add(id);
      }
      effectiveAllowedSet = next;
    }
  }

  let routeSyncStatus: ModelRouteSyncStatus;
  if (servedSet !== null) {
    const isServed =
      servedSet.has(requestedCatalog.modelId) ||
      servedSet.has(resolveModelAlias(requestedCatalog.modelId));
    routeSyncStatus = isServed
      ? requestedCatalog.litellmModelId
        ? 'synced'
        : 'config_yaml'
      : 'drift_missing_in_gateway';
  } else {
    routeSyncStatus = 'offline';
  }

  if (
    !isModelVisibleToUser(
      { ...requestedCatalog, routeSyncStatus },
      {
        teamId: user.teamId,
        allowedModelIds: effectiveAllowedSet,
      },
    )
  ) {
    return {
      allowed: false,
      code: 'MODEL_NOT_ALLOWED_FOR_SCOPE',
      error: `Model '${requestedModel}' is not available or not authorized for user '${user.email}' (lifecycle=${lifecycle}, sync=${routeSyncStatus}).`,
    };
  }

  return { allowed: true };
}

export function registerLiveGatewayRoutes(app: FastifyInstance, services: AppServices): void {
  // Per-instance secret authenticating internal local `app.inject` simulator calls even when no relay secret is configured.
  const internalInjectSecret = crypto.randomBytes(32).toString('hex');

  // Antigravity telemetry / internal control endpoints (must return 200 OK {})
  app.post('/gateway/:internalOp(^v1internal:.*)', async () => {
    return {};
  });

  // -------------------------------------------------------------------------
  // Control Plane Authenticated Live Gateway Tester (`POST /api/v1/gateway/simulate`)
  // - When `services.litellmClient.isRemote` is TRUE: ALWAYS executes a REAL call
  //   against the live LiteLLM Enterprise Gateway (zero `modelArmorSim.ts` or mock text!).
  //   Permitted for authenticated Ops Console users (`org_admin`, `bu_admin`, `team_manager`)
  //   even when `enableGatewaySimulator === false`.
  // - When `services.litellmClient.isRemote` is FALSE (local dev/tests): executes against
  //   the local atomic budget engine and marks `executionMode: 'local_dev'`.
  // -------------------------------------------------------------------------
  app.post('/api/v1/gateway/simulate', async (req, reply) => {
    const input = parseOrReply(GatewaySimulateRequestSchema, req.body, reply);
    if (!input) return;

    if (!services.litellmClient.isRemote && !services.config.enableGatewaySimulator) {
      return reply.code(403).send({
        error:
          'Local gateway simulator is disabled in production when no remote LiteLLM Gateway is connected.',
        code: 'SIMULATOR_DISABLED',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'security_auditor' && input.userId !== authUser.userId) {
      return reply.code(403).send({
        error: 'Security auditors can only run policy simulations as their own account.',
        code: 'FORBIDDEN_USER_SCOPE',
      });
    }
    const targetUserId = authUser?.role === 'security_auditor' ? authUser.userId : input.userId;

    const user = await services.repo.getUser(targetUserId);
    if (!user) {
      return reply.code(404).send({
        error: `Target user '${targetUserId}' not found.`,
        code: 'USER_NOT_FOUND',
      });
    }
    if (authUser) {
      const scopeCheck = checkSimulatorCallerScope(authUser, user);
      if (!scopeCheck.allowed) {
        return reply.code(403).send({
          error: scopeCheck.error,
          code: scopeCheck.code,
        });
      }
    }
    if (user.status !== 'active') {
      return reply.code(403).send({
        error: `Target user '${user.email}' is '${user.status}' and blocked from gateway access.`,
        code: 'USER_INACTIVE',
      });
    }

    const suppliedApiKey = input.apiKey?.trim() || '';
    if (suppliedApiKey) {
      const issuedKey = await services.repo.getIssuedKeyByHash(hashVirtualKey(suppliedApiKey));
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
          error: 'Virtual API key has expired.',
          code: 'KEY_EXPIRED',
        });
      }
      if (issuedKey.userId !== user.userId) {
        return reply.code(403).send({
          error: 'Supplied API key does not belong to the target user.',
          code: 'API_KEY_OWNER_MISMATCH',
        });
      }
      if (authUser) {
        const keyOwner = await services.repo.getUser(issuedKey.userId);
        if (!keyOwner || keyOwner.status !== 'active') {
          return reply.code(401).send({
            error: 'Supplied API key owner is inactive.',
            code: 'USER_REVOKED',
          });
        }
        const keyScopeCheck = checkSimulatorCallerScope(authUser, keyOwner);
        if (!keyScopeCheck.allowed) {
          return reply.code(403).send({
            error: keyScopeCheck.error,
            code: keyScopeCheck.code,
          });
        }
      }
    }

    const requestedModel = resolveModelAlias(input.modelId);
    const requestedCatalogForSim = await services.repo.getModel(requestedModel);
    const simVisibility = await checkGatewayModelVisibility(
      services,
      user,
      requestedModel,
      requestedCatalogForSim,
    );
    if (!simVisibility.allowed) {
      return reply.code(403).send({
        error: simVisibility.error,
        code: simVisibility.code,
      });
    }

    const testActorEmail = sanitizeAuditHeaderValue(resolveActorEmail(req, 'ops-admin@local'), 200);
    const configuredRelaySecret = resolveBrokerRelaySecret(services.config);

    // LIVE REMOTE GATEWAY PROXY PATH (ZERO MOCKS, ZERO modelArmorSim.ts!)
    if (services.litellmClient.isRemote) {
      const callStartedIso = new Date().toISOString();
      const preScopes = await services.budgetEngine.getUserScopeSnapshots(user);

      let apiKeyToUse = suppliedApiKey;
      let ephemeralKeyHash: string | null = null;
      if (!apiKeyToUse) {
        const tempKey = await services.litellmClient.generateKey({
          user,
          alias: `ops-live-test-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
          authPhase: 'phase2_broker',
          durationSeconds: 300,
        });
        apiKeyToUse = tempKey.apiKey;
        ephemeralKeyHash = tempKey.keyHash;
      }

      try {
        const requestedCatalog = await services.repo.getModel(requestedModel);
        const auditHeaders: Record<string, string> = {
          'X-AGY-Audit-Is-Test': 'true',
          ...(testActorEmail ? { 'X-AGY-Audit-Test-Actor': testActorEmail } : {}),
          ...(configuredRelaySecret ? { 'X-AGY-Relay-Secret': configuredRelaySecret } : {}),
        };
        const probeInput: InvokeModelProbeInput & { extraHeaders?: Record<string, string> } = {
          modelId: requestedModel,
          apiKey: apiKeyToUse,
          prompt: input.prompt,
          maxOutputTokens: input.maxOutputTokens,
          declaredTools: input.declaredTools,
          clientSurface: input.clientSurface || 'ops-live-tester',
          wireProtocol: requestedCatalog?.wireProtocol ?? 'genai',
          extraHeaders: auditHeaders,
        };
        const liveRes = await services.litellmClient.invokeModelProbe(probeInput);

        const [postScopes, recentRedisAlerts] = await Promise.all([
          services.budgetEngine.getUserScopeSnapshots(user, preScopes),
          services.budgetEngine.listRecentRedisAlerts(20),
        ]);

        const rawServed =
          liveRes.agyHeaders['X-AGY-Served-Model'] || liveRes.modelVersion || requestedModel;
        const servedModel = resolveModelAlias(rawServed);
        const headerAction = (liveRes.agyHeaders['X-AGY-Budget-Action'] ?? '').toLowerCase();
        const headerErrorCode = (liveRes.agyHeaders['X-AGY-Error-Code'] ?? '').toUpperCase();
        const rawTriggeredScope = (liveRes.agyHeaders['X-AGY-Triggered-Scope'] || '').trim();
        const isGovernanceBlock =
          headerErrorCode === 'MCP_SERVER_BLOCKED' ||
          headerErrorCode === 'TOOL_BLOCKED' ||
          headerErrorCode === 'TOOL_SCHEMA_LIMIT_EXCEEDED' ||
          headerErrorCode === 'REQUEST_TOKEN_LIMIT_EXCEEDED' ||
          headerErrorCode === 'REQUEST_COST_LIMIT_EXCEEDED' ||
          rawTriggeredScope === 'mcp_governance' ||
          rawTriggeredScope === 'tool_governance' ||
          rawTriggeredScope === 'request_limits';
        let budgetAction: BudgetDecision = 'ALLOW';
        if (
          liveRes.httpStatus === 429 ||
          headerAction === 'blocked' ||
          headerAction === 'block' ||
          isGovernanceBlock
        ) {
          budgetAction = 'BLOCK';
        } else if (
          headerAction === 'downgraded' ||
          headerAction === 'downgrade' ||
          (liveRes.ok && servedModel !== requestedModel)
        ) {
          budgetAction = 'DOWNGRADE';
        }

        const triggeredScope = (rawTriggeredScope as EnforcementScope) || null;

        const rawVerdict = (liveRes.agyHeaders['X-AGY-Model-Armor-Verdict'] ?? '').toUpperCase();
        const modelArmorVerdict: ModelArmorVerdict =
          rawVerdict === 'BLOCKED' ||
          (liveRes.httpStatus === 400 && /model armor/i.test(liveRes.errorMessage ?? ''))
            ? 'BLOCKED'
            : rawVerdict === 'MASKED'
              ? 'MASKED'
              : 'PASS';

        const detectedFindings = liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
          ? liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];

        const servedCatalog =
          (await services.repo.getModel(servedModel)) ??
          (await services.repo.getModel(requestedModel));
        const cost = computeCostBreakdown({
          modelId: servedModel,
          inputTokens: liveRes.usageMetadata.inputTokens,
          cachedTokens: liveRes.usageMetadata.cachedInputTokens,
          outputTokens: liveRes.usageMetadata.outputTokens,
          thinkingTokens: liveRes.usageMetadata.thinkingTokens,
          pricingEntry: servedCatalog ?? undefined,
        });

        const requestId =
          liveRes.agyHeaders['X-AGY-Request-Id'] || `req-${crypto.randomUUID().slice(0, 12)}`;
        const traceId =
          liveRes.agyHeaders['X-AGY-Trace-Id'] || `tr-${crypto.randomBytes(8).toString('hex')}`;

        const callStartMs = Date.parse(callStartedIso) - 2_000;
        const alertsEmitted = recentRedisAlerts.filter(
          (a) =>
            (!a.userEmail || a.userEmail.toLowerCase() === user.email.toLowerCase()) &&
            Date.parse(a.eventTs) >= callStartMs,
        );

        const spans: TraceSpan[] = [
          {
            spanId: `sp-${traceId.replace(/^tr-/, '').slice(0, 8)}-gw`,
            traceId,
            parentSpanId: null,
            name: 'live_litellm_gateway_proxy',
            service: 'agy-litellm-gateway',
            startOffsetMs: 0,
            durationMs: liveRes.latencyMs,
            status: !liveRes.ok
              ? 'error'
              : budgetAction === 'DOWNGRADE' || modelArmorVerdict === 'MASKED'
                ? 'warning'
                : 'ok',
            attributes: {
              'execution.mode': 'live_gateway',
              'http.status_code': liveRes.httpStatus,
              'llm.requested_model': requestedModel,
              'llm.served_model': servedModel,
              'budget.action': budgetAction,
              'model_armor.verdict': modelArmorVerdict,
            },
          },
        ];

        const result: GatewaySimulateResult = {
          executionMode: 'live_gateway',
          requestId,
          traceId,
          httpStatus: liveRes.httpStatus,
          budgetAction,
          triggeredScope,
          requestedModel,
          servedModel,
          wasDowngraded: budgetAction === 'DOWNGRADE' || (liveRes.ok && servedModel !== requestedModel),
          responseHeaders: liveRes.agyHeaders,
          modelArmorVerdict,
          detectedFindings,
          redactedPrompt: '',
          responseText: liveRes.responseText,
          errorMessage: liveRes.errorMessage,
          usage: {
            inputTokens: liveRes.usageMetadata.inputTokens,
            cachedInputTokens: liveRes.usageMetadata.cachedInputTokens,
            outputTokens: liveRes.usageMetadata.outputTokens,
            thinkingTokens: liveRes.usageMetadata.thinkingTokens,
            costMicroUsd: cost.costMicroUsd,
            estimatedUsd: cost.costUsd,
            cacheSavingsUsd: cost.cacheSavingsUsd,
          },
          latencyMs: liveRes.latencyMs,
          scopes: postScopes,
          alertsEmitted,
          spans,
        };
        if (!authUser || authUser.userId !== user.userId) {
          await recordAdminAudit(services, req, {
            action: 'gateway.simulate_as_user',
            targetType: 'user',
            targetId: user.userId,
            summary: `Executed live gateway test billed to '${user.email}' (model=${servedModel}, status=${liveRes.httpStatus}, cost=$${cost.costUsd.toFixed(4)})`,
            after: {
              executionMode: 'live_gateway',
              targetUserId: user.userId,
              targetUserEmail: user.email,
              buId: user.buId,
              teamId: user.teamId,
              requestedModel,
              servedModel,
              httpStatus: liveRes.httpStatus,
              budgetAction,
              estimatedUsd: cost.costUsd,
              requestId,
              traceId,
            },
          });
        }
        return result;
      } finally {
        if (ephemeralKeyHash) {
          await services.litellmClient.deleteKey(ephemeralKeyHash).catch((err) => {
            console.error(
              '[gateway/simulate] Failed to revoke temporary 5m virtual key:',
              err instanceof Error ? err.message : String(err),
            );
          });
        }
      }
    }

    // LOCAL DEV / UNIT TEST PATH (`executionMode: 'local_dev'`)
    const localInject = await app.inject({
      method: 'POST',
      url: `/gateway/v1beta/models/${encodeURIComponent(input.modelId)}:generateContent`,
      headers: {
        ...(suppliedApiKey
          ? { authorization: `Bearer ${suppliedApiKey}` }
          : { 'x-agy-simulate-user-id': targetUserId }),
        'x-agy-client-surface': input.clientSurface || 'simulator',
        'x-agy-audit-is-test': 'true',
        ...(testActorEmail ? { 'x-agy-audit-test-actor': testActorEmail } : {}),
        'x-agy-relay-secret': configuredRelaySecret || internalInjectSecret,
        'x-agy-internal-inject-secret': internalInjectSecret,
      },
      payload: {
        prompt: input.prompt,
        userId: targetUserId,
        clientSurface: input.clientSurface || 'simulator',
        stream: false,
        simulatedInputTokens: input.simulatedInputTokens,
        simulatedCachedTokens: input.simulatedCachedTokens,
        simulatedOutputTokens: input.simulatedOutputTokens,
        simulatedThinkingTokens: input.simulatedThinkingTokens,
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
        ...(input.declaredTools && input.declaredTools.length > 0
          ? { declaredTools: input.declaredTools }
          : {}),
      },
    });

    const parsed = localInject.json() as Record<string, unknown>;
    const auditLocalSimulate = async (resObj: GatewaySimulateResult) => {
      if (!authUser || authUser.userId !== user.userId) {
        await recordAdminAudit(services, req, {
          action: 'gateway.simulate_as_user',
          targetType: 'user',
          targetId: user.userId,
          summary: `Executed local gateway test billed to '${user.email}' (model=${resObj.servedModel}, status=${resObj.httpStatus}, cost=$${resObj.usage.estimatedUsd.toFixed(4)})`,
          after: {
            executionMode: 'local_dev',
            targetUserId: user.userId,
            targetUserEmail: user.email,
            buId: user.buId,
            teamId: user.teamId,
            requestedModel: resObj.requestedModel,
            servedModel: resObj.servedModel,
            httpStatus: resObj.httpStatus,
            budgetAction: resObj.budgetAction,
            estimatedUsd: resObj.usage.estimatedUsd,
            requestId: resObj.requestId,
            traceId: resObj.traceId,
          },
        });
      }
    };
    if (parsed && typeof parsed === 'object' && parsed._agyMetadata) {
      const localResult: GatewaySimulateResult = {
        ...(parsed._agyMetadata as GatewaySimulateResult),
        executionMode: 'local_dev' as const,
      };
      await auditLocalSimulate(localResult);
      return localResult;
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.requestId === 'string') {
      const responseHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(localInject.headers)) {
        if (k.toLowerCase().startsWith('x-agy-') && typeof v === 'string') {
          responseHeaders[k] = v;
        }
      }
      const normalized: GatewaySimulateResult = {
        executionMode: 'local_dev',
        requestId: String(parsed.requestId),
        traceId: typeof parsed.traceId === 'string' ? parsed.traceId : '',
        httpStatus:
          typeof parsed.httpStatus === 'number' ? parsed.httpStatus : localInject.statusCode,
        budgetAction:
          typeof parsed.budgetAction === 'string'
            ? (parsed.budgetAction as BudgetDecision)
            : localInject.statusCode === 429
              ? 'BLOCK'
              : 'ALLOW',
        triggeredScope:
          typeof parsed.triggeredScope === 'string'
            ? (parsed.triggeredScope as EnforcementScope)
            : null,
        requestedModel:
          typeof parsed.requestedModel === 'string' ? parsed.requestedModel : requestedModel,
        servedModel: typeof parsed.servedModel === 'string' ? parsed.servedModel : requestedModel,
        wasDowngraded: Boolean(parsed.wasDowngraded),
        responseHeaders:
          parsed.responseHeaders && typeof parsed.responseHeaders === 'object'
            ? (parsed.responseHeaders as Record<string, string>)
            : responseHeaders,
        modelArmorVerdict:
          typeof parsed.modelArmorVerdict === 'string'
            ? (parsed.modelArmorVerdict as ModelArmorVerdict)
            : localInject.statusCode === 400
              ? 'BLOCKED'
              : 'PASS',
        detectedFindings: Array.isArray(parsed.detectedFindings)
          ? (parsed.detectedFindings as string[])
          : [],
        redactedPrompt: typeof parsed.redactedPrompt === 'string' ? parsed.redactedPrompt : '',
        responseText: typeof parsed.responseText === 'string' ? parsed.responseText : '',
        errorMessage:
          typeof parsed.errorMessage === 'string'
            ? parsed.errorMessage
            : typeof parsed.error === 'string'
              ? parsed.error
              : null,
        usage:
          parsed.usage && typeof parsed.usage === 'object'
            ? (parsed.usage as GatewaySimulateResult['usage'])
            : {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                thinkingTokens: 0,
                costMicroUsd: 0,
                estimatedUsd: 0,
                cacheSavingsUsd: 0,
              },
        latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : 0,
        scopes: Array.isArray(parsed.scopes) ? (parsed.scopes as GatewaySimulateResult['scopes']) : [],
        alertsEmitted: Array.isArray(parsed.alertsEmitted)
          ? (parsed.alertsEmitted as GatewaySimulateResult['alertsEmitted'])
          : [],
        spans: Array.isArray(parsed.spans) ? (parsed.spans as TraceSpan[]) : [],
      };
      await auditLocalSimulate(normalized);
      return normalized;
    }
    return reply.code(localInject.statusCode).send(parsed);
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
    if (services.litellmClient.isRemote || services.config.nodeEnv === 'production') {
      return reply.code(404).send({
        error: 'Route not found',
        code: 'NOT_FOUND',
      });
    }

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
    let isEvalKey = false;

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
      isEvalKey = issuedKey.authPhase === 'eval_runner';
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
      const callerRes = await resolveOptionalAuthenticatedCaller(req, services);
      if (callerRes.denied) {
        return reply.code(callerRes.denied.statusCode).send({
          error: callerRes.denied.error,
          code: callerRes.denied.code,
        });
      }
      const rawInternalInjectHeader = req.headers['x-agy-internal-inject-secret'];
      const presentedInternalInject = Array.isArray(rawInternalInjectHeader)
        ? (rawInternalInjectHeader[0] ?? '').trim()
        : typeof rawInternalInjectHeader === 'string'
          ? rawInternalInjectHeader.trim()
          : '';
      const isInternalSimulateInject = timingSafeRelaySecretMatch(
        presentedInternalInject,
        internalInjectSecret,
      );
      if (
        (services.config.authMode !== 'dev_open' || services.config.oidcEnforce) &&
        !callerRes.user &&
        !isInternalSimulateInject
      ) {
        return reply.code(401).send({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
        });
      }
      if (callerRes.user?.role === 'security_auditor' && targetUserId !== callerRes.user.userId) {
        return reply.code(403).send({
          error: 'Security auditors can only run policy simulations as their own account.',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      const simUser = await services.repo.getUser(targetUserId);
      if (!simUser) {
        return reply.code(401).send({
          error: `Simulated user '${targetUserId}' not found.`,
          code: 'USER_NOT_FOUND',
        });
      }
      if (callerRes.user) {
        const scopeCheck = checkSimulatorCallerScope(callerRes.user, simUser);
        if (!scopeCheck.allowed) {
          return reply.code(403).send({
            error: scopeCheck.error,
            code: scopeCheck.code,
          });
        }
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

    const presentedRelaySecret = readRelaySecretHeader(req);
    const trustedAuditHeaders =
      timingSafeRelaySecretMatch(presentedRelaySecret, resolveBrokerRelaySecret(services.config)) ||
      timingSafeRelaySecretMatch(presentedRelaySecret, internalInjectSecret);
    const isTestAudit = trustedAuditHeaders && parseBoolHeader(req.headers['x-agy-audit-is-test']);
    const isEvalAudit =
      isEvalKey || (trustedAuditHeaders && parseBoolHeader(req.headers['x-agy-audit-is-eval']));
    const auditTestActorEmail = isTestAudit
      ? sanitizeAuditHeaderValue(req.headers['x-agy-audit-test-actor'], 200)
      : null;

    // -----------------------------------------------------------------------
    // Step 2: Model Catalog Check & Token Estimation
    // -----------------------------------------------------------------------
    const requestedModel = resolveModelAlias(rawModelId);
    const [requestedCatalog, opsSettings] = await Promise.all([
      services.repo.getModel(requestedModel),
      services.repo.getOpsSettings(),
    ]);

    const visibility = await checkGatewayModelVisibility(
      services,
      user,
      requestedModel,
      requestedCatalog,
    );
    if (!visibility.allowed) {
      return reply.code(403).send({
        error: visibility.error,
        code: visibility.code,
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
        body.maxOutputTokens ??
        body.generationConfig?.maxOutputTokens ??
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

    // -----------------------------------------------------------------------
    // Step 2b: Local Parity Tool/MCP Governance & Per-Request Caps
    //          (mirrors gateway/callbacks.py 100%)
    // -----------------------------------------------------------------------
    const govStart = Date.now();
    const governance = await resolveEffectiveLocalGovernancePolicy(services, user);
    const { declaredTools, toolSchemaEstTokens } = extractLocalDeclaredToolsAndSchemaTokens(body);

    let governanceRejection: {
      httpStatus: 400 | 403;
      code:
        | 'MCP_SERVER_BLOCKED'
        | 'TOOL_BLOCKED'
        | 'TOOL_SCHEMA_LIMIT_EXCEEDED'
        | 'REQUEST_TOKEN_LIMIT_EXCEEDED'
        | 'REQUEST_COST_LIMIT_EXCEEDED';
      triggeredScope: string;
      message: string;
    } | null = null;

    for (const decl of declaredTools) {
      if (decl.mcpServer) {
        const mcpNorm = decl.mcpServer.toLowerCase();
        const isBlockedMcp = governance.blockedMcpServers.has(mcpNorm);
        const notAllowedMcp =
          governance.allowedMcpServers !== null && !governance.allowedMcpServers.has(mcpNorm);
        if (isBlockedMcp || notAllowedMcp) {
          const reasonDetail = isBlockedMcp
            ? 'blocked by enterprise MCP blocklist'
            : 'not permitted by effective MCP server allowlist';
          governanceRejection = {
            httpStatus: 403,
            code: 'MCP_SERVER_BLOCKED',
            triggeredScope: 'mcp_governance',
            message: `MCP_SERVER_BLOCKED: MCP server '${mcpNorm}' (declared tool '${decl.toolName}') is ${reasonDetail}.`,
          };
          break;
        }
      }
      const matchedRule = matchesBlockedToolPattern(decl, governance.blockedTools);
      if (matchedRule !== null) {
        governanceRejection = {
          httpStatus: 403,
          code: 'TOOL_BLOCKED',
          triggeredScope: 'tool_governance',
          message: `TOOL_BLOCKED: Declared tool '${decl.toolName}' is blocked by enterprise governance policy (matched '${matchedRule}').`,
        };
        break;
      }
    }

    if (
      !governanceRejection &&
      governance.maxToolSchemaEstTokens !== null &&
      toolSchemaEstTokens > governance.maxToolSchemaEstTokens
    ) {
      governanceRejection = {
        httpStatus: 400,
        code: 'TOOL_SCHEMA_LIMIT_EXCEEDED',
        triggeredScope: 'tool_governance',
        message: `TOOL_SCHEMA_LIMIT_EXCEEDED: Declared tool schema overhead (~${toolSchemaEstTokens} est. tokens) exceeds policy ceiling of ${governance.maxToolSchemaEstTokens} tokens.`,
      };
    }

    if (
      !governanceRejection &&
      governance.maxInputTokensPerRequest !== null &&
      tokens.inputTokens > governance.maxInputTokensPerRequest
    ) {
      governanceRejection = {
        httpStatus: 400,
        code: 'REQUEST_TOKEN_LIMIT_EXCEEDED',
        triggeredScope: 'request_limits',
        message: `REQUEST_TOKEN_LIMIT_EXCEEDED: Estimated prompt input (~${tokens.inputTokens} tokens) exceeds per-request cap of ${governance.maxInputTokensPerRequest} tokens.`,
      };
    }

    if (
      !governanceRejection &&
      governance.maxCostUsdPerRequest !== null &&
      estRequestedCost.costUsd > governance.maxCostUsdPerRequest
    ) {
      governanceRejection = {
        httpStatus: 400,
        code: 'REQUEST_COST_LIMIT_EXCEEDED',
        triggeredScope: 'request_limits',
        message: `REQUEST_COST_LIMIT_EXCEEDED: Estimated request cost ($${estRequestedCost.costUsd.toFixed(4)}) exceeds per-request cap of $${governance.maxCostUsdPerRequest.toFixed(4)}.`,
      };
    }

    if (governanceRejection) {
      const govDurationMs = Math.max(1, Date.now() - govStart);
      const totalLatencyMs = Math.max(5, Date.now() - startedMs);
      const eventTs = new Date().toISOString();
      const govSpan: TraceSpan = {
        spanId: `sp-${traceId.slice(3, 11)}-gov`,
        traceId,
        parentSpanId: rootSpanId,
        name: 'tool_and_request_governance',
        service: 'agy-gateway',
        startOffsetMs: authDurationMs,
        durationMs: govDurationMs,
        status: 'error',
        attributes: {
          'agy.error_code': governanceRejection.code,
          'agy.triggered_scope': governanceRejection.triggeredScope,
          'agy.declared_tool_count': declaredTools.length,
          'agy.tool_schema_est_tokens': toolSchemaEstTokens,
        },
      };
      const scopesSnap = await services.budgetEngine.getUserScopeSnapshots(user);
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
        servedModel: requestedModel,
        provider: requestedCatalog?.provider ?? 'google',
        budgetAction: 'BLOCK',
        triggeredScope: governanceRejection.triggeredScope as EnforcementScope,
        wasDowngraded: false,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costMicroUsd: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
        latencyMs: totalLatencyMs,
        httpStatus: governanceRejection.httpStatus,
        errorCode: governanceRejection.code,
        declaredToolCount: declaredTools.length,
        toolSchemaEstTokens,
      });
      await services.repo.insertTraceSpans(requestId, [authSpan, govSpan]);

      const responseHeaders: Record<string, string> = {
        'X-AGY-Budget-Action': 'blocked',
        'X-AGY-Error-Code': governanceRejection.code,
        'X-AGY-Triggered-Scope': governanceRejection.triggeredScope,
        'X-AGY-Requested-Model': requestedModel,
        'X-AGY-Served-Model': requestedModel,
        'X-AGY-Trace-Id': traceId,
        'X-AGY-Request-Id': requestId,
        'X-AGY-Cost-Usd': '0.000000',
      };
      for (const [k, v] of Object.entries(responseHeaders)) {
        reply.header(k, v);
      }

      const resultPayload: GatewaySimulateResult = {
        executionMode: 'local_dev',
        requestId,
        traceId,
        httpStatus: governanceRejection.httpStatus,
        budgetAction: 'BLOCK',
        triggeredScope: governanceRejection.triggeredScope as EnforcementScope,
        requestedModel,
        servedModel: requestedModel,
        wasDowngraded: false,
        responseHeaders,
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        redactedPrompt: '',
        responseText: '',
        errorMessage: governanceRejection.message,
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
        scopes: scopesSnap,
        alertsEmitted: [],
        spans: [authSpan, govSpan],
      };

      return reply.code(governanceRejection.httpStatus).send({
        error: governanceRejection.message,
        code: governanceRejection.code,
        ...resultPayload,
      });
    }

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
        ...(reservation.rateLimitReason ? { errorCode: reservation.rateLimitReason } : {}),
      };
      await services.repo.insertFinOpsEvent(blockedFinOps);
      await services.repo.insertTraceSpans(requestId, [authSpan, budgetSpan]);

      const isInflightHold = reservation.rateLimitReason === 'BUDGET_RESERVED_IN_FLIGHT';
      const retryAfterSec = reservation.retryAfterSec ?? 5;
      const responseHeaders: Record<string, string> = {
        'X-AGY-Budget-Action': 'blocked',
        'X-AGY-Requested-Model': requestedModel,
        'X-AGY-Served-Model': requestedModel,
        'X-AGY-Triggered-Scope': reservation.triggeredScope ?? 'user_monthly',
        'X-AGY-Trace-Id': traceId,
        'X-AGY-Request-Id': requestId,
        'X-AGY-Cost-Usd': '0.000000',
        ...(isInflightHold
          ? {
              'Retry-After': String(retryAfterSec),
              'X-AGY-Rate-Limit-Reason': 'BUDGET_RESERVED_IN_FLIGHT',
            }
          : {}),
      };
      for (const [k, v] of Object.entries(responseHeaders)) {
        reply.header(k, v);
      }

      const errorMessage = isInflightHold
        ? 'Too many calls are running at once. Try again in a few seconds.'
        : `Enterprise AI budget exhausted at scope '${reservation.triggeredScope}' (${reservation.highestPct}% used). Request a temporary top-up at ${opsSettings.controlPlaneHost}/?mode=portal&action=topup`;
      const resultPayload: GatewaySimulateResult = {
        executionMode: 'local_dev',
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
        code: isInflightHold ? 'BUDGET_RESERVED_IN_FLIGHT' : 'BUDGET_EXHAUSTED',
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
        isTest: isTestAudit,
        isEval: isEvalAudit,
        testActorEmail: auditTestActorEmail,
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
      ...(declaredTools.length > 0 ? { declaredToolCount: declaredTools.length } : {}),
      ...(toolSchemaEstTokens > 0 ? { toolSchemaEstTokens } : {}),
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
      isTest: isTestAudit,
      isEval: isEvalAudit,
      testActorEmail: auditTestActorEmail,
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
      executionMode: 'local_dev',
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

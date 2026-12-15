import { describe, expect, it } from 'vitest';
import {
  buildToolsExportCsv,
  classifyToolName,
  coalesceToolUsageEvents,
  computeToolAnalytics,
  type ToolUsageEvent,
} from '@agy/shared';

function makeEvent(overrides: Partial<ToolUsageEvent>): ToolUsageEvent {
  return {
    eventId: 'ev-1',
    eventTs: '2026-12-15T09:00:00.000Z',
    telemetrySource: 'gateway_wire',
    eventKind: 'tool_execution',
    requestId: 'req-1',
    traceId: 'a'.repeat(32),
    conversationId: null,
    trajectoryId: null,
    executionId: null,
    toolCallId: 'call-1',
    orgId: 'org-1',
    buId: 'bu-eng',
    teamId: 'team-core',
    userId: 'u-1',
    userEmail: 'alice@corp.internal',
    clientSurface: 'agy-cli',
    clientVersion: null,
    authMethod: 'virtual_key',
    servedModel: 'gemini-4-neon',
    toolName: 'run_command',
    toolCategory: 'terminal',
    mcpServer: null,
    stepType: null,
    status: 'PROPOSED',
    errorCode: null,
    durationMs: null,
    argBytes: 120,
    resultBytes: null,
    resultEstTokens: null,
    declaredToolCount: 8,
    toolSchemaEstTokens: 1600,
    attributedUsd: 0.015,
    generatorInvocations: null,
    programmingLanguage: null,
    terminationReason: null,
    ...overrides,
  };
}

describe('Tool Analytics Engine (Dual-Layer Classification, Coalescing & CSV)', () => {
  it('classifies built-in and MCP tool naming conventions consistently with gateway/otel_ingest.py', () => {
    expect(classifyToolName('read_file')).toEqual({ category: 'filesystem', mcpServer: null });
    expect(classifyToolName('run_command')).toEqual({ category: 'terminal', mcpServer: null });
    expect(classifyToolName('grep_search')).toEqual({ category: 'code_search', mcpServer: null });
    expect(classifyToolName('search_web')).toEqual({ category: 'web_browser', mcpServer: null });
    expect(classifyToolName('invoke_subagent')).toEqual({ category: 'subagent', mcpServer: null });
    expect(classifyToolName('update_steps')).toEqual({ category: 'planning', mcpServer: null });
    expect(classifyToolName('mcp__github__list_pull_requests')).toEqual({
      category: 'mcp',
      mcpServer: 'github',
    });
    expect(classifyToolName('mcp_jira_create_issue')).toEqual({
      category: 'mcp',
      mcpServer: 'jira',
    });
    expect(classifyToolName('mcp:slack:post_message')).toEqual({
      category: 'mcp',
      mcpServer: 'slack',
    });
    expect(classifyToolName('custom_op', 'CORTEX_STEP_TYPE_MCP_TOOL')).toEqual({
      category: 'mcp',
      mcpServer: 'mcp-server',
    });
  });

  it('coalesces Layer 1 gateway_wire + Layer 2 client_otlp by toolCallId without double-counting', () => {
    const wireProp = makeEvent({
      eventId: 'req-1-prop-0',
      telemetrySource: 'gateway_wire',
      toolCallId: 'call-shared-99',
      toolName: 'mcp__github__list_prs',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'PROPOSED',
      attributedUsd: 0.024,
      toolSchemaEstTokens: 2000,
      argBytes: 180,
    });
    const wireRes = makeEvent({
      eventId: 'req-2-res-0',
      telemetrySource: 'gateway_wire',
      toolCallId: 'call-shared-99',
      toolName: 'mcp__github__list_prs',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'DONE',
      resultBytes: 3200,
      resultEstTokens: 800,
      attributedUsd: null,
    });
    const clientOtlp = makeEvent({
      eventId: 'otlp-1',
      telemetrySource: 'client_otlp',
      toolCallId: 'call-shared-99',
      toolName: 'mcp__github__list_prs',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'ERROR',
      errorCode: 'RATE_LIMITED',
      durationMs: 640,
      clientVersion: '1.5.31',
      conversationId: 'conv-1',
      attributedUsd: null,
      servedModel: null,
    });

    const { events, deduplicatedCount } = coalesceToolUsageEvents([wireProp, wireRes, clientOtlp]);
    expect(events).toHaveLength(1);
    expect(deduplicatedCount).toBe(2);
    const merged = events[0];
    expect(merged.telemetrySource).toBe('client_otlp');
    expect(merged.status).toBe('ERROR');
    expect(merged.errorCode).toBe('RATE_LIMITED');
    expect(merged.durationMs).toBe(640);
    expect(merged.clientVersion).toBe('1.5.31');
    expect(merged.servedModel).toBe('gemini-4-neon');
    expect(merged.attributedUsd).toBe(0.024);
    expect(merged.resultEstTokens).toBe(800);
    expect(merged.toolSchemaEstTokens).toBe(2000);
  });

  it('strips Gemini __thought__ suffixes and folds id-less functionResponse wire rows onto preceding calls', () => {
    const wireProp = makeEvent({
      eventId: 'gw-thought-1',
      eventTs: '2026-12-15T10:15:00.000Z',
      telemetrySource: 'gateway_wire',
      toolCallId: 'call_13987396192698439059__thought__AY89a19VsDUL4ire',
      toolName: 'run_command',
      toolCategory: 'terminal',
      status: 'PROPOSED',
      attributedUsd: 0.0193,
      toolSchemaEstTokens: 6083,
      servedModel: 'gemini-4-hydrogen',
    });
    const clientOtlp = makeEvent({
      eventId: 'otlp-thought-1',
      eventTs: '2026-12-15T10:15:00.200Z',
      telemetrySource: 'client_otlp',
      toolCallId: 'call_13987396192698439059',
      toolName: 'run_command',
      toolCategory: 'terminal',
      status: 'DONE',
      durationMs: 101,
      clientVersion: '1.5.31',
      attributedUsd: null,
      servedModel: null,
    });
    const idlessWireResult = makeEvent({
      eventId: 'gw-res-idless',
      eventTs: '2026-12-15T10:15:01.000Z',
      telemetrySource: 'gateway_wire',
      toolCallId: null,
      toolName: 'run_command',
      toolCategory: 'terminal',
      status: 'DONE',
      resultBytes: 348,
      resultEstTokens: 87,
      attributedUsd: null,
    });

    const { events, deduplicatedCount } = coalesceToolUsageEvents([
      wireProp,
      clientOtlp,
      idlessWireResult,
    ]);
    expect(events).toHaveLength(1);
    expect(deduplicatedCount).toBe(2);
    expect(events[0].toolCallId).toBe('call_13987396192698439059');
    expect(events[0].durationMs).toBe(101);
    expect(events[0].attributedUsd).toBe(0.0193);
    expect(events[0].resultEstTokens).toBe(87);
    expect(events[0].clientVersion).toBe('1.5.31');
  });

  it('computes KPIs, MCP server rollups, hook outcomes, and formula-safe CSV export', () => {
    const raw: ToolUsageEvent[] = [
      makeEvent({
        eventId: 'e1',
        toolCallId: 'c1',
        toolName: 'run_command',
        toolCategory: 'terminal',
        status: 'DONE',
        telemetrySource: 'client_otlp',
        durationMs: 320,
        clientVersion: '1.5.31',
        attributedUsd: 0.02,
        resultEstTokens: 400,
      }),
      makeEvent({
        eventId: 'e2',
        toolCallId: 'c2',
        toolName: 'mcp__github__list_prs',
        toolCategory: 'mcp',
        mcpServer: 'github',
        status: 'ERROR',
        telemetrySource: 'client_otlp',
        durationMs: 910,
        clientVersion: '1.5.31',
        attributedUsd: 0.03,
        resultEstTokens: 600,
      }),
      makeEvent({
        eventId: 'e3',
        eventKind: 'agent_turn',
        toolCallId: null,
        toolName: 'agent_turn',
        toolCategory: 'planning',
        telemetrySource: 'client_otlp',
        generatorInvocations: 4,
        durationMs: 4200,
      }),
      makeEvent({
        eventId: 'e4',
        eventKind: 'hook_execution',
        toolCallId: null,
        toolName: 'PreToolUse:safety',
        toolCategory: 'hook',
        telemetrySource: 'client_otlp',
        status: 'DENIED',
        durationMs: 12,
      }),
    ];

    const res = computeToolAnalytics({
      rawEvents: raw,
      previousPeriodToolCount: 1,
      dayKeys: ['2026-12-15'],
      timeZone: 'UTC',
      childScopeType: 'bu',
      scopeLabels: new Map([['bu-eng', { name: 'Engineering', subtitle: 'CC-ENG' }]]),
      inferenceTotals: {
        totalRequests: 4,
        totalInputTokens: 20_000,
        totalSchemaEstTokens: 3_000,
        blendedInputUsdPer1m: 2.0,
      },
      otlpEndpointUrl: 'https://gw.example.com/agy-otel',
    });

    expect(res.summary.totalInvocations).toBe(2);
    expect(res.summary.invocationsDeltaPct).toBe(100);
    expect(res.summary.mcpInvocations).toBe(1);
    expect(res.summary.activeMcpServers).toBe(1);
    expect(res.summary.successRatePct).toBe(50);
    expect(res.summary.toolSchemaEstTokens).toBe(3000);
    expect(res.summary.toolResultEstTokens).toBe(1000);
    expect(res.summary.toolTokenTaxSharePct).toBe(20);
    expect(res.summary.avgLlmCallsPerAgentTurn).toBe(4);
    expect(res.summary.hookDeniedCount).toBe(1);
    expect(res.mcpServers[0].mcpServer).toBe('github');
    expect(res.hookOutcomes[0].deniedCount).toBe(1);

    const csv = buildToolsExportCsv([
      { ...res.topTools[0], toolName: '=cmd|calc' },
    ]);
    expect(csv).toContain("'=cmd|calc");
  });
});

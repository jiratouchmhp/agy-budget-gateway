import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bot,
  FileText,
  Globe,
  ListTodo,
  Plug,
  SearchCode,
  SquareTerminal,
  Webhook,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type {
  ToolCategory,
  ToolDeepDiveDiagnosticsResponse,
  ToolRetryLoopRow,
  ToolUsageEvent,
} from '@agy/shared';
import {
  getToolLogsPage,
  getToolUsageAnalytics,
  type ExtendedToolUsageAnalyticsResponse,
} from '../../api/client';
import { getDeepDiveSessions, getToolDeepDiveDiagnostics } from '../../api/deepDive';
import { useSession } from '../../session';
import { TelemetryCoverageCard } from '../adoption/TelemetryCoverageCard';
import {
  McpReliabilityQuadrantCard,
  ModelToolMatrixCard,
  SchemaBloatCard,
  ToolErrorParetoCard,
  ToolRetryLoopsCard,
  TurnTerminationCard,
} from '../adoption/ToolDiagnosticsCards';
import { Card } from '../ui/Card';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { periodQueryParams } from './costsUtils';

const ICONS: Partial<Record<ToolCategory, LucideIcon>> = {
  filesystem: FileText,
  terminal: SquareTerminal,
  code_search: SearchCode,
  mcp: Plug,
  web_browser: Globe,
  subagent: Bot,
  planning: ListTodo,
  hook: Webhook,
};
export const toolIcon = (category: ToolCategory): LucideIcon => ICONS[category] ?? Wrench;

const shortConversation = (id: string) => (id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`);

/**
 * Canonical engineering & tool diagnostics suite for Costs -> Tool & MCP logs:
 * telemetry coverage, MCP reliability vs latency, tool error Pareto, schema bloat,
 * consecutive retry loops, agent turn completions, and model-by-tool matrix.
 */
export function ToolCharts({
  scope,
  period,
  wait,
  clientSurface,
  recentEvents,
  onSearchServer,
  onOpenTrace,
}: {
  scope: SelectedScope;
  period: SelectedPeriod;
  wait: boolean;
  clientSurface?: string;
  recentEvents?: readonly ToolUsageEvent[];
  onSearchServer?: (server: string) => void;
  onOpenTrace?: (traceId: string) => void;
}) {
  const { can, role } = useSession();
  const canDeepDive = can.canViewOrgAndFinops && role !== 'developer';

  const [toolUsage, setToolUsage] = useState<ExtendedToolUsageAnalyticsResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<ToolDeepDiveDiagnosticsResponse | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const [inspectingKey, setInspectingKey] = useState<string | null>(null);
  const [inspectNotice, setInspectNotice] = useState<string | null>(null);

  const { scopeType, scopeId } = scope;
  const { range, month, from, to, isCustomRange } = period;
  const periodParams = useMemo(
    () => periodQueryParams({ range, month, from, to, isCustomRange, label: period.label }),
    [range, month, from, to, isCustomRange, period.label],
  );

  useEffect(() => {
    if (wait || !canDeepDive) {
      setToolUsage(null);
      return;
    }
    const controller = new AbortController();
    getToolUsageAnalytics(
      { scopeType, scopeId, ...periodParams, sortBy: 'invocations_desc', pageSize: 12 },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setToolUsage(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setToolUsage(null);
      });
    return () => controller.abort();
  }, [wait, canDeepDive, scopeType, scopeId, periodParams, attempt]);

  useEffect(() => {
    if (wait || !canDeepDive) {
      setDiagnostics(null);
      setDiagError(null);
      return;
    }
    const controller = new AbortController();
    setDiagLoading(true);
    setDiagError(null);
    getToolDeepDiveDiagnostics(
      { scopeType, scopeId, ...periodParams, clientSurface: clientSurface || undefined },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setDiagnostics(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setDiagnostics(null);
          setDiagError(err instanceof Error ? err.message : 'Unable to load tool diagnostics.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiagLoading(false);
      });
    return () => controller.abort();
  }, [wait, canDeepDive, scopeType, scopeId, periodParams, clientSurface, attempt]);

  const handleInspectLoop = useCallback(
    async (row: ToolRetryLoopRow) => {
      const key = `${row.conversationId}:${row.toolName}`;
      setInspectingKey(key);
      setInspectNotice(null);
      try {
        if (can.canViewFinopsAndToolAudit) {
          const logs = await getToolLogsPage({
            userId: row.userId,
            search: row.toolName,
            from: row.firstTs,
            to: row.lastTs,
            page: 1,
            pageSize: 10,
          });
          const withTrace = logs.items.find((ev) => Boolean(ev.traceId));
          if (withTrace?.traceId) {
            onOpenTrace?.(withTrace.traceId);
            return;
          }
        }
        if (can.canViewOrgAndFinops && row.userId) {
          const sessions = await getDeepDiveSessions({
            scopeType: 'user',
            scopeId: row.userId,
            search: row.conversationId,
            page: 1,
            pageSize: 5,
          });
          const matched =
            sessions.items.find((s) => s.conversationId === row.conversationId && s.sampleTraceId) ??
            sessions.items.find((s) => Boolean(s.sampleTraceId));
          if (matched?.sampleTraceId) {
            onOpenTrace?.(matched.sampleTraceId);
            return;
          }
        }
        setInspectNotice(
          `No recorded request trace was found for ${row.toolName} in conversation ${shortConversation(row.conversationId)}.`,
        );
      } catch {
        setInspectNotice(
          `Unable to load request trace for ${row.toolName} right now. Try again in a moment.`,
        );
      } finally {
        setInspectingKey(null);
      }
    },
    [can.canViewFinopsAndToolAudit, can.canViewOrgAndFinops, onOpenTrace],
  );

  if (!canDeepDive) return null;

  if (diagError && !diagnostics) {
    return (
      <Card span={12} title="Tool and MCP diagnostics">
        <LoadError
          what="Tool diagnostics"
          detail={diagError}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      </Card>
    );
  }

  if (!diagnostics) {
    if (!diagLoading && wait) return null;
    return (
      <>
        <Card span={12} label="Loading editor telemetry coverage">
          <Skeleton className="h-[118px] w-full" />
        </Card>
        <Card span={7} label="Loading MCP server quadrant">
          <Skeleton className="h-[300px] w-full" />
        </Card>
        <Card span={5} label="Loading tool failure causes">
          <Skeleton className="h-[300px] w-full" />
        </Card>
      </>
    );
  }

  return (
    <>
      <TelemetryCoverageCard
        coverage={diagnostics.coverage}
        loading={diagLoading}
        testId="costs-tools-telemetry-coverage"
      />
      <McpReliabilityQuadrantCard
        points={diagnostics.mcpQuadrant}
        span={7}
        onSelectServer={onSearchServer}
      />
      <ToolErrorParetoCard rows={diagnostics.toolErrorCodes} span={5} />
      <SchemaBloatCard
        schemaBloat={diagnostics.schemaBloat}
        mcpQuadrant={diagnostics.mcpQuadrant}
        topTools={toolUsage?.topTools}
        recentEvents={recentEvents}
      />
      <ToolRetryLoopsCard
        rows={diagnostics.retryLoops}
        inspectingConversationId={inspectingKey}
        inspectNotice={inspectNotice}
        onInspectLoop={handleInspectLoop}
      />
      <TurnTerminationCard rows={diagnostics.terminationReasons} span={12} />
      <ModelToolMatrixCard cells={diagnostics.modelToolMatrix} span={12} />
    </>
  );
}

import { ArrowRight } from 'lucide-react';
import { Link } from '../../../router';
import { linkClass } from '../../ui/Page';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { ChipListInput } from './ChipListInput';
import type { PolicyForm, PolicyTarget } from './usePolicyForm';

/** Rate limits, tools, limits for one request, and which cheaper model takes over. */
export function PolicyMoreLimits({
  form,
  target,
  defaultOpen = false,
}: {
  form: PolicyForm;
  target: PolicyTarget;
  defaultOpen?: boolean;
}) {
  const { downgradePct, tpmLimit, setTpmLimit, rpmLimit, setRpmLimit, maxParallelRequests, setMaxParallelRequests, allowedMcpServers, setAllowedMcpServers, allowedMcpDraft, setAllowedMcpDraft, blockedMcpServers, setBlockedMcpServers, blockedMcpDraft, setBlockedMcpDraft, blockedTools, setBlockedTools, blockedToolsDraft, setBlockedToolsDraft, maxToolSchemaEstTokens, setMaxToolSchemaEstTokens, maxInputTokensPerRequest, setMaxInputTokensPerRequest, maxCostUsdPerRequest, setMaxCostUsdPerRequest, downgradeMap, setDowngradeMap, modelLabel, frontierModels, fallbackOptions, moreLimitsCount } = form;
  return (
    <details open={defaultOpen} className="border-t border-line pt-4">
      <summary className="cursor-pointer select-none text-body font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded">
        Advanced limits
        {moreLimitsCount > 0 ? (
          <span className="ml-2 font-mono-tabular text-small font-normal text-muted">
            ({moreLimitsCount} set)
          </span>
        ) : null}
      </summary>

      <div className="mt-4 space-y-6">
        {target.scopeType === 'team' || target.scopeType === 'user' ? (
          <section className="space-y-3" data-testid="policy-litellm-velocity">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-small font-semibold text-ink">Rate limits</h4>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (target.scopeType === 'team') {
                      setTpmLimit('4000000');
                      setRpmLimit('300');
                      setMaxParallelRequests('25');
                    } else {
                      setTpmLimit('500000');
                      setRpmLimit('60');
                      setMaxParallelRequests('12');
                    }
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  {target.scopeType === 'team' ? 'Team default' : 'Individual default'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTpmLimit('');
                    setRpmLimit('');
                    setMaxParallelRequests('');
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  No limit
                </button>
              </div>
            </div>
            <p className="text-small text-muted">
              Leave blank for no rate limit on bursts.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="policy-tpm-limit" className="ledger-label">
                  Tokens / min
                </label>
                <input
                  id="policy-tpm-limit"
                  data-testid="policy-tpm-limit"
                  type="number"
                  min="1000"
                  step="1"
                  placeholder="No limit"
                  value={tpmLimit}
                  onChange={(e) => setTpmLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="policy-rpm-limit" className="ledger-label">
                  Requests / min
                </label>
                <input
                  id="policy-rpm-limit"
                  data-testid="policy-rpm-limit"
                  type="number"
                  min="1"
                  step="1"
                  placeholder="No limit"
                  value={rpmLimit}
                  onChange={(e) => setRpmLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="policy-parallel-limit" className="ledger-label">
                  Max parallel requests
                </label>
                <input
                  id="policy-parallel-limit"
                  data-testid="policy-parallel-limit"
                  type="number"
                  min="1"
                  step="1"
                  placeholder={target.scopeType === 'user' ? 'Default (12)' : 'No limit'}
                  value={maxParallelRequests}
                  onChange={(e) => setMaxParallelRequests(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>
          </section>
        ) : null}

        <section
          className="space-y-4 border-t border-line pt-4"
          data-testid="policy-mcp-tool-guardrails"
        >
          <div>
            <h4 className="text-small font-semibold text-ink">
              Tools and single-request limits
            </h4>
            <p className="mt-0.5 text-small text-muted">
              Restrict MCP servers, block specific tools, or cap the size and cost of one
              request.
            </p>
          </div>

          <ChipListInput
            id="policy-allowed-mcp-servers"
            label="Allowed MCP servers (optional)"
            placeholder="e.g. github, jira, bigquery"
            hint="Leave blank to allow all servers permitted by parent levels. Matches Antigravity (mcp_server_tool), Copilot (server-tool), Claude Code (mcp__server__tool), and Codex MCP server names."
            items={allowedMcpServers}
            draft={allowedMcpDraft}
            onDraftChange={setAllowedMcpDraft}
            onItemsChange={setAllowedMcpServers}
          />

          <ChipListInput
            id="policy-blocked-mcp-servers"
            label="Blocked MCP servers"
            placeholder="e.g. shell-exec"
            hint="Blocked servers always override allowlists. Matches Antigravity (mcp_server_tool), Copilot (server-tool), Claude Code (mcp__server__tool), and Codex MCP server names."
            items={blockedMcpServers}
            draft={blockedMcpDraft}
            onDraftChange={setBlockedMcpDraft}
            onItemsChange={setBlockedMcpServers}
            tone="blocked"
          />

          <ChipListInput
            id="policy-blocked-tools"
            label="Blocked tool names"
            placeholder="e.g. run_command, bash, jira-*"
            hint="Requests calling these tools are rejected. List both run_command and bash to block shell commands, or use patterns such as jira-*."
            items={blockedTools}
            draft={blockedToolsDraft}
            onDraftChange={setBlockedToolsDraft}
            onItemsChange={setBlockedTools}
            tone="blocked"
          />

          <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="policy-max-tool-schema-tokens" className="ledger-label">
                Max tool schema tokens
              </label>
              <input
                id="policy-max-tool-schema-tokens"
                data-testid="policy-max-tool-schema-tokens"
                type="number"
                min="0"
                max="10000000"
                step="500"
                placeholder="No limit"
                value={maxToolSchemaEstTokens}
                onChange={(e) => setMaxToolSchemaEstTokens(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="policy-max-input-tokens" className="ledger-label">
                Max input tokens per request
              </label>
              <input
                id="policy-max-input-tokens"
                data-testid="policy-max-input-tokens"
                type="number"
                min="0"
                max="10000000"
                step="1000"
                placeholder="No limit"
                value={maxInputTokensPerRequest}
                onChange={(e) => setMaxInputTokensPerRequest(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="policy-max-cost-usd" className="ledger-label">
                Max cost per request (USD)
              </label>
              <input
                id="policy-max-cost-usd"
                data-testid="policy-max-cost-usd"
                type="number"
                min="0"
                max="100000"
                step="0.05"
                placeholder="No limit"
                value={maxCostUsdPerRequest}
                onChange={(e) => setMaxCostUsdPerRequest(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>
        </section>

        <section className="space-y-3 border-t border-line pt-4">
          <div>
            <h4 className="text-small font-semibold text-ink">
              Economy model fallback override at {downgradePct || 90}%
            </h4>
            <p className="mt-0.5 text-small text-muted">
              Overrides the organization default in{' '}
              <Link to={{ page: 'models', view: 'routing' }} className={linkClass}>
                Models → Routing &amp; fallbacks
              </Link>{' '}
              for this scope.
            </p>
          </div>
          <div className="divide-y divide-line rounded-xl border border-line bg-card">
            {frontierModels.map((sourceModel) => (
              <div
                key={sourceModel}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
              >
                <span className="text-small font-medium text-ink">
                  {modelLabel(sourceModel)}
                </span>
                <div className="flex items-center gap-2">
                  <ArrowRight
                    className="size-3.5 shrink-0 text-muted"
                    aria-hidden="true"
                  />
                  <SearchableSelect
                    ariaLabel={`Fallback model for ${modelLabel(sourceModel)}`}
                    value={downgradeMap[sourceModel] ?? fallbackOptions[0] ?? ''}
                    onChange={(next) =>
                      setDowngradeMap((prev) => ({
                        ...prev,
                        [sourceModel]: next,
                      }))
                    }
                    options={[
                      ...(downgradeMap[sourceModel] && !fallbackOptions.includes(downgradeMap[sourceModel])
                        ? [
                            {
                              value: downgradeMap[sourceModel],
                              label: `${modelLabel(downgradeMap[sourceModel])} (unavailable)`,
                              searchText: downgradeMap[sourceModel],
                            },
                          ]
                        : []),
                      ...fallbackOptions.map((fb) => ({
                        value: fb,
                        label: modelLabel(fb),
                        searchText: fb,
                      })),
                    ]}
                    searchPlaceholder="Search models..."
                    className="w-52"
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </details>
  );
}

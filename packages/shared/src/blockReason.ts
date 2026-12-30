/**
 * Canonical block-reason classifier and human-readable label formatter shared across
 * Control Plane API (`@agy/api`), Web Console (`@agy/web`), VS Code extension, and CLI.
 *
 * Ensures transient rate/concurrency limits, Model Armor guardrails, model allowlists,
 * and tool policies are never mislabeled as hitting a dollar budget cap.
 */

export type BlockCategory =
  | 'budget'
  | 'rate_limit'
  | 'guardrail'
  | 'model_policy'
  | 'tool_policy'
  | 'system';

export interface FormatBlockReasonInput {
  errorCode?: string | null;
  triggeredScope?: string | null;
  httpStatus?: number | null;
  budgetAction?: string | null;
}

export interface FormattedBlockReason {
  category: BlockCategory;
  label: string;
}

function budgetScopeLabel(scope: string): string {
  switch (scope) {
    case 'user_daily':
      return 'Daily allowance reached';
    case 'team_monthly':
      return 'Team monthly pool reached';
    case 'bu_monthly':
      return 'Business unit pool reached';
    case 'org_monthly':
      return 'Organization pool reached';
    case 'user_monthly':
      return 'Personal monthly ceiling reached';
    default:
      return 'Budget cap reached';
  }
}

const KNOWN_BUDGET_SCOPES = new Set([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

/**
 * Classifies a gateway rejection or error event into a semantic category and crisp
 * human-written label.
 */
export function formatBlockReason(input: FormatBlockReasonInput): FormattedBlockReason {
  const code = (input.errorCode ?? '').trim().toUpperCase();
  const scope = (input.triggeredScope ?? '').trim().toLowerCase();
  const action = (input.budgetAction ?? '').trim().toUpperCase();
  const status =
    typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus)
      ? input.httpStatus
      : null;

  if (code) {
    if (
      code === 'BUDGET_RESERVED_IN_FLIGHT' ||
      code === 'CONCURRENCY_RESERVATION_LIMIT'
    ) {
      return {
        category: 'rate_limit',
        label: 'Too many calls are running at once. Try again in a few seconds.',
      };
    }

    if (
      code === 'RATE_LIMIT_CONCURRENCY' ||
      code === 'MAX_PARALLEL_REQUESTS' ||
      code.includes('CONCURRENCY')
    ) {
      return {
        category: 'rate_limit',
        label: 'Too many parallel calls (retry in 5s)',
      };
    }

    if (
      code === 'RATE_LIMIT_RPM' ||
      code === 'RATE_LIMIT_TPM' ||
      code.startsWith('RATE_LIMIT_')
    ) {
      return {
        category: 'rate_limit',
        label: 'Rate limit reached (retry shortly)',
      };
    }

    if (
      code.startsWith('MODEL_ARMOR') ||
      code.includes('PROMPT_INJECTION') ||
      code === 'PROMPT_BLOCKED' ||
      code === 'CONTENT_BLOCKED'
    ) {
      return {
        category: 'guardrail',
        label: 'Blocked by Model Armor',
      };
    }

    if (
      code === 'MODEL_DISABLED' ||
      code === 'MODEL_NOT_REGISTERED' ||
      code === 'MODEL_NOT_ALLOWED_FOR_SCOPE' ||
      code === 'MODEL_NOT_ALLOWED' ||
      code === 'MODEL_DEPRECATED'
    ) {
      return {
        category: 'model_policy',
        label: 'Model not allowed',
      };
    }

    if (
      code === 'MCP_SERVER_BLOCKED' ||
      code === 'TOOL_BLOCKED' ||
      code === 'TOOL_SCHEMA_LIMIT_EXCEEDED' ||
      code.startsWith('MCP_') ||
      code.startsWith('TOOL_')
    ) {
      return {
        category: 'tool_policy',
        label: 'Tool blocked by policy',
      };
    }

    if (
      code === 'POLICIES_NOT_READY' ||
      code === 'REDIS_UNAVAILABLE' ||
      code === 'BUDGET_STORE_UNAVAILABLE'
    ) {
      return {
        category: 'system',
        label: 'Gateway syncing policies',
      };
    }

    if (code === 'BUDGET_EXCEEDED' || code.startsWith('BUDGET_')) {
      return {
        category: 'budget',
        label: budgetScopeLabel(scope),
      };
    }

    if (code === 'REQUEST_COST_LIMIT_EXCEEDED') {
      return {
        category: 'budget',
        label: 'Single-request cost limit reached',
      };
    }

    if (code === 'MAX_INPUT_TOKENS_EXCEEDED') {
      return {
        category: 'budget',
        label: 'Request token limit reached',
      };
    }
  }

  // Fallback inference when errorCode is omitted or unrecognized
  if (action === 'BLOCK' || action === 'BLOCKED') {
    if (KNOWN_BUDGET_SCOPES.has(scope)) {
      return {
        category: 'budget',
        label: budgetScopeLabel(scope),
      };
    }
    if (status === 400) {
      return {
        category: 'guardrail',
        label: 'Blocked by Model Armor',
      };
    }
    if (status === 403) {
      return {
        category: 'model_policy',
        label: 'Model not allowed',
      };
    }
    if (status === 503) {
      return {
        category: 'system',
        label: 'Gateway syncing policies',
      };
    }
    if (status === 429) {
      return {
        category: 'budget',
        label: budgetScopeLabel(scope),
      };
    }
  }

  if (status === 429) {
    return {
      category: 'rate_limit',
      label: 'Rate limit reached (retry shortly)',
    };
  }
  if (status === 403) {
    return {
      category: 'model_policy',
      label: 'Model not allowed',
    };
  }
  if (status === 400) {
    return {
      category: 'guardrail',
      label: 'Blocked by Model Armor',
    };
  }
  if (status === 503) {
    return {
      category: 'system',
      label: 'Gateway syncing policies',
    };
  }
  if (status !== null && status >= 500) {
    return {
      category: 'system',
      label: 'Gateway error',
    };
  }

  return {
    category: 'system',
    label: 'Request blocked by gateway',
  };
}

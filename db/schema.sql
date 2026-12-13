-- Antigravity Enterprise Hierarchical Budget & IdP Control Plane Schema (PostgreSQL 16)
-- Database: agy_control_plane

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Organizational Hierarchy (Org -> Business Unit -> Team -> User)
CREATE TABLE IF NOT EXISTS organizations (
    org_id          TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    cost_center     TEXT,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS business_units (
    bu_id           TEXT PRIMARY KEY,
    org_id          TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    cost_center     TEXT,
    bu_admin_email  TEXT,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS teams (
    team_id           TEXT PRIMARY KEY,
    bu_id             TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
    org_id            TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    manager_email     TEXT NOT NULL,
    litellm_team_id   TEXT UNIQUE, -- Synced LiteLLM OSS team identifier
    active            BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    user_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idp_provider      TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity')),
    idp_subject       TEXT NOT NULL, -- Immutable Entra oid or Google sub
    email             TEXT NOT NULL UNIQUE,
    display_name      TEXT,
    org_id            TEXT NOT NULL REFERENCES organizations(org_id),
    bu_id             TEXT NOT NULL REFERENCES business_units(bu_id),
    team_id           TEXT NOT NULL REFERENCES teams(team_id),
    role              TEXT NOT NULL DEFAULT 'developer'
                      CHECK (role IN ('developer', 'team_manager', 'bu_admin', 'org_admin', 'finops_viewer')),
    status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'suspended', 'offboarded')),
    last_idp_sync_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (idp_provider, idp_subject)
);

-- 2. IdP Group -> Hierarchy Auto-Mapping Rules (Entra Group Object ID or Cloud Identity Group Email)
CREATE TABLE IF NOT EXISTS idp_group_mappings (
    mapping_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idp_provider      TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity')),
    idp_group_id      TEXT NOT NULL, -- Entra Group GUID or Google Group email
    idp_group_name    TEXT,
    org_id            TEXT NOT NULL REFERENCES organizations(org_id),
    bu_id             TEXT NOT NULL REFERENCES business_units(bu_id),
    team_id           TEXT NOT NULL REFERENCES teams(team_id),
    assigned_role     TEXT NOT NULL DEFAULT 'developer',
    priority          INT NOT NULL DEFAULT 100, -- Lower number wins if user is in multiple mapped groups
    UNIQUE (idp_provider, idp_group_id)
);

-- 3. Hierarchical Budget Policies (Org / BU / Team / User)
CREATE TABLE IF NOT EXISTS budget_policies (
    policy_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type              TEXT NOT NULL CHECK (scope_type IN ('org', 'bu', 'team', 'user')),
    scope_id                TEXT NOT NULL, -- org_id, bu_id, team_id, or user_id::text
    monthly_usd_limit       NUMERIC(12, 4) NOT NULL CHECK (monthly_usd_limit >= 0),
    daily_usd_limit         NUMERIC(12, 4), -- Primarily used as per-user runaway agent loop guardrail
    alert_pct_1             INT NOT NULL DEFAULT 70 CHECK (alert_pct_1 BETWEEN 1 AND 100),
    alert_pct_2             INT NOT NULL DEFAULT 85 CHECK (alert_pct_2 BETWEEN 1 AND 100),
    downgrade_pct           INT NOT NULL DEFAULT 90 CHECK (downgrade_pct BETWEEN 1 AND 100),
    hard_stop_pct           INT NOT NULL DEFAULT 100 CHECK (hard_stop_pct BETWEEN 1 AND 100),
    downgrade_map_json      JSONB NOT NULL DEFAULT '{
        "claude-opus-5-5": "gemini-3.8-flash",
        "claude-sonnet-5-5": "gemini-3.8-flash",
        "gemini-4-argon": "gemini-3.8-flash",
        "gemini-3.1-pro-preview": "gemini-3.8-flash",
        "gpt-6-2-astra": "gemini-3.8-flash"
    }'::jsonb,
    temp_topup_usd          NUMERIC(12, 4) NOT NULL DEFAULT 0,
    temp_topup_expires_at   TIMESTAMPTZ,
    reset_timezone          TEXT NOT NULL DEFAULT 'UTC',
    updated_by              TEXT,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scope_type, scope_id)
);

-- 4. Issued Gateway Virtual Keys Registry (Tracks Phase 1 30d keys & Phase 2 4h ephemeral keys)
CREATE TABLE IF NOT EXISTS issued_keys (
    key_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    litellm_key_hash    TEXT NOT NULL UNIQUE,
    key_alias           TEXT NOT NULL,
    auth_phase          TEXT NOT NULL CHECK (auth_phase IN ('phase1_portal', 'phase2_broker')),
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    revoked_reason      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Self-Service Manager Top-Up Approval Workflow
CREATE TABLE IF NOT EXISTS topup_requests (
    request_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requester_user_id   UUID NOT NULL REFERENCES users(user_id),
    scope_type          TEXT NOT NULL CHECK (scope_type IN ('user', 'team', 'bu')),
    scope_id            TEXT NOT NULL,
    requested_usd       NUMERIC(12, 4) NOT NULL CHECK (requested_usd > 0),
    duration_days       INT NOT NULL DEFAULT 7 CHECK (duration_days BETWEEN 1 AND 31),
    justification       TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    approver_email      TEXT,
    decided_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Model Garden USD Pricing Cache (Synced daily from Cloud Billing Pricing Export)
CREATE TABLE IF NOT EXISTS model_pricing_cache (
    model_id                        TEXT PRIMARY KEY,
    provider                        TEXT NOT NULL, -- google, anthropic, openai, xai
    input_usd_per_1m                NUMERIC(12, 6) NOT NULL,
    output_usd_per_1m               NUMERIC(12, 6) NOT NULL,
    cached_input_usd_per_1m         NUMERIC(12, 6) NOT NULL DEFAULT 0,
    thinking_output_usd_per_1m      NUMERIC(12, 6) NOT NULL DEFAULT 0,
    long_context_threshold_tokens   INT NOT NULL DEFAULT 200000,
    long_context_multiplier         NUMERIC(6, 3) NOT NULL DEFAULT 2.000,
    effective_from                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Durable Budget Ledger (Audit trail for monthly rollups & Redis warm-restart recovery)
CREATE TABLE IF NOT EXISTS budget_ledger_events (
    event_id            BIGSERIAL PRIMARY KEY,
    request_id          TEXT NOT NULL UNIQUE,
    event_ts            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    org_id              TEXT NOT NULL,
    bu_id               TEXT NOT NULL,
    team_id             TEXT NOT NULL,
    user_id             UUID NOT NULL,
    requested_model     TEXT NOT NULL,
    served_model        TEXT NOT NULL,
    was_downgraded      BOOLEAN NOT NULL DEFAULT FALSE,
    input_tokens        INT NOT NULL DEFAULT 0,
    cached_tokens       INT NOT NULL DEFAULT 0,
    output_tokens       INT NOT NULL DEFAULT 0,
    thinking_tokens     INT NOT NULL DEFAULT 0,
    cost_micro_usd      BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ledger_org_ts ON budget_ledger_events (org_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_bu_ts ON budget_ledger_events (bu_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_team_ts ON budget_ledger_events (team_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_user_ts ON budget_ledger_events (user_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_issued_keys_active ON issued_keys (user_id) WHERE revoked_at IS NULL;

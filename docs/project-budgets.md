# Project budgets

You can cap AI spend for a cross-team project or client engagement without creating a new budget type. Create a dedicated team for the project, add contributors from other teams as secondary members, and point the project repository at that team in `.agy-project`.

Because the gateway already enforces team budgets, project teams get the same warnings, downgrade threshold, and hard stop as regular teams without reducing anyone's home team budget.

## Important note: team budgets are monthly

Team budgets reset on the organization's monthly billing cycle. They are not lifetime totals.

For example, if a client funds a `$20,000` rewrite over four months, setting `monthlyUsdLimit` to `20000` would allow `$20,000` every month. Instead:

1. Set a monthly cap that fits your plan (for example `5000` per month).
2. Set `expiresAt` to the project end date so the gateway stops accepting calls for that project team automatically when it expires.
3. Track cumulative spend across months on the **Costs** page.

## How charging works

When a request arrives with the `X-AGY-Team-Id` header:

- The gateway checks that the caller belongs to that team as either their primary team or a secondary member.
- The gateway also checks that the target team has not been deactivated (for broker sign-in and workstation certificate sign-in) and has not passed its `expiresAt` end date.
- If allowed, the request is charged to the project team's monthly budget and that team's business unit budget.
- The caller's own `user_id` never changes, so personal daily and monthly caps remain unified per person across all teams and projects.
- If the caller is not a member of that team, the gateway rejects the request with HTTP `403` (`TEAM_MEMBERSHIP_REQUIRED`).
- If `X-AGY-Team-Id` is omitted, the request is charged to the developer's primary team as usual.

## Step 1: Create the project team

Create a team in the console under **Budgets** (or call `POST /api/v1/hierarchy/teams` as an `org_admin` or `bu_admin`):

```json
{
  "teamId": "team-payments-rewrite",
  "orgId": "org-default",
  "buId": "bu-engineering",
  "name": "Payments Rewrite",
  "managerEmail": "project-owner@example.com",
  "monthlyUsdLimit": 5000,
  "expiresAt": "2027-03-31T23:59:59Z"
}
```

Use a `teamId` that is 1 to 64 characters long using only letters, digits, `.`, `_`, `:`, or `-`.

## Step 2: Add developers as secondary members

Open the project team and assign contributors as secondary members, or call `POST /api/v1/hierarchy/users/:userId/memberships` for each developer:

```json
{
  "teamId": "team-payments-rewrite",
  "membershipType": "secondary"
}
```

Each developer keeps their existing primary team. Their work in other repositories continues to charge their primary team.

To remove a developer from the project later, delete the membership with `DELETE /api/v1/hierarchy/users/:userId/memberships/team-payments-rewrite`.

## Step 3: Pin the team in `.agy-project`

Add a `.agy-project` file at the root of the project repository with the project team ID:

```text
team: team-payments-rewrite
```

Key-value equals syntax is also supported (along with `team=`, `team_id=`, and `team-id=`):

```text
teamId=team-payments-rewrite
```

Keep a space after `:` when writing `team: <team-id>` on a single line. A single-line token with no space around `:` (such as `team:checkout`) stays a legacy project tag for backwards compatibility.

You can also override `.agy-project` for a trusted workspace in VS Code or Antigravity IDE with the `agyConnect.teamId` setting.

When developers work in that repository using a client version of `agy-connect` or the IDE extension that supports project team selection, requests sent to the gateway include `X-AGY-Team-Id: team-payments-rewrite`.

> **Workspace trust and attribution opt-out:** In untrusted VS Code or Antigravity IDE workspaces, `.agy-project` files and workspace-level `agyConnect.teamId` values are ignored so an untrusted repository cannot redirect billing; only the user/global `agyConnect.teamId` setting applies. When `agyConnect.sendWorkspaceAttribution` is `false` (or `--no-attribution` is passed to `agy-connect`), `.agy-project` is not read from disk; only an explicit user/global `agyConnect.teamId` setting or `AGY_TEAM_ID` environment variable is sent.

> **Standalone `agy-connect serve` daemons:** An MDM-managed `agy-connect serve` background daemon (started outside a repository directory) does not auto-discover per-repo `.agy-project` files. When the VS Code extension delegates to an external daemon instead of running its built-in loopback proxy, it likewise does not forward `agyConnect.teamId` or `.agy-project` into requests sent to that daemon. In those setups, either run `agy-connect wrap` from inside the repository, set `AGY_TEAM_ID` (or pass `X-AGY-Team-Id` directly), or use the extension's built-in loopback proxy in a trusted workspace with `.agy-project` or `agyConnect.teamId`.

Note the difference between the two headers:

- `X-AGY-Team-Id` chooses which team budget is charged (checked against the user's memberships).
- `X-AGY-Project` is a reporting label only and does not switch the budget that is charged.

## Step 4: View the active team in My usage

`GET /api/v1/broker/me/usage` accepts an optional `X-AGY-Team-Id` header (or `?teamId=<team-id>` query parameter; the header takes precedence when both are sent).

The response includes:

- `selectedTeamId` and `selectedTeamName`: the active verified team, or the developer's primary team when no valid override is sent.
- `availableTeams`: the caller's active, non-expired primary and secondary teams (primary listed first).

If the caller sends a team ID they do not belong to, an inactive team, an expired team, or a malformed value, the usage endpoint ignores it and falls back to the primary team so no other team's details are exposed.

For users with the `developer` role, shared team and business unit dollar totals are redacted (`redacted: true`, with `monthlyLimitUsd`, `monthlySpentUsd`, and `utilizationPct` set to `null`). Admins and managers see the monthly limit, spend, and utilization percentage for each listed team.

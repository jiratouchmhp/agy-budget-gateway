import { useState } from 'react';
import { Bot, KeyRound, Plus, ShieldCheck } from 'lucide-react';
import { hasAdminRole, useSession } from '../../session';
import { Chip, IconTile } from '../ui/Chip';
import { AccessTokensView } from './AccessTokensView';
import { AccessWorkloadsView } from './AccessWorkloadsView';

/**
 * Unified Automation view combining CI/CD Workloads (Federated WIF) as primary
 * and IAP-aware Control Plane API Tokens as secondary.
 */
export function AccessAutomationView({
  open,
  onOpen,
  onClose,
}: {
  /** Controls the Add Workload drawer (triggered from PageBar primary CTA). */
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { role, capabilities } = useSession();
  const canManage = hasAdminRole(role, capabilities?.authMode);
  const iapProtected = capabilities?.iapProtected === true;
  const [tokenOpen, setTokenOpen] = useState(false);

  return (
    <div className="space-y-6" data-testid="access-automation-view">
      <section aria-labelledby="automation-workloads-heading" className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile icon={Bot} tone="blue" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="automation-workloads-heading" className="text-lead font-semibold text-secondary-ink">
                  CI/CD workloads
                </h2>
                <Chip tone="good" icon={ShieldCheck}>
                  Federated WIF · Short-lived tokens
                </Chip>
              </div>
              <p className="text-small text-mid">
                Keyless OIDC federation for GitHub Actions, GitLab CI, and Google Cloud jobs with dedicated monthly limits and model allowlists.
              </p>
            </div>
          </div>
        </div>

        <AccessWorkloadsView open={open} onOpen={onOpen} onClose={onClose} />
      </section>

      <section
        aria-labelledby="automation-tokens-heading"
        className="space-y-3.5 border-t border-line pt-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile icon={KeyRound} tone={iapProtected ? 'plain' : 'blue'} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="automation-tokens-heading" className="text-lead font-semibold text-secondary-ink">
                  Control plane API tokens
                </h2>
                {iapProtected ? (
                  <Chip tone="warn">Disabled behind Cloud Run IAP</Chip>
                ) : (
                  <Chip tone="plain">Scoped automation</Chip>
                )}
              </div>
              <p className="text-small text-mid">
                {iapProtected
                  ? 'Google Cloud IAP requires Google OIDC service account auth for Control Plane automation. Existing tokens can still be revoked below.'
                  : 'Scoped bearer tokens for Terraform, scheduled exports, and Control Plane scripts.'}
              </p>
            </div>
          </div>

          {canManage ? (
            <button
              type="button"
              id="btn-mint-admin-token"
              data-testid="btn-mint-admin-token"
              disabled={iapProtected}
              title={
                iapProtected
                  ? 'Disabled while Cloud Run IAP is active. Authenticate Control Plane automation with allowlisted Google OIDC service accounts instead.'
                  : 'Create a scoped Control Plane API token'
              }
              onClick={() => !iapProtected && setTokenOpen(true)}
              className="ledger-btn-secondary shrink-0"
            >
              <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
              Create API token
            </button>
          ) : null}
        </div>

        <AccessTokensView
          embedded
          open={tokenOpen}
          onOpen={() => !iapProtected && setTokenOpen(true)}
          onClose={() => setTokenOpen(false)}
        />
      </section>
    </div>
  );
}

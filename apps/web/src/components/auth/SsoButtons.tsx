import { ArrowRight, Building2 } from 'lucide-react';
import type { OpsCapabilities } from '@agy/shared';
import { getOidcLoginUrl } from '../../api/client';
import type { PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel } from '../../utils/format';

const WIDE = 'group min-h-11 w-full justify-start px-3.5 text-left text-body';

function Arrow() {
  return (
    <ArrowRight
      className="ml-auto size-4 shrink-0 transition-transform duration-200 group-hover:translate-x-0.5"
      strokeWidth={1.75}
      aria-hidden="true"
    />
  );
}

/** One button per company sign-in. The main one comes first and is the only primary button. */
export function SsoButtons({ capabilities, copy }: { capabilities: OpsCapabilities; copy: PortalCopy }) {
  const t = copy.authGate;
  const loginUrl = getOidcLoginUrl();
  const sources = [...(capabilities.enabledOidcSources ?? [])].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name),
  );

  if (capabilities.authMode === 'gcp_identity' && !capabilities.oidcSsoReady) {
    // Google signs people in before the page loads, so loading it again is the way in.
    return (
      <button
        type="button"
        id="btn-oidc-sso-login"
        data-testid="btn-oidc-sso-login"
        onClick={() => window.location.reload()}
        className={cn('ledger-btn-primary', WIDE)}
      >
        <Building2 className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 truncate">
          {t.ssoButtonPrefix} {formatIdpProviderLabel('gcp_cloud_identity')}
        </span>
        <Arrow />
      </button>
    );
  }

  if (sources.length < 2) {
    return (
      <a href={loginUrl} id="btn-oidc-sso-login" data-testid="btn-oidc-sso-login" className={cn('ledger-btn-primary', WIDE)}>
        <Building2 className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 truncate">
          {t.ssoButtonPrefix} {capabilities.oidcProviderLabel}
        </span>
        <Arrow />
      </a>
    );
  }

  return (
    <div className="space-y-2.5" data-testid="multi-oidc-signin-list">
      {sources.map((src, i) => {
        const main = i === 0;
        return (
          <a
            key={src.sourceId}
            href={`${loginUrl}?sourceId=${encodeURIComponent(src.sourceId)}`}
            id={main ? 'btn-oidc-sso-login' : `btn-oidc-sso-login-${src.sourceId}`}
            data-testid={`btn-oidc-sso-source-${src.sourceId}`}
            className={cn(main ? 'ledger-btn-primary' : 'ledger-btn-secondary', WIDE, 'py-2')}
          >
            <Building2 className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="min-w-0">
              <span className="block truncate">
                {t.ssoButtonPrefix} {src.name}
              </span>
              <span className={cn('block truncate text-caption font-normal', main ? 'text-white' : 'text-muted')}>
                {src.allowedDomains.length > 0
                  ? src.allowedDomains.map((d) => `@${d}`).join(', ')
                  : formatIdpProviderLabel(src.provider)}
              </span>
            </span>
            <Arrow />
          </a>
        );
      })}
    </div>
  );
}

import { ArrowRight, Building2, KeyRound, ShieldCheck } from 'lucide-react';
import type {
  AuthLoginMethodProvider,
  IdpProvider,
  OpsCapabilities,
} from '@agy/shared';
import { buildSsoStartUrl, getOidcLoginUrl, getSamlLoginUrl } from '../../api/client';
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

/** Crisp provider vector glyph matched to the enterprise IdP type. */
export function ProviderBrandIcon({
  provider,
  protocol,
  name,
  className,
}: {
  provider: IdpProvider | string;
  protocol?: 'oidc' | 'saml' | 'iap';
  name?: string;
  className?: string;
}) {
  if (provider === 'gcp_cloud_identity' || protocol === 'iap') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="currentColor"
        className={cn('size-4 shrink-0', className)}
      >
        <path d="M21.35 11.1H12v2.98h5.37c-.24 1.48-1.67 4.35-5.37 4.35-3.23 0-5.87-2.68-5.87-5.98S8.77 6.47 12 6.47c1.84 0 3.07.78 3.78 1.46l2.58-2.49C16.71 3.89 14.56 3 12 3 7.03 3 3 7.03 3 12s4.03 9 9 9c5.2 0 8.64-3.65 8.64-8.8 0-.59-.07-1.05-.15-1.1h-.14z" />
      </svg>
    );
  }
  if (provider === 'entra_id') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="currentColor"
        className={cn('size-4 shrink-0', className)}
      >
        <path d="M3 3h8.5v8.5H3V3zm9.5 0H21v8.5h-8.5V3zM3 12.5h8.5V21H3v-8.5zm9.5 0H21V21h-8.5v-8.5z" />
      </svg>
    );
  }
  if (provider === 'okta' || (name && /\bokta\b/i.test(name))) {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        className={cn('size-4 shrink-0', className)}
      >
        <circle cx="12" cy="12" r="7.5" />
      </svg>
    );
  }
  if (provider === 'saml_sso' || protocol === 'saml') {
    return <ShieldCheck className={cn('size-4 shrink-0', className)} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (provider === 'standalone_local') {
    return <KeyRound className={cn('size-4 shrink-0', className)} strokeWidth={1.75} aria-hidden="true" />;
  }
  return <Building2 className={cn('size-4 shrink-0', className)} strokeWidth={1.75} aria-hidden="true" />;
}

interface NormalizedSsoButtonItem {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  protocol: 'oidc' | 'saml' | 'iap';
  isPrimary: boolean;
  startUrl: string;
  domains: string[];
  domainCount: number;
}

function resolveProviders(
  capabilities: OpsCapabilities,
  providers?: AuthLoginMethodProvider[],
): NormalizedSsoButtonItem[] {
  if (providers && providers.length > 0) {
    return [...providers]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name))
      .map((p) => ({
        sourceId: p.sourceId,
        name: p.name,
        provider: p.provider,
        protocol: p.protocol,
        isPrimary: p.isPrimary,
        startUrl: p.startUrl,
        domains: [],
        domainCount: p.domainCount ?? 0,
      }));
  }

  if (capabilities.enabledSsoSources && capabilities.enabledSsoSources.length > 0) {
    return [...capabilities.enabledSsoSources]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name))
      .map((src) => {
        const domains = src.allowedDomains ?? [];
        return {
          sourceId: src.sourceId,
          name: src.name,
          provider: src.provider,
          protocol: src.protocol,
          isPrimary: src.isPrimary,
          startUrl: src.startUrl,
          domains,
          domainCount: domains.length,
        };
      });
  }

  const oidcSources = capabilities.enabledOidcSources ?? [];
  if (oidcSources.length > 0) {
    return [...oidcSources]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name))
      .map((src) => {
        const domains = src.allowedDomains ?? [];
        const isSaml = src.provider === 'saml_sso';
        return {
          sourceId: src.sourceId,
          name: src.name,
          provider: src.provider,
          protocol: isSaml ? ('saml' as const) : ('oidc' as const),
          isPrimary: src.isPrimary,
          startUrl: isSaml
            ? getSamlLoginUrl({ sourceId: src.sourceId })
            : getOidcLoginUrl({ sourceId: src.sourceId }),
          domains,
          domainCount: domains.length,
        };
      });
  }

  if (capabilities.oidcSsoReady) {
    const isSaml = capabilities.activeIdpProvider === 'saml_sso';
    return [
      {
        sourceId: 'primary',
        name: capabilities.oidcProviderLabel || formatIdpProviderLabel(capabilities.activeIdpProvider),
        provider: capabilities.activeIdpProvider,
        protocol: isSaml ? 'saml' : 'oidc',
        isPrimary: true,
        startUrl: isSaml ? getSamlLoginUrl() : getOidcLoginUrl(),
        domains: [],
        domainCount: 0,
      },
    ];
  }

  return [];
}

function protocolBadgeLabel(protocol: 'oidc' | 'saml' | 'iap'): string {
  if (protocol === 'saml') return 'SAML 2.0';
  if (protocol === 'iap') return 'IAP';
  return 'OIDC';
}

function providerSubtitle(item: NormalizedSsoButtonItem, includeProtocol = true): string {
  if (item.domains.length > 0) {
    return item.domains.map((d) => `@${d}`).join(', ');
  }
  const label = formatIdpProviderLabel(item.provider);
  if (!includeProtocol) {
    return label;
  }
  const proto = protocolBadgeLabel(item.protocol);
  if (label.toLowerCase().includes(proto.toLowerCase())) {
    return label;
  }
  return `${label} · ${proto}`;
}

/**
 * One branded button per enabled OIDC or SAML 2.0 identity provider.
 * Preserves `returnTo` (e.g. `/device?enrollmentId=...`) and optional `loginHint` across redirects.
 */
export function SsoButtons({
  capabilities,
  copy,
  providers,
  returnTo,
  loginHint,
  emphasizePrimary = true,
}: {
  capabilities: OpsCapabilities;
  copy: PortalCopy;
  providers?: AuthLoginMethodProvider[];
  returnTo?: string | null;
  loginHint?: string | null;
  /** When true, the first/primary provider renders as the primary cobalt action button. */
  emphasizePrimary?: boolean;
}) {
  const t = copy.authGate;
  const items = resolveProviders(capabilities, providers);

  if (
    (capabilities.authMode === 'gcp_identity' || capabilities.iapProtected === true) &&
    items.length === 0
  ) {
    // Cloud Run IAP intercepts top-level document navigation.
    return (
      <button
        type="button"
        id="btn-oidc-sso-login"
        data-testid="btn-oidc-sso-login"
        onClick={() => window.location.assign(window.location.href)}
        className={cn(emphasizePrimary ? 'ledger-btn-primary' : 'ledger-btn-secondary', WIDE)}
      >
        <ProviderBrandIcon provider="gcp_cloud_identity" protocol="iap" />
        <span className="min-w-0 truncate">
          {t.ssoButtonPrefix} {formatIdpProviderLabel('gcp_cloud_identity')}
        </span>
        <Arrow />
      </button>
    );
  }

  if (items.length === 0) {
    return null;
  }

  if (items.length === 1) {
    const src = items[0];
    if (src.protocol === 'iap') {
      return (
        <button
          type="button"
          id="btn-oidc-sso-login"
          data-testid="btn-oidc-sso-login"
          onClick={() => window.location.assign(window.location.href)}
          className={cn(emphasizePrimary ? 'ledger-btn-primary' : 'ledger-btn-secondary', WIDE)}
        >
          <ProviderBrandIcon provider={src.provider} protocol={src.protocol} name={src.name} />
          <span className="min-w-0 flex-1">
            <span className="block truncate">
              {t.ssoButtonPrefix} {src.name}
            </span>
          </span>
          <Arrow />
        </button>
      );
    }

    const href = buildSsoStartUrl(src.startUrl, { returnTo, loginHint });
    const showProtocolTag = src.protocol === 'saml';
    return (
      <a
        href={href}
        id="btn-oidc-sso-login"
        data-testid="btn-oidc-sso-login"
        className={cn(
          emphasizePrimary ? 'ledger-btn-primary' : 'ledger-btn-secondary',
          WIDE,
          'py-2.5',
        )}
      >
        <ProviderBrandIcon provider={src.provider} protocol={src.protocol} name={src.name} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate">
              {t.ssoButtonPrefix} {src.name}
            </span>
            {showProtocolTag ? (
              <span
                className={cn(
                  'shrink-0 rounded-full px-1.5 py-0.5 text-caption font-medium',
                  emphasizePrimary ? 'bg-white/20 text-white' : 'bg-well text-mid',
                )}
              >
                {protocolBadgeLabel(src.protocol)}
              </span>
            ) : null}
          </span>
        </span>
        <Arrow />
      </a>
    );
  }

  return (
    <div className="space-y-2.5" data-testid="multi-oidc-signin-list">
      {items.map((src, i) => {
        const main = emphasizePrimary && i === 0;
        const href = buildSsoStartUrl(src.startUrl, { returnTo, loginHint });
        const subtitle = providerSubtitle(src, src.protocol === 'iap');
        if (src.protocol === 'iap') {
          return (
            <button
              key={src.sourceId}
              type="button"
              id={i === 0 ? 'btn-oidc-sso-login' : `btn-oidc-sso-login-${src.sourceId}`}
              data-testid={`btn-oidc-sso-source-${src.sourceId}`}
              onClick={() => window.location.assign(window.location.href)}
              className={cn(main ? 'ledger-btn-primary' : 'ledger-btn-secondary', WIDE, 'py-2')}
            >
              <ProviderBrandIcon provider={src.provider} protocol={src.protocol} name={src.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  {t.ssoButtonPrefix} {src.name}
                </span>
                <span
                  className={cn(
                    'block truncate text-caption font-normal',
                    main ? 'text-white/85' : 'text-muted',
                  )}
                >
                  {subtitle}
                </span>
              </span>
              <Arrow />
            </button>
          );
        }

        return (
          <a
            key={src.sourceId}
            href={href}
            id={i === 0 ? 'btn-oidc-sso-login' : `btn-oidc-sso-login-${src.sourceId}`}
            data-testid={`btn-oidc-sso-source-${src.sourceId}`}
            className={cn(main ? 'ledger-btn-primary' : 'ledger-btn-secondary', WIDE, 'py-2')}
          >
            <ProviderBrandIcon provider={src.provider} protocol={src.protocol} name={src.name} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="truncate">
                  {t.ssoButtonPrefix} {src.name}
                </span>
                <span
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-0.5 text-caption font-medium',
                    main ? 'bg-white/20 text-white' : 'bg-well text-mid',
                  )}
                >
                  {protocolBadgeLabel(src.protocol)}
                </span>
              </span>
              <span
                className={cn(
                  'block truncate text-caption font-normal',
                  main ? 'text-white/85' : 'text-muted',
                )}
              >
                {subtitle}
              </span>
            </span>
            <Arrow />
          </a>
        );
      })}
    </div>
  );
}

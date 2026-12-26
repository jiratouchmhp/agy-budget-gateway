import { useMemo, useState } from 'react';
import type { PartnerFederationConfig } from '@agy/shared';
import { Check, Copy } from 'lucide-react';
import { useCopy } from '../access/controls';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { Segmented } from '../ui/KpiTabs';
import { partnerSnippets } from './partnerSnippets';

type Kind = 'handoff' | 'sso';

/** The code a partner's developers need to send people here. */
export function PartnerSnippetDrawer({
  partner,
  baseUrl,
  methodLabel,
  onClose,
}: {
  partner: PartnerFederationConfig | null;
  baseUrl: string;
  methodLabel: string;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Kind>('handoff');
  const { copied, copy } = useCopy();
  const code = useMemo(() => {
    if (!partner) return '';
    const both = partnerSnippets(partner, baseUrl);
    return kind === 'handoff' ? both.handoffSnippet : both.ssoRedirectSnippet;
  }, [partner, baseUrl, kind]);
  return (
    <SlideOverDrawer
      open={partner !== null}
      onClose={onClose}
      title={partner ? `Integration code: ${partner.name}` : 'Integration code'}
      subtitle="Share this snippet with the partner engineering team."
      widthClass="max-w-2xl"
      testId="partner-snippet-drawer"
      footer={
        <>
          <button
            type="button"
            id="btn-copy-partner-snippet"
            data-testid="btn-copy-partner-snippet"
            disabled={!code}
            onClick={() => copy(kind, code)}
            className="ledger-btn-secondary"
          >
            {copied === kind ? <Check className="size-3.5 text-good" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
            {copied === kind ? 'Copied' : 'Copy code'}
          </button>
          <button type="button" onClick={onClose} className="ledger-btn-primary">
            Done
          </button>
        </>
      }
    >
      {partner ? (
        <div data-testid="partner-integration-snippet" className="space-y-4">
          <dl className="grid gap-3 rounded-xl bg-paper p-3.5 text-small sm:grid-cols-2">
            {[
              ['Portal ID', partner.partnerId],
              ['Citizen ID claim', partner.citizenIdClaim],
              ['Verification', methodLabel],
              ['Audience', partner.audience],
              ['Issuer', partner.issuer],
            ].map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-caption text-muted">{label}</dt>
                <dd className="break-all text-ink">{value}</dd>
              </div>
            ))}
          </dl>
          <Segmented<Kind>
            label="Integration flow"
            value={kind}
            onChange={setKind}
            options={[
              { id: 'handoff', label: 'Server-to-server handoff', testId: 'partner-snippet-handoff' },
              { id: 'sso', label: 'Browser SSO redirect', testId: 'partner-snippet-sso' },
            ]}
          />
          <pre tabIndex={0} className="overflow-x-auto rounded-xl border border-line bg-paper p-4 font-code text-caption text-ink">
            {code}
          </pre>
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}

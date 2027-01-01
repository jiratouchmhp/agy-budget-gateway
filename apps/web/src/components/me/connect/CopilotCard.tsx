import { Building2, CircleHelp, CodeXml, Puzzle, Server, Terminal, type LucideIcon } from 'lucide-react';
import { fill, type PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { GitHubCopilotLogo } from '../../icons/BrandIcons';
import { Card, Marked } from '../../ui/Card';
import { Disclosure } from './parts';

function CopilotTileGlyph({ className }: { className?: string }) {
  return <GitHubCopilotLogo className={cn(className, 'text-ink')} />;
}

/** Copilot support came with version 1.4.0. A device that sent no version number counts as new enough. */
const knowsCopilot = (extensionVersion: string) =>
  !/^\d/.test(extensionVersion) || extensionVersion.localeCompare('1.4.0', 'en', { numeric: true }) >= 0;

/** For a connected device: the same sign-in puts the company's models into Copilot Chat. */
export function CopilotCard({
  enabled,
  heading,
  extensionVersions,
  copy,
  compact = false,
}: {
  /** False when an admin turned Copilot off for everybody. */
  enabled: boolean;
  /** Where Copilot lists the models, as the extension file says it. */
  heading: string | null | undefined;
  /** On the connected devices. */
  extensionVersions: readonly string[];
  copy: PortalCopy;
  /** Stacks steps vertically when paired beside another tool card. */
  compact?: boolean;
}) {
  const tp = copy.portal;
  if (!enabled) {
    return (
      <p data-testid="portal-copilot-off" className="flex items-center gap-2 px-[18px] text-small text-muted">
        <GitHubCopilotLogo size={14} className="size-3.5 shrink-0" />
        {tp.copilotOff}
      </p>
    );
  }

  const steps = [
    tp.copilotStepSignIn,
    tp.copilotStepOpenChat,
    heading ? fill(tp.copilotStepPickModel, { company: heading }) : tp.copilotStepPickAnyModel,
  ];
  const reasons: Array<{ icon: LucideIcon; text: string }> = [
    {
      icon: Puzzle,
      text: extensionVersions.some(knowsCopilot) ? tp.copilotMissingExtension : tp.copilotExtensionTooOld,
    },
    { icon: CodeXml, text: tp.copilotMissingVersion },
    { icon: Building2, text: tp.copilotMissingPolicy },
    { icon: Server, text: tp.copilotMissingRemote },
  ];

  return (
    <Card
      span={compact ? 6 : 12}
      flush
      icon={CopilotTileGlyph}
      tone="plain"
      title={tp.copilotTitle}
      finding={tp.copilotFinding}
      testId="portal-copilot-card"
      className={compact ? 'h-full' : undefined}
    >
      <ol className={cn('grid grid-cols-1 gap-2.5 px-[18px] pb-3', !compact && 'sm:grid-cols-3')}>
        {steps.map((step, i) => (
          <li key={i} className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-paper px-3 py-2.5">
            <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-subtle text-caption font-semibold text-plot">
              {i + 1}
            </span>
            <span className="min-w-0 text-small break-words text-mid">
              <Marked text={step} />
            </span>
          </li>
        ))}
      </ol>
      <p data-testid="portal-copilot-cli-note" className="flex items-start gap-2 px-[18px] pb-4 text-small text-muted">
        <Terminal className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0">
          <Marked text={tp.copilotCliNote} />
        </span>
      </p>
      <div className="mt-auto overflow-hidden rounded-b-[15px] border-t border-line">
        <Disclosure
          icon={CircleHelp}
          title={tp.copilotMissingTitle}
          testId="portal-copilot-missing-toggle"
          panelTestId="portal-copilot-missing-panel"
        >
          <ul className="max-w-[72ch] space-y-2 text-small text-mid sm:pl-10">
            {reasons.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-start gap-2">
                <Icon className="mt-0.5 size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                {text}
              </li>
            ))}
          </ul>
        </Disclosure>
      </div>
    </Card>
  );
}

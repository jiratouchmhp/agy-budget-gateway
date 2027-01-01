import type { CSSProperties } from 'react';
import {
  AlertTriangle,
  CircleHelp,
  Puzzle,
  ShieldCheck,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { ClaudeIcon } from '../../icons/BrandIcons';
import { Card, Marked } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { CopilotCard } from './CopilotCard';
import { Disclosure } from './parts';

function ClaudeTileGlyph({ className }: { className?: string }) {
  return <ClaudeIcon size={18} className={cn(className, 'text-ink')} />;
}

/** Claude Code support came with version 1.8.0. A device without a numeric version counts as new enough. */
const knowsClaudeCode = (version: string) =>
  !/^\d/.test(version) || version.localeCompare('1.8.0', 'en', { numeric: true }) >= 0;

function ClaudeCodeCard({
  extensionVersions,
  copy,
  compact,
}: {
  extensionVersions: readonly string[];
  copy: PortalCopy;
  compact: boolean;
}) {
  const tp = copy.portal;
  const needsUpdate =
    extensionVersions.length > 0 && !extensionVersions.some((version) => knowsClaudeCode(version));

  const steps = [
    tp.claudeCodeStepInstall,
    tp.claudeCodeStepSignIn,
    tp.claudeCodeStepStart,
  ];

  const helpItems: ReadonlyArray<{ icon: LucideIcon; text: string }> = [
    { icon: Puzzle, text: needsUpdate ? tp.claudeCodeHelpVersionOld : tp.claudeCodeHelpVersion },
    { icon: ShieldCheck, text: tp.claudeCodeHelpBackup },
    { icon: AlertTriangle, text: tp.claudeCodeHelpConflict },
    { icon: Undo2, text: tp.claudeCodeHelpRestore },
  ];

  return (
    <Card
      span={compact ? 6 : 12}
      flush
      icon={ClaudeTileGlyph}
      tone="plain"
      title={tp.claudeCodeTitle}
      finding={tp.claudeCodeFinding}
      action={
        <Chip tone={needsUpdate ? 'warn' : 'good'}>
          {needsUpdate ? tp.claudeCodeUpdateChip : tp.claudeCodeReadyChip}
        </Chip>
      }
      testId="portal-claude-code-card"
      className={compact ? 'h-full' : undefined}
    >
      <ol className={cn('grid grid-cols-1 gap-2.5 px-[18px] pb-4', !compact && 'sm:grid-cols-3')}>
        {steps.map((step, i) => (
          <li
            key={i}
            className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-paper px-3 py-2.5"
          >
            <span
              aria-hidden="true"
              className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-subtle text-caption font-semibold text-plot"
            >
              {i + 1}
            </span>
            <span className="min-w-0 text-small break-words text-mid">
              <Marked text={step} />
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-auto overflow-hidden rounded-b-[15px] border-t border-line">
        <Disclosure
          icon={CircleHelp}
          title={tp.claudeCodeHelpTitle}
          testId="portal-claude-code-help-toggle"
          panelTestId="portal-claude-code-help-panel"
        >
          <ul className="max-w-[72ch] space-y-2 text-small text-mid sm:pl-10">
            {helpItems.map(({ icon: Icon, text }) => (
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

/**
 * Responsive grid of connected coding tool guides on Connect tools.
 * Copilot requires the IDE extension channel; Claude Code appears whenever enabled.
 */
export function ConnectedToolsGrid({
  showCopilot,
  copilotEnabled,
  copilotHeading,
  claudeCodeEnabled,
  extensionVersions,
  copy,
}: {
  /** True when the IDE extension channel is offered by the organization. */
  showCopilot: boolean;
  /** False when an admin turned GitHub Copilot off. */
  copilotEnabled: boolean;
  /** Heading under which Copilot lists company models in VS Code. */
  copilotHeading: string | null | undefined;
  /** True when an admin turned Claude Code on. */
  claudeCodeEnabled: boolean;
  /** Active enrolled device client versions. */
  extensionVersions: readonly string[];
  copy: PortalCopy;
}) {
  const showCopilotCard = showCopilot && copilotEnabled;
  const showCopilotOff = showCopilot && !copilotEnabled;
  const showClaudeCard = claudeCodeEnabled;

  if (!showCopilotCard && !showCopilotOff && !showClaudeCard) return null;

  const fullRowStyle = { '--span': 12 } as CSSProperties;

  if (!showCopilotCard && !showClaudeCard && showCopilotOff) {
    return (
      <div data-span="12" data-wide="" style={fullRowStyle} data-testid="connected-tools-grid">
        <CopilotCard
          enabled={false}
          heading={copilotHeading}
          extensionVersions={extensionVersions}
          copy={copy}
        />
      </div>
    );
  }

  const pair = showCopilotCard && showClaudeCard;

  return (
    <div
      data-span="12"
      data-wide=""
      style={fullRowStyle}
      data-testid="connected-tools-grid"
      className="space-y-3"
    >
      <div className={cn('grid grid-cols-1 gap-[18px]', pair && 'lg:grid-cols-2')}>
        {showCopilotCard ? (
          <CopilotCard
            enabled
            heading={copilotHeading}
            extensionVersions={extensionVersions}
            copy={copy}
            compact={pair}
          />
        ) : null}
        {showClaudeCard ? (
          <ClaudeCodeCard
            extensionVersions={extensionVersions}
            copy={copy}
            compact={pair}
          />
        ) : null}
      </div>
      {showCopilotOff ? (
        <CopilotCard
          enabled={false}
          heading={copilotHeading}
          extensionVersions={extensionVersions}
          copy={copy}
        />
      ) : null}
    </div>
  );
}

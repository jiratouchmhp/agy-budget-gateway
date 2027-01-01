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
import { ClaudeIcon, OpenAiIcon } from '../../icons/BrandIcons';
import { Card, Marked } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { CopilotCard } from './CopilotCard';
import { Disclosure } from './parts';

function ClaudeTileGlyph({ className }: { className?: string }) {
  return <ClaudeIcon size={18} className={cn(className, 'text-ink')} />;
}

function OpenAiTileGlyph({ className }: { className?: string }) {
  return <OpenAiIcon size={18} className={cn(className, 'text-ink')} />;
}

/** Claude Code support came with version 1.8.0. A device without a numeric version counts as new enough. */
const knowsClaudeCode = (version: string) =>
  !/^\d/.test(version) || version.localeCompare('1.8.0', 'en', { numeric: true }) >= 0;

/** Codex support came with version 1.9.0. A device without a numeric version counts as new enough. */
const knowsCodex = (version: string) =>
  !/^\d/.test(version) || version.localeCompare('1.9.0', 'en', { numeric: true }) >= 0;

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

function CodexCard({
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
    extensionVersions.length > 0 && !extensionVersions.some((version) => knowsCodex(version));

  const steps = [tp.codexStepInstall, tp.codexStepSignIn, tp.codexStepStart];

  const helpItems: ReadonlyArray<{ icon: LucideIcon; text: string }> = [
    { icon: Puzzle, text: needsUpdate ? tp.codexHelpVersionOld : tp.codexHelpVersion },
    { icon: ShieldCheck, text: tp.codexHelpBackup },
    { icon: AlertTriangle, text: tp.codexHelpConflict },
    { icon: Undo2, text: tp.codexHelpRestore },
  ];

  return (
    <Card
      span={compact ? 6 : 12}
      flush
      icon={OpenAiTileGlyph}
      tone="plain"
      title={tp.codexTitle}
      finding={tp.codexFinding}
      action={
        <Chip tone={needsUpdate ? 'warn' : 'good'}>
          {needsUpdate ? tp.codexUpdateChip : tp.codexReadyChip}
        </Chip>
      }
      testId="portal-codex-card"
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
          title={tp.codexHelpTitle}
          testId="portal-codex-help-toggle"
          panelTestId="portal-codex-help-panel"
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
 * Copilot requires the IDE extension channel; Claude Code and Codex appear whenever enabled.
 */
export function ConnectedToolsGrid({
  showCopilot,
  copilotEnabled,
  copilotHeading,
  claudeCodeEnabled,
  codexEnabled = false,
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
  /** True when an admin turned Codex on. */
  codexEnabled?: boolean;
  /** Active enrolled device client versions. */
  extensionVersions: readonly string[];
  copy: PortalCopy;
}) {
  const showCopilotCard = showCopilot && copilotEnabled;
  const showCopilotOff = showCopilot && !copilotEnabled;
  const showClaudeCard = claudeCodeEnabled;
  const showCodexCard = codexEnabled;

  if (!showCopilotCard && !showCopilotOff && !showClaudeCard && !showCodexCard) return null;

  const fullRowStyle = { '--span': 12 } as CSSProperties;

  if (!showCopilotCard && !showClaudeCard && !showCodexCard && showCopilotOff) {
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

  const visibleCount =
    (showCopilotCard ? 1 : 0) + (showClaudeCard ? 1 : 0) + (showCodexCard ? 1 : 0);
  const compact = visibleCount > 1;

  return (
    <div
      data-span="12"
      data-wide=""
      style={fullRowStyle}
      data-testid="connected-tools-grid"
      className="space-y-3"
    >
      <div
        className={cn(
          'grid grid-cols-1 gap-[18px]',
          visibleCount >= 2 && 'lg:grid-cols-2',
          visibleCount === 3 && 'xl:grid-cols-3',
        )}
      >
        {showCopilotCard ? (
          <CopilotCard
            enabled
            heading={copilotHeading}
            extensionVersions={extensionVersions}
            copy={copy}
            compact={compact}
          />
        ) : null}
        {showClaudeCard ? (
          <ClaudeCodeCard
            extensionVersions={extensionVersions}
            copy={copy}
            compact={compact}
          />
        ) : null}
        {showCodexCard ? (
          <CodexCard
            extensionVersions={extensionVersions}
            copy={copy}
            compact={compact}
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

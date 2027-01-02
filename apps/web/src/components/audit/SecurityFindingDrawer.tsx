import { useEffect, useRef, useState } from 'react';
import {
  describeSecurityFinding,
  formatClientSurfaceLabel,
  normalizeClientSurface,
  type ModelCatalogEntry,
  type SocAuditEvent,
  type SocCaseTriage,
  type SocTriageStatus,
} from '@agy/shared';
import { ExternalLink } from 'lucide-react';
import { getSocLogDetail, updateSocTriage, type SocAuditLookupHints } from '../../api/client';
import { useSession } from '../../session';
import { EXTERNAL_LINK_REL, safeHttpUrl } from '../../utils/url';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { ModelArmorVerdictTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { Chip } from '../ui/Chip';
import { FactList, LoadError, Skeleton } from '../ui/Page';
import { HighlightedRedactedText, buildModelNameMap, resolveFriendlyModelName } from './auditUtils';
import { TRIAGE_OPTIONS, auditOriginBadges, describeFindingEvent, triageLabel } from './securityText';

/** Neutral origin chips and calm note shown in the finding drawer for simulator tests and evaluations. */
export function SecurityFindingOriginNotice({
  item,
}: {
  item: Pick<SocAuditEvent, 'isTest' | 'isEval' | 'testActorEmail'>;
}) {
  const originBadges = auditOriginBadges(item);
  if (originBadges.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="audit-finding-origin-badges">
      <div className="flex flex-wrap items-center gap-1.5">
        {originBadges.map((badge) => (
          <Chip key={badge.kind} tone="plain" title={badge.label}>
            {badge.label}
          </Chip>
        ))}
      </div>
      <p className="text-caption text-muted">
        {item.isTest
          ? 'This record came from a policy simulator test call. It is labeled as a test and excluded from Inbox alerts and open case counts.'
          : 'This record came from an automated evaluation run. It is labeled as an evaluation and excluded from Inbox alerts and open case counts.'}
      </p>
    </div>
  );
}

/** Everything about one finding, with the redacted text and the review. Opens from `?item=`. */
export function SecurityFindingDrawer({
  auditId,
  hints,
  models,
  timeZone,
  onClose,
  onSaved,
}: {
  auditId: string | null;
  hints?: SocAuditLookupHints;
  models: readonly ModelCatalogEntry[];
  timeZone: string;
  onClose: () => void;
  onSaved: (auditId: string, triage: SocCaseTriage) => void;
}) {
  const { can, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const [round, setRound] = useState(0);
  const [detail, setDetail] = useState<SocAuditEvent | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [draftStatus, setDraftStatus] = useState<SocTriageStatus>('open');
  const [draftAssignee, setDraftAssignee] = useState('');
  const [draftTicketUrl, setDraftTicketUrl] = useState('');
  const [draftNote, setDraftNote] = useState('');
  const [savingTriage, setSavingTriage] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const hintsRef = useRef<SocAuditLookupHints | undefined>(hints);
  hintsRef.current = hints;
  const lastAuditIdRef = useRef<string | null>(auditId);
  const canTriage = can.canTriageSocAudit;
  const modelNames = buildModelNameMap(models);

  // Every reading of a finding is recorded by the server, so it is only asked for when it is opened.
  useEffect(() => {
    const switchedFinding = lastAuditIdRef.current !== auditId;
    lastAuditIdRef.current = auditId;

    if (!auditId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setSelectedTraceId(null);
      setDraftStatus('open');
      setDraftAssignee('');
      setDraftTicketUrl('');
      setDraftNote('');
      return;
    }

    if (switchedFinding) {
      setDetail(null);
      setSelectedTraceId(null);
      setDraftStatus('open');
      setDraftAssignee('');
      setDraftTicketUrl('');
      setDraftNote('');
    }

    const ctrl = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    getSocLogDetail(auditId, hintsRef.current, { signal: ctrl.signal })
      .then((full) => {
        if (ctrl.signal.aborted) return;
        setDetail(full);
        setDraftStatus(full.triage?.triageStatus ?? 'open');
        setDraftAssignee(full.triage?.assigneeEmail ?? '');
        setDraftTicketUrl(full.triage?.ticketUrl ?? '');
        setDraftNote(full.triage?.resolutionNote ?? '');
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Unable to load finding details.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoading(false);
      });
    return () => {
      ctrl.abort();
    };
  }, [auditId, round]);

  async function handleSaveTriage(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !canTriage) return;
    setSavingTriage(true);
    try {
      const updated = await updateSocTriage(
        detail.auditId,
        {
          triageStatus: draftStatus,
          assigneeEmail: draftAssignee.trim() || null,
          ticketUrl: draftTicketUrl.trim() || null,
          resolutionNote: draftNote.trim() || null,
        },
        {
          eventTs: detail.eventTs || hintsRef.current?.eventTs,
          buId: detail.buId ?? hintsRef.current?.buId,
          userEmail: detail.userEmail || hintsRef.current?.userEmail,
        },
      );
      setDetail((prev) => (prev ? { ...prev, triage: updated } : prev));
      onSaved(detail.auditId, updated);
      pushToast({
        variant: 'success',
        title: `Marked finding as ${triageLabel(draftStatus).label.toLowerCase()}`,
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save case status',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingTriage(false);
    }
  }

  const visibleDetail = detail && detail.auditId === auditId ? detail : null;
  const detailHeadline = visibleDetail ? describeFindingEvent(visibleDetail) : null;
  const originBadges = visibleDetail ? auditOriginBadges(visibleDetail) : [];
  const rawSurface = (visibleDetail as (SocAuditEvent & { clientSurface?: string | null }) | null)
    ?.clientSurface;
  const clientSurfaceLabel = rawSurface?.trim()
    ? normalizeClientSurface(rawSurface) === 'codex-vscode'
      ? 'Codex (VS Code)'
      : formatClientSurfaceLabel(rawSurface)
    : null;
  const safeTicketUrl = safeHttpUrl(visibleDetail?.triage?.ticketUrl);

  return (
    <>
      <SlideOverDrawer
        open={auditId !== null}
        onClose={() => {
          setSelectedTraceId(null);
          onClose();
        }}
        title={detailHeadline ? detailHeadline.title : 'Security finding'}
        subtitle={
          visibleDetail
            ? `${visibleDetail.userName ?? visibleDetail.userEmail} · ${formatHumanDateTime(visibleDetail.eventTs, timeZone)}`
            : 'Loading masked record…'
        }
        widthClass="max-w-2xl"
        testId="audit-finding-detail-drawer"
      >
        {(detailLoading || (auditId !== null && !visibleDetail && !detailError)) && !visibleDetail ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-44 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : detailError && !visibleDetail ? (
          <LoadError
            what="Finding details"
            detail={detailError}
            onRetry={() => setRound((n) => n + 1)}
          />
        ) : visibleDetail && detailHeadline ? (
          <div className="space-y-6">
            <SecurityFindingOriginNotice item={visibleDetail} />

            <p className="text-body text-mid">{detailHeadline.explanation}</p>

            <FactList
              items={[
                { label: 'User', value: <span title={visibleDetail.userEmail}>{visibleDetail.userName ?? visibleDetail.userEmail}</span> },
                ...(visibleDetail.userName ? [{ label: 'Email', value: visibleDetail.userEmail }] : []),
                ...(clientSurfaceLabel ? [{ label: 'App', value: clientSurfaceLabel }] : []),
                ...(originBadges.length > 0
                  ? [{ label: 'Call type', value: originBadges.map((badge) => badge.label).join(', ') }]
                  : []),
                { label: 'Model', value: resolveFriendlyModelName(visibleDetail.servedModel, modelNames) },
                { label: 'Outcome', value: <ModelArmorVerdictTag verdict={visibleDetail.modelArmorVerdict} /> },
                { label: 'Time', value: formatHumanDateTime(visibleDetail.eventTs, timeZone) },
                ...(visibleDetail.detectedFindings.length > 0
                  ? [
                      {
                        label: 'Detected types',
                        value: visibleDetail.detectedFindings
                          .map((code) => describeSecurityFinding(code).shortLabel)
                          .join(', '),
                      },
                    ]
                  : []),
              ]}
            />

            {visibleDetail.traceId ? (
              <div>
                <button
                  type="button"
                  onClick={() => setSelectedTraceId(visibleDetail.traceId)}
                  className="ledger-btn-secondary h-9"
                >
                  View request timeline
                </button>
              </div>
            ) : null}

            {/* Masked prompt & response */}
            <div className="space-y-4 border-t border-line pt-5">
              <div>
                <h3 className="text-small font-semibold text-ink">Masked prompt</h3>
                <div className="mt-1.5 max-h-60 overflow-auto rounded-lg border border-line bg-paper p-3 font-code text-caption leading-relaxed text-ink whitespace-pre-wrap">
                  <HighlightedRedactedText text={visibleDetail.redactedPromptJson} />
                </div>
              </div>
              <div>
                <h3 className="text-small font-semibold text-ink">Masked response</h3>
                <div className="mt-1.5 max-h-52 overflow-auto rounded-lg border border-line bg-paper p-3 font-code text-caption leading-relaxed text-ink whitespace-pre-wrap">
                  <HighlightedRedactedText text={visibleDetail.redactedResponseText} />
                </div>
              </div>
            </div>

            {/* Triage status and case notes */}
            <div className="space-y-4 border-t border-line pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-body font-semibold text-ink">Review status and case notes</h3>
                {safeTicketUrl ? (
                  <a
                    href={safeTicketUrl}
                    target="_blank"
                    rel={EXTERNAL_LINK_REL}
                    className="inline-flex items-center gap-1 text-small font-medium text-plot hover:underline"
                  >
                    Open ticket
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                ) : null}
              </div>

              {canTriage ? (
                <form onSubmit={handleSaveTriage} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="finding-triage-status" className="ledger-label">
                        Status
                      </label>
                      <select
                        id="finding-triage-status"
                        data-testid={`soc-triage-select-${visibleDetail.auditId}`}
                        value={draftStatus}
                        onChange={(e) => setDraftStatus(e.target.value as SocTriageStatus)}
                        className="ledger-input"
                      >
                        {TRIAGE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="finding-triage-assignee" className="ledger-label">
                        Assignee email (optional)
                      </label>
                      <input
                        id="finding-triage-assignee"
                        type="email"
                        placeholder="analyst@company.com"
                        value={draftAssignee}
                        onChange={(e) => setDraftAssignee(e.target.value)}
                        className="ledger-input"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="finding-triage-ticket" className="ledger-label">
                      Ticket link (optional)
                    </label>
                    <input
                      id="finding-triage-ticket"
                      type="url"
                      placeholder="https://issues.company.com/SEC-42"
                      value={draftTicketUrl}
                      onChange={(e) => setDraftTicketUrl(e.target.value)}
                      className="ledger-input font-code"
                    />
                  </div>

                  <div>
                    <label htmlFor="finding-triage-note" className="ledger-label">
                      Case notes (optional)
                    </label>
                    <textarea
                      id="finding-triage-note"
                      rows={3}
                      maxLength={2000}
                      placeholder="Record what was checked or why this case was closed."
                      value={draftNote}
                      onChange={(e) => setDraftNote(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    {visibleDetail.triage ? (
                      <p className="text-caption text-muted">
                        Last updated {formatHumanDateTime(visibleDetail.triage.updatedAt, timeZone)} by{' '}
                        {visibleDetail.triage.updatedBy}
                      </p>
                    ) : (
                      <span />
                    )}
                    <button
                      type="submit"
                      disabled={savingTriage}
                      className="ledger-btn-primary"
                    >
                      {savingTriage ? 'Saving…' : 'Save case notes'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="text-small text-muted">
                  Current status: {triageLabel(visibleDetail.triage?.triageStatus ?? 'open').label}.
                  {visibleDetail.triage?.resolutionNote ? ` Note: ${visibleDetail.triage.resolutionNote}` : ''}
                </p>
              )}
            </div>
          </div>
        ) : null}
      </SlideOverDrawer>
      <TraceWaterfallDrawer
        traceId={visibleDetail ? selectedTraceId : null}
        onClose={() => setSelectedTraceId(null)}
      />
    </>
  );
}

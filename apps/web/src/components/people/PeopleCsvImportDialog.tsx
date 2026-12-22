import { useEffect, useId, useRef, useState } from 'react';
import { Upload, X } from 'lucide-react';
import { importUsersCsv, type BulkCsvUserImportResponse } from '../../api/client';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface PeopleCsvImportDialogProps {
  open: boolean;
  sampleTeamId: string;
  onClose: () => void;
  onImported: () => void;
}

export function PeopleCsvImportDialog({
  open,
  sampleTeamId,
  onClose,
  onImported,
}: PeopleCsvImportDialogProps) {
  const { pushToast } = useToast();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const [csvText, setCsvText] = useState('');
  const [preview, setPreview] = useState<BulkCsvUserImportResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = previewing || importing;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    setCsvText('');
    setPreview(null);
    setError(null);
    setPreviewing(false);
    setImporting(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const field = panel?.querySelector<HTMLElement>('textarea, button:not([disabled])');
    (field ?? panel)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) {
        e.stopPropagation();
        closeRef.current();
      }
      if (e.key !== 'Tab' || !panel) return;
      const stops = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  function handleInsertSample() {
    setCsvText(
      [
        'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit',
        `alex.chen@company.example.com,Alex Chen,${sampleTeamId},developer,200,25`,
        `priya.patel@company.example.com,Priya Patel,${sampleTeamId},team_manager,350,40`,
      ].join('\n'),
    );
    setPreview(null);
    setError(null);
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setCsvText(content);
      setPreview(null);
      setError(null);
    } catch {
      setError('Could not read the chosen CSV file.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleDryRun() {
    if (!csvText.trim()) {
      setError('Paste CSV rows or choose a .csv file first.');
      return;
    }
    setError(null);
    setPreviewing(true);
    try {
      const res = await importUsersCsv(csvText, true);
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : 'Could not validate this CSV. Check the columns and try again.');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!csvText.trim()) return;
    setError(null);
    setImporting(true);
    try {
      const res = await importUsersCsv(csvText, false);
      pushToast({
        variant: res.errors.length > 0 ? 'warning' : 'success',
        title: `Imported ${pluralize(res.created + res.updated, 'person', 'people')}`,
        description:
          res.skipped > 0
            ? `${res.created} added, ${res.updated} updated, ${res.skipped} skipped.`
            : `${res.created} added and ${res.updated} updated. Caps are active right away.`,
      });
      onImported();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed. Try again.');
    } finally {
      setImporting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4 dark:bg-black/60"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="people-csv-import-modal"
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)] focus:outline-none"
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lead font-semibold text-ink">
              Import people from CSV
            </h2>
            <p className="mt-0.5 text-small text-muted">
              Columns:{' '}
              <code className="font-code text-caption text-mid">
                email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit
              </code>
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
            className="-mt-1 -mr-1 grid size-10 sm:size-8 shrink-0 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:opacity-50"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {error ? (
            <div
              role="alert"
              data-testid="csv-import-error"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => void handleFileChange(e)}
                className="hidden"
              />
              <button
                type="button"
                data-testid="btn-csv-upload-file"
                onClick={() => fileInputRef.current?.click()}
                className="ledger-btn-secondary"
              >
                <Upload className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                Choose CSV file
              </button>
              <button
                type="button"
                data-testid="btn-csv-insert-sample"
                onClick={handleInsertSample}
                className="text-small font-medium text-plot hover:underline"
              >
                Insert example rows
              </button>
            </div>
            <span className="text-caption text-muted">Up to 5,000 rows per import</span>
          </div>

          <div>
            <label htmlFor="csv-import-textarea" className="ledger-label">
              CSV rows
            </label>
            <textarea
              id="csv-import-textarea"
              data-testid="csv-import-textarea"
              rows={7}
              value={csvText}
              onChange={(e) => {
                setCsvText(e.target.value);
                setPreview(null);
              }}
              placeholder={
                'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit\nalex@company.com,Alex Chen,team-platform,developer,200,25'
              }
              className="ledger-input font-code text-caption leading-relaxed"
            />
          </div>

          {preview ? (
            <div
              data-testid="csv-import-preview"
              className="space-y-3 border-t border-line pt-4 text-small"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-body font-semibold text-ink">Preview</span>
                <span className="font-mono-tabular text-caption text-mid">
                  {pluralize(preview.totalRows, 'row')} checked
                </span>
              </div>

              <div className="grid grid-cols-3 gap-4 border-y border-line py-3">
                <div>
                  <p className="text-caption text-muted">Will add</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-positive">
                    {preview.created}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Will update</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-plot">
                    {preview.updated}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Skipped</p>
                  <p
                    className={cn(
                      'mt-0.5 font-mono-tabular text-title font-semibold',
                      preview.skipped > 0 ? 'text-status-alert' : 'text-ink',
                    )}
                  >
                    {preview.skipped}
                  </p>
                </div>
              </div>

              {preview.errors.length > 0 ? (
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-status-alert-border bg-status-alert-bg/40 p-3 text-caption">
                  {preview.errors.slice(0, 20).map((errItem, idx) => (
                    <p key={`${errItem.row}-${idx}`} className="text-status-alert">
                      Row {errItem.row}
                      {errItem.email ? ` (${errItem.email})` : ''}: {errItem.message}
                    </p>
                  ))}
                  {preview.errors.length > 20 ? (
                    <p className="text-muted">
                      And {preview.errors.length - 20} more skipped rows.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            id="btn-csv-dryrun"
            data-testid="btn-csv-dryrun"
            disabled={busy || !csvText.trim()}
            onClick={() => void handleDryRun()}
            className="ledger-btn-secondary"
          >
            {previewing ? 'Checking…' : 'Preview import'}
          </button>
          <button
            type="button"
            id="btn-csv-confirm-import"
            data-testid="btn-csv-confirm-import"
            disabled={busy || !preview || preview.created + preview.updated === 0}
            onClick={() => void handleApply()}
            className="ledger-btn-primary"
          >
            {importing
              ? 'Importing…'
              : preview
                ? `Import ${pluralize(preview.created + preview.updated, 'person', 'people')}`
                : 'Import'}
          </button>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { importUsersCsv, type BulkCsvUserImportResponse } from '../../api/client';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { SplitBar } from '../ui/Bars';
import { Dialog } from '../ui/Dialog';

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
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [csvText, setCsvText] = useState('');
  const [preview, setPreview] = useState<BulkCsvUserImportResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = previewing || importing;

  useEffect(() => {
    if (!open) return;
    setCsvText('');
    setPreview(null);
    setError(null);
    setPreviewing(false);
    setImporting(false);
  }, [open]);

  if (!open) return null;

  function handleInsertSample() {
    const teamPlaceholder = sampleTeamId || '<team-id>';
    setCsvText(
      [
        'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit',
        `alex.chen@example.com,Alex Chen,${teamPlaceholder},developer,,`,
        `priya.patel@example.com,Priya Patel,${teamPlaceholder},team_manager,,`,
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
            : `${res.created} added and ${res.updated} updated. Directory profiles are now active.`,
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
    <Dialog
      title="Import people from CSV"
      icon={Upload}
      size="lg"
      busy={busy}
      onClose={onClose}
      testId="people-csv-import-modal"
      footer={
        <>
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
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1">
          <p className="text-small text-muted">
            Required columns: <code className="font-code text-caption break-all text-mid">email,displayName,teamId,role</code>
            {' · '}Optional: <code className="font-code text-caption break-all text-mid">monthlyUsdLimit,dailyUsdLimit</code>
          </p>
          <p data-testid="csv-optional-caps-note" className="text-caption text-muted">
            Leave <code className="font-code">monthlyUsdLimit</code> and{' '}
            <code className="font-code">dailyUsdLimit</code> blank so new people inherit your
            company or team default allowance. Custom caps can be adjusted anytime in Budgets.
          </p>
        </div>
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
              `email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit\nalex@example.com,Alex Chen,${sampleTeamId || '<team-id>'},developer,,`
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

            <SplitBar
              label="Rows in this file"
              height={10}
              parts={[
                { id: 'add', label: 'To add', value: preview.created, color: 'var(--good-fill)', display: String(preview.created) },
                { id: 'update', label: 'To update', value: preview.updated, color: 'var(--viz-1)', display: String(preview.updated) },
                { id: 'skip', label: 'To skip', value: preview.skipped, color: 'var(--warn-fill)', display: String(preview.skipped) },
              ]}
            />
            <div className="grid grid-cols-3 gap-4">
              <div>
                <p className="text-caption text-muted">To add</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-positive">
                  {preview.created}
                </p>
              </div>
              <div>
                <p className="text-caption text-muted">To update</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-plot">
                  {preview.updated}
                </p>
              </div>
              <div>
                <p className="text-caption text-muted">To skip</p>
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
                    {pluralize(preview.errors.length - 20, 'additional skipped row')}.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

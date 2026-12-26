import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { describeRoutine, type InboxRoutine } from '@agy/shared';
import { closeRoutineFindings } from '../../api/inbox';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Finding } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { Dialog } from '../ui/Dialog';

/** Says how many findings of which kind will be closed, then closes them with one request. */
export function ClearRoutineDialog({ routine, seenAt, onClose, onDone }: { routine: InboxRoutine; seenAt: string; onClose: () => void; onDone: () => void }) {
  const { pushToast } = useToast();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      const res = await closeRoutineFindings({ seenAt, note: note.trim() || undefined });
      pushToast(
        res.items === 0
          ? { variant: 'info', title: 'Already closed', description: 'Another administrator already closed these findings.' }
          : { variant: 'success', title: `Closed ${res.items} routine ${res.items === 1 ? 'finding' : 'findings'}`, description: 'Recorded in the audit log.' },
      );
      onDone();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Unable to close findings', description: err instanceof Error ? err.message : 'Please try again.' });
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={`Close ${routine.items} routine ${routine.items === 1 ? 'finding' : 'findings'}?`}
      icon={ShieldCheck}
      busy={busy}
      onClose={onClose}
      testId="inbox-clear-routine-dialog"
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" disabled={busy} aria-busy={busy} onClick={() => void submit()} className="ledger-btn-primary">
            Close {routine.items}
          </button>
        </>
      }
    >
      <div className="space-y-4 pt-1">
        <Finding text={describeRoutine(routine.items, routine.records)} />
        <BarList
          label="Findings by kind"
          items={routine.types.map((t) => ({ id: t.code, label: t.label, value: t.items, display: t.items.toLocaleString('en-US'), color: colorFor('kind', 'security') }))}
        />
        <p className="pt-2.5 text-small text-mid">Blocked threats, budget requests, and limit alerts remain open.</p>
        <div>
          <label htmlFor="inbox-routine-note" className="ledger-label">
            Note for the audit log (optional)
          </label>
          <input id="inbox-routine-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} className="ledger-input" />
        </div>
      </div>
    </Dialog>
  );
}

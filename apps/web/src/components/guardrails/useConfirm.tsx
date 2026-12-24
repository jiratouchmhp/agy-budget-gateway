import { useState, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Dialog } from '../ui/Dialog';

interface Question {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

/** Asks before a choice that makes things less safe. */
export function useConfirm(): { ask: (q: Question) => void; dialog: ReactNode } {
  const [question, setQuestion] = useState<Question | null>(null);
  const close = () => setQuestion(null);
  return {
    ask: setQuestion,
    dialog: question ? (
      <Dialog
        title={question.title}
        icon={TriangleAlert}
        tone={question.danger ? 'bad' : 'warn'}
        onClose={close}
        testId="impact-confirmation-dialog"
        footer={
          <>
            <button type="button" onClick={close} className="ledger-btn-secondary">
              Cancel
            </button>
            <button
              type="button"
              data-testid="btn-impact-confirm-proceed"
              onClick={() => {
                close();
                question.onConfirm();
              }}
              className={question.danger ? 'ledger-btn-danger' : 'ledger-btn-secondary'}
            >
              {question.confirmLabel}
            </button>
          </>
        }
      >
        <p className="text-body text-mid">{question.body}</p>
      </Dialog>
    ) : null,
  };
}

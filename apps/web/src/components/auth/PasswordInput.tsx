import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { cn } from '../../utils/cn';

/** A password box with a button that shows what was typed. */
export function PasswordInput({
  id,
  showLabel,
  hideLabel,
  className,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'id'> & { id: string; showLabel: string; hideLabel: string }) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className="relative">
      <input
        {...rest}
        id={id}
        data-testid={id}
        type={shown ? 'text' : 'password'}
        className={cn('ledger-input pr-11', className)}
      />
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        aria-label={shown ? hideLabel : showLabel}
        className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r-[9px] text-muted transition-colors hover:text-ink focus-visible:-outline-offset-2"
      >
        <Icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}

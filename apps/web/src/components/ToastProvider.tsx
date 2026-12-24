import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { cn } from '../utils/cn';
import { IconTile } from './ui/Chip';
import type { Tone } from './ui/tones';

export type ToastVariant = 'success' | 'error' | 'warning' | 'info';

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const TOAST_LOOK: Record<ToastVariant, { icon: LucideIcon; tone: Tone }> = {
  success: { icon: Check, tone: 'good' },
  error: { icon: X, tone: 'bad' },
  warning: { icon: TriangleAlert, tone: 'warn' },
  info: { icon: Info, tone: 'blue' },
};

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);

  // Move toasts out of the bottom right while a dialog is open so they do not cover its primary button.
  useEffect(() => {
    if (toasts.length === 0) {
      setDialogOpen(false);
      return;
    }
    const check = () => setDialogOpen(Boolean(document.querySelector('[role="dialog"], [data-toast-clear-bottom]')));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.body, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [toasts.length > 0]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5200);
  }, []);

  const contextValue = useMemo(
    () => ({ pushToast, dismissToast }),
    [pushToast, dismissToast],
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <div
        id="global-toast-region"
        aria-live="polite"
        className={cn(
          'pointer-events-none fixed inset-x-4 z-[70] flex flex-col gap-2 sm:left-auto sm:right-5 sm:w-full sm:max-w-sm',
          dialogOpen ? 'top-4' : 'bottom-5',
        )}
      >
        <AnimatePresence initial={false}>
          {toasts.map((t) => {
            const look = TOAST_LOOK[t.variant];
            return (
              <motion.div
                key={t.id}
                data-testid={`toast-${t.variant}`}
                initial={{ opacity: 0, y: 12, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.98 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="pointer-events-auto flex items-start gap-3 rounded-2xl border border-line bg-card p-3 shadow-[var(--shadow-popover)]"
              >
                <IconTile icon={look.icon} tone={look.tone} size="sm" />
                <div className="min-w-0 flex-1 self-center">
                  <p className="text-small font-semibold text-ink-primary">{t.title}</p>
                  {t.description ? (
                    <p className="mt-0.5 text-small leading-relaxed text-ink-secondary">
                      {t.description}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  aria-label="Dismiss notification"
                  className="relative grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors before:absolute before:-inset-1.5 hover:bg-well hover:text-ink sm:before:hidden"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
}

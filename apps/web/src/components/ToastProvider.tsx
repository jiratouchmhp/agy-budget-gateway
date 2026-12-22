import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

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

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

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

  const variantConfig: Record<
    ToastVariant,
    { icon: React.ReactNode; barClass: string; iconClass: string }
  > = {
    success: {
      icon: <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />,
      barClass: 'border-l-positive',
      iconClass: 'text-positive',
    },
    error: {
      icon: <XCircle className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />,
      barClass: 'border-l-status-blocked',
      iconClass: 'text-status-blocked',
    },
    warning: {
      icon: <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />,
      barClass: 'border-l-status-alert',
      iconClass: 'text-status-alert',
    },
    info: {
      icon: <Info className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />,
      barClass: 'border-l-plot',
      iconClass: 'text-plot',
    },
  };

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
        className="pointer-events-none fixed inset-x-4 bottom-5 z-50 flex flex-col gap-2 sm:left-auto sm:right-5 sm:w-full sm:max-w-sm"
      >
        <AnimatePresence initial={false}>
          {toasts.map((t) => {
            const cfg = variantConfig[t.variant];
            return (
              <motion.div
                key={t.id}
                data-testid={`toast-${t.variant}`}
                initial={{ opacity: 0, y: 12, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.98 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className={`pointer-events-auto flex items-start gap-3 rounded-xl border border-line border-l-3 ${cfg.barClass} bg-card px-3.5 py-3 shadow-[var(--shadow-popover)]`}
              >
                <span className={`mt-0.5 ${cfg.iconClass}`}>{cfg.icon}</span>
                <div className="min-w-0 flex-1">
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
                  className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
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

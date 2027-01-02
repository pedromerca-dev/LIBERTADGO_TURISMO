import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, X } from 'lucide-react';

export type AdminToastType = 'success' | 'error' | 'warning' | 'info' | 'loading';

export interface AdminToastItem {
  id: string;
  type: AdminToastType;
  title?: string;
  message: string;
}

interface AdminToastContextValue {
  showSuccess: (message: string, title?: string) => string;
  showError: (message: string, title?: string) => string;
  showWarning: (message: string, title?: string) => string;
  showInfo: (message: string, title?: string) => string;
  showLoading: (message: string, title?: string) => string;
  updateToast: (id: string, next: { type: AdminToastType; message: string; title?: string }) => void;
  dismissToast: (id: string) => void;
}

const AdminToastContext = createContext<AdminToastContextValue | null>(null);

const AUTO_DISMISS_MS: Record<AdminToastType, number | null> = {
  success: 4500,
  info: 4500,
  warning: 6000,
  error: 7500,
  loading: null,
};

const MAX_VISIBLE_TOASTS = 4;

const INTERNAL_ERROR_PATTERN =
  /(postgres|postgresql|neon|sequelize|drizzle|stack\s*trace|secret|token|password|credential|r2_access_key|r2_secret|database_url|gemini|openai|anthropic|vertex|econnrefused|sqlstate|syntax error at or near)/i;

/**
 * Translates raw network or unexpected errors into safe, plain-Spanish copy
 * suitable for administrators without exposing internal infrastructure details.
 */
export function formatAdminErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : '';
  if (!raw) return fallback;

  if (
    /failed to fetch|networkerror|network request failed|load failed|err_internet_disconnected|err_connection/i.test(
      raw
    )
  ) {
    return 'Error de conexión. Verifica tu red e intenta nuevamente.';
  }

  if (/timeout|timed out|aborted/i.test(raw)) {
    return 'La solicitud tardó demasiado en responder. Intenta nuevamente.';
  }

  if (INTERNAL_ERROR_PATTERN.test(raw)) {
    return fallback;
  }

  return raw;
}

export const AdminToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<AdminToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());

  const clearTimer = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer]
  );

  const scheduleDismiss = useCallback(
    (id: string, type: AdminToastType) => {
      clearTimer(id);
      const duration = AUTO_DISMISS_MS[type];
      if (duration !== null) {
        const timer = window.setTimeout(() => {
          dismissToast(id);
        }, duration);
        timersRef.current.set(id, timer);
      }
    },
    [clearTimer, dismissToast]
  );

  const pushToast = useCallback(
    (type: AdminToastType, message: string, title?: string): string => {
      const normalizedMessage = message.trim();
      if (!normalizedMessage) return '';

      let resolvedId = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      setToasts((prev) => {
        // Prevent duplicate notifications with identical type and message.
        const existing = prev.find((t) => t.type === type && t.message === normalizedMessage);
        if (existing) {
          resolvedId = existing.id;
          return prev;
        }

        scheduleDismiss(resolvedId, type);

        const next = [...prev, { id: resolvedId, type, title, message: normalizedMessage }];
        if (next.length > MAX_VISIBLE_TOASTS) {
          const overflow = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
          for (const removed of overflow) {
            clearTimer(removed.id);
          }
          return next.slice(next.length - MAX_VISIBLE_TOASTS);
        }
        return next;
      });

      return resolvedId;
    },
    [clearTimer, scheduleDismiss]
  );

  const updateToast = useCallback(
    (id: string, next: { type: AdminToastType; message: string; title?: string }) => {
      if (!id) return;
      const normalizedMessage = next.message.trim();
      if (!normalizedMessage) {
        dismissToast(id);
        return;
      }

      setToasts((prev) => {
        const exists = prev.some((item) => item.id === id);
        if (!exists) {
          return [...prev, { id, type: next.type, message: normalizedMessage, title: next.title }];
        }
        return prev.map((item) =>
          item.id === id
            ? { ...item, type: next.type, message: normalizedMessage, title: next.title }
            : item
        );
      });
      scheduleDismiss(id, next.type);
    },
    [dismissToast, scheduleDismiss]
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const showSuccess = useCallback(
    (message: string, title?: string) => pushToast('success', message, title),
    [pushToast]
  );
  const showError = useCallback(
    (message: string, title?: string) => pushToast('error', message, title),
    [pushToast]
  );
  const showWarning = useCallback(
    (message: string, title?: string) => pushToast('warning', message, title),
    [pushToast]
  );
  const showInfo = useCallback(
    (message: string, title?: string) => pushToast('info', message, title),
    [pushToast]
  );
  const showLoading = useCallback(
    (message: string, title?: string) => pushToast('loading', message, title),
    [pushToast]
  );

  return (
    <AdminToastContext.Provider
      value={{
        showSuccess,
        showError,
        showWarning,
        showInfo,
        showLoading,
        updateToast,
        dismissToast,
      }}
    >
      {children}

      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-5 sm:bottom-5 sm:w-96 z-[80] flex flex-col gap-2 pointer-events-none"
        >
          {toasts.map((toast) => {
            const isError = toast.type === 'error';
            const isWarning = toast.type === 'warning';
            const isSuccess = toast.type === 'success';
            const isLoading = toast.type === 'loading';
            const containerClass = isError
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : isWarning
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : isSuccess
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-white border-slate-200 text-slate-800';

            return (
              <div
                key={toast.id}
                role={isError ? 'alert' : 'status'}
                className={`pointer-events-auto p-3.5 rounded-xl border shadow-lg flex items-start gap-2.5 text-xs ${containerClass}`}
              >
                {isLoading ? (
                  <Loader2 className="w-4 h-4 text-[#E85B49] animate-spin shrink-0 mt-0.5" />
                ) : isError ? (
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                ) : isWarning ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                ) : isSuccess ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <Info className="w-4 h-4 text-[#E85B49] shrink-0 mt-0.5" />
                )}

                <div className="flex-1 min-w-0 leading-relaxed">
                  {toast.title && <p className="font-bold text-slate-900 mb-0.5">{toast.title}</p>}
                  <p className="break-words">{toast.message}</p>
                </div>

                {!isLoading && (
                  <button
                    type="button"
                    onClick={() => dismissToast(toast.id)}
                    aria-label="Cerrar notificación"
                    className="p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </AdminToastContext.Provider>
  );
};

export function useAdminToast(): AdminToastContextValue {
  const ctx = useContext(AdminToastContext);
  if (!ctx) {
    throw new Error('useAdminToast debe utilizarse dentro de AdminToastProvider');
  }
  return ctx;
}

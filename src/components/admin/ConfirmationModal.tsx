import React, { useEffect, useId, useRef } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react';

export type ConfirmationVariant = 'normal' | 'warning' | 'danger';

export type ConfirmationOperationType =
  | 'create'
  | 'update'
  | 'publish'
  | 'status'
  | 'delete'
  | 'archive'
  | 'merge'
  | 'warning'
  | 'custom';

export interface ConfirmationModalProps {
  isOpen: boolean;
  title: string;
  description: string;
  operationType?: ConfirmationOperationType;
  recordName?: string;
  warningNote?: string;
  confirmText?: string;
  cancelText?: string;
  isLoading?: boolean;
  variant?: ConfirmationVariant;
  errorMessage?: string | null;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

const OPERATION_LABELS: Record<ConfirmationOperationType, string> = {
  create: 'Creación de registro',
  update: 'Actualización de registro',
  publish: 'Publicación',
  status: 'Cambio de estado',
  delete: 'Eliminación',
  archive: 'Archivo de registro',
  merge: 'Fusión de registros',
  warning: 'Acción importante',
  custom: 'Confirmación requerida',
};

function renderOperationIcon(operationType: ConfirmationOperationType, variant: ConfirmationVariant) {
  const colorClass =
    variant === 'danger'
      ? 'text-rose-600'
      : variant === 'warning'
      ? 'text-amber-600'
      : 'text-[#E85B49]';

  switch (operationType) {
    case 'create':
      return <Plus className={`w-4 h-4 ${colorClass}`} />;
    case 'update':
      return <Save className={`w-4 h-4 ${colorClass}`} />;
    case 'publish':
      return <CheckCircle2 className={`w-4 h-4 ${colorClass}`} />;
    case 'status':
      return <RefreshCw className={`w-4 h-4 ${colorClass}`} />;
    case 'delete':
      return <Trash2 className={`w-4 h-4 ${colorClass}`} />;
    case 'merge':
      return <GitMerge className={`w-4 h-4 ${colorClass}`} />;
    case 'archive':
    case 'warning':
    case 'custom':
    default:
      return <AlertTriangle className={`w-4 h-4 ${colorClass}`} />;
  }
}

export const ConfirmationModal: React.FC<ConfirmationModalProps> = ({
  isOpen,
  title,
  description,
  operationType = 'custom',
  recordName,
  warningNote,
  confirmText = 'Confirmar',
  cancelText = 'Cancelar',
  isLoading = false,
  variant = 'normal',
  errorMessage = null,
  onConfirm,
  onCancel,
}) => {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const confirmLockRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      confirmLockRef.current = false;
      if (previousFocusRef.current) {
        previousFocusRef.current.focus();
        previousFocusRef.current = null;
      }
      return;
    }

    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Move initial focus safely: Cancel for destructive actions, Confirm otherwise.
    const focusTimer = window.setTimeout(() => {
      if (variant === 'danger') {
        cancelBtnRef.current?.focus();
      } else {
        confirmBtnRef.current?.focus();
      }
    }, 0);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isLoading) {
        event.stopPropagation();
        onCancel();
        return;
      }

      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, isLoading, variant, onCancel]);

  if (!isOpen) return null;

  const handleConfirmClick = async () => {
    if (isLoading || confirmLockRef.current) return;
    confirmLockRef.current = true;
    try {
      await onConfirm();
    } finally {
      confirmLockRef.current = false;
    }
  };

  const handleBackdropClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !isLoading) {
      onCancel();
    }
  };

  const headerAccentClass =
    variant === 'danger'
      ? 'bg-rose-50 border-rose-200'
      : variant === 'warning'
      ? 'bg-amber-50 border-amber-200'
      : 'bg-slate-50 border-slate-200';

  const badgeClass =
    variant === 'danger'
      ? 'bg-rose-100 text-rose-800 border-rose-200'
      : variant === 'warning'
      ? 'bg-amber-100 text-amber-800 border-amber-200'
      : 'bg-[#E85B49]/10 text-[#c94a3a] border-[#E85B49]/25';

  const confirmBtnClass =
    variant === 'danger'
      ? 'bg-rose-600 hover:bg-rose-700 focus-visible:ring-rose-500 text-white'
      : variant === 'warning'
      ? 'bg-amber-600 hover:bg-amber-700 focus-visible:ring-amber-500 text-white'
      : 'bg-[#E85B49] hover:bg-[#d64f3e] focus-visible:ring-[#E85B49] text-white';

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={isLoading}
    >
      <div
        ref={dialogRef}
        className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden text-slate-800"
      >
        {/* Header */}
        <div className={`px-5 py-4 border-b flex items-start justify-between gap-3 ${headerAccentClass}`}>
          <div className="space-y-1 min-w-0">
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold uppercase tracking-wider ${badgeClass}`}
            >
              {renderOperationIcon(operationType, variant)}
              <span>{OPERATION_LABELS[operationType]}</span>
            </span>
            <h3 id={titleId} className="text-sm font-bold text-slate-900 leading-snug">
              {title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={isLoading}
            aria-label="Cerrar confirmación"
            className="p-1 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-white/70 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3">
          <p id={descriptionId} className="text-xs text-slate-600 leading-relaxed">
            {description}
          </p>

          {recordName && (
            <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                Registro afectado
              </span>
              <span className="font-bold text-slate-900 break-words">{recordName}</span>
            </div>
          )}

          {warningNote && (
            <div
              className={`p-2.5 rounded-lg border text-[11px] leading-relaxed flex items-start gap-2 ${
                variant === 'danger'
                  ? 'bg-rose-50 border-rose-200 text-rose-800'
                  : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              <AlertTriangle
                className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                  variant === 'danger' ? 'text-rose-600' : 'text-amber-600'
                }`}
              />
              <span>{warningNote}</span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="p-2.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-800 text-[11px] leading-relaxed"
            >
              {errorMessage}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            disabled={isLoading}
            className="w-full sm:w-auto px-3.5 py-2 bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
          >
            {cancelText}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            onClick={handleConfirmClick}
            disabled={isLoading}
            className={`w-full sm:w-auto px-4 py-2 rounded-lg text-xs font-bold shadow-sm cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 ${confirmBtnClass}`}
          >
            {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{isLoading ? 'Procesando...' : confirmText}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

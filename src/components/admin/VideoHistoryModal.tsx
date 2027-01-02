import React, { useState, useEffect, useCallback } from 'react';
import { X, History, User, RefreshCw, ArrowRight, AlertCircle, Lock } from 'lucide-react';
import { VideoModerationLog, ModerationStatus } from '../../types/creators.ts';
import { useAuth } from '../../context/AuthContext.tsx';

interface VideoHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  videoId: string;
  videoTitle: string;
}

const STATUS_LABELS: Record<ModerationStatus, string> = {
  APPROVED: 'Aprobado',
  PENDING: 'Pendiente',
  OBSERVED: 'Observado',
  REJECTED: 'Rechazado',
  HIDDEN: 'Oculto',
};

const statusBadgeColor = (status?: ModerationStatus | null) => {
  switch (status) {
    case 'APPROVED':
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    case 'PENDING':
      return 'bg-amber-100 text-amber-800 border-amber-200';
    case 'OBSERVED':
      return 'bg-yellow-100 text-yellow-800 border-yellow-200';
    case 'REJECTED':
      return 'bg-rose-100 text-rose-800 border-rose-200';
    case 'HIDDEN':
      return 'bg-slate-200 text-slate-700 border-slate-300';
    default:
      return 'bg-slate-100 text-slate-500 border-slate-200';
  }
};

const actionBadgeStyle = (action?: string) => {
  switch (action) {
    case 'CREATE':
      return 'bg-emerald-500/10 text-emerald-700 border-emerald-300';
    case 'APPROVE':
      return 'bg-green-500/10 text-green-700 border-green-300';
    case 'RESTORE':
      return 'bg-teal-500/10 text-teal-700 border-teal-300';
    case 'REJECT':
      return 'bg-rose-500/10 text-rose-700 border-rose-300';
    case 'OBSERVE':
      return 'bg-amber-500/10 text-amber-700 border-amber-300';
    case 'HIDE':
      return 'bg-slate-500/10 text-slate-700 border-slate-300';
    case 'UPDATE':
    default:
      return 'bg-sky-500/10 text-sky-700 border-sky-300';
  }
};

const actionLabels: Record<string, string> = {
  CREATE: 'REGISTRO DIRECTO',
  UPDATE: 'EDICIÓN',
  APPROVE: 'APROBADO',
  RESTORE: 'RESTAURADO',
  REJECT: 'RECHAZADO',
  OBSERVE: 'OBSERVADO',
  HIDE: 'OCULTADO',
};

const formatStatusLabel = (status?: ModerationStatus | null): string => {
  if (!status) return 'Desconocido';
  return STATUS_LABELS[status] || status;
};

export const VideoHistoryModal: React.FC<VideoHistoryModalProps> = ({
  isOpen,
  onClose,
  videoId,
  videoTitle,
}) => {
  const { token, user } = useAuth();
  const isAdmin = user?.role === 'ADMIN';
  const [logs, setLogs] = useState<VideoModerationLog[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async (signal?: AbortSignal) => {
    if (!videoId) return;
    setIsLoading(true);
    setError(null);
    try {
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`/api/admin/moderation/${videoId}/history`, {
        headers,
        credentials: 'include',
        signal,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudo cargar el historial de moderación.');
      }
      setLogs(Array.isArray(json.data) ? json.data : []);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      const msg = err instanceof Error ? err.message : 'Error de conexión al consultar el historial.';
      setError(msg);
      setLogs([]);
    } finally {
      if (!signal?.aborted) {
        setIsLoading(false);
      }
    }
  }, [videoId, token]);

  useEffect(() => {
    if (!isOpen || !videoId) return;
    const controller = new AbortController();
    loadHistory(controller.signal);
    return () => controller.abort();
  }, [isOpen, videoId, loadHistory]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Historial de moderación del video"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden text-slate-800">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between shrink-0 bg-slate-50">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#E85B49]/15 text-[#E85B49] flex items-center justify-center shrink-0">
              <History className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900">
                Historial de Moderación del Video
              </h3>
              <p className="text-xs text-slate-500 truncate max-w-md" title={`${videoTitle} (${videoId})`}>
                {videoTitle} • <span className="font-mono text-[10px]">{videoId}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar historial"
            className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-200 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {isLoading ? (
            <div className="py-12 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
              <span>Cargando historial de auditoría...</span>
            </div>
          ) : error ? (
            <div
              role="alert"
              className="py-10 px-6 text-center space-y-3 bg-rose-50/70 border border-rose-200 rounded-xl"
            >
              <AlertCircle className="w-8 h-8 text-rose-500 mx-auto" />
              <div className="space-y-1">
                <p className="text-xs font-bold text-rose-900">
                  No se pudo cargar el historial
                </p>
                <p className="text-xs text-rose-700 max-w-md mx-auto">
                  {error}
                </p>
              </div>
              <button
                type="button"
                onClick={() => loadHistory()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-white border border-rose-300 text-rose-700 hover:bg-rose-100 rounded-lg text-xs font-semibold cursor-pointer transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reintentar</span>
              </button>
            </div>
          ) : logs.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              No se han registrado acciones de moderación previas para este video.
            </div>
          ) : (
            <div className="relative border-l-2 border-slate-200 ml-4 space-y-6">
              {logs.map((log) => {
                const actionKey = log.action || 'UPDATE';
                const formattedDate = log.createdAt
                  ? new Date(log.createdAt).toLocaleString('es-PE', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })
                  : 'Fecha no registrada';
                return (
                  <div key={log.id} className="relative pl-6">
                    <div className="absolute -left-[9px] top-1.5 w-4 h-4 rounded-full bg-white border-2 border-[#E85B49]" />

                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-2.5 shadow-2xs">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center gap-2 text-[10px] flex-wrap">
                          <span className={`px-2 py-0.5 rounded font-bold border tracking-wider uppercase text-[9px] font-mono ${actionBadgeStyle(actionKey)}`}>
                            {actionLabels[actionKey] || actionKey}
                          </span>
                          {log.previousStatus ? (
                            <div className="flex items-center gap-1.5">
                              <span className={`px-2 py-0.5 rounded border font-semibold ${statusBadgeColor(log.previousStatus)}`}>
                                {formatStatusLabel(log.previousStatus)}
                              </span>
                              <ArrowRight className="w-3 h-3 text-slate-400" />
                              <span className={`px-2 py-0.5 rounded border font-semibold ${statusBadgeColor(log.newStatus)}`}>
                                {formatStatusLabel(log.newStatus)}
                              </span>
                            </div>
                          ) : (
                            <span className={`px-2 py-0.5 rounded border font-semibold ${statusBadgeColor(log.newStatus)}`}>
                              Estado: {formatStatusLabel(log.newStatus)}
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] text-slate-500 font-mono">
                          {formattedDate}
                        </span>
                      </div>

                      {log.changedFields && log.changedFields.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-slate-600">
                          <span className="font-semibold text-slate-700">Campos modificados:</span>
                          {log.changedFields.map((field) => (
                            <span
                              key={field}
                              className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 border border-sky-200 font-mono text-[10px]"
                            >
                              {field}
                            </span>
                          ))}
                        </div>
                      )}

                      {log.reason && (
                        <div className="text-xs text-slate-800 bg-white border border-slate-200 rounded-md px-3 py-2">
                          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-0.5">
                            Motivo
                          </span>
                          <p className="font-medium leading-relaxed break-words">{log.reason}</p>
                        </div>
                      )}

                      {isAdmin && log.internalNotes && (
                        <div className="text-[11px] bg-amber-50/70 border border-amber-200 rounded-md px-3 py-2 text-amber-900">
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-amber-700 mb-0.5">
                            <Lock className="w-3 h-3" />
                            Nota interna (solo administradores)
                          </span>
                          <p className="font-mono leading-relaxed break-words">{log.internalNotes}</p>
                        </div>
                      )}

                      <div className="flex items-center gap-1.5 text-[11px] text-slate-500 pt-1.5 border-t border-slate-200/70">
                        <User className="w-3 h-3 text-slate-400" />
                        <span>Responsable: <strong className="font-semibold text-slate-700">{log.adminName}</strong></span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
          <span className="text-[11px] text-slate-400">
            {!isLoading && !error && logs.length > 0 ? `${logs.length} ${logs.length === 1 ? 'registro' : 'registros'} de auditoría` : ''}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 rounded-lg text-xs font-semibold cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
};

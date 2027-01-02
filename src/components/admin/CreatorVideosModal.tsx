import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Video,
  Link2,
  Unlink,
  Search,
  RefreshCw,
  ExternalLink,
  AlertCircle,
  Check,
  AlertTriangle,
  EyeOff,
  ChevronLeft,
  ChevronRight,
  Info,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { CreatorProfile, ModerationStatus, VideoSubmission } from '../../types/creators.ts';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useAdminToast, formatAdminErrorMessage } from './AdminToastContext.tsx';

interface CreatorVideosModalProps {
  isOpen: boolean;
  onClose: () => void;
  creator: CreatorProfile;
  onRelationChanged: () => void;
}

const STATUS_BADGE_MAP: Record<ModerationStatus, { label: string; className: string }> = {
  APPROVED: { label: 'Aprobado', className: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  PENDING: { label: 'Pendiente', className: 'bg-amber-100 text-amber-800 border-amber-200' },
  OBSERVED: { label: 'Observado', className: 'bg-yellow-100 text-yellow-800 border-yellow-200' },
  REJECTED: { label: 'Rechazado', className: 'bg-rose-100 text-rose-800 border-rose-200' },
  HIDDEN: { label: 'Oculto', className: 'bg-slate-200 text-slate-700 border-slate-300' },
};

const EXTERNAL_PAGE_SIZE = 8;

export const CreatorVideosModal: React.FC<CreatorVideosModalProps> = ({
  isOpen,
  onClose,
  creator,
  onRelationChanged,
}) => {
  const { token } = useAuth();
  const { showSuccess, showError } = useAdminToast();

  const [activeTab, setActiveTab] = useState<'linked' | 'external'>('linked');

  // Linked videos state
  const [linkedVideos, setLinkedVideos] = useState<VideoSubmission[]>([]);
  const [approvedCount, setApprovedCount] = useState<number>(creator.totalApprovedVideos);
  const [isLoadingLinked, setIsLoadingLinked] = useState(true);
  const [linkedError, setLinkedError] = useState<string | null>(null);

  // External (unlinked) videos state
  const [externalVideos, setExternalVideos] = useState<VideoSubmission[]>([]);
  const [externalSearch, setExternalSearch] = useState('');
  const [debouncedExternalSearch, setDebouncedExternalSearch] = useState('');
  const [externalPage, setExternalPage] = useState(1);
  const [externalTotal, setExternalTotal] = useState(0);
  const [externalTotalPages, setExternalTotalPages] = useState(1);
  const [isLoadingExternal, setIsLoadingExternal] = useState(false);
  const [externalError, setExternalError] = useState<string | null>(null);

  // Thumbnail fallback tracking
  const [failedThumbs, setFailedThumbs] = useState<Set<string>>(() => new Set());

  // Confirmation modal state
  const [confirmAction, setConfirmAction] = useState<{
    type: 'link' | 'unlink';
    video: VideoSubmission;
    error: string | null;
  } | null>(null);
  const [isMutating, setIsMutating] = useState(false);
  const mutationLockRef = useRef(false);

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    return headers;
  }, [token]);

  const fetchLinkedVideos = useCallback(async () => {
    if (!creator.id) return;
    setIsLoadingLinked(true);
    setLinkedError(null);
    try {
      const res = await fetch(`/api/admin/creators/${encodeURIComponent(creator.id)}/videos`, {
        headers: authHeaders(),
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudieron cargar los videos asociados.');
      }
      const list = Array.isArray(json.data) ? json.data : [];
      setLinkedVideos(list);
      setApprovedCount(
        typeof json.approvedCount === 'number'
          ? json.approvedCount
          : list.filter((v: VideoSubmission) => v.status === 'APPROVED').length
      );
    } catch (err) {
      setLinkedError(formatAdminErrorMessage(err, 'No se pudieron consultar los videos asociados.'));
    } finally {
      setIsLoadingLinked(false);
    }
  }, [creator.id, authHeaders]);

  const fetchExternalVideos = useCallback(async () => {
    setIsLoadingExternal(true);
    setExternalError(null);
    try {
      const params = new URLSearchParams();
      params.set('hasCreator', 'external');
      params.set('status', 'ALL');
      params.set('page', String(externalPage));
      params.set('limit', String(EXTERNAL_PAGE_SIZE));
      if (debouncedExternalSearch) {
        params.set('q', debouncedExternalSearch);
      }
      const res = await fetch(`/api/admin/moderation/queue?${params.toString()}`, {
        headers: authHeaders(),
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudieron cargar los videos externos.');
      }
      setExternalVideos(Array.isArray(json.data) ? json.data : []);
      setExternalTotal(typeof json.total === 'number' ? json.total : 0);
      setExternalTotalPages(typeof json.totalPages === 'number' ? Math.max(1, json.totalPages) : 1);
    } catch (err) {
      setExternalError(formatAdminErrorMessage(err, 'No se pudieron consultar los videos externos.'));
    } finally {
      setIsLoadingExternal(false);
    }
  }, [externalPage, debouncedExternalSearch, authHeaders]);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('linked');
    setExternalSearch('');
    setDebouncedExternalSearch('');
    setExternalPage(1);
    setConfirmAction(null);
    setFailedThumbs(new Set());
    fetchLinkedVideos();
  }, [isOpen, creator.id, fetchLinkedVideos]);

  useEffect(() => {
    if (!isOpen || activeTab !== 'external') return;
    fetchExternalVideos();
  }, [isOpen, activeTab, fetchExternalVideos]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      setDebouncedExternalSearch((prev) => {
        const next = externalSearch.trim();
        if (prev !== next) setExternalPage(1);
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [isOpen, externalSearch]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isMutating && !confirmAction) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isMutating, confirmAction, onClose]);

  const executeConfirmedAction = async () => {
    if (!confirmAction || isMutating || mutationLockRef.current) return;
    mutationLockRef.current = true;
    setIsMutating(true);
    setConfirmAction((prev) => (prev ? { ...prev, error: null } : null));

    const { type, video } = confirmAction;
    try {
      const endpoint = `/api/admin/creators/${encodeURIComponent(creator.id)}/videos/${encodeURIComponent(video.id)}/link`;
      const method = type === 'link' ? 'POST' : 'DELETE';
      const res = await fetch(endpoint, {
        method,
        headers: authHeaders(),
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(
          json?.error ||
            (type === 'link'
              ? 'No se pudo vincular el video al creador.'
              : 'No se pudo desvincular el video del creador.')
        );
      }

      showSuccess(
        json?.message ||
          (type === 'link'
            ? `Video vinculado manualmente a @${creator.handle}.`
            : `Video desvinculado de @${creator.handle}.`)
      );
      setConfirmAction(null);
      await Promise.all([fetchLinkedVideos(), fetchExternalVideos()]);
      onRelationChanged();
    } catch (err) {
      const msg = formatAdminErrorMessage(err, 'No se pudo completar la operación.');
      setConfirmAction((prev) => (prev ? { ...prev, error: msg } : null));
      showError(msg, type === 'link' ? 'Error al vincular video' : 'Error al desvincular video');
    } finally {
      setIsMutating(false);
      mutationLockRef.current = false;
    }
  };

  if (!isOpen) return null;

  const renderThumbnail = (video: VideoSubmission) => {
    const showImg = Boolean(video.thumbnailUrl) && !failedThumbs.has(video.id);
    if (showImg) {
      return (
        <img
          src={video.thumbnailUrl || undefined}
          alt={video.title}
          className="w-16 h-12 rounded-lg object-cover border border-slate-200 shrink-0 bg-slate-100"
          onError={() => setFailedThumbs((prev) => new Set(prev).add(video.id))}
        />
      );
    }
    return (
      <div className="w-16 h-12 rounded-lg bg-slate-100 border border-slate-200 shrink-0 flex items-center justify-center text-slate-400">
        <Video className="w-4 h-4" />
      </div>
    );
  };

  const renderStatusBadge = (status: ModerationStatus) => {
    const meta = STATUS_BADGE_MAP[status] || STATUS_BADGE_MAP.PENDING;
    return (
      <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold border inline-flex items-center gap-1 ${meta.className}`}>
        {status === 'APPROVED' && <Check className="w-2.5 h-2.5" />}
        {status === 'PENDING' && <AlertTriangle className="w-2.5 h-2.5" />}
        {status === 'HIDDEN' && <EyeOff className="w-2.5 h-2.5" />}
        {meta.label}
      </span>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isMutating && !confirmAction) {
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden text-slate-800">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 border-b border-slate-800 flex items-center justify-between text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#E85B49] flex items-center justify-center shrink-0">
              <Video className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold truncate">
                Videos de {creator.displayName} (@{creator.handle})
              </h3>
              <p className="text-[11px] text-slate-400">
                {linkedVideos.length} asociados en total &bull; {approvedCount} aprobados (contador de solo lectura)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isMutating}
            className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            title="Cerrar modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-6 pt-3 pb-0 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-3 flex-wrap shrink-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('linked')}
              className={`px-3.5 py-2 text-xs font-semibold border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'linked'
                  ? 'border-[#E85B49] text-[#E85B49]'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>Asociados ({linkedVideos.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('external')}
              className={`px-3.5 py-2 text-xs font-semibold border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'external'
                  ? 'border-[#E85B49] text-[#E85B49]'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
              <span>Vincular video externo{externalTotal > 0 ? ` (${externalTotal})` : ''}</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => (activeTab === 'linked' ? fetchLinkedVideos() : fetchExternalVideos())}
            className="mb-2 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 bg-white border border-slate-200 rounded-lg inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${isLoadingLinked || isLoadingExternal ? 'animate-spin' : ''}`} />
            <span>Actualizar</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {activeTab === 'linked' ? (
            <>
              {isLoadingLinked ? (
                <div className="py-12 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
                  <span>Cargando videos asociados...</span>
                </div>
              ) : linkedError ? (
                <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-3 text-rose-800 text-xs">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="flex-1 space-y-2">
                    <p className="font-semibold">Error al consultar videos asociados</p>
                    <p className="text-rose-700">{linkedError}</p>
                    <button
                      type="button"
                      onClick={fetchLinkedVideos}
                      className="px-3 py-1 bg-white border border-rose-300 rounded-lg text-[11px] font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
                    >
                      Reintentar
                    </button>
                  </div>
                </div>
              ) : linkedVideos.length === 0 ? (
                <div className="py-12 text-center space-y-3 border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
                  <Video className="w-7 h-7 text-slate-300 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-xs font-semibold text-slate-700">
                      Este creador todavía no tiene videos vinculados.
                    </p>
                    <p className="text-[11px] text-slate-500 max-w-sm mx-auto">
                      Puedes revisar los videos externos registrados y vincularlos manualmente uno por uno desde la pestaña «Vincular video externo».
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('external')}
                    className="px-3.5 py-1.5 bg-[#E85B49] hover:bg-[#d64f3e] text-white rounded-lg text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5"
                  >
                    <Link2 className="w-3.5 h-3.5" />
                    <span>Buscar videos externos</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {linkedVideos.map((video) => (
                    <div
                      key={video.id}
                      className="p-3.5 rounded-xl border border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center gap-3 hover:border-slate-300 transition-colors"
                    >
                      {renderThumbnail(video)}
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          {renderStatusBadge(video.status)}
                          <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-slate-100 text-slate-600 border border-slate-200">
                            {video.platform}
                          </span>
                          <span className="text-[10px] font-mono text-slate-400 truncate">
                            {video.externalVideoId}
                          </span>
                        </div>
                        <p className="text-xs font-bold text-slate-900 truncate">{video.title}</p>
                        <div className="flex items-center gap-3 text-[11px] text-slate-500">
                          {video.localityId && <span className="capitalize">{video.localityId}</span>}
                          <a
                            href={video.videoUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[#E85B49] hover:underline font-medium"
                          >
                            <span>Ver original</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setConfirmAction({ type: 'unlink', video, error: null })}
                        disabled={isMutating}
                        className="px-3 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        <Unlink className="w-3.5 h-3.5" />
                        <span>Desvincular</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="space-y-4">
              <div className="p-3 bg-sky-50 border border-sky-200 rounded-xl flex items-start gap-2.5 text-[11px] text-sky-900">
                <Info className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                <p className="leading-relaxed">
                  La vinculación es <strong>exclusivamente manual</strong>. RiyMo no asigna videos automáticamente por coincidencia de handle: verifica cada enlace original antes de confirmar la vinculación.
                </p>
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={externalSearch}
                  onChange={(e) => setExternalSearch(e.target.value)}
                  placeholder="Buscar videos externos por título, @handle o ID..."
                  className="w-full pl-9 pr-8 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] focus:bg-white"
                />
                {externalSearch && (
                  <button
                    type="button"
                    onClick={() => setExternalSearch('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    title="Limpiar búsqueda"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {isLoadingExternal ? (
                <div className="py-10 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
                  <span>Buscando videos externos sin creador vinculado...</span>
                </div>
              ) : externalError ? (
                <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-3 text-rose-800 text-xs">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="flex-1 space-y-2">
                    <p className="font-semibold">Error al consultar videos externos</p>
                    <p className="text-rose-700">{externalError}</p>
                    <button
                      type="button"
                      onClick={fetchExternalVideos}
                      className="px-3 py-1 bg-white border border-rose-300 rounded-lg text-[11px] font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
                    >
                      Reintentar
                    </button>
                  </div>
                </div>
              ) : externalVideos.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400 border border-dashed border-slate-200 rounded-xl">
                  No se encontraron videos externos sin vincular para el filtro actual.
                </div>
              ) : (
                <div className="space-y-3">
                  {externalVideos.map((video) => {
                    const extHandle = video.externalCreatorHandle?.replace(/^@+/, '') || null;
                    const matchesHandleHint =
                      extHandle !== null && extHandle.toLowerCase() === creator.handle.toLowerCase();

                    return (
                      <div
                        key={video.id}
                        className="p-3.5 rounded-xl border border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center gap-3 hover:border-slate-300 transition-colors"
                      >
                        {renderThumbnail(video)}
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            {renderStatusBadge(video.status)}
                            <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-slate-100 text-slate-600 border border-slate-200">
                              {video.platform}
                            </span>
                            {extHandle && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-50 text-slate-700 border border-slate-200">
                                autor externo: @{extHandle}
                              </span>
                            )}
                            {matchesHandleHint && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                                Handle coincidente (verificar manualmente)
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-bold text-slate-900 truncate">{video.title}</p>
                          <div className="flex items-center gap-3 text-[11px] text-slate-500">
                            {video.externalCreatorDisplayName && (
                              <span className="truncate">{video.externalCreatorDisplayName}</span>
                            )}
                            <a
                              href={video.videoUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[#E85B49] hover:underline font-medium shrink-0"
                            >
                              <span>Revisar video</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setConfirmAction({ type: 'link', video, error: null })}
                          disabled={isMutating}
                          className="px-3 py-1.5 text-xs font-semibold text-white bg-[#E85B49] hover:bg-[#d64f3e] rounded-lg inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                        >
                          <Link2 className="w-3.5 h-3.5" />
                          <span>Vincular</span>
                        </button>
                      </div>
                    );
                  })}

                  {externalTotalPages > 1 && (
                    <div className="pt-2 flex items-center justify-between text-xs text-slate-600">
                      <span>
                        Página {externalPage} de {externalTotalPages} ({externalTotal} externos)
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setExternalPage((p) => Math.max(1, p - 1))}
                          disabled={externalPage <= 1 || isLoadingExternal}
                          className="px-2.5 py-1 border border-slate-200 rounded-lg bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                        >
                          <ChevronLeft className="w-3.5 h-3.5" />
                          <span>Anterior</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setExternalPage((p) => Math.min(externalTotalPages, p + 1))}
                          disabled={externalPage >= externalTotalPages || isLoadingExternal}
                          className="px-2.5 py-1 border border-slate-200 rounded-lg bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                        >
                          <span>Siguiente</span>
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between shrink-0">
          <span className="text-[11px] text-slate-500">
            El contador de videos aprobados se actualiza transaccionalmente al vincular o desvincular.
          </span>
          <button
            type="button"
            onClick={onClose}
            disabled={isMutating}
            className="px-4 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      </div>

      <ConfirmationModal
        isOpen={Boolean(confirmAction)}
        title={
          confirmAction?.type === 'link'
            ? 'Confirmar vinculación manual de video'
            : 'Confirmar desvinculación de video'
        }
        description={
          confirmAction?.type === 'link'
            ? `El video seleccionado se vinculará manualmente al perfil @${creator.handle}. Si está aprobado, el contador de videos aprobados del creador se actualizará automáticamente.`
            : `El video dejará de estar vinculado al perfil @${creator.handle} y volverá a figurar como externo. El video NO se elimina y mantiene su estado de moderación.`
        }
        operationType="update"
        recordName={confirmAction?.video.title || ''}
        confirmText={confirmAction?.type === 'link' ? 'Sí, vincular video' : 'Sí, desvincular'}
        cancelText="Cancelar"
        variant={confirmAction?.type === 'link' ? 'normal' : 'warning'}
        isLoading={isMutating}
        errorMessage={confirmAction?.error}
        onConfirm={executeConfirmedAction}
        onCancel={() => {
          if (!isMutating) setConfirmAction(null);
        }}
      />
    </div>
  );
};

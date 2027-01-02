import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Video,
  Check,
  X,
  RefreshCw,
  ExternalLink,
  Shield,
  Plus,
  Search,
  Edit2,
  History,
  User,
  MapPin,
  Users,
  EyeOff,
  AlertTriangle,
  PlaySquare,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  Lock,
  Calendar,
  BadgeCheck,
  Filter,
  ArrowUpDown,
  Eye,
  Link2,
  UserX,
  UserCheck,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { VideoSubmission, ModerationStatus, CreatorProfile } from '../../types/creators.ts';
import { Place } from '../../types/catalog.ts';
import { LA_LIBERTAD_LOCALITIES } from '../../types/geo.ts';
import { VideoEditorModal } from './VideoEditorModal.tsx';
import { CreatorEditorModal } from './CreatorEditorModal.tsx';
import { VideoHistoryModal } from './VideoHistoryModal.tsx';
import { CreatorHistoryModal } from './CreatorHistoryModal.tsx';
import { CreatorVideosModal } from './CreatorVideosModal.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useAdminToast, formatAdminErrorMessage } from './AdminToastContext.tsx';

interface AdminUserOption {
  id: string;
  email: string;
  name: string;
}

interface CreatorSummaryStats {
  total: number;
  publicCount: number;
  hiddenCount: number;
  verifiedCount: number;
  linkedUserCount: number;
  withApprovedVideosCount: number;
  withoutAvatarCount: number;
}

const EMPTY_CREATOR_SUMMARY: CreatorSummaryStats = {
  total: 0,
  publicCount: 0,
  hiddenCount: 0,
  verifiedCount: 0,
  linkedUserCount: 0,
  withApprovedVideosCount: 0,
  withoutAvatarCount: 0,
};

const CREATORS_PAGE_SIZE = 12;

type CreatorSortBy = 'totalApprovedVideos' | 'displayName' | 'createdAt' | 'updatedAt';

interface EnrichedVideoSubmission extends VideoSubmission {
  places?: Place[];
}

interface ModerationCounts {
  ALL: number;
  PENDING: number;
  APPROVED: number;
  OBSERVED: number;
  REJECTED: number;
  HIDDEN: number;
}

const EMPTY_COUNTS: ModerationCounts = {
  ALL: 0,
  PENDING: 0,
  APPROVED: 0,
  OBSERVED: 0,
  REJECTED: 0,
  HIDDEN: 0,
};

const PAGE_SIZE = 12;

const VIDEO_CATEGORY_OPTIONS = [
  { id: 'ALL', name: 'Todas' },
  { id: 'restaurantes', name: 'Restaurantes' },
  { id: 'gastronomia', name: 'Gastronomía' },
  { id: 'arqueologia', name: 'Arqueología' },
  { id: 'playas', name: 'Playas y Surf' },
  { id: 'hoteles', name: 'Hoteles' },
  { id: 'cafeterias', name: 'Cafeterías' },
  { id: 'cultura', name: 'Cultura' },
  { id: 'museos', name: 'Museos' },
  { id: 'naturaleza', name: 'Naturaleza' },
  { id: 'artesania', name: 'Artesanía' },
  { id: 'aventura', name: 'Aventura' },
  { id: 'atractivos', name: 'Atractivos' },
];

const LOCALITY_LABEL_MAP = new Map<string, string>(
  LA_LIBERTAD_LOCALITIES.map((loc) => [loc.id, loc.name])
);

const STATUS_LABELS: Record<ModerationStatus, string> = {
  APPROVED: 'Aprobado',
  PENDING: 'Pendiente',
  OBSERVED: 'Observado',
  REJECTED: 'Rechazado',
  HIDDEN: 'Oculto',
};

type QueueModerationAction = 'APPROVE' | 'OBSERVE' | 'REJECT' | 'HIDE' | 'RESTORE';

const ACTION_SUCCESS_LABELS: Record<QueueModerationAction, string> = {
  APPROVE: 'Video aprobado y publicado correctamente.',
  OBSERVE: 'Video marcado como observado.',
  REJECT: 'Video rechazado correctamente.',
  HIDE: 'Video ocultado del catálogo público.',
  RESTORE: 'Video restaurado y visible nuevamente en el catálogo público.',
};

interface ModerationDialogState {
  isOpen: boolean;
  videoId: string;
  videoTitle: string;
  error: string | null;
}

const CLOSED_DIALOG: ModerationDialogState = {
  isOpen: false,
  videoId: '',
  videoTitle: '',
  error: null,
};

function formatRegistrationDate(raw?: string | null): string {
  if (!raw) return 'Sin fecha';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Sin fecha';
  return date.toLocaleDateString('es-PE', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export const AdminCreatorModerationView: React.FC = () => {
  const { token } = useAuth();
  const { showSuccess, showError, showWarning } = useAdminToast();
  const [activeTab, setActiveTab] = useState<'videos' | 'creators'>('videos');

  // Paginated videos state
  const [videos, setVideos] = useState<EnrichedVideoSubmission[]>([]);
  const [countsByStatus, setCountsByStatus] = useState<ModerationCounts>(EMPTY_COUNTS);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [isLoadingVideos, setIsLoadingVideos] = useState(true);
  const [videosError, setVideosError] = useState<string | null>(null);
  const [failedThumbs, setFailedThumbs] = useState<Set<string>>(() => new Set());

  // Video filters
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [platformFilter, setPlatformFilter] = useState<string>('ALL');
  const [localityFilter, setLocalityFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [creatorLinkFilter, setCreatorLinkFilter] = useState<'all' | 'linked' | 'external'>('all');
  const [thumbnailFilter, setThumbnailFilter] = useState<'all' | 'with' | 'without'>('all');
  const [videoSearchQuery, setVideoSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Creators state (paginated directory + separate selector options for P1 VideoEditorModal)
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [creators, setCreators] = useState<CreatorProfile[]>([]);
  const [creatorOptions, setCreatorOptions] = useState<CreatorProfile[]>([]);
  const [creatorSummary, setCreatorSummary] = useState<CreatorSummaryStats>(EMPTY_CREATOR_SUMMARY);
  const [creatorsTotal, setCreatorsTotal] = useState(0);
  const [creatorsTotalPages, setCreatorsTotalPages] = useState(1);
  const [creatorsPage, setCreatorsPage] = useState(1);
  const [creatorsError, setCreatorsError] = useState<string | null>(null);
  const [isLoadingCreators, setIsLoadingCreators] = useState(true);
  const [failedAvatars, setFailedAvatars] = useState<Set<string>>(() => new Set());
  const [adminUsers, setAdminUsers] = useState<AdminUserOption[]>([]);

  // Creator filters & sorting
  const [creatorSearchQuery, setCreatorSearchQuery] = useState('');
  const [debouncedCreatorSearch, setDebouncedCreatorSearch] = useState('');
  const [creatorPlatformFilter, setCreatorPlatformFilter] = useState<string>('ALL');
  const [creatorVerifiedFilter, setCreatorVerifiedFilter] = useState<'all' | 'true' | 'false'>('all');
  const [creatorVisibilityFilter, setCreatorVisibilityFilter] = useState<'all' | 'true' | 'false'>('all');
  const [creatorAvatarFilter, setCreatorAvatarFilter] = useState<'all' | 'with' | 'without'>('all');
  const [creatorUserLinkFilter, setCreatorUserLinkFilter] = useState<'all' | 'linked' | 'independent'>('all');
  const [creatorApprovedFilter, setCreatorApprovedFilter] = useState<'all' | 'with' | 'without'>('all');
  const [creatorSortBy, setCreatorSortBy] = useState<CreatorSortBy>('totalApprovedVideos');
  const [creatorSortOrder, setCreatorSortOrder] = useState<'asc' | 'desc'>('desc');

  // Modals
  const [isVideoModalOpen, setIsVideoModalOpen] = useState(false);
  const [editingVideo, setEditingVideo] = useState<VideoSubmission | undefined>(undefined);
  const [isCreatorModalOpen, setIsCreatorModalOpen] = useState(false);
  const [editingCreator, setEditingCreator] = useState<CreatorProfile | undefined>(undefined);
  const [historyVideo, setHistoryVideo] = useState<{ id: string; title: string } | null>(null);
  const [historyCreator, setHistoryCreator] = useState<{ id: string; handle: string; name?: string } | null>(null);
  const [videosCreator, setVideosCreator] = useState<CreatorProfile | null>(null);
  const [actionModal, setActionModal] = useState<{
    isOpen: boolean;
    videoId: string;
    videoTitle: string;
    action: 'OBSERVE' | 'REJECT' | 'HIDE';
    title: string;
    reason: string;
    internalNotes: string;
    error: string | null;
  }>({
    isOpen: false,
    videoId: '',
    videoTitle: '',
    action: 'OBSERVE',
    title: '',
    reason: '',
    internalNotes: '',
    error: null,
  });
  const [visibilityDialog, setVisibilityDialog] = useState<{
    isOpen: boolean;
    creatorId: string;
    creatorHandle: string;
    creatorName: string;
    targetStatus: boolean;
  }>({
    isOpen: false,
    creatorId: '',
    creatorHandle: '',
    creatorName: '',
    targetStatus: true,
  });
  const [verifyDialog, setVerifyDialog] = useState<{
    isOpen: boolean;
    creatorId: string;
    creatorHandle: string;
    creatorName: string;
    targetStatus: boolean;
  }>({
    isOpen: false,
    creatorId: '',
    creatorHandle: '',
    creatorName: '',
    targetStatus: true,
  });
  const [isTogglingVisibility, setIsTogglingVisibility] = useState(false);
  const [isTogglingVerify, setIsTogglingVerify] = useState(false);
  const [approveDialog, setApproveDialog] = useState<ModerationDialogState>(CLOSED_DIALOG);
  const [restoreDialog, setRestoreDialog] = useState<ModerationDialogState>(CLOSED_DIALOG);

  const visibilityLockRef = useRef(false);
  const verifyLockRef = useRef(false);
  const moderationLockRef = useRef(false);
  const videosAbortRef = useRef<AbortController | null>(null);
  const creatorsAbortRef = useRef<AbortController | null>(null);

  // Debounce video search input and reset to page 1 when search changes
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch((prev) => {
        const next = videoSearchQuery.trim();
        if (prev !== next) setPage(1);
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [videoSearchQuery]);

  // Debounce creator search input and reset to page 1 when search changes
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedCreatorSearch((prev) => {
        const next = creatorSearchQuery.trim();
        if (prev !== next) setCreatorsPage(1);
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [creatorSearchQuery]);

  // Escape handler for reason/notes actionModal
  useEffect(() => {
    if (!actionModal.isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && processingId !== actionModal.videoId) {
        setActionModal((prev) => ({ ...prev, isOpen: false, error: null }));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [actionModal.isOpen, actionModal.videoId, processingId]);

  const handleToggleCreatorVisibility = async () => {
    if (isTogglingVisibility || visibilityLockRef.current) return;
    visibilityLockRef.current = true;
    setIsTogglingVisibility(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`/api/admin/creators/${visibilityDialog.creatorId}`, {
        method: 'PUT',
        credentials: 'include',
        headers,
        body: JSON.stringify({ isPublic: visibilityDialog.targetStatus }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) throw new Error(json?.error || 'Error al actualizar visibilidad del creador');
      const { creatorHandle, targetStatus } = visibilityDialog;
      setVisibilityDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
      if (json?.auditPersisted === false && json?.auditWarning) {
        showWarning(json.auditWarning, 'Visibilidad actualizada sin auditoría persistente');
      } else {
        showSuccess(
          targetStatus
            ? `El perfil @${creatorHandle} ahora es público en el directorio.`
            : `El perfil @${creatorHandle} quedó oculto del directorio público.`
        );
      }
      void fetchCreators();
      void fetchCreatorOptions();
    } catch (err) {
      const message = formatAdminErrorMessage(err, 'No se pudo cambiar la visibilidad del perfil.');
      setVisibilityDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
      showError(message, 'No se pudo cambiar la visibilidad');
    } finally {
      setIsTogglingVisibility(false);
      visibilityLockRef.current = false;
    }
  };

  const handleToggleCreatorVerified = async () => {
    if (isTogglingVerify || verifyLockRef.current) return;
    verifyLockRef.current = true;
    setIsTogglingVerify(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`/api/admin/creators/${verifyDialog.creatorId}`, {
        method: 'PUT',
        credentials: 'include',
        headers,
        body: JSON.stringify({ isVerified: verifyDialog.targetStatus }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) throw new Error(json?.error || 'Error al actualizar verificación del creador');
      const { creatorHandle, targetStatus } = verifyDialog;
      setVerifyDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
      if (json?.auditPersisted === false && json?.auditWarning) {
        showWarning(json.auditWarning, 'Verificación actualizada sin auditoría persistente');
      } else {
        showSuccess(
          targetStatus
            ? `Se otorgó verificación oficial a @${creatorHandle}.`
            : `Se retiró la verificación oficial de @${creatorHandle}.`
        );
      }
      void fetchCreators();
      void fetchCreatorOptions();
    } catch (err) {
      const message = formatAdminErrorMessage(err, 'No se pudo actualizar la verificación del perfil.');
      setVerifyDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
      showError(message, 'No se pudo cambiar la verificación');
    } finally {
      setIsTogglingVerify(false);
      verifyLockRef.current = false;
    }
  };

  const fetchVideos = useCallback(async () => {
    videosAbortRef.current?.abort();
    const controller = new AbortController();
    videosAbortRef.current = controller;

    setIsLoadingVideos(true);
    setVideosError(null);

    try {
      const params = new URLSearchParams();
      params.set('status', statusFilter);
      params.set('page', String(page));
      params.set('limit', String(PAGE_SIZE));
      if (platformFilter !== 'ALL') params.set('platform', platformFilter);
      if (localityFilter !== 'ALL') params.set('localityId', localityFilter);
      if (categoryFilter !== 'ALL') params.set('category', categoryFilter);
      if (creatorLinkFilter !== 'all') params.set('hasCreator', creatorLinkFilter);
      if (thumbnailFilter !== 'all') params.set('hasThumbnail', thumbnailFilter);
      if (debouncedSearch) params.set('q', debouncedSearch);

      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`/api/admin/moderation/queue?${params.toString()}`, {
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudo consultar la cola de moderación.');
      }

      setVideos(Array.isArray(json.data) ? json.data : []);
      const serverTotal = typeof json.total === 'number' ? json.total : 0;
      const serverTotalPages = typeof json.totalPages === 'number' ? Math.max(1, json.totalPages) : 1;
      setTotal(serverTotal);
      setTotalPages(serverTotalPages);
      if (json.countsByStatus) {
        setCountsByStatus({
          ALL: Number(json.countsByStatus.ALL || 0),
          PENDING: Number(json.countsByStatus.PENDING || 0),
          APPROVED: Number(json.countsByStatus.APPROVED || 0),
          OBSERVED: Number(json.countsByStatus.OBSERVED || 0),
          REJECTED: Number(json.countsByStatus.REJECTED || 0),
          HIDDEN: Number(json.countsByStatus.HIDDEN || 0),
        });
      }
      if (page > serverTotalPages) {
        setPage(serverTotalPages);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      const message = formatAdminErrorMessage(err, 'No se pudo cargar la cola de videos.');
      console.error('[Admin] Error fetching videos:', err);
      setVideosError(message);
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingVideos(false);
      }
    }
  }, [
    token,
    statusFilter,
    platformFilter,
    localityFilter,
    categoryFilter,
    creatorLinkFilter,
    thumbnailFilter,
    debouncedSearch,
    page,
  ]);

  const fetchCreatorOptions = useCallback(async () => {
    try {
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch('/api/admin/creators/options', { headers, credentials: 'include' });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && Array.isArray(json.data)) {
        setCreatorOptions(json.data);
        setCreatorSummary((prev) => (prev.total === 0 ? { ...prev, total: json.data.length } : prev));
      }
    } catch (err) {
      console.error('[Admin] Error fetching creator options:', err);
    }
  }, [token]);

  const fetchAdminUsers = useCallback(async () => {
    try {
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch('/api/admin/users', { headers, credentials: 'include' });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && Array.isArray(json.data)) {
        setAdminUsers(json.data);
      }
    } catch (err) {
      console.error('[Admin] Error fetching admin users:', err);
    }
  }, [token]);

  const fetchCreators = useCallback(async () => {
    creatorsAbortRef.current?.abort();
    const controller = new AbortController();
    creatorsAbortRef.current = controller;

    setIsLoadingCreators(true);
    setCreatorsError(null);
    try {
      const params = new URLSearchParams();
      params.set('page', String(creatorsPage));
      params.set('limit', String(CREATORS_PAGE_SIZE));
      params.set('sortBy', creatorSortBy);
      params.set('sortOrder', creatorSortOrder);
      if (debouncedCreatorSearch) params.set('q', debouncedCreatorSearch);
      if (creatorPlatformFilter !== 'ALL') params.set('platform', creatorPlatformFilter);
      if (creatorVerifiedFilter !== 'all') params.set('isVerified', creatorVerifiedFilter);
      if (creatorVisibilityFilter !== 'all') params.set('isPublic', creatorVisibilityFilter);
      if (creatorAvatarFilter !== 'all') params.set('hasAvatar', creatorAvatarFilter);
      if (creatorUserLinkFilter !== 'all') params.set('hasUserLink', creatorUserLinkFilter);
      if (creatorApprovedFilter !== 'all') params.set('hasApprovedVideos', creatorApprovedFilter);

      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`/api/admin/creators?${params.toString()}`, {
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudo consultar el directorio de creadores.');
      }

      setCreators(Array.isArray(json.data) ? json.data : []);
      const serverTotal = typeof json.total === 'number' ? json.total : 0;
      const serverTotalPages = typeof json.totalPages === 'number' ? Math.max(1, json.totalPages) : 1;
      setCreatorsTotal(serverTotal);
      setCreatorsTotalPages(serverTotalPages);
      if (json.summary) {
        setCreatorSummary({
          total: Number(json.summary.total || 0),
          publicCount: Number(json.summary.publicCount || 0),
          hiddenCount: Number(json.summary.hiddenCount || 0),
          verifiedCount: Number(json.summary.verifiedCount || 0),
          linkedUserCount: Number(json.summary.linkedUserCount || 0),
          withApprovedVideosCount: Number(json.summary.withApprovedVideosCount || 0),
          withoutAvatarCount: Number(json.summary.withoutAvatarCount || 0),
        });
      }
      if (creatorsPage > serverTotalPages) {
        setCreatorsPage(serverTotalPages);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      console.error('[Admin] Error fetching creators:', err);
      setCreatorsError(formatAdminErrorMessage(err, 'No se pudo cargar el directorio de creadores.'));
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingCreators(false);
      }
    }
  }, [
    token,
    creatorsPage,
    creatorSortBy,
    creatorSortOrder,
    debouncedCreatorSearch,
    creatorPlatformFilter,
    creatorVerifiedFilter,
    creatorVisibilityFilter,
    creatorAvatarFilter,
    creatorUserLinkFilter,
    creatorApprovedFilter,
  ]);

  useEffect(() => {
    if (activeTab === 'videos') {
      fetchVideos();
    } else {
      fetchCreators();
    }
    return () => {
      videosAbortRef.current?.abort();
      creatorsAbortRef.current?.abort();
    };
  }, [activeTab, fetchVideos, fetchCreators]);

  // Keep full creator options available for P1 VideoEditorModal & user-link conflict detection
  useEffect(() => {
    fetchCreatorOptions();
    fetchAdminUsers();
  }, [fetchCreatorOptions, fetchAdminUsers]);

  const pendingVideosCount = countsByStatus.PENDING;

  const hasActiveFilters =
    statusFilter !== 'ALL' ||
    platformFilter !== 'ALL' ||
    localityFilter !== 'ALL' ||
    categoryFilter !== 'ALL' ||
    creatorLinkFilter !== 'all' ||
    thumbnailFilter !== 'all' ||
    videoSearchQuery.trim().length > 0;

  const handleResetFilters = () => {
    setStatusFilter('ALL');
    setPlatformFilter('ALL');
    setLocalityFilter('ALL');
    setCategoryFilter('ALL');
    setCreatorLinkFilter('all');
    setThumbnailFilter('all');
    setVideoSearchQuery('');
    setDebouncedSearch('');
    setPage(1);
  };

  const handleModerateAction = async (
    id: string,
    action: QueueModerationAction,
    reason?: string,
    internalNotes?: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (moderationLockRef.current) {
      return { ok: false, error: 'Hay otra acción de moderación en curso. Espera un momento.' };
    }
    moderationLockRef.current = true;
    setProcessingId(id);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const defaultReason =
        action === 'APPROVE'
          ? 'Aprobado por el equipo editorial.'
          : action === 'RESTORE'
          ? 'Video restaurado al catálogo público desde estado oculto.'
          : undefined;

      const res = await fetch(`/api/admin/moderation/${id}/action`, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          action,
          reason: reason?.trim() || defaultReason,
          internalNotes: internalNotes?.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudo completar la acción de moderación.');
      }

      showSuccess(json?.message || ACTION_SUCCESS_LABELS[action]);
      await fetchVideos();
      return { ok: true };
    } catch (err) {
      const message = formatAdminErrorMessage(err, 'No se pudo completar la acción de moderación.');
      console.error('[Admin Moderation Error]:', err);
      showError(message, 'Error en moderación');
      return { ok: false, error: message };
    } finally {
      setProcessingId(null);
      moderationLockRef.current = false;
    }
  };

  const handleOpenActionModal = (videoId: string, videoTitle: string, action: 'OBSERVE' | 'REJECT' | 'HIDE') => {
    const titles = {
      OBSERVE: 'Observar Video (Solicitar Corrección)',
      REJECT: 'Rechazar Video',
      HIDE: 'Ocultar Video del Catálogo Público',
    };
    setActionModal({
      isOpen: true,
      videoId,
      videoTitle,
      action,
      title: titles[action],
      reason: '',
      internalNotes: '',
      error: null,
    });
  };

  const handleSubmitActionModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (processingId === actionModal.videoId) return;
    const trimmedReason = actionModal.reason.trim();
    if (trimmedReason.length < 3) {
      setActionModal((prev) => ({
        ...prev,
        error: 'Ingresa un motivo claro (mínimo 3 caracteres) antes de confirmar.',
      }));
      return;
    }
    setActionModal((prev) => ({ ...prev, error: null }));
    const result = await handleModerateAction(
      actionModal.videoId,
      actionModal.action,
      trimmedReason,
      actionModal.internalNotes.trim() || undefined
    );
    if (result.ok) {
      setActionModal((prev) => ({ ...prev, isOpen: false, reason: '', internalNotes: '', error: null }));
    } else {
      setActionModal((prev) => ({
        ...prev,
        error: result.error || 'No se pudo aplicar la acción. Intenta nuevamente.',
      }));
    }
  };

  const usersById = useMemo(() => {
    const map = new Map<string, AdminUserOption>();
    for (const u of adminUsers) {
      map.set(u.id, u);
    }
    return map;
  }, [adminUsers]);

  const linkedCreatorsByUserId = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of creatorOptions) {
      if (c.userId) map[c.userId] = c.handle;
    }
    return map;
  }, [creatorOptions]);

  const hasActiveCreatorFilters =
    creatorSearchQuery.trim().length > 0 ||
    creatorPlatformFilter !== 'ALL' ||
    creatorVerifiedFilter !== 'all' ||
    creatorVisibilityFilter !== 'all' ||
    creatorAvatarFilter !== 'all' ||
    creatorUserLinkFilter !== 'all' ||
    creatorApprovedFilter !== 'all';

  const handleResetCreatorFilters = () => {
    setCreatorSearchQuery('');
    setDebouncedCreatorSearch('');
    setCreatorPlatformFilter('ALL');
    setCreatorVerifiedFilter('all');
    setCreatorVisibilityFilter('all');
    setCreatorAvatarFilter('all');
    setCreatorUserLinkFilter('all');
    setCreatorApprovedFilter('all');
    setCreatorSortBy('totalApprovedVideos');
    setCreatorSortOrder('desc');
    setCreatorsPage(1);
  };

  const creatorsRangeStart = creatorsTotal === 0 ? 0 : (creatorsPage - 1) * CREATORS_PAGE_SIZE + 1;
  const creatorsRangeEnd = creatorsTotal === 0 ? 0 : Math.min(creatorsPage * CREATORS_PAGE_SIZE, creatorsTotal);

  const statusBadge = (status: ModerationStatus) => {
    switch (status) {
      case 'APPROVED':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 flex items-center gap-1">
            <Check className="w-3 h-3" /> {STATUS_LABELS.APPROVED}
          </span>
        );
      case 'PENDING':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-200 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" /> {STATUS_LABELS.PENDING}
          </span>
        );
      case 'OBSERVED':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-yellow-100 text-yellow-800 border border-yellow-200">
            {STATUS_LABELS.OBSERVED}
          </span>
        );
      case 'REJECTED':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-rose-100 text-rose-800 border border-rose-200 flex items-center gap-1">
            <X className="w-3 h-3" /> {STATUS_LABELS.REJECTED}
          </span>
        );
      case 'HIDDEN':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-200 text-slate-700 border border-slate-300 flex items-center gap-1">
            <EyeOff className="w-3 h-3" /> {STATUS_LABELS.HIDDEN}
          </span>
        );
    }
  };

  const rangeStart = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeEnd = total === 0 ? 0 : Math.min(page * PAGE_SIZE, total);

  return (
    <div className="p-6 lg:p-8 space-y-6 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h2 className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
            <PlaySquare className="w-5 h-5 text-[#E85B49]" />
            Gestión de Videos y Creadores
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Registro, moderación editorial de videos sociales y directorio de creadores turísticos
          </p>
        </div>
        <div className="flex items-center gap-2 bg-slate-100 p-1 rounded-xl border border-slate-200">
          <button
            type="button"
            onClick={() => setActiveTab('videos')}
            className={`px-4 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'videos' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Video className="w-3.5 h-3.5 text-[#E85B49]" />
            <span>Videos ({countsByStatus.ALL})</span>
            {pendingVideosCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white font-mono">
                {pendingVideosCount} pend.
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('creators')}
            className={`px-4 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'creators' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Users className="w-3.5 h-3.5 text-[#E85B49]" />
            <span>Creadores ({creatorSummary.total || creatorOptions.length})</span>
          </button>
        </div>
      </div>

      {activeTab === 'videos' && (
        <div className="space-y-5">
          {/* Search & Filters Panel */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="relative flex-1 max-w-md">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Buscar por título, @handle, creador o ID..."
                  value={videoSearchQuery}
                  onChange={(e) => setVideoSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-8 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] focus:bg-white"
                />
                {videoSearchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setVideoSearchQuery('');
                      setDebouncedSearch('');
                      setPage(1);
                    }}
                    aria-label="Limpiar búsqueda"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="px-3 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer transition-colors"
                  >
                    Limpiar filtros
                  </button>
                )}
                <button
                  type="button"
                  onClick={fetchVideos}
                  title="Actualizar listado"
                  className="p-2 text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingVideos ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingVideo(undefined);
                    setIsVideoModalOpen(true);
                  }}
                  className="px-4 py-2 bg-[#E85B49] hover:bg-[#d64f3e] text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 shadow-sm transition-colors cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Registrar Video</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 pt-2 border-t border-slate-100">
              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Estado</span>
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  <option value="ALL">Todos ({countsByStatus.ALL})</option>
                  <option value="PENDING">Pendientes ({countsByStatus.PENDING})</option>
                  <option value="APPROVED">Aprobados ({countsByStatus.APPROVED})</option>
                  <option value="OBSERVED">Observados ({countsByStatus.OBSERVED})</option>
                  <option value="REJECTED">Rechazados ({countsByStatus.REJECTED})</option>
                  <option value="HIDDEN">Ocultos ({countsByStatus.HIDDEN})</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Plataforma</span>
                <select
                  value={platformFilter}
                  onChange={(e) => {
                    setPlatformFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  <option value="ALL">Todas</option>
                  <option value="tiktok">TikTok</option>
                  <option value="youtube">YouTube</option>
                  <option value="instagram">Instagram</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Localidad</span>
                <select
                  value={localityFilter}
                  onChange={(e) => {
                    setLocalityFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  <option value="ALL">Todas</option>
                  {LA_LIBERTAD_LOCALITIES.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Categoría</span>
                <select
                  value={categoryFilter}
                  onChange={(e) => {
                    setCategoryFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  {VIDEO_CATEGORY_OPTIONS.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Creador</span>
                <select
                  value={creatorLinkFilter}
                  onChange={(e) => {
                    setCreatorLinkFilter(e.target.value as 'all' | 'linked' | 'external');
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  <option value="all">Todos</option>
                  <option value="linked">Perfil RiyMo</option>
                  <option value="external">Creador externo</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">Miniatura</span>
                <select
                  value={thumbnailFilter}
                  onChange={(e) => {
                    setThumbnailFilter(e.target.value as 'all' | 'with' | 'without');
                    setPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                >
                  <option value="all">Todas</option>
                  <option value="with">Con miniatura</option>
                  <option value="without">Sin miniatura</option>
                </select>
              </label>
            </div>
          </div>

          {/* Results Summary */}
          {!isLoadingVideos && !videosError && (
            <div className="flex items-center justify-between text-xs text-slate-500 px-1">
              <div className="flex items-center gap-1.5">
                <Filter className="w-3.5 h-3.5 text-slate-400" />
                {total === 0 ? (
                  <span>Sin coincidencias con los filtros actuales</span>
                ) : (
                  <span>
                    Mostrando <strong className="text-slate-800">{rangeStart}–{rangeEnd}</strong> de{' '}
                    <strong className="text-slate-800">{total}</strong> {total === 1 ? 'video' : 'videos'}
                  </span>
                )}
              </div>
              {totalPages > 1 && (
                <span className="font-mono text-[11px] text-slate-400">
                  Página {page} de {totalPages}
                </span>
              )}
            </div>
          )}

          {/* Content States */}
          {isLoadingVideos ? (
            <div className="p-16 text-center text-xs text-slate-500 flex items-center justify-center gap-2 bg-white rounded-xl border border-slate-200">
              <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
              <span>Consultando catálogo de videos...</span>
            </div>
          ) : videosError ? (
            <div
              role="alert"
              className="bg-rose-50/70 rounded-xl border border-rose-200 p-12 text-center space-y-3"
            >
              <AlertCircle className="w-10 h-10 text-rose-500 mx-auto" />
              <div className="text-sm font-bold text-rose-900">Error al cargar los videos</div>
              <p className="text-xs text-rose-700 max-w-md mx-auto">{videosError}</p>
              <button
                type="button"
                onClick={fetchVideos}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-white border border-rose-300 text-rose-700 hover:bg-rose-100 rounded-lg text-xs font-semibold cursor-pointer transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reintentar</span>
              </button>
            </div>
          ) : videos.length === 0 ? (
            <div className="bg-white rounded-xl border border-slate-200 p-16 text-center space-y-3">
              <Video className="w-10 h-10 text-slate-300 mx-auto" />
              <div className="text-sm font-semibold text-slate-700">No se encontraron videos</div>
              <p className="text-xs text-slate-400 max-w-sm mx-auto">
                No hay videos que coincidan con los filtros o el criterio de búsqueda aplicado.
              </p>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                >
                  <span>Limpiar filtros</span>
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {videos.map((sub) => {
                  const isProcessing = processingId === sub.id;
                  const hasThumb = Boolean(sub.thumbnailUrl) && !failedThumbs.has(sub.id);
                  const isLinkedCreator = Boolean(sub.creatorProfileId);
                  const cleanExternalHandle = sub.externalCreatorHandle?.replace(/^@+/, '').trim();
                  const externalDisplay = sub.externalCreatorDisplayName?.trim();
                  const localityName = sub.localityId
                    ? LOCALITY_LABEL_MAP.get(sub.localityId) || sub.localityId
                    : 'La Libertad';

                  return (
                    <div
                      key={sub.id}
                      className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden flex flex-col justify-between hover:border-slate-300 transition-all"
                    >
                      <div>
                        {/* Thumbnail */}
                        <div className="relative aspect-video bg-slate-900 flex items-center justify-center overflow-hidden group">
                          {hasThumb ? (
                            <img
                              src={sub.thumbnailUrl!}
                              alt={sub.title}
                              referrerPolicy="no-referrer"
                              onError={() => {
                                setFailedThumbs((prev) => {
                                  const next = new Set(prev);
                                  next.add(sub.id);
                                  return next;
                                });
                              }}
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            />
                          ) : (
                            <div className="flex flex-col items-center justify-center gap-1.5 text-slate-500">
                              <Video className="w-9 h-9 text-slate-600" />
                              <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500">
                                Sin miniatura
                              </span>
                            </div>
                          )}
                          <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/30 pointer-events-none" />
                          <div className="absolute top-2 left-2 flex items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded bg-black/80 text-white font-mono text-[10px] uppercase font-bold tracking-wider">
                              {sub.platform}
                            </span>
                            <span className="px-2 py-0.5 rounded bg-black/60 text-slate-200 font-mono text-[10px] uppercase">
                              {sub.contentType}
                            </span>
                          </div>
                          <div className="absolute top-2 right-2">{statusBadge(sub.status)}</div>
                          <a
                            href={sub.videoUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="absolute bottom-2 right-2 px-2 py-1 bg-black/75 hover:bg-black text-white text-[10px] rounded flex items-center gap-1 font-medium transition-colors"
                          >
                            <span>Ver original</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>

                        {/* Metadata */}
                        <div className="p-4 space-y-2.5">
                          {/* Creator badge + identity */}
                          <div className="flex items-start justify-between gap-2 pb-2 border-b border-slate-100">
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {isLinkedCreator ? (
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-indigo-50 text-indigo-700 border border-indigo-200">
                                    <BadgeCheck className="w-3 h-3" />
                                    Perfil RiyMo
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-slate-100 text-slate-600 border border-slate-200">
                                    <User className="w-2.5 h-2.5" />
                                    Creador externo
                                  </span>
                                )}
                              </div>
                              {isLinkedCreator ? (
                                <div className="text-[11px] leading-tight truncate">
                                  {sub.creatorDisplayName && (
                                    <span className="font-semibold text-slate-800 mr-1.5">
                                      {sub.creatorDisplayName}
                                    </span>
                                  )}
                                  {sub.creatorHandle && (
                                    <span className="font-mono text-slate-500">
                                      @{sub.creatorHandle}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <div className="text-[11px] leading-tight truncate">
                                  {cleanExternalHandle || externalDisplay ? (
                                    <>
                                      {externalDisplay && (
                                        <span className="font-semibold text-slate-800 mr-1.5">
                                          {externalDisplay}
                                        </span>
                                      )}
                                      {cleanExternalHandle && (
                                        <span className="font-mono text-slate-500">
                                          @{cleanExternalHandle}
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <span className="text-slate-400 italic">Creador no especificado</span>
                                  )}
                                </div>
                              )}
                            </div>
                            <span className="text-[10px] font-mono text-slate-500 shrink-0 text-right">
                              {localityName}
                            </span>
                          </div>

                          <h3 className="font-bold text-slate-900 text-xs line-clamp-2 leading-snug">
                            {sub.title}
                          </h3>
                          {sub.description && (
                            <p className="text-slate-500 text-[11px] line-clamp-2 leading-relaxed">
                              {sub.description}
                            </p>
                          )}

                          {/* Places */}
                          <div className="pt-1">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-1">
                              <MapPin className="w-3 h-3 text-[#E85B49]" /> Lugares vinculados
                            </div>
                            {sub.places && sub.places.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {sub.places.map((place, idx) => (
                                  <span
                                    key={place.id}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border ${
                                      idx === 0
                                        ? 'bg-[#E85B49]/10 text-[#E85B49] border-[#E85B49]/30 font-semibold'
                                        : 'bg-slate-100 text-slate-600 border-slate-200'
                                    }`}
                                    title={`${place.name} (${place.localityName})`}
                                  >
                                    <span className="truncate max-w-[150px]">{place.name}</span>
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-[11px] text-slate-400 italic">Sin lugares asociados</span>
                            )}
                          </div>

                          {/* Date & ID */}
                          <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1">
                            <span className="inline-flex items-center gap-1">
                              <Calendar className="w-3 h-3" />
                              {formatRegistrationDate(sub.createdAt)}
                            </span>
                            <span className="font-mono truncate max-w-[120px]" title={sub.id}>
                              ID: {sub.id.slice(0, 8)}
                            </span>
                          </div>

                          {sub.moderationNotes && (
                            <div className="p-2 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-900">
                              <span className="font-bold">Motivo registrado:</span> {sub.moderationNotes}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="p-3 bg-slate-50 border-t border-slate-100 space-y-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {sub.status === 'HIDDEN' && (
                            <button
                              type="button"
                              onClick={() =>
                                setRestoreDialog({
                                  isOpen: true,
                                  videoId: sub.id,
                                  videoTitle: sub.title,
                                  error: null,
                                })
                              }
                              disabled={isProcessing}
                              className="flex-1 py-1.5 px-2 bg-teal-600 hover:bg-teal-700 text-white rounded text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span>Restaurar video</span>
                            </button>
                          )}

                          {(sub.status === 'PENDING' || sub.status === 'OBSERVED' || sub.status === 'REJECTED') && (
                            <button
                              type="button"
                              onClick={() =>
                                setApproveDialog({
                                  isOpen: true,
                                  videoId: sub.id,
                                  videoTitle: sub.title,
                                  error: null,
                                })
                              }
                              disabled={isProcessing}
                              className="flex-1 py-1.5 px-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Aprobar</span>
                            </button>
                          )}

                          {sub.status !== 'OBSERVED' && (
                            <button
                              type="button"
                              onClick={() => handleOpenActionModal(sub.id, sub.title, 'OBSERVE')}
                              disabled={isProcessing}
                              className="flex-1 py-1.5 px-2 bg-white border border-yellow-300 text-yellow-800 hover:bg-yellow-50 rounded text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <AlertTriangle className="w-3.5 h-3.5 text-yellow-600" />
                              <span>Observar</span>
                            </button>
                          )}

                          {sub.status !== 'REJECTED' && (
                            <button
                              type="button"
                              onClick={() => handleOpenActionModal(sub.id, sub.title, 'REJECT')}
                              disabled={isProcessing}
                              className="flex-1 py-1.5 px-2 bg-white border border-rose-200 text-rose-600 hover:bg-rose-50 rounded text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Rechazar</span>
                            </button>
                          )}

                          {sub.status === 'APPROVED' && (
                            <button
                              type="button"
                              onClick={() => handleOpenActionModal(sub.id, sub.title, 'HIDE')}
                              disabled={isProcessing}
                              className="flex-1 py-1.5 px-2 bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 rounded text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <EyeOff className="w-3.5 h-3.5" />
                              <span>Ocultar</span>
                            </button>
                          )}
                        </div>

                        <div className="flex items-center justify-between pt-1.5 border-t border-slate-200/60 text-[11px]">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingVideo(sub);
                              setIsVideoModalOpen(true);
                            }}
                            className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 cursor-pointer"
                          >
                            <Edit2 className="w-3 h-3 text-slate-400" />
                            <span>Editar Metadatos / Lugares</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setHistoryVideo({ id: sub.id, title: sub.title })}
                            className="text-slate-600 hover:text-[#E85B49] font-medium flex items-center gap-1 cursor-pointer"
                          >
                            <History className="w-3 h-3" />
                            <span>Historial</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Pagination Bar */}
              {totalPages > 1 && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-4 py-3">
                  <span className="text-xs text-slate-500">
                    Mostrando <strong className="text-slate-800">{rangeStart}–{rangeEnd}</strong> de{' '}
                    <strong className="text-slate-800">{total}</strong> videos
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={page <= 1 || isLoadingVideos}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>Anterior</span>
                    </button>
                    <span className="text-xs font-mono text-slate-600 px-2">
                      Página {page} de {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={page >= totalPages || isLoadingVideos}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <span>Siguiente</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === 'creators' && (
        <div className="space-y-5">
          {/* Summary KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
            <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-slate-500">Total</p>
              <p className="text-lg font-bold text-slate-900 font-mono">{creatorSummary.total}</p>
            </div>
            <div className="bg-white rounded-xl border border-emerald-200/80 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-emerald-700">Públicos</p>
              <p className="text-lg font-bold text-emerald-800 font-mono">{creatorSummary.publicCount}</p>
            </div>
            <div className="bg-white rounded-xl border border-amber-200/80 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-amber-700">Ocultos</p>
              <p className="text-lg font-bold text-amber-800 font-mono">{creatorSummary.hiddenCount}</p>
            </div>
            <div className="bg-white rounded-xl border border-sky-200/80 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-sky-700">Verificados</p>
              <p className="text-lg font-bold text-sky-800 font-mono">{creatorSummary.verifiedCount}</p>
            </div>
            <div className="bg-white rounded-xl border border-indigo-200/80 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-indigo-700">Con cuenta</p>
              <p className="text-lg font-bold text-indigo-800 font-mono">{creatorSummary.linkedUserCount}</p>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-slate-500">Con videos</p>
              <p className="text-lg font-bold text-slate-900 font-mono">{creatorSummary.withApprovedVideosCount}</p>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-2xs">
              <p className="text-[10px] font-semibold uppercase text-slate-500">Sin avatar</p>
              <p className="text-lg font-bold text-slate-900 font-mono">{creatorSummary.withoutAvatarCount}</p>
            </div>
          </div>

          {/* Search, Filters & Sorting Bar */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="relative flex-1 max-w-md">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Buscar por @handle, nombre o biografía..."
                  value={creatorSearchQuery}
                  onChange={(e) => setCreatorSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-8 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] focus:bg-white"
                />
                {creatorSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setCreatorSearchQuery('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    title="Limpiar búsqueda"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                  <select
                    value={creatorSortBy}
                    onChange={(e) => {
                      setCreatorSortBy(e.target.value as CreatorSortBy);
                      setCreatorsPage(1);
                    }}
                    className="text-xs py-2 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                    aria-label="Ordenar creadores por"
                  >
                    <option value="totalApprovedVideos">Videos aprobados</option>
                    <option value="displayName">Nombre</option>
                    <option value="createdAt">Fecha de creación</option>
                    <option value="updatedAt">Última actualización</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatorSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
                      setCreatorsPage(1);
                    }}
                    title={creatorSortOrder === 'asc' ? 'Orden ascendente' : 'Orden descendente'}
                    className="px-2.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] font-semibold cursor-pointer"
                  >
                    {creatorSortOrder === 'asc' ? 'ASC' : 'DESC'}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    void fetchCreators();
                    void fetchCreatorOptions();
                  }}
                  title="Actualizar directorio"
                  className="p-2 text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingCreators ? 'animate-spin' : ''}`} />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setEditingCreator(undefined);
                    setIsCreatorModalOpen(true);
                  }}
                  className="px-4 py-2 bg-[#E85B49] hover:bg-[#d64f3e] text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Registrar Creador</span>
                </button>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold text-slate-500 flex items-center gap-1 mr-1">
                <Filter className="w-3 h-3" /> Filtros:
              </span>

              <select
                value={creatorPlatformFilter}
                onChange={(e) => {
                  setCreatorPlatformFilter(e.target.value);
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por plataforma"
              >
                <option value="ALL">Plataforma: Todas</option>
                <option value="tiktok">TikTok</option>
                <option value="instagram">Instagram</option>
                <option value="youtube">YouTube</option>
              </select>

              <select
                value={creatorVerifiedFilter}
                onChange={(e) => {
                  setCreatorVerifiedFilter(e.target.value as 'all' | 'true' | 'false');
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por verificación"
              >
                <option value="all">Verificación: Todas</option>
                <option value="true">Verificados</option>
                <option value="false">No verificados</option>
              </select>

              <select
                value={creatorVisibilityFilter}
                onChange={(e) => {
                  setCreatorVisibilityFilter(e.target.value as 'all' | 'true' | 'false');
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por visibilidad"
              >
                <option value="all">Visibilidad: Todas</option>
                <option value="true">Públicos</option>
                <option value="false">Ocultos</option>
              </select>

              <select
                value={creatorAvatarFilter}
                onChange={(e) => {
                  setCreatorAvatarFilter(e.target.value as 'all' | 'with' | 'without');
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por avatar"
              >
                <option value="all">Avatar: Todos</option>
                <option value="with">Con avatar</option>
                <option value="without">Sin avatar</option>
              </select>

              <select
                value={creatorUserLinkFilter}
                onChange={(e) => {
                  setCreatorUserLinkFilter(e.target.value as 'all' | 'linked' | 'independent');
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por vinculación de usuario"
              >
                <option value="all">Cuenta: Todas</option>
                <option value="linked">Vinculados a usuario</option>
                <option value="independent">Independientes</option>
              </select>

              <select
                value={creatorApprovedFilter}
                onChange={(e) => {
                  setCreatorApprovedFilter(e.target.value as 'all' | 'with' | 'without');
                  setCreatorsPage(1);
                }}
                className="text-xs py-1.5 px-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                aria-label="Filtrar por videos aprobados"
              >
                <option value="all">Videos aprobados: Todos</option>
                <option value="with">Con videos aprobados</option>
                <option value="without">Sin videos aprobados</option>
              </select>

              {hasActiveCreatorFilters && (
                <button
                  type="button"
                  onClick={handleResetCreatorFilters}
                  className="text-[11px] font-semibold text-[#E85B49] hover:underline ml-auto cursor-pointer inline-flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  Limpiar filtros
                </button>
              )}
            </div>
          </div>

          {creatorsError ? (
            <div className="p-5 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-3 text-rose-800 text-xs">
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div className="flex-1 space-y-2">
                <p className="font-bold">Error al consultar el directorio de creadores</p>
                <p className="text-rose-700">{creatorsError}</p>
                <button
                  type="button"
                  onClick={fetchCreators}
                  className="px-3.5 py-1.5 bg-white border border-rose-300 rounded-lg font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
                >
                  Reintentar
                </button>
              </div>
            </div>
          ) : isLoadingCreators ? (
            <div className="p-16 text-center text-xs text-slate-500 flex items-center justify-center gap-2 bg-white rounded-xl border border-slate-200">
              <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
              <span>Cargando directorio de creadores...</span>
            </div>
          ) : creators.length === 0 ? (
            <div className="p-16 text-center space-y-3 bg-white rounded-xl border border-dashed border-slate-300">
              <Users className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-sm font-semibold text-slate-700">
                No se encontraron creadores con los filtros seleccionados.
              </p>
              {hasActiveCreatorFilters && (
                <button
                  type="button"
                  onClick={handleResetCreatorFilters}
                  className="px-4 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-semibold hover:bg-slate-800 cursor-pointer"
                >
                  Restablecer filtros
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {creators.map((creator) => {
                  const hasAvatar = Boolean(creator.avatarUrl) && !failedAvatars.has(creator.id);
                  const initials = (creator.displayName || creator.handle || 'CR')
                    .trim()
                    .slice(0, 2)
                    .toUpperCase();
                  const linkedUser = creator.userId ? usersById.get(creator.userId) : undefined;

                  return (
                    <div
                      key={creator.id}
                      className={`bg-white rounded-xl border p-5 flex flex-col gap-4 shadow-2xs transition-colors ${
                        creator.isPublic ? 'border-slate-200 hover:border-slate-300' : 'border-amber-200 bg-amber-50/20'
                      }`}
                    >
                      {/* Top: Avatar + Identity */}
                      <div className="flex items-start gap-3.5">
                        <div className="w-12 h-12 rounded-full border border-slate-200 overflow-hidden bg-slate-100 shrink-0 flex items-center justify-center font-bold text-slate-500 text-sm">
                          {hasAvatar ? (
                            <img
                              src={creator.avatarUrl || undefined}
                              alt={creator.displayName}
                              className="w-full h-full object-cover"
                              onError={() =>
                                setFailedAvatars((prev) => new Set(prev).add(creator.id))
                              }
                            />
                          ) : (
                            initials
                          )}
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <h4 className="text-sm font-bold text-slate-900 truncate">
                              {creator.displayName}
                            </h4>
                            {creator.isVerified && (
                              <BadgeCheck
                                className="w-4 h-4 text-sky-500 shrink-0"
                                aria-label="Verificado oficial"
                              />
                            )}
                          </div>
                          <p className="text-xs text-slate-500 font-mono truncate">
                            @{creator.handle}
                          </p>
                          <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                            <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-slate-100 text-slate-700 border border-slate-200">
                              {creator.primaryPlatform}
                            </span>
                            {creator.isPublic ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 inline-flex items-center gap-1">
                                <Eye className="w-2.5 h-2.5" /> Público
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200 inline-flex items-center gap-1">
                                <EyeOff className="w-2.5 h-2.5" /> Oculto
                              </span>
                            )}
                            {creator.isVerified ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-sky-50 text-sky-700 border border-sky-200">
                                Verificado
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-50 text-slate-500 border border-slate-200">
                                Sin verificar
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Bio */}
                      <p className="text-xs text-slate-600 line-clamp-2 min-h-[2rem]">
                        {creator.bio?.trim() || 'Sin biografía registrada.'}
                      </p>

                      {/* Read-only metrics & user link */}
                      <div className="space-y-2 pt-2 border-t border-slate-100 text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 inline-flex items-center gap-1">
                            <Video className="w-3.5 h-3.5 text-[#E85B49]" />
                            Videos aprobados (solo lectura)
                          </span>
                          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-900 font-mono font-bold">
                            {creator.totalApprovedVideos}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 inline-flex items-center gap-1 shrink-0">
                            {creator.userId ? (
                              <Link2 className="w-3.5 h-3.5 text-indigo-600" />
                            ) : (
                              <UserX className="w-3.5 h-3.5 text-slate-400" />
                            )}
                            Cuenta vinculada
                          </span>
                          <span
                            className={`truncate font-medium ${
                              creator.userId ? 'text-indigo-700' : 'text-slate-500'
                            }`}
                            title={
                              linkedUser
                                ? `${linkedUser.name} (${linkedUser.email})`
                                : creator.userId || 'Perfil independiente sin cuenta vinculada'
                            }
                          >
                            {linkedUser
                              ? linkedUser.name
                              : creator.userId
                              ? creator.userId
                              : 'Independiente'}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-slate-400">
                          <span className="inline-flex items-center gap-1">
                            <Calendar className="w-3 h-3" />
                            Alta: {formatRegistrationDate(creator.createdAt)}
                          </span>
                          <span>Act: {formatRegistrationDate(creator.updatedAt)}</span>
                        </div>
                      </div>

                      {/* Social links */}
                      {(creator.tiktokUrl || creator.instagramUrl || creator.youtubeUrl) && (
                        <div className="flex items-center gap-2 text-[11px] flex-wrap">
                          {creator.tiktokUrl && (
                            <a
                              href={creator.tiktokUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-slate-600 hover:text-[#E85B49] font-medium"
                            >
                              TikTok <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                          {creator.instagramUrl && (
                            <a
                              href={creator.instagramUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-slate-600 hover:text-[#E85B49] font-medium"
                            >
                              Instagram <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                          {creator.youtubeUrl && (
                            <a
                              href={creator.youtubeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-slate-600 hover:text-[#E85B49] font-medium"
                            >
                              YouTube <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                        </div>
                      )}

                      {/* Actions */}
                      <div className="mt-auto pt-3 border-t border-slate-100 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setVideosCreator(creator)}
                          className="px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Video className="w-3 h-3" />
                          <span>Videos</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingCreator(creator);
                            setIsCreatorModalOpen(true);
                          }}
                          className="px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Edit2 className="w-3 h-3" />
                          <span>Editar</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setHistoryCreator({
                              id: creator.id,
                              handle: creator.handle,
                              name: creator.displayName,
                            })
                          }
                          className="px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                        >
                          <History className="w-3 h-3" />
                          <span>Historial</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setVerifyDialog({
                              isOpen: true,
                              creatorId: creator.id,
                              creatorHandle: creator.handle,
                              creatorName: creator.displayName,
                              targetStatus: !creator.isVerified,
                            })
                          }
                          className={`px-2.5 py-1.5 text-[11px] font-semibold rounded-lg inline-flex items-center gap-1 cursor-pointer border ${
                            creator.isVerified
                              ? 'text-sky-700 bg-sky-50 border-sky-200 hover:bg-sky-100'
                              : 'text-slate-700 bg-white border-slate-200 hover:border-sky-300 hover:text-sky-700'
                          }`}
                        >
                          <UserCheck className="w-3 h-3" />
                          <span>{creator.isVerified ? 'Quitar verif.' : 'Verificar'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setVisibilityDialog({
                              isOpen: true,
                              creatorId: creator.id,
                              creatorHandle: creator.handle,
                              creatorName: creator.displayName,
                              targetStatus: !creator.isPublic,
                            })
                          }
                          className={`ml-auto px-2.5 py-1.5 text-[11px] font-semibold rounded-lg inline-flex items-center gap-1 cursor-pointer border ${
                            creator.isPublic
                              ? 'text-amber-800 bg-amber-50 border-amber-200 hover:bg-amber-100'
                              : 'text-emerald-800 bg-emerald-50 border-emerald-200 hover:bg-emerald-100'
                          }`}
                        >
                          {creator.isPublic ? (
                            <>
                              <EyeOff className="w-3 h-3" />
                              <span>Ocultar</span>
                            </>
                          ) : (
                            <>
                              <Eye className="w-3 h-3" />
                              <span>Publicar</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Pagination */}
              <div className="bg-white rounded-xl border border-slate-200 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-600">
                <span>
                  Mostrando <strong className="text-slate-900">{creatorsRangeStart}–{creatorsRangeEnd}</strong> de{' '}
                  <strong className="text-slate-900">{creatorsTotal}</strong> creadores
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCreatorsPage((p) => Math.max(1, p - 1))}
                    disabled={creatorsPage <= 1 || isLoadingCreators}
                    className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1 font-medium"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Anterior</span>
                  </button>
                  <span className="font-mono text-[11px] text-slate-500">
                    Página {creatorsPage} / {creatorsTotalPages}
                  </span>
                  <button
                    type="button"
                    onClick={() => setCreatorsPage((p) => Math.min(creatorsTotalPages, p + 1))}
                    disabled={creatorsPage >= creatorsTotalPages || isLoadingCreators}
                    className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1 font-medium"
                  >
                    <span>Siguiente</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      <VideoEditorModal
        isOpen={isVideoModalOpen}
        onClose={() => setIsVideoModalOpen(false)}
        initialVideo={editingVideo}
        creators={creatorOptions}
        onVideoSaved={() => {
          fetchVideos();
          void fetchCreatorOptions();
          if (activeTab === 'creators') void fetchCreators();
        }}
      />
      <CreatorEditorModal
        isOpen={isCreatorModalOpen}
        onClose={() => setIsCreatorModalOpen(false)}
        initialCreator={editingCreator}
        users={adminUsers}
        linkedCreatorsByUserId={linkedCreatorsByUserId}
        onCreatorSaved={() => {
          void fetchCreators();
          void fetchCreatorOptions();
        }}
      />
      {historyVideo && (
        <VideoHistoryModal
          isOpen={!!historyVideo}
          onClose={() => setHistoryVideo(null)}
          videoId={historyVideo.id}
          videoTitle={historyVideo.title}
        />
      )}
      {historyCreator && (
        <CreatorHistoryModal
          isOpen={!!historyCreator}
          onClose={() => setHistoryCreator(null)}
          creatorId={historyCreator.id}
          creatorHandle={historyCreator.handle}
          creatorName={historyCreator.name}
        />
      )}
      {videosCreator && (
        <CreatorVideosModal
          isOpen={Boolean(videosCreator)}
          onClose={() => setVideosCreator(null)}
          creator={videosCreator}
          onRelationChanged={() => {
            void fetchCreators();
            void fetchCreatorOptions();
            if (activeTab === 'videos') void fetchVideos();
          }}
        />
      )}

      {/* Reason / Internal Notes Modal for OBSERVE, REJECT, HIDE */}
      {actionModal.isOpen && (
        <div
          className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget && processingId !== actionModal.videoId) {
              setActionModal((prev) => ({ ...prev, isOpen: false, error: null }));
            }
          }}
        >
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div
              className={`px-5 py-4 border-b flex items-center justify-between ${
                actionModal.action === 'REJECT'
                  ? 'bg-rose-50 border-rose-200'
                  : actionModal.action === 'HIDE'
                  ? 'bg-amber-50 border-amber-200'
                  : 'bg-slate-50 border-slate-200'
              }`}
            >
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Shield
                  className={`w-4 h-4 ${
                    actionModal.action === 'REJECT'
                      ? 'text-rose-600'
                      : actionModal.action === 'HIDE'
                      ? 'text-amber-600'
                      : 'text-[#E85B49]'
                  }`}
                />
                {actionModal.title}
              </h3>
              <button
                type="button"
                disabled={processingId === actionModal.videoId}
                onClick={() => setActionModal((prev) => ({ ...prev, isOpen: false, error: null }))}
                aria-label="Cerrar"
                className="p-1 text-slate-400 hover:text-slate-600 rounded cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmitActionModal} className="p-5 space-y-4">
              {actionModal.videoTitle && (
                <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                    Video afectado
                  </span>
                  <span className="font-bold text-slate-900 break-words">{actionModal.videoTitle}</span>
                </div>
              )}
              {actionModal.error && (
                <div role="alert" className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-800">
                  {actionModal.error}
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Motivo visible *
                </label>
                <textarea
                  required
                  minLength={3}
                  rows={3}
                  disabled={processingId === actionModal.videoId}
                  value={actionModal.reason}
                  onChange={(e) => setActionModal((prev) => ({ ...prev, reason: e.target.value, error: null }))}
                  placeholder="Describe claramente el motivo de esta acción (mínimo 3 caracteres)..."
                  className="w-full text-xs p-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
                />
                <p className="text-[10px] text-slate-400 mt-1">
                  Este motivo queda registrado en la ficha e historial de moderación.
                </p>
              </div>
              <div>
                <label className="flex items-center gap-1 text-xs font-semibold text-slate-700 mb-1">
                  <Lock className="w-3 h-3 text-amber-600" />
                  <span>Nota interna (solo administradores)</span>
                </label>
                <textarea
                  rows={2}
                  disabled={processingId === actionModal.videoId}
                  value={actionModal.internalNotes}
                  onChange={(e) => setActionModal((prev) => ({ ...prev, internalNotes: e.target.value }))}
                  placeholder="Opcional. Comentario privado para el equipo editorial..."
                  className="w-full text-xs p-2 bg-amber-50/40 border border-amber-200 rounded-lg focus:outline-none focus:border-amber-400"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={processingId === actionModal.videoId}
                  onClick={() => setActionModal((prev) => ({ ...prev, isOpen: false, error: null }))}
                  className="px-3.5 py-2 border border-slate-300 bg-white hover:bg-slate-50 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={processingId === actionModal.videoId}
                  className={`px-4 py-2 text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-60 ${
                    actionModal.action === 'REJECT'
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : actionModal.action === 'HIDE'
                      ? 'bg-amber-600 hover:bg-amber-700'
                      : 'bg-[#E85B49] hover:bg-[#d64f3e]'
                  }`}
                >
                  {processingId === actionModal.videoId ? 'Procesando...' : 'Confirmar Acción'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmationModal
        isOpen={visibilityDialog.isOpen}
        title={visibilityDialog.targetStatus ? 'Publicar perfil de creador' : 'Ocultar perfil de creador'}
        description={
          visibilityDialog.targetStatus
            ? 'El perfil volverá a mostrarse públicamente en el directorio de creadores.'
            : 'El perfil dejará de mostrarse en el directorio público hasta que vuelva a publicarse. No se eliminará ningún dato ni video asociado.'
        }
        operationType={visibilityDialog.targetStatus ? 'publish' : 'status'}
        recordName={`${visibilityDialog.creatorName} (@${visibilityDialog.creatorHandle})`}
        confirmText={visibilityDialog.targetStatus ? 'Sí, publicar' : 'Sí, ocultar'}
        cancelText="Cancelar"
        variant={visibilityDialog.targetStatus ? 'normal' : 'warning'}
        isLoading={isTogglingVisibility}
        onConfirm={handleToggleCreatorVisibility}
        onCancel={() => {
          if (!isTogglingVisibility) {
            setVisibilityDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
          }
        }}
      />

      <ConfirmationModal
        isOpen={verifyDialog.isOpen}
        title={verifyDialog.targetStatus ? 'Verificar creador oficial' : 'Retirar verificación oficial'}
        description={
          verifyDialog.targetStatus
            ? 'El perfil recibirá la insignia oficial de creador verificado en RiyMo.'
            : 'Se retirará la insignia de creador verificado de este perfil. Sus videos y visibilidad no se verán afectados.'
        }
        operationType="status"
        recordName={`${verifyDialog.creatorName} (@${verifyDialog.creatorHandle})`}
        confirmText={verifyDialog.targetStatus ? 'Sí, verificar' : 'Sí, retirar verificación'}
        cancelText="Cancelar"
        variant={verifyDialog.targetStatus ? 'normal' : 'warning'}
        isLoading={isTogglingVerify}
        onConfirm={handleToggleCreatorVerified}
        onCancel={() => {
          if (!isTogglingVerify) {
            setVerifyDialog({ isOpen: false, creatorId: '', creatorHandle: '', creatorName: '', targetStatus: true });
          }
        }}
      />

      <ConfirmationModal
        isOpen={approveDialog.isOpen}
        title="Aprobar publicación de video"
        description="El video se marcará como aprobado y podrá mostrarse públicamente en el catálogo de RiyMo."
        operationType="publish"
        recordName={approveDialog.videoTitle}
        confirmText="Sí, aprobar video"
        cancelText="Cancelar"
        variant="normal"
        isLoading={processingId === approveDialog.videoId}
        errorMessage={approveDialog.error}
        onConfirm={async () => {
          const targetId = approveDialog.videoId;
          setApproveDialog((prev) => ({ ...prev, error: null }));
          const result = await handleModerateAction(targetId, 'APPROVE');
          if (result.ok) {
            setApproveDialog(CLOSED_DIALOG);
          } else {
            setApproveDialog((prev) => ({
              ...prev,
              error: result.error || 'No se pudo aprobar el video. Intenta nuevamente.',
            }));
          }
        }}
        onCancel={() => {
          if (processingId !== approveDialog.videoId) {
            setApproveDialog(CLOSED_DIALOG);
          }
        }}
      />

      <ConfirmationModal
        isOpen={restoreDialog.isOpen}
        title="Restaurar video al catálogo público"
        description="El video pasará de Oculto a Aprobado y volverá a estar disponible públicamente en el catálogo de RiyMo. Esta acción quedará registrada en el historial de moderación."
        operationType="status"
        recordName={restoreDialog.videoTitle}
        confirmText="Sí, restaurar video"
        cancelText="Cancelar"
        variant="normal"
        isLoading={processingId === restoreDialog.videoId}
        errorMessage={restoreDialog.error}
        onConfirm={async () => {
          const targetId = restoreDialog.videoId;
          setRestoreDialog((prev) => ({ ...prev, error: null }));
          const result = await handleModerateAction(
            targetId,
            'RESTORE',
            'Video restaurado al catálogo público desde estado oculto.'
          );
          if (result.ok) {
            setRestoreDialog(CLOSED_DIALOG);
          } else {
            setRestoreDialog((prev) => ({
              ...prev,
              error: result.error || 'No se pudo restaurar el video. Intenta nuevamente.',
            }));
          }
        }}
        onCancel={() => {
          if (processingId !== restoreDialog.videoId) {
            setRestoreDialog(CLOSED_DIALOG);
          }
        }}
      />
    </div>
  );
};

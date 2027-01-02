import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  X,
  Video,
  Check,
  AlertCircle,
  ExternalLink,
  MapPin,
  Star,
  Search,
  Upload,
  Plus,
  Filter,
  CheckCircle2,
  UserPlus,
  Loader2,
  Sparkles,
  RefreshCw,
  ImageOff,
  Trash2,
  Info,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { VideoSubmission, CreatorProfile, VideoContentType, ModerationStatus, VideoPlatform } from '../../types/creators.ts';
import { Place } from '../../types/catalog.ts';
import { LA_LIBERTAD_LOCALITIES } from '../../types/geo.ts';
import { parseAndValidateVideoUrl } from '../../utils/videoUrlParser.ts';
import { VideoPreviewCard } from './VideoPreviewCard.tsx';
import type { VideoPreviewData, PreviewState } from '../../server/oembedService.ts';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useAdminToast, formatAdminErrorMessage } from './AdminToastContext.tsx';

type ManualEditableField =
  | 'title'
  | 'description'
  | 'thumbnailUrl'
  | 'externalCreatorHandle'
  | 'externalCreatorDisplayName';

const EMPTY_MANUAL_EDITS: Record<ManualEditableField, boolean> = {
  title: false,
  description: false,
  thumbnailUrl: false,
  externalCreatorHandle: false,
  externalCreatorDisplayName: false,
};

function isSafeHttpsImageUrl(raw?: string | null): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function getPlatformDisplayName(platform?: string): string {
  if (platform === 'youtube') return 'YouTube';
  if (platform === 'instagram') return 'Instagram';
  if (platform === 'tiktok') return 'TikTok';
  return 'la plataforma';
}

interface VideoEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  onVideoSaved: () => void;
  initialVideo?: (VideoSubmission & { places?: Place[] }) | null;
  creators: CreatorProfile[];
  onCreatorCreated?: (newCreator: CreatorProfile) => void;
}

const CATEGORIES = [
  { id: 'restaurantes', name: 'Restaurantes y Gastronomía' },
  { id: 'arqueologia', name: 'Sitios Arqueológicos' },
  { id: 'playas', name: 'Playas y Surf' },
  { id: 'hoteles', name: 'Hospedaje y Hoteles' },
  { id: 'cafeterias', name: 'Cafeterías y Bares' },
  { id: 'cultura', name: 'Museos y Cultura' },
  { id: 'naturaleza', name: 'Naturaleza y Paisajes' },
  { id: 'artesania', name: 'Artesanías y Tradición' },
  { id: 'aventura', name: 'Aventura y Deportes' },
];

const PLACE_FILTER_CATEGORIES = [
  { id: 'ALL', name: 'Todas las categorías' },
  { id: 'restaurantes', name: 'Restaurantes y Gastronomía' },
  { id: 'arqueologia', name: 'Sitios Arqueológicos' },
  { id: 'playas', name: 'Playas y Balnearios' },
  { id: 'hoteles', name: 'Hospedaje y Hoteles' },
  { id: 'museos', name: 'Museos y Salas Culturales' },
  { id: 'atractivos', name: 'Atractivos Turísticos' },
  { id: 'cultura', name: 'Cultura y Tradición' },
  { id: 'naturaleza', name: 'Naturaleza y Paisajes' },
  { id: 'gastronomia', name: 'Gastronomía Tradicional' },
];

export const VideoEditorModal: React.FC<VideoEditorModalProps> = ({
  isOpen,
  onClose,
  onVideoSaved,
  initialVideo,
  creators,
  onCreatorCreated,
}) => {
  const { token } = useAuth();
  const isEditing = Boolean(initialVideo);

  // Local creators state allows instant inline creator addition
  const [localCreators, setLocalCreators] = useState<CreatorProfile[]>(creators);
  useEffect(() => {
    setLocalCreators(creators);
  }, [creators]);

  const [videoUrl, setVideoUrl] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [contentType, setContentType] = useState<VideoContentType>('PLACE');
  const [category, setCategory] = useState('restaurantes');
  const [localityId, setLocalityId] = useState('trujillo');
  const [creatorProfileId, setCreatorProfileId] = useState<string>('');
  const [externalCreatorHandle, setExternalCreatorHandle] = useState('');
  const [externalCreatorDisplayName, setExternalCreatorDisplayName] = useState('');
  const [externalCreatorAvatarUrl, setExternalCreatorAvatarUrl] = useState('');
  const [thumbnailUrl, setThumbnailUrl] = useState('');
  const [selectedPlaceIds, setSelectedPlaceIds] = useState<string[]>([]);
  const [primaryPlaceId, setPrimaryPlaceId] = useState<string>('');
  const [status, setStatus] = useState<ModerationStatus>('APPROVED');

  // Place selection & real paginated server filtering
  const [placeSearch, setPlaceSearch] = useState('');
  const [debouncedPlaceSearch, setDebouncedPlaceSearch] = useState('');
  const [placeLocalityFilter, setPlaceLocalityFilter] = useState('ALL');
  const [placeCategoryFilter, setPlaceCategoryFilter] = useState('ALL');
  const [placesPage, setPlacesPage] = useState(1);
  const [placesTotal, setPlacesTotal] = useState(0);
  const [placesTotalPages, setPlacesTotalPages] = useState(1);
  const [availablePlaces, setAvailablePlaces] = useState<Place[]>([]);
  const [placesCache, setPlacesCache] = useState<Record<string, Place>>({});
  const [isLoadingPlaces, setIsLoadingPlaces] = useState(false);
  const [placesError, setPlacesError] = useState<string | null>(null);
  const [placesReloadKey, setPlacesReloadKey] = useState(0);
  const placesAbortRef = useRef<AbortController | null>(null);
  const PLACES_PAGE_SIZE = 20;

  // Inline creator creation modal/drawer state
  const [showInlineCreator, setShowInlineCreator] = useState(false);
  const [inlineHandle, setInlineHandle] = useState('');
  const [inlineDisplayName, setInlineDisplayName] = useState('');
  const [inlinePlatform, setInlinePlatform] = useState<VideoPlatform>('tiktok');
  const [inlineBio, setInlineBio] = useState('');
  const [inlineAvatarUrl, setInlineAvatarUrl] = useState('');
  const [isCreatingCreator, setIsCreatingCreator] = useState(false);
  const [inlineCreatorError, setInlineCreatorError] = useState<string | null>(null);
  const [creatorSuccessToast, setCreatorSuccessToast] = useState<string | null>(null);

  const { showSuccess, showError } = useAdminToast();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingVideoPayload, setPendingVideoPayload] = useState<Record<string, unknown> | null>(null);
  const [pendingInlineCreator, setPendingInlineCreator] = useState<Record<string, unknown> | null>(null);
  const videoSaveLockRef = useRef(false);
  const inlineCreatorLockRef = useRef(false);

  // Live URL validation state
  const [urlValidation, setUrlValidation] = useState<{
    isValid: boolean;
    platform?: string;
    error?: string;
  }>({ isValid: false });

  // Official Video Preview state machine
  const [previewState, setPreviewState] = useState<PreviewState>('idle');
  const [previewData, setPreviewData] = useState<VideoPreviewData | null>(null);
  const [previewError, setPreviewError] = useState<string | undefined>(undefined);
  const [isRefreshingMetadata, setIsRefreshingMetadata] = useState(false);
  const [metadataFeedback, setMetadataFeedback] = useState<{
    type: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const [thumbnailPreviewFailed, setThumbnailPreviewFailed] = useState(false);
  const [dismissedSuggestedHandle, setDismissedSuggestedHandle] = useState<string | null>(null);

  const manualEditedRef = useRef<Record<ManualEditableField, boolean>>({
    ...EMPTY_MANUAL_EDITS,
  });
  const currentFieldsRef = useRef({
    title: '',
    description: '',
    thumbnailUrl: '',
    externalCreatorHandle: '',
    externalCreatorDisplayName: '',
  });
  currentFieldsRef.current = {
    title,
    description,
    thumbnailUrl,
    externalCreatorHandle,
    externalCreatorDisplayName,
  };

  useEffect(() => {
    setThumbnailPreviewFailed(false);
  }, [thumbnailUrl]);

  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Safe preview fetcher with cancellation (never overwrites manually edited or populated fields)
  const fetchPreviewForUrl = useCallback(
    async (url: string, options?: { isManualRefresh?: boolean }) => {
      const isManualRefresh = Boolean(options?.isManualRefresh);
      const trimmed = url.trim();
      if (!trimmed) {
        setPreviewState('idle');
        setPreviewData(null);
        setPreviewError(undefined);
        setMetadataFeedback(null);
        return;
      }

      const parsed = parseAndValidateVideoUrl(trimmed);
      if (!parsed.isValid || !parsed.data) {
        setPreviewState('invalid_format');
        setPreviewData(null);
        setPreviewError(parsed.error || 'Formato de enlace no admitido');
        setMetadataFeedback({
          type: 'error',
          message: parsed.error || 'El enlace no tiene un formato válido.',
        });
        return;
      }

      // Cancel in-flight request
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (isManualRefresh) {
        setIsRefreshingMetadata(true);
      } else {
        setPreviewState('loading');
      }
      setPreviewError(undefined);
      setMetadataFeedback(null);

      try {
        const res = await fetch(`/api/creators/oembed?url=${encodeURIComponent(trimmed)}`, {
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;

        if (res.status === 429) {
          const retryAfter = res.headers.get('Retry-After');
          const waitText = retryAfter ? ` Intenta nuevamente en ${retryAfter}s.` : ' Espera un momento antes de volver a consultar.';
          const rateMsg = `Límite temporal de consultas oEmbed alcanzado.${waitText}`;
          setPreviewError(rateMsg);
          setMetadataFeedback({ type: 'warning', message: rateMsg });
          if (!isManualRefresh) {
            setPreviewState('provider_error');
            setPreviewData(null);
          }
          return;
        }

        const json = await res.json().catch(() => null);
        if (controller.signal.aborted) return;

        if (json?.state === 'ready' && json.data) {
          const data: VideoPreviewData = json.data;
          setPreviewState('ready');
          setPreviewData(data);
          setPreviewError(undefined);

          const snapshot = currentFieldsRef.current;
          const edited = manualEditedRef.current;
          const updatedFields: string[] = [];
          const preservedFields: string[] = [];

          // Title & full original caption/description
          if (data.title && data.metadata?.oembedAvailable !== false) {
            const safeTitle = data.title.trim().slice(0, 140);
            if (!edited.title && !snapshot.title.trim()) {
              setTitle(safeTitle);
              updatedFields.push('título');
            } else {
              preservedFields.push('título');
            }

            const shouldSuggestDescription =
              data.platform === 'tiktok' || data.title.trim().length > 140;
            if (shouldSuggestDescription) {
              if (!edited.description && !snapshot.description.trim()) {
                setDescription(data.title.trim().slice(0, 1000));
                updatedFields.push('descripción');
              } else if (data.title.trim() !== snapshot.description.trim()) {
                preservedFields.push('descripción');
              }
            }
          }

          // External creator display name (never overwrites manual edit or populated value)
          if (data.authorName && data.metadata?.oembedAvailable !== false) {
            if (!edited.externalCreatorDisplayName && !snapshot.externalCreatorDisplayName.trim()) {
              setExternalCreatorDisplayName(data.authorName.trim());
              updatedFields.push('nombre del autor');
            } else {
              preservedFields.push('nombre del autor');
            }
          }

          // External creator handle (never auto-links creatorProfileId!)
          if (data.authorHandle) {
            const cleanHandle = data.authorHandle.trim().replace(/^@+/, '');
            if (cleanHandle) {
              if (!edited.externalCreatorHandle && !snapshot.externalCreatorHandle.trim()) {
                setExternalCreatorHandle(cleanHandle);
                updatedFields.push('handle');
              } else if (
                cleanHandle.toLowerCase() !==
                snapshot.externalCreatorHandle.trim().replace(/^@+/, '').toLowerCase()
              ) {
                preservedFields.push('handle');
              }
            }
          }

          // External thumbnail URL (only HTTPS external reference, never downloaded to R2)
          if (data.thumbnailUrl && isSafeHttpsImageUrl(data.thumbnailUrl)) {
            if (!edited.thumbnailUrl && !snapshot.thumbnailUrl.trim()) {
              setThumbnailUrl(data.thumbnailUrl.trim());
              updatedFields.push('miniatura');
            } else if (data.thumbnailUrl.trim() !== snapshot.thumbnailUrl.trim()) {
              preservedFields.push('miniatura');
            }
          }

          // Build honest, concise feedback summary
          const notes: string[] = [];
          if (updatedFields.length > 0) {
            notes.push(`Se completó: ${updatedFields.join(', ')}.`);
          }
          if (preservedFields.length > 0) {
            notes.push(`Se conservó tu edición o valor actual en: ${preservedFields.join(', ')}.`);
          }
          if (data.metadata?.warning) {
            notes.push(data.metadata.warning);
          }

          if (notes.length > 0) {
            const hasWarning = Boolean(data.metadata?.warning) || data.metadata?.oembedAvailable === false;
            setMetadataFeedback({
              type: hasWarning ? 'warning' : 'info',
              message: notes.join(' '),
            });
          } else if (isManualRefresh) {
            setMetadataFeedback({
              type: 'info',
              message: `Consulta completada desde ${getPlatformDisplayName(data.platform)}. No se realizaron cambios en los campos actuales.`,
            });
          }
        } else if (json?.state === 'unavailable') {
          setPreviewState('unavailable');
          setPreviewData(null);
          const msg =
            json.message ||
            'No se pudo generar la vista previa. El enlace original puede registrarse igualmente y puedes completar los metadatos manualmente.';
          setPreviewError(msg);
          setMetadataFeedback({ type: 'warning', message: msg });
        } else if (json?.state === 'provider_error') {
          setPreviewState('provider_error');
          setPreviewData(null);
          const msg =
            json.message ||
            'Error temporal del proveedor. Puedes registrar el video con su enlace original.';
          setPreviewError(msg);
          setMetadataFeedback({ type: 'warning', message: msg });
        } else {
          setPreviewState('invalid_format');
          setPreviewData(null);
          const msg = json?.error || json?.message || 'Enlace no válido';
          setPreviewError(msg);
          setMetadataFeedback({ type: 'error', message: msg });
        }
      } catch (err: any) {
        if (err.name === 'AbortError') return;
        console.error('[Preview Fetch Error]:', err);
        const msg = 'Error de conexión al consultar los metadatos oficiales.';
        setPreviewState('provider_error');
        setPreviewData(null);
        setPreviewError(msg);
        setMetadataFeedback({ type: 'error', message: msg });
      } finally {
        if (!controller.signal.aborted) {
          setIsRefreshingMetadata(false);
        }
      }
    },
    []
  );

  // Modal open/close and initial data loading
  useEffect(() => {
    if (!isOpen) {
      if (abortControllerRef.current) abortControllerRef.current.abort();
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      return;
    }

    manualEditedRef.current = { ...EMPTY_MANUAL_EDITS };
    setMetadataFeedback(null);
    setIsRefreshingMetadata(false);
    setDismissedSuggestedHandle(null);
    setThumbnailPreviewFailed(false);

    if (initialVideo) {
      const initialExternalHandle =
        initialVideo.externalCreatorHandle ||
        (initialVideo.externalMetrics as any)?.creatorHandle ||
        '';
      const initialExternalName =
        initialVideo.externalCreatorDisplayName ||
        (initialVideo.externalMetrics as any)?.creatorDisplayName ||
        '';
      currentFieldsRef.current = {
        title: initialVideo.title || '',
        description: initialVideo.description || '',
        thumbnailUrl: initialVideo.thumbnailUrl || '',
        externalCreatorHandle: initialExternalHandle,
        externalCreatorDisplayName: initialExternalName,
      };
      setVideoUrl(initialVideo.videoUrl);
      setTitle(initialVideo.title);
      setDescription(initialVideo.description || '');
      setContentType(initialVideo.contentType);
      setCategory(initialVideo.category);
      setLocalityId(initialVideo.localityId || 'trujillo');
      setCreatorProfileId(initialVideo.creatorProfileId || '');
      setExternalCreatorHandle(
        initialVideo.externalCreatorHandle ||
        (initialVideo.externalMetrics as any)?.creatorHandle ||
        ''
      );
      setExternalCreatorDisplayName(
        initialVideo.externalCreatorDisplayName ||
        (initialVideo.externalMetrics as any)?.creatorDisplayName ||
        ''
      );
      setExternalCreatorAvatarUrl(
        initialVideo.externalCreatorAvatarUrl ||
        (initialVideo.externalMetrics as any)?.creatorAvatarUrl ||
        ''
      );
      setThumbnailUrl(initialVideo.thumbnailUrl || '');
      setStatus(initialVideo.status);

      const initialPlaces = initialVideo.places || [];
      const pIds = initialPlaces.map((p) => p.id);
      setSelectedPlaceIds(pIds);
      setPrimaryPlaceId(pIds[0] || '');
      if (initialPlaces.length > 0) {
        const seededCache: Record<string, Place> = {};
        for (const p of initialPlaces) {
          seededCache[p.id] = p;
        }
        setPlacesCache(seededCache);
      } else {
        setPlacesCache({});
      }
      setUrlValidation({ isValid: true, platform: initialVideo.platform });

      // Automatically resolve preview for the existing video being edited
      fetchPreviewForUrl(initialVideo.videoUrl);
    } else {
      currentFieldsRef.current = {
        title: '',
        description: '',
        thumbnailUrl: '',
        externalCreatorHandle: '',
        externalCreatorDisplayName: '',
      };
      setVideoUrl('');
      setTitle('');
      setDescription('');
      setContentType('PLACE');
      setCategory('restaurantes');
      setLocalityId('trujillo');
      setCreatorProfileId('');
      setExternalCreatorHandle('');
      setExternalCreatorDisplayName('');
      setExternalCreatorAvatarUrl('');
      setThumbnailUrl('');
      setSelectedPlaceIds([]);
      setPrimaryPlaceId('');
      setPlacesCache({});
      setStatus('APPROVED');
      setUrlValidation({ isValid: false });
      setPreviewState('idle');
      setPreviewData(null);
      setPreviewError(undefined);
    }
    setErrorMessage(null);
    setPlaceSearch('');
    setDebouncedPlaceSearch('');
    setPlaceLocalityFilter('ALL');
    setPlaceCategoryFilter('ALL');
    setPlacesPage(1);
    setPlacesError(null);
    setShowInlineCreator(false);
    setInlineCreatorError(null);
    setCreatorSuccessToast(null);
    setPendingVideoPayload(null);
    setPendingInlineCreator(null);
    videoSaveLockRef.current = false;
    inlineCreatorLockRef.current = false;

    return () => {
      if (abortControllerRef.current) abortControllerRef.current.abort();
      if (placesAbortRef.current) placesAbortRef.current.abort();
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, [initialVideo, isOpen, fetchPreviewForUrl]);

  // Debounce place search query before querying the backend
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedPlaceSearch(placeSearch.trim());
      setPlacesPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [placeSearch]);

  // Fetch real PUBLISHED places from Neon via GET /api/admin/places
  useEffect(() => {
    if (!isOpen) return;

    if (placesAbortRef.current) {
      placesAbortRef.current.abort();
    }
    const controller = new AbortController();
    placesAbortRef.current = controller;

    const loadPlaces = async () => {
      setIsLoadingPlaces(true);
      setPlacesError(null);
      try {
        const params = new URLSearchParams({
          status: 'PUBLISHED',
          page: String(placesPage),
          limit: String(PLACES_PAGE_SIZE),
          sortBy: 'name',
          sortOrder: 'asc',
        });
        if (debouncedPlaceSearch) {
          params.set('search', debouncedPlaceSearch);
        }
        if (placeLocalityFilter !== 'ALL') {
          params.set('localityId', placeLocalityFilter);
        }
        if (placeCategoryFilter !== 'ALL') {
          params.set('category', placeCategoryFilter);
        }

        const headers: Record<string, string> = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`/api/admin/places?${params.toString()}`, {
          credentials: 'include',
          headers,
          signal: controller.signal,
        });

        const json = await res.json().catch(() => null);
        if (controller.signal.aborted) return;

        if (!res.ok || !json?.success) {
          throw new Error(json?.error || 'No se pudo cargar el catálogo de lugares publicados.');
        }

        const fetched: Place[] = Array.isArray(json.data) ? json.data : [];
        setAvailablePlaces(fetched);
        setPlacesTotal(typeof json.total === 'number' ? json.total : fetched.length);
        setPlacesTotalPages(typeof json.totalPages === 'number' && json.totalPages > 0 ? json.totalPages : 1);

        if (fetched.length > 0) {
          setPlacesCache((prev) => {
            const next = { ...prev };
            for (const p of fetched) {
              next[p.id] = p;
            }
            return next;
          });
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        console.error('[VideoEditorModal] Error fetching places:', err);
        setAvailablePlaces([]);
        setPlacesError(err?.message || 'Error de conexión al consultar lugares.');
      } finally {
        if (!controller.signal.aborted) {
          setIsLoadingPlaces(false);
        }
      }
    };

    loadPlaces();

    return () => {
      controller.abort();
    };
  }, [isOpen, debouncedPlaceSearch, placeLocalityFilter, placeCategoryFilter, placesPage, token, placesReloadKey]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !isSubmitting &&
        !isCreatingCreator &&
        !pendingVideoPayload &&
        !pendingInlineCreator
      ) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, isCreatingCreator, pendingVideoPayload, pendingInlineCreator, onClose]);

  // Handle URL change with live validation & debounced preview fetch
  const handleUrlChange = (url: string) => {
    setVideoUrl(url);

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    if (!url.trim()) {
      setUrlValidation({ isValid: false });
      setPreviewState('idle');
      setPreviewData(null);
      setPreviewError(undefined);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      return;
    }

    const parsed = parseAndValidateVideoUrl(url);
    if (parsed.isValid && parsed.data) {
      setUrlValidation({
        isValid: true,
        platform: parsed.data.platform,
      });

      // Auto-detect author handle only if untouched and empty (never auto-links creatorProfileId)
      if (
        parsed.data.authorHandle &&
        !creatorProfileId &&
        !externalCreatorHandle &&
        !manualEditedRef.current.externalCreatorHandle
      ) {
        setExternalCreatorHandle(parsed.data.authorHandle);
      }

      // Indicate loading immediately and trigger debounced fetch
      setPreviewState('loading');
      debounceTimerRef.current = setTimeout(() => {
        fetchPreviewForUrl(url);
      }, 400);
    } else {
      setUrlValidation({
        isValid: false,
        error: parsed.error || 'URL no soportada',
      });
      setPreviewState('invalid_format');
      setPreviewData(null);
      setPreviewError(parsed.error);
      setMetadataFeedback(null);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    }
  };

  const handleManualRefreshMetadata = () => {
    if (videoUrl.trim() && urlValidation.isValid && !isRefreshingMetadata) {
      fetchPreviewForUrl(videoUrl, { isManualRefresh: true });
    }
  };

  const handleRetryPreview = () => {
    if (videoUrl.trim()) {
      fetchPreviewForUrl(videoUrl, { isManualRefresh: previewState === 'ready' });
    }
  };

  // Inline creator creation handler (validate first, confirm before POST)
  const handleCreateCreatorInline = (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreatingCreator) return;
    setInlineCreatorError(null);

    const cleanHandle = inlineHandle.trim().toLowerCase().replace(/^@+/, '');
    if (!/^[a-z0-9_]{3,30}$/.test(cleanHandle)) {
      setInlineCreatorError('El handle debe tener 3 a 30 caracteres (solo minúsculas, números y guión bajo)');
      return;
    }

    if (inlineDisplayName.trim().length < 2) {
      setInlineCreatorError('El nombre público debe tener al menos 2 caracteres');
      return;
    }

    setPendingInlineCreator({
      handle: cleanHandle,
      displayName: inlineDisplayName.trim(),
      primaryPlatform: inlinePlatform,
      bio: inlineBio.trim() || undefined,
      avatarUrl: inlineAvatarUrl.trim() || undefined,
      isPublic: true,
      isVerified: false,
    });
  };

  const executeConfirmedInlineCreator = async () => {
    if (!pendingInlineCreator || isCreatingCreator || inlineCreatorLockRef.current) return;
    inlineCreatorLockRef.current = true;
    setIsCreatingCreator(true);
    setInlineCreatorError(null);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch('/api/admin/creators', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(pendingInlineCreator),
      });

      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Error al registrar el perfil del creador');
      }

      const created: CreatorProfile = json.data;
      // Immediately append to local list and select
      setLocalCreators((prev) => [created, ...prev]);
      setCreatorProfileId(created.id);
      setExternalCreatorHandle('');
      setExternalCreatorDisplayName('');
      setExternalCreatorAvatarUrl('');
      setShowInlineCreator(false);
      setInlineHandle('');
      setInlineDisplayName('');
      setInlineBio('');
      setInlineAvatarUrl('');
      setPendingInlineCreator(null);
      const message = `Creador @${created.handle} (${created.displayName}) registrado y asignado exitosamente.`;
      showSuccess(message);

      // Notify parent view so creators directory stays in sync
      onCreatorCreated?.(created);
    } catch (err) {
      const message = formatAdminErrorMessage(err, 'No se pudo registrar el perfil del creador.');
      setPendingInlineCreator(null);
      setInlineCreatorError(message);
      showError(message, 'No se pudo registrar el creador');
    } finally {
      setIsCreatingCreator(false);
      inlineCreatorLockRef.current = false;
    }
  };

  const handleTogglePlace = (place: Place) => {
    const placeId = place.id;
    setPlacesCache((prev) => ({ ...prev, [placeId]: place }));
    setSelectedPlaceIds((prev) => {
      if (prev.includes(placeId)) {
        const next = prev.filter((id) => id !== placeId);
        if (primaryPlaceId === placeId) {
          setPrimaryPlaceId(next[0] || '');
        }
        return next;
      } else {
        if (prev.length >= 10) return prev;
        const next = [...prev, placeId];
        if (!primaryPlaceId) {
          setPrimaryPlaceId(placeId);
        }
        return next;
      }
    });
  };

  const handleRemoveSelectedPlace = (placeId: string) => {
    setSelectedPlaceIds((prev) => {
      const next = prev.filter((id) => id !== placeId);
      if (primaryPlaceId === placeId) {
        setPrimaryPlaceId(next[0] || '');
      }
      return next;
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || isCreatingCreator) return;
    setErrorMessage(null);

    if (!urlValidation.isValid) {
      setErrorMessage('Por favor ingresa un enlace válido de TikTok, Instagram Reels o YouTube');
      return;
    }

    if (title.trim().length < 5) {
      setErrorMessage('El título debe contener al menos 5 caracteres');
      return;
    }

    const payload: Record<string, unknown> = {
      videoUrl: videoUrl.trim(),
      title: title.trim(),
      description: description.trim() || null,
      contentType,
      category,
      localityId: localityId || null,
      thumbnailUrl: thumbnailUrl.trim() || null,
      creatorProfileId: creatorProfileId || null,
      externalCreatorHandle: externalCreatorHandle.trim() ? externalCreatorHandle.trim().replace(/^@+/, '') : null,
      externalCreatorDisplayName: externalCreatorDisplayName.trim() || null,
      externalCreatorAvatarUrl: externalCreatorAvatarUrl.trim() || null,
      placeIds: selectedPlaceIds,
      primaryPlaceId: primaryPlaceId || selectedPlaceIds[0] || null,
    };

    if (!isEditing) {
      payload.status = status === 'APPROVED' || status === 'PENDING' ? status : 'PENDING';
    }

    setPendingVideoPayload(payload);
  };

  const executeConfirmedVideoSave = async () => {
    if (!pendingVideoPayload || isSubmitting || videoSaveLockRef.current) return;
    videoSaveLockRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const endpoint = isEditing ? `/api/admin/videos/${initialVideo!.id}` : '/api/admin/videos';
      const method = isEditing ? 'PUT' : 'POST';

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(endpoint, {
        method,
        credentials: 'include',
        headers,
        body: JSON.stringify(pendingVideoPayload),
      });

      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Error al procesar la publicación');
      }

      setPendingVideoPayload(null);
      showSuccess(
        json?.message ||
          (isEditing
            ? `Video "${title.trim()}" actualizado correctamente.`
            : `Video "${title.trim()}" registrado correctamente.`)
      );
      onVideoSaved();
      onClose();
    } catch (err) {
      const message = formatAdminErrorMessage(err, 'No se pudo guardar la publicación de video.');
      setPendingVideoPayload(null);
      setErrorMessage(message);
      showError(message, isEditing ? 'No se pudo actualizar el video' : 'No se pudo registrar el video');
    } finally {
      setIsSubmitting(false);
      videoSaveLockRef.current = false;
    }
  };

  if (!isOpen) return null;

  const platformLabel = getPlatformDisplayName(urlValidation.platform || previewData?.platform);
  const normalizedExternalHandle = (externalCreatorHandle || previewData?.authorHandle || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
  const matchedRegisteredCreator =
    !creatorProfileId && normalizedExternalHandle
      ? localCreators.find((c) => c.handle.trim().replace(/^@+/, '').toLowerCase() === normalizedExternalHandle) || null
      : null;
  const showCreatorMatchSuggestion =
    Boolean(matchedRegisteredCreator) &&
    dismissedSuggestedHandle !== normalizedExternalHandle;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl overflow-hidden my-8 max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 border-b border-slate-800 flex items-center justify-between text-white shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[#E85B49] flex items-center justify-center text-white">
              <Video className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-sm tracking-tight">
                {isEditing ? 'Editar Publicación de Video' : 'Registrar Nuevo Video Turístico'}
              </h3>
              <p className="text-[11px] text-slate-400">
                TikTok, Instagram Reels y YouTube Shorts vinculados al catálogo de La Libertad
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-5">
          {errorMessage && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-red-500" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Video URL Input */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-800">
              Enlace del Video (TikTok, Instagram, YouTube) *
            </label>
            <div className="relative">
              <input
                type="url"
                value={videoUrl}
                onChange={(e) => handleUrlChange(e.target.value)}
                placeholder="https://www.tiktok.com/@usuario/video/1234567890..."
                disabled={isEditing}
                className="w-full text-xs p-2.5 pr-24 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49] focus:ring-1 focus:ring-[#E85B49] disabled:bg-slate-100 disabled:text-slate-500"
                required
              />
              <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                {urlValidation.isValid ? (
                  <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold uppercase tracking-wider flex items-center gap-1">
                    <Check className="w-3 h-3" />
                    {urlValidation.platform}
                  </span>
                ) : videoUrl.trim() ? (
                  <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-medium">
                    No válido
                  </span>
                ) : null}
              </div>
            </div>
            {urlValidation.error && (
              <p className="text-[11px] text-red-500">{urlValidation.error}</p>
            )}
            <p className="text-[11px] text-slate-500">
              Pega el enlace original. No se descargarán ni alojarán archivos multimedia de terceros; se utiliza embebido oficial seguro.
            </p>
          </div>

          {/* Previsualización Oficial Automática de Video */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="block text-xs font-semibold text-slate-800">
                Previsualización Oficial del Video
              </label>
              <button
                type="button"
                onClick={handleManualRefreshMetadata}
                disabled={!urlValidation.isValid || isRefreshingMetadata || previewState === 'loading'}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                <RefreshCw className={`w-3 h-3 ${isRefreshingMetadata || previewState === 'loading' ? 'animate-spin' : ''}`} />
                <span>
                  {isRefreshingMetadata
                    ? 'Actualizando...'
                    : `Actualizar información desde ${platformLabel}`}
                </span>
              </button>
            </div>

            {metadataFeedback && (
              <div
                className={`p-2.5 rounded-lg border text-[11px] flex items-start gap-2 ${
                  metadataFeedback.type === 'error'
                    ? 'bg-red-50 border-red-200 text-red-700'
                    : metadataFeedback.type === 'warning'
                    ? 'bg-amber-50 border-amber-200 text-amber-800'
                    : 'bg-sky-50 border-sky-200 text-sky-800'
                }`}
              >
                {metadataFeedback.type === 'info' ? (
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-sky-600" />
                ) : (
                  <AlertCircle
                    className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                      metadataFeedback.type === 'error' ? 'text-red-500' : 'text-amber-600'
                    }`}
                  />
                )}
                <span>{metadataFeedback.message}</span>
              </div>
            )}

            <VideoPreviewCard
              state={previewState}
              data={previewData}
              rawUrl={videoUrl}
              errorMessage={previewError}
              thumbnailUrlOverride={thumbnailUrl}
              authorHandle={externalCreatorHandle || previewData?.authorHandle}
              manualTitle={title}
              onRetry={handleRetryPreview}
              onRefresh={handleManualRefreshMetadata}
              isRefreshing={isRefreshingMetadata}
            />
          </div>

          {/* Editable External Thumbnail URL */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="block text-xs font-semibold text-slate-800">
                Miniatura del video (URL externa)
              </label>
              {thumbnailUrl.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    manualEditedRef.current.thumbnailUrl = true;
                    setThumbnailUrl('');
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-red-600 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Limpiar URL</span>
                </button>
              )}
            </div>

            <div className="flex flex-col sm:flex-row gap-3 items-start">
              <div className="w-28 h-16 rounded-lg overflow-hidden bg-slate-200 border border-slate-300 shrink-0 flex items-center justify-center">
                {thumbnailUrl.trim() && !thumbnailPreviewFailed ? (
                  <img
                    src={thumbnailUrl.trim()}
                    alt="Vista previa de miniatura"
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                    onError={() => setThumbnailPreviewFailed(true)}
                  />
                ) : (
                  <div className="text-slate-400 flex flex-col items-center justify-center px-1 text-center">
                    <ImageOff className="w-4 h-4" />
                    <span className="text-[9px] leading-tight mt-0.5">
                      {thumbnailUrl.trim() && thumbnailPreviewFailed ? 'No disponible' : 'Sin miniatura'}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex-1 w-full space-y-1">
                <input
                  type="url"
                  value={thumbnailUrl}
                  onChange={(e) => {
                    manualEditedRef.current.thumbnailUrl = true;
                    setThumbnailUrl(e.target.value);
                  }}
                  placeholder="https://... (se completa automáticamente si oEmbed la devuelve)"
                  className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                  maxLength={1500}
                />
                {thumbnailUrl.trim() && thumbnailPreviewFailed && (
                  <p className="text-[11px] text-amber-700 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3 shrink-0" />
                    <span>No se pudo cargar la imagen externa (el enlace puede haber expirado o bloquear vista previa).</span>
                  </p>
                )}
                <p className="text-[10px] text-slate-500">
                  Se guarda como referencia externa; no se descarga ni aloja en R2. Las miniaturas firmadas de TikTok pueden expirar con el tiempo.
                </p>
              </div>
            </div>
          </div>

          {/* Title & Description */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5 md:col-span-2">
              <label className="block text-xs font-semibold text-slate-800">
                Título de la Publicación *
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => {
                  manualEditedRef.current.title = true;
                  setTitle(e.target.value);
                }}
                placeholder="Ej. Los mejores ceviches de Huanchaco frente al mar"
                className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                required
                minLength={5}
                maxLength={140}
              />
              <span className="text-[10px] text-slate-400 float-right">{title.length}/140</span>
            </div>

            <div className="space-y-1.5 md:col-span-2">
              <label className="block text-xs font-semibold text-slate-800">
                Descripción / Texto Original del Video
              </label>
              <textarea
                value={description}
                onChange={(e) => {
                  manualEditedRef.current.description = true;
                  setDescription(e.target.value);
                }}
                placeholder="Descripción o texto original recuperado de la plataforma o editado manualmente..."
                rows={2}
                className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                maxLength={1000}
              />
            </div>
          </div>

          {/* Category, Locality & Content Type */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-800">Categoría *</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
              >
                {CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-800">Localidad *</label>
              <select
                value={localityId}
                onChange={(e) => setLocalityId(e.target.value)}
                className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
              >
                {LA_LIBERTAD_LOCALITIES.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-800">Tipo de Contenido</label>
              <select
                value={contentType}
                onChange={(e) => setContentType(e.target.value as VideoContentType)}
                className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
              >
                <option value="PLACE">Lugar Turístico Específico</option>
                <option value="ROUTE">Ruta o Circuito Diario</option>
                <option value="GENERAL">Recomendación General / Tips</option>
              </select>
            </div>
          </div>

          {/* Creator Attribution */}
          <div className="space-y-3 pt-2 border-t border-slate-100">
            {creatorSuccessToast && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{creatorSuccessToast}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-semibold text-slate-800">
                    Creador Asignado
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setShowInlineCreator(!showInlineCreator);
                      if (!showInlineCreator) {
                        setInlineHandle(externalCreatorHandle || '');
                        setInlineDisplayName(externalCreatorDisplayName || previewData?.authorName || '');
                        if (urlValidation.platform === 'tiktok' || urlValidation.platform === 'instagram' || urlValidation.platform === 'youtube') {
                          setInlinePlatform(urlValidation.platform as VideoPlatform);
                        }
                      }
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#E85B49] hover:text-[#d64f3e] hover:underline cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>{showInlineCreator ? 'Cerrar registro' : '+ Registrar nuevo creador'}</span>
                  </button>
                </div>
                <select
                  value={creatorProfileId}
                  onChange={(e) => setCreatorProfileId(e.target.value)}
                  className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                >
                  <option value="">— Sin perfil de RiyMo vinculado (solo creador externo) —</option>
                  {localCreators.map((c) => (
                    <option key={c.id} value={c.id}>
                      @{c.handle} ({c.displayName}) - {c.primaryPlatform}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-slate-500">
                  Opcional. El perfil registrado de RiyMo nunca se vincula automáticamente por coincidencia de @handle.
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-slate-800">
                  Estado de la Publicación
                </label>
                {isEditing ? (
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-bold ${
                        status === 'APPROVED'
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                          : status === 'PENDING'
                          ? 'bg-amber-100 text-amber-800 border-amber-200'
                          : status === 'OBSERVED'
                          ? 'bg-yellow-100 text-yellow-800 border-yellow-200'
                          : status === 'REJECTED'
                          ? 'bg-rose-100 text-rose-800 border-rose-200'
                          : 'bg-slate-200 text-slate-700 border-slate-300'
                      }`}
                    >
                      {status === 'APPROVED'
                        ? 'Aprobado'
                        : status === 'PENDING'
                        ? 'Pendiente'
                        : status === 'OBSERVED'
                        ? 'Observado'
                        : status === 'REJECTED'
                        ? 'Rechazado'
                        : 'Oculto'}
                    </span>
                    <p className="text-[10px] text-slate-500 leading-snug">
                      El estado de moderación se gestiona desde las acciones de moderación (Aprobar, Observar, Rechazar, Ocultar o Restaurar) para conservar la trazabilidad.
                    </p>
                  </div>
                ) : (
                  <select
                    value={status === 'APPROVED' || status === 'PENDING' ? status : 'PENDING'}
                    onChange={(e) => setStatus(e.target.value as ModerationStatus)}
                    className="w-full text-xs p-2.5 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49] font-medium"
                  >
                    <option value="APPROVED">Aprobado (Visible en el ranking público)</option>
                    <option value="PENDING">Pendiente de Revisión</option>
                  </select>
                )}
              </div>
            </div>

            {/* Inline Quick Creator Registration Panel */}
            {showInlineCreator && (
              <div className="p-4 bg-amber-50/60 border border-amber-200/80 rounded-xl space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-amber-200/60">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <UserPlus className="w-4 h-4 text-[#E85B49]" />
                    <span>Registrar Nuevo Creador al Directorio</span>
                  </div>
                  <span className="text-[10px] text-slate-500">
                    Se creará e inmediatamente se asignará a este video
                  </span>
                </div>

                {inlineCreatorError && (
                  <div className="p-2 bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                    <span>{inlineCreatorError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Handle / Usuario (@) *
                    </label>
                    <div className="relative">
                      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400 font-bold">@</span>
                      <input
                        type="text"
                        value={inlineHandle}
                        onChange={(e) => setInlineHandle(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                        placeholder="viajero_libertad"
                        className="w-full text-xs p-2 pl-6 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                        maxLength={30}
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Nombre Público *
                    </label>
                    <input
                      type="text"
                      value={inlineDisplayName}
                      onChange={(e) => setInlineDisplayName(e.target.value)}
                      placeholder="Ej. Carlos Mendoza"
                      className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                      maxLength={60}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Plataforma Principal *
                    </label>
                    <select
                      value={inlinePlatform}
                      onChange={(e) => setInlinePlatform(e.target.value as VideoPlatform)}
                      className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                    >
                      <option value="tiktok">TikTok</option>
                      <option value="instagram">Instagram</option>
                      <option value="youtube">YouTube</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Biografía Breve (Opcional)
                    </label>
                    <input
                      type="text"
                      value={inlineBio}
                      onChange={(e) => setInlineBio(e.target.value)}
                      placeholder="Explorador gastronómico de Trujillo y Huanchaco..."
                      className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                      maxLength={200}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      URL del Avatar / Foto (Opcional)
                    </label>
                    <input
                      type="url"
                      value={inlineAvatarUrl}
                      onChange={(e) => setInlineAvatarUrl(e.target.value)}
                      placeholder="https://images.unsplash.com/..."
                      className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowInlineCreator(false)}
                    className="px-3 py-1.5 text-xs text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateCreatorInline}
                    disabled={isCreatingCreator || inlineHandle.trim().length < 3 || inlineDisplayName.trim().length < 2}
                    className="px-4 py-1.5 text-xs font-semibold text-white bg-[#E85B49] hover:bg-[#d64f3e] disabled:opacity-50 rounded-lg flex items-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    {isCreatingCreator ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Guardando...</span>
                      </>
                    ) : (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Crear y Vincular Creador</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Non-automatic suggestion when external handle matches a registered RiyMo profile */}
          {showCreatorMatchSuggestion && matchedRegisteredCreator && !showInlineCreator && (
            <div className="p-3 bg-sky-50 border border-sky-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="text-xs text-sky-900 flex items-start gap-2">
                <Info className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                <span>
                  Se encontró un perfil registrado en RiyMo que coincide con{' '}
                  <strong>@{matchedRegisteredCreator.handle}</strong> ({matchedRegisteredCreator.displayName}). No se ha vinculado automáticamente.
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setCreatorProfileId(matchedRegisteredCreator.id)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-sky-700 text-white hover:bg-sky-800 cursor-pointer"
                >
                  Vincular perfil
                </button>
                <button
                  type="button"
                  onClick={() => setDismissedSuggestedHandle(normalizedExternalHandle)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white border border-sky-300 text-sky-800 hover:bg-sky-100 cursor-pointer"
                >
                  Ignorar
                </button>
              </div>
            </div>
          )}

          {/* External Creator Attribution Fields (when no registered profile is selected) */}
          {!creatorProfileId && !showInlineCreator && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="block text-xs font-bold text-slate-800">
                  Creador Externo Original (TikTok / Instagram / YouTube)
                </label>
                <span className="text-[11px] text-slate-500">
                  Identidad pública del autor sin atribuir al administrador ni crear un perfil de RiyMo
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-[11px] font-semibold text-slate-700">
                    Handle / Usuario Externo
                  </label>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400 font-bold">@</span>
                    <input
                      type="text"
                      value={externalCreatorHandle.replace(/^@+/, '')}
                      onChange={(e) => {
                        manualEditedRef.current.externalCreatorHandle = true;
                        setExternalCreatorHandle(e.target.value.trim().replace(/^@+/, ''));
                      }}
                      placeholder="viajerotrujillano"
                      className="w-full text-xs p-2 pl-7 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                    />
                  </div>
                  <p className="text-[10px] text-slate-400">Ejemplo: viajerotrujillano (sin arroba)</p>
                </div>

                <div className="space-y-1">
                  <label className="block text-[11px] font-semibold text-slate-700">
                    Nombre Público del Creador (Opcional)
                  </label>
                  <input
                    type="text"
                    value={externalCreatorDisplayName}
                    onChange={(e) => {
                      manualEditedRef.current.externalCreatorDisplayName = true;
                      setExternalCreatorDisplayName(e.target.value);
                    }}
                    placeholder="Nombre del autor en la plataforma"
                    className="w-full text-xs p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#E85B49]"
                  />
                  <p className="text-[10px] text-slate-400">
                    Si se omite, se mostrará el @handle real o «Creador no especificado».
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Place Association: Search, Locality/Category Filters & Multi-select */}
          <div className="space-y-2.5 pt-2 border-t border-slate-200">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <div>
                <label className="block text-xs font-bold text-slate-800">
                  Lugares Turísticos Asociados ({selectedPlaceIds.length}/10)
                </label>
                <p className="text-[11px] text-slate-500">
                  Selecciona uno o más destinos del catálogo. Marca la estrella (★) para definir el destino principal.
                </p>
              </div>
              <span className="text-[11px] font-mono text-slate-500 shrink-0">
                {isLoadingPlaces
                  ? 'Consultando catálogo...'
                  : placesTotal === 0
                  ? '0 destinos publicados'
                  : `Mostrando ${(placesPage - 1) * PLACES_PAGE_SIZE + 1}–${Math.min(
                      placesPage * PLACES_PAGE_SIZE,
                      placesTotal
                    )} de ${placesTotal} destinos`}
              </span>
            </div>

            {/* Selected places chips */}
            {selectedPlaceIds.length > 0 && (
              <div className="flex flex-wrap gap-1.5 p-2.5 bg-slate-50 border border-slate-200 rounded-xl">
                {selectedPlaceIds.map((pId) => {
                  const place = placesCache[pId];
                  const isPrimary = primaryPlaceId === pId;
                  return (
                    <span
                      key={pId}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border shadow-2xs transition-colors ${
                        isPrimary
                          ? 'bg-[#E85B49]/10 text-[#E85B49] border-[#E85B49]/40 font-semibold'
                          : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setPrimaryPlaceId(pId)}
                        title={isPrimary ? 'Lugar principal del video' : 'Establecer como destino principal'}
                        className="cursor-pointer"
                      >
                        <Star
                          className={`w-3.5 h-3.5 ${
                            isPrimary ? 'fill-[#E85B49] text-[#E85B49]' : 'text-slate-300 hover:text-amber-500'
                          }`}
                        />
                      </button>
                      <span className="truncate max-w-[170px]">{place?.name || pId}</span>
                      {place && (
                        <span className="text-[10px] text-slate-400 capitalize">
                          ({place.localityName})
                        </span>
                      )}
                      {isPrimary && (
                        <span className="px-1 py-0.2 rounded text-[9px] font-bold uppercase bg-[#E85B49] text-white">
                          Principal
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveSelectedPlace(pId)}
                        title="Quitar asociación"
                        className="text-slate-400 hover:text-red-500 cursor-pointer ml-0.5"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            {/* Filters Toolbar: Search + Locality Filter + Category Filter */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 bg-slate-50 p-2 rounded-lg border border-slate-200">
              <div className="sm:col-span-6 relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={placeSearch}
                  onChange={(e) => setPlaceSearch(e.target.value)}
                  placeholder="Buscar por nombre o calle (ej. Huanchaco, Chan Chan, Celler)..."
                  className="w-full text-xs pl-8 pr-2.5 py-1.5 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#E85B49]"
                />
              </div>

              <div className="sm:col-span-3">
                <select
                  value={placeLocalityFilter}
                  onChange={(e) => {
                    setPlaceLocalityFilter(e.target.value);
                    setPlacesPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#E85B49]"
                >
                  <option value="ALL">Todas las localidades</option>
                  {LA_LIBERTAD_LOCALITIES.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-3">
                <select
                  value={placeCategoryFilter}
                  onChange={(e) => {
                    setPlaceCategoryFilter(e.target.value);
                    setPlacesPage(1);
                  }}
                  className="w-full text-xs py-1.5 px-2 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#E85B49]"
                >
                  {PLACE_FILTER_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Available Places List */}
            <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100 bg-white">
              {isLoadingPlaces ? (
                <div className="p-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-[#E85B49]" />
                  <span>Cargando destinos publicados...</span>
                </div>
              ) : placesError ? (
                <div className="p-5 text-center text-xs text-rose-600 space-y-2">
                  <p>{placesError}</p>
                  <button
                    type="button"
                    onClick={() => setPlacesReloadKey((k) => k + 1)}
                    className="px-3 py-1 bg-white border border-rose-300 rounded-md text-rose-700 hover:bg-rose-50 font-semibold cursor-pointer"
                  >
                    Reintentar
                  </button>
                </div>
              ) : availablePlaces.length === 0 ? (
                <div className="p-5 text-center text-xs text-slate-400 space-y-1">
                  <p>No se encontraron lugares publicados con los filtros actuales.</p>
                  {(placeSearch || placeLocalityFilter !== 'ALL' || placeCategoryFilter !== 'ALL') && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlaceSearch('');
                        setDebouncedPlaceSearch('');
                        setPlaceLocalityFilter('ALL');
                        setPlaceCategoryFilter('ALL');
                        setPlacesPage(1);
                      }}
                      className="text-[#E85B49] hover:underline font-semibold text-xs cursor-pointer"
                    >
                      Restablecer filtros de búsqueda
                    </button>
                  )}
                </div>
              ) : (
                availablePlaces.map((p) => {
                  const isSelected = selectedPlaceIds.includes(p.id);
                  const isPrimary = primaryPlaceId === p.id;
                  return (
                    <div
                      key={p.id}
                      onClick={() => handleTogglePlace(p)}
                      className={`px-3 py-2 text-xs flex items-center justify-between cursor-pointer hover:bg-slate-50 transition-colors ${
                        isSelected ? 'bg-amber-50/70 font-medium' : ''
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => {}} // handled by row click
                          className="rounded text-[#E85B49] focus:ring-[#E85B49]"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-slate-900 truncate block">{p.name}</span>
                            {isPrimary && (
                              <span className="px-1 py-0.2 rounded text-[9px] font-bold uppercase bg-[#E85B49] text-white">
                                Principal
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] text-slate-400 capitalize block">
                            {p.localityName} • {p.category} {p.address ? `• ${p.address}` : ''}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isSelected && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPrimaryPlaceId(p.id);
                            }}
                            title={isPrimary ? 'Es el destino principal' : 'Definir como principal'}
                            className={`p-1 rounded cursor-pointer ${
                              isPrimary ? 'text-[#E85B49]' : 'text-slate-300 hover:text-amber-500'
                            }`}
                          >
                            <Star className={`w-3.5 h-3.5 ${isPrimary ? 'fill-[#E85B49]' : ''}`} />
                          </button>
                        )}
                        <span className="text-[10px] text-slate-400 font-mono">
                          {p.rating ? `★ ${p.rating}` : ''}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Pagination Footer */}
            {placesTotalPages > 1 && (
              <div className="flex items-center justify-between text-[11px] text-slate-600 pt-1">
                <span>
                  Página {placesPage} de {placesTotalPages}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={placesPage <= 1 || isLoadingPlaces}
                    onClick={() => setPlacesPage((prev) => Math.max(1, prev - 1))}
                    className="px-2.5 py-1 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={placesPage >= placesTotalPages || isLoadingPlaces}
                    onClick={() => setPlacesPage((prev) => Math.min(placesTotalPages, prev + 1))}
                    className="px-2.5 py-1 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    Siguiente
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Footer Actions */}
          <div className="pt-4 border-t border-slate-200 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isCreatingCreator || !urlValidation.isValid}
              className="px-5 py-2 text-xs font-bold text-white bg-[#E85B49] hover:bg-[#d64f3e] disabled:opacity-50 rounded-lg shadow-sm flex items-center gap-1.5 cursor-pointer"
            >
              {isSubmitting ? (
                <span>Guardando...</span>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>{isEditing ? 'Guardar Cambios' : 'Registrar Publicación'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      <ConfirmationModal
        isOpen={Boolean(pendingVideoPayload)}
        title={isEditing ? 'Confirmar actualización de video' : 'Confirmar registro de video'}
        description={
          isEditing
            ? 'Se actualizarán los metadatos, creador y lugares asociados del video. El estado de moderación no será modificado.'
            : `Se registrará el video en el catálogo editorial con estado "${status === 'APPROVED' ? 'Aprobado' : 'Pendiente'}".`
        }
        operationType={isEditing ? 'update' : status === 'APPROVED' ? 'publish' : 'create'}
        recordName={title.trim()}
        warningNote={undefined}
        variant="normal"
        confirmText={isEditing ? 'Sí, guardar cambios' : 'Sí, registrar video'}
        cancelText="Seguir editando"
        isLoading={isSubmitting}
        onConfirm={executeConfirmedVideoSave}
        onCancel={() => {
          if (!isSubmitting) setPendingVideoPayload(null);
        }}
      />

      <ConfirmationModal
        isOpen={Boolean(pendingInlineCreator)}
        title="Confirmar registro rápido de creador"
        description="Se creará un nuevo perfil en el directorio de creadores y se vinculará automáticamente a este video."
        operationType="create"
        recordName={`${inlineDisplayName.trim()} (@${inlineHandle.trim().replace(/^@+/, '')})`}
        confirmText="Sí, crear y vincular"
        cancelText="Cancelar"
        variant="normal"
        isLoading={isCreatingCreator}
        onConfirm={executeConfirmedInlineCreator}
        onCancel={() => {
          if (!isCreatingCreator) setPendingInlineCreator(null);
        }}
      />
    </div>
  );
};

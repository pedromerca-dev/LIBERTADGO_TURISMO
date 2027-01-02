import React, { useState, useEffect } from 'react';
import {
  Search,
  Filter,
  Plus,
  Edit2,
  Trash2,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  FileText,
  Archive,
  RefreshCw,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  MoreVertical,
  History,
  EyeOff,
  RotateCcw,
} from 'lucide-react';
import { AdminPlaceRecord, PlaceStatus } from '../../types/adminCatalog.ts';
import { PlaceCategory } from '../../types/catalog.ts';
import { LA_LIBERTAD_LOCALITIES } from '../../types/geo.ts';
import { useAuth } from '../../context/AuthContext.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useAdminToast, formatAdminErrorMessage } from './AdminToastContext.tsx';

interface PlacesListViewProps {
  onEditPlace: (place: AdminPlaceRecord) => void;
  onCreatePlace: () => void;
  onViewPlaceHistory: (placeId: string, placeName: string) => void;
  refreshKey: number;
}

export const PlacesListView: React.FC<PlacesListViewProps> = ({
  onEditPlace,
  onCreatePlace,
  onViewPlaceHistory,
  refreshKey,
}) => {
  const { token } = useAuth();
  const { showSuccess, showError } = useAdminToast();
  const [places, setPlaces] = useState<AdminPlaceRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingStatusChange, setPendingStatusChange] = useState<{
    placeId: string;
    placeName: string;
    currentStatus: PlaceStatus;
    newStatus: PlaceStatus;
    actionKind: 'hide' | 'restore' | 'status';
  } | null>(null);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<PlaceStatus | 'ALL'>('ALL');
  const [category, setCategory] = useState<string>('todas');
  const [localityId, setLocalityId] = useState<string>('todas');
  const [isVerified, setIsVerified] = useState<string>('ALL');

  const fetchPlaces = async (signal?: AbortSignal) => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (status !== 'ALL') params.set('status', status);
      if (category !== 'todas') params.set('category', category);
      if (localityId !== 'todas') params.set('localityId', localityId);
      if (isVerified !== 'ALL') params.set('isVerified', isVerified);
      params.set('page', String(page));
      params.set('limit', '20');

      const headers: Record<string, string> = {};
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(`/api/admin/places?${params.toString()}`, {
        headers,
        credentials: 'include',
        signal,
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new Error(errJson?.error || 'Error al consultar lugares');
      }

      const json = await res.json();
      if (json.success) {
        setPlaces(Array.isArray(json.data) ? json.data : []);
        setTotal(typeof json.total === 'number' ? json.total : 0);
        setTotalPages(typeof json.totalPages === 'number' ? Math.max(1, json.totalPages) : 1);
      } else {
        throw new Error(json.error || 'Error al consultar lugares');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Error al cargar catálogo');
    } finally {
      if (!signal?.aborted) setIsLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchPlaces(controller.signal);
    return () => controller.abort();
  }, [page, status, category, localityId, isVerified, refreshKey, token]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (page !== 1) {
      setPage(1);
    } else {
      fetchPlaces();
    }
  };

  const STATUS_LABELS: Record<PlaceStatus, string> = {
    PUBLISHED: 'PUBLICADO',
    DRAFT: 'BORRADOR',
    FLAGGED: 'OBSERVADO',
    ARCHIVED: 'ARCHIVADO',
  };

  const requestQuickStatusChange = (
    place: AdminPlaceRecord,
    newStatus: PlaceStatus,
    explicitAction?: 'hide' | 'restore'
  ) => {
    if (place.status === newStatus || isUpdatingStatus) return;
    const actionKind: 'hide' | 'restore' | 'status' =
      explicitAction ??
      (newStatus === 'ARCHIVED'
        ? 'hide'
        : place.status === 'ARCHIVED' && newStatus === 'PUBLISHED'
        ? 'restore'
        : 'status');
    setPendingStatusChange({
      placeId: place.id,
      placeName: place.name,
      currentStatus: place.status,
      newStatus,
      actionKind,
    });
  };

  const executeConfirmedStatusChange = async () => {
    if (!pendingStatusChange || isUpdatingStatus) return;
    const { placeId, placeName, newStatus, actionKind } = pendingStatusChange;
    setIsUpdatingStatus(true);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const reason =
        actionKind === 'hide'
          ? 'Ocultado desde el panel administrativo'
          : actionKind === 'restore'
          ? 'Restaurado desde el panel administrativo'
          : `Cambio rápido desde la tabla administrativa a ${newStatus}`;

      const res = await fetch(`/api/admin/places/${placeId}/status`, {
        method: 'PATCH',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          status: newStatus,
          reason,
        }),
      });

      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'No se pudo actualizar el estado del lugar.');
      }

      setPendingStatusChange(null);

      if (status !== 'ALL' && status !== newStatus) {
        if (places.length === 1 && page > 1) {
          setPage((p) => Math.max(1, p - 1));
        } else {
          await fetchPlaces();
        }
      } else {
        setPlaces((prev) =>
          prev.map((place) =>
            place.id === placeId
              ? { ...place, status: newStatus }
              : place
          )
        );
      }

      if (actionKind === 'hide') {
        showSuccess('Lugar ocultado correctamente.');
      } else if (actionKind === 'restore') {
        showSuccess('Lugar restaurado correctamente.');
      } else {
        showSuccess(
          json?.message || `Estado de "${placeName}" actualizado a ${STATUS_LABELS[newStatus]}.`
        );
      }
    } catch (err) {
      console.error('Error al cambiar el estado del lugar:', err);
      setPendingStatusChange(null);
      showError(
        formatAdminErrorMessage(err, 'No se pudo actualizar el estado del lugar.')
      );
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  return (
    <div className="p-6 lg:p-8 space-y-5 max-w-7xl mx-auto">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold text-slate-900 tracking-tight">
              Catálogo de Lugares Turísticos
            </h2>
            <span className="text-xs px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 font-mono">
              {total} lugares
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Administra estados, verificaciones oficiales, coordenadas y contenidos
          </p>
        </div>

        <button
          onClick={onCreatePlace}
          className="px-4 py-2.5 bg-[#E85B49] hover:bg-[#d64f3e] text-white rounded-lg text-xs font-bold flex items-center gap-2 shadow-sm transition-colors cursor-pointer self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Nuevo Lugar</span>
        </button>
      </div>

      {/* Filter and Search Toolbar */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
        <form onSubmit={handleSearchSubmit} className="flex gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nombre, dirección o etiqueta..."
              className="w-full text-xs pl-9 pr-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] focus:bg-white"
            />
          </div>
          <button
            type="submit"
            className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
          >
            Buscar
          </button>
        </form>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
          {/* Status Filter */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              Estado
            </label>
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as any);
                setPage(1);
              }}
              className="w-full text-xs p-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
            >
              <option value="ALL">Todos los Estados</option>
              <option value="PUBLISHED">Publicados</option>
              <option value="DRAFT">Borradores</option>
              <option value="FLAGGED">Observados</option>
              <option value="ARCHIVED">Archivados</option>
            </select>
          </div>

          {/* Locality Filter */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              Localidad
            </label>
            <select
              value={localityId}
              onChange={(e) => {
                setLocalityId(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs p-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
            >
              <option value="todas">Todas las Localidades</option>
              {LA_LIBERTAD_LOCALITIES.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name}
                </option>
              ))}
            </select>
          </div>

          {/* Category Filter */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              Categoría
            </label>
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs p-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49] capitalize"
            >
              <option value="todas">Todas las Categorías</option>
              <option value="atractivos">Atractivos</option>
              <option value="arqueologia">Arqueología</option>
              <option value="gastronomia">Gastronomía</option>
              <option value="restaurantes">Restaurantes</option>
              <option value="playas">Playas</option>
              <option value="museos">Museos</option>
              <option value="cultura">Cultura</option>
              <option value="naturaleza">Naturaleza</option>
              <option value="hoteles">Hoteles</option>
              <option value="actividades">Actividades</option>
            </select>
          </div>

          {/* Verification Filter */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
              Verificación
            </label>
            <select
              value={isVerified}
              onChange={(e) => {
                setIsVerified(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs p-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-[#E85B49]"
            >
              <option value="ALL">Todas las Verificaciones</option>
              <option value="true">Solo Verificados</option>
              <option value="false">Sin Verificar</option>
            </select>
          </div>
        </div>
      </div>

      {/* Main Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
        {isLoading ? (
          <div className="p-12 text-center text-slate-500 text-xs flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-[#E85B49]" />
            <span>Cargando lugares del catálogo...</span>
          </div>
        ) : error ? (
          <div className="p-6 text-center text-red-600 text-xs">
            {error}
          </div>
        ) : places.length === 0 ? (
          <div className="p-12 text-center text-slate-400 text-xs">
            No se encontraron lugares con los filtros seleccionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px] font-semibold tracking-wider">
                <tr>
                  <th className="py-3 px-4">Lugar Turístico</th>
                  <th className="py-3 px-4">Categoría & Ubicación</th>
                  <th className="py-3 px-4">Calificación</th>
                  <th className="py-3 px-4">Estado</th>
                  <th className="py-3 px-4">Verificación</th>
                  <th className="py-3 px-4 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {places.map((place) => {
                  const coverImage =
                    place.images?.find((img) => img.isCover)?.url ||
                    place.images?.[0]?.url ||
                    'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=150&q=80';

                  return (
                    <tr key={place.id} className="hover:bg-slate-50/80 transition-colors">
                      {/* Name & Photo */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-3">
                          <img
                            src={coverImage}
                            alt={place.name}
                            className="w-10 h-10 rounded-lg object-cover bg-slate-100 shrink-0"
                            onError={(e) => {
                              (e.target as HTMLImageElement).src =
                                'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=150&q=80';
                            }}
                          />
                          <div className="min-w-0">
                            <div className="font-bold text-slate-900 truncate max-w-[240px]">
                              {place.name}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate max-w-[240px]">
                              {place.address}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Category & Locality */}
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-800 capitalize">
                          {place.category}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {place.localityName}
                        </div>
                      </td>

                      {/* Rating */}
                      <td className="py-3 px-4">
                        <div className="font-mono font-semibold text-slate-900">
                          ★ {place.rating?.toFixed(1) || '4.5'}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {place.reviewsCount || 0} reseñas
                        </div>
                      </td>

                      {/* Status Selector */}
                      <td className="py-3 px-4">
                        <select
                          value={place.status}
                          disabled={isUpdatingStatus}
                          onChange={(e) =>
                            requestQuickStatusChange(place, e.target.value as PlaceStatus)
                          }
                          className={`text-[11px] font-semibold px-2 py-1 rounded border focus:outline-none disabled:opacity-60 ${
                            place.status === 'PUBLISHED'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : place.status === 'DRAFT'
                              ? 'bg-slate-100 text-slate-700 border-slate-200'
                              : place.status === 'FLAGGED'
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}
                        >
                          <option value="PUBLISHED">PUBLICADO</option>
                          <option value="DRAFT">BORRADOR</option>
                          <option value="FLAGGED">OBSERVADO</option>
                          <option value="ARCHIVED">ARCHIVADO</option>
                        </select>
                      </td>

                      {/* Verification Badge */}
                      <td className="py-3 px-4">
                        {place.verification?.isVerified ? (
                          <div className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">
                            <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
                            <span className="capitalize">{place.verification.verificationLevel.replace('_', ' ')}</span>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">Sin verificar</span>
                        )}
                      </td>

                      {/* Actions */}
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {place.status === 'PUBLISHED' && (
                            <button
                              type="button"
                              disabled={isUpdatingStatus}
                              onClick={() => requestQuickStatusChange(place, 'ARCHIVED', 'hide')}
                              title="Ocultar lugar del catálogo y mapa público"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-md transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                            >
                              <EyeOff className="w-3.5 h-3.5" />
                              <span className="hidden xl:inline">Ocultar lugar</span>
                            </button>
                          )}

                          {place.status === 'ARCHIVED' && (
                            <button
                              type="button"
                              disabled={isUpdatingStatus}
                              onClick={() => requestQuickStatusChange(place, 'PUBLISHED', 'restore')}
                              title="Volver a publicar este lugar en el catálogo y mapa público"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-md transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span className="hidden xl:inline">Volver a publicar</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onEditPlace(place)}
                            title="Editar lugar completo"
                            className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => onViewPlaceHistory(place.id, place.name)}
                            title="Ver trazabilidad de auditoría"
                            className="p-1.5 text-slate-500 hover:text-[#E85B49] hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                          >
                            <History className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
          <div>
            Página <strong className="text-slate-800 font-semibold">{page}</strong> de{' '}
            <strong className="text-slate-800 font-semibold">{totalPages}</strong> ({total} registros totales)
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="p-1.5 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="p-1.5 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      <ConfirmationModal
        isOpen={Boolean(pendingStatusChange)}
        title={
          pendingStatusChange?.actionKind === 'hide'
            ? '¿Deseas ocultar este lugar?'
            : pendingStatusChange?.actionKind === 'restore'
            ? '¿Deseas volver a publicar este lugar?'
            : pendingStatusChange?.newStatus === 'PUBLISHED'
            ? 'Confirmar publicación de lugar'
            : 'Confirmar cambio de estado'
        }
        description={
          pendingStatusChange?.actionKind === 'hide'
            ? 'El lugar dejará de aparecer públicamente, pero permanecerá guardado en RiyMo y podrás restaurarlo posteriormente.'
            : pendingStatusChange?.actionKind === 'restore'
            ? 'El lugar volverá a mostrarse en el catálogo y en el mapa público, conservando toda su información, imágenes y relaciones.'
            : pendingStatusChange
            ? `El estado cambiará de ${STATUS_LABELS[pendingStatusChange.currentStatus]} a ${STATUS_LABELS[pendingStatusChange.newStatus]}.`
            : ''
        }
        operationType={
          pendingStatusChange?.actionKind === 'hide'
            ? 'archive'
            : pendingStatusChange?.newStatus === 'PUBLISHED'
            ? 'publish'
            : 'status'
        }
        recordName={pendingStatusChange?.placeName}
        warningNote={
          pendingStatusChange?.actionKind === 'hide'
            ? 'No se eliminarán registros, imágenes, historial ni relaciones de este lugar.'
            : pendingStatusChange?.newStatus === 'FLAGGED'
            ? 'El lugar quedará marcado como observado para revisión editorial.'
            : undefined
        }
        variant={
          pendingStatusChange?.actionKind === 'hide' ||
          pendingStatusChange?.newStatus === 'FLAGGED'
            ? 'warning'
            : 'normal'
        }
        confirmText={
          pendingStatusChange?.actionKind === 'hide'
            ? 'Sí, ocultar lugar'
            : pendingStatusChange?.actionKind === 'restore'
            ? 'Sí, volver a publicar'
            : pendingStatusChange?.newStatus === 'PUBLISHED'
            ? 'Sí, publicar'
            : 'Confirmar cambio'
        }
        cancelText="Cancelar"
        isLoading={isUpdatingStatus}
        onConfirm={executeConfirmedStatusChange}
        onCancel={() => {
          if (!isUpdatingStatus) setPendingStatusChange(null);
        }}
      />
    </div>
  );
};

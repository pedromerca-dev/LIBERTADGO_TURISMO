/**
 * LibertadGO - Intelligent Travel Planner (La Libertad, Perú)
 * Main Application Component: Coordinated SaaS Workspace inspired by Wanderlog.
 */

import React, { useState, useEffect, useRef } from 'react';
import { Header } from './components/Header.tsx';
import { TripCreationScreen, PublicTopHeader } from './components/TripCreationScreen.tsx';
import { CreateTripModal } from './components/CreateTripModal.tsx';
import { ArchitectureModal } from './components/ArchitectureModal.tsx';
import { DestinationsGallery } from './components/DestinationsGallery.tsx';
import { WorkspaceSidebar, WorkspaceSection } from './components/workspace/WorkspaceSidebar.tsx';
import { WorkspaceContent } from './components/workspace/WorkspaceContent.tsx';
import { MapPanel } from './components/workspace/MapPanel.tsx';
import { INITIAL_PLACES } from './data/initialPlaces.ts';
import { TripItinerary, Place, TripActivity } from './types/catalog.ts';
import { matchesCategory, matchesSearchQuery, matchesLocality } from './utils/filterUtils.ts';
import {
  addPlaceToDay,
  removeActivityAndReindex,
  reorderDayActivities,
  moveActivityToDayAndIndex,
} from './utils/itineraryUtils.ts';
import {
  getInitialActiveTrip,
  loadSavedTripsFromStorage,
  persistSavedTripsToStorage,
  clearLegacyActiveTripStorage,
  resolveSessionResetOnAuthChange,
} from './utils/tripSessionUtils.ts';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { AdminLayout } from './components/admin/AdminLayout.tsx';

function MainAppContent() {
  const { user, isAdmin, isLoading: isAuthLoading } = useAuth();
  const [currentRoute, setCurrentRoute] = useState<'public' | 'admin' | 'login' | 'register'>(() => {
    if (typeof window !== 'undefined') {
      const path = window.location.pathname;
      if (path.startsWith('/admin')) return 'admin';
      if (path.startsWith('/register')) return 'register';
      if (path.startsWith('/login')) return 'login';
    }
    return 'public';
  });

  const navigateTo = (route: 'public' | 'admin' | 'login' | 'register') => {
    setCurrentRoute(route);
    if (typeof window !== 'undefined') {
      const path =
        route === 'admin'
          ? '/admin'
          : route === 'register'
          ? '/register'
          : route === 'login'
          ? '/login'
          : '/';
      window.history.pushState(null, '', path);
    }
  };

  useEffect(() => {
    const handlePopState = () => {
      const path = window.location.pathname;
      if (path.startsWith('/admin')) setCurrentRoute('admin');
      else if (path.startsWith('/register')) setCurrentRoute('register');
      else if (path.startsWith('/login')) setCurrentRoute('login');
      else setCurrentRoute('public');
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);
  // Navigation & view states
  const [activeView, setActiveView] = useState<'workspace' | 'destinations'>('workspace');
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [isArchitectureModalOpen, setIsArchitectureModalOpen] = useState<boolean>(false);
  const [modalTargetDestinationId, setModalTargetDestinationId] = useState<string>('trujillo');
  const [prefillDestinationId, setPrefillDestinationId] = useState<string | null>(null);

  // Wanderlog Workspace State
  const [activeSection, setActiveSection] = useState<WorkspaceSection>('overview');
  const [previousSection, setPreviousSection] = useState<WorkspaceSection | null>(null);
  const [selectedDayNumber, setSelectedDayNumber] = useState<number | null>(null);
  const [mobileTab, setMobileTab] = useState<'content' | 'map'>('content');
  const [isMapCollapsed, setIsMapCollapsed] = useState<boolean>(false);

  // Synchronized catalog & map filter states
  const [selectedCategory, setSelectedCategory] = useState<string>('todas');
  const [selectedLocality, setSelectedLocality] = useState<string>('todas');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Places catalog state (populated strictly from published backend records)
  const [places, setPlaces] = useState<Place[]>([]);
  const [selectedPlace, setSelectedPlace] = useState<Place | null>(null);

  // Synchronized category change handler with detail view cleanup
  const handleCategoryChange = (newCat: string) => {
    setSelectedCategory(newCat);
    if (selectedPlace && !matchesCategory(selectedPlace.category, newCat)) {
      setSelectedPlace(null);
    }
  };

  // Synchronized locality change handler with detail view cleanup (non-destructive)
  const handleLocalityChange = (newLoc: string) => {
    setSelectedLocality(newLoc);
    if (
      selectedPlace &&
      newLoc !== 'todas' &&
      !matchesLocality(selectedPlace.localityId, newLoc)
    ) {
      setSelectedPlace(null);
    }
  };

  // Synchronized search query change handler with detail view cleanup
  const handleSearchChange = (newQuery: string) => {
    setSearchQuery(newQuery);
    if (selectedPlace && newQuery.trim() && !matchesSearchQuery(selectedPlace, newQuery)) {
      setSelectedPlace(null);
    }
  };

  // Centralized place selection handler to synchronize workspace section & map selection
  const handleSelectPlace = (place: Place | null) => {
    setSelectedPlace(place);

    // Only auto-switch to explore if we're not in itinerary or explore mode
    // In itinerary mode, keep user in itinerary mode and show place context
    if (place && activeSection !== 'itinerary' && activeSection !== 'explore') {
      setPreviousSection(activeSection);
      setActiveSection('explore');
    }
  };

  const handleReturnToPreviousSection = () => {
    setSelectedPlace(null);
    if (previousSection) {
      setActiveSection(previousSection);
      setPreviousSection(null);
    }
  };

  // Saved trips persistence state (never auto-seeded with example trip)
  const [savedTrips, setSavedTrips] = useState<TripItinerary[]>(() =>
    loadSavedTripsFromStorage(typeof window !== 'undefined' ? window.localStorage : null)
  );

  // Current active trip - always starts empty (null) on load/reload/new session
  const [currentTrip, setCurrentTrip] = useState<TripItinerary | null>(() => getInitialActiveTrip());

  // Clean up any legacy active-trip pointer on mount
  useEffect(() => {
    clearLegacyActiveTripStorage(typeof window !== 'undefined' ? window.localStorage : null);
  }, []);

  // Persist user-saved trips without storing an active trip pointer
  useEffect(() => {
    persistSavedTripsToStorage(
      typeof window !== 'undefined' ? window.localStorage : null,
      savedTrips
    );
  }, [savedTrips]);

  // Reset workspace to empty state when logging out or starting a new auth session
  const prevUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const decision = resolveSessionResetOnAuthChange(
      prevUserIdRef.current,
      user?.id ?? null,
      isAuthLoading
    );
    prevUserIdRef.current = decision.nextPrevUserId;

    if (decision.shouldResetWorkspace) {
      setCurrentTrip(null);
      setPrefillDestinationId(null);
      setActiveView('workspace');
      setSelectedPlace(null);
      setSelectedDayNumber(null);
      setActiveSection('overview');
      setPreviousSection(null);
      setMobileTab('content');
      clearLegacyActiveTripStorage(typeof window !== 'undefined' ? window.localStorage : null);
    }
  }, [user?.id, isAuthLoading]);

  // Load all published places from the backend using pagination (respecting MAX_PUBLIC_PAGE_SIZE = 100)
  useEffect(() => {
    if (currentRoute !== 'public') return;

    const controller = new AbortController();

    const loadPublishedPlaces = async () => {
      try {
        const PAGE_LIMIT = 100;
        const firstRes = await fetch(`/api/places?page=1&limit=${PAGE_LIMIT}`, {
          signal: controller.signal,
        });
        if (!firstRes.ok) {
          throw new Error(`HTTP ${firstRes.status}`);
        }
        const firstData = await firstRes.json();
        if (!firstData?.success || !Array.isArray(firstData.data)) {
          throw new Error('Respuesta inválida del catálogo público');
        }

        const totalPages =
          typeof firstData.totalPages === 'number' && firstData.totalPages > 1
            ? firstData.totalPages
            : 1;

        const remainingPages =
          totalPages > 1
            ? await Promise.all(
                Array.from({ length: totalPages - 1 }, async (_, index) => {
                  const pageNumber = index + 2;
                  const res = await fetch(`/api/places?page=${pageNumber}&limit=${PAGE_LIMIT}`, {
                    signal: controller.signal,
                  });
                  if (!res.ok) {
                    throw new Error(`HTTP ${res.status} en página ${pageNumber}`);
                  }
                  const data = await res.json();
                  if (!data?.success || !Array.isArray(data.data)) {
                    throw new Error(`Respuesta inválida en página ${pageNumber}`);
                  }
                  return data.data as Place[];
                })
              )
            : [];

        const seenIds = new Set<string>();
        const allPublishedPlaces: Place[] = [];
        for (const pageItems of [firstData.data as Place[], ...remainingPages]) {
          for (const item of pageItems) {
            if (!seenIds.has(item.id)) {
              seenIds.add(item.id);
              allPublishedPlaces.push(item);
            }
          }
        }

        if (!controller.signal.aborted) {
          setPlaces(allPublishedPlaces);
          setSelectedPlace((prev) =>
            prev && !seenIds.has(prev.id) ? null : prev
          );
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (!controller.signal.aborted) {
          console.error('[Catalog] Error cargando lugares publicados desde el backend:', err);
          setPlaces((prev) => (prev.length > 0 ? prev : INITIAL_PLACES));
        }
      }
    };

    void loadPublishedPlaces();

    return () => controller.abort();
  }, [currentRoute]);

  // ==========================================
  // TRIP CREATION & SWITCHING HANDLERS
  // ==========================================
  const handleTripCreated = (newTrip: TripItinerary) => {
    setCurrentTrip(newTrip);
    setPrefillDestinationId(null);
    setSavedTrips((prev) => {
      const filtered = prev.filter((t) => t.id !== newTrip.id);
      return [newTrip, ...filtered];
    });
    setActiveView('workspace');
    setActiveSection('overview');
    setPreviousSection(null);
    setSelectedPlace(null);
    setSelectedDayNumber(null);
    setSelectedCategory('todas');
    setSelectedLocality('todas');
    setSearchQuery('');
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  };

  const handleSelectSavedTrip = (trip: TripItinerary) => {
    setCurrentTrip(trip);
    setActiveView('workspace');
    setActiveSection('overview');
    setPreviousSection(null);
    setSelectedPlace(null);
    setSelectedDayNumber(null);
    setSelectedCategory('todas');
    setSelectedLocality('todas');
    setSearchQuery('');
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  };

  const handleClearActiveTrip = () => {
    setCurrentTrip(null);
    setActiveView('workspace');
    setActiveSection('overview');
    setPreviousSection(null);
    setSelectedPlace(null);
    setSelectedDayNumber(null);
  };

  const handleUpdateTripTitle = (newTitle: string) => {
    if (!currentTrip) return;
    const updated = { ...currentTrip, title: newTitle, updatedAt: new Date().toISOString() };
    setCurrentTrip(updated);
    setSavedTrips((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
  };

  // ==========================================
  // SYNCHRONIZED TRIP ACTIVITIES HANDLERS (PHASE 3)
  // ==========================================

  // 1. Add Place to Day (prevents duplicates in the same day)
  const handleAddPlaceToDay = (place: Place, dayNumber: number) => {
    if (!currentTrip) return;

    const result = addPlaceToDay(currentTrip.activities, currentTrip.id, place, dayNumber);
    if (!result.added) return;

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: result.activities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
    setSelectedPlace(place);
  };

  // 2. Toggle Save Place to Wishlist (savedPlaceIds)
  const handleToggleSavePlace = (placeId: string) => {
    if (!currentTrip) return;

    const existing = new Set(currentTrip.savedPlaceIds || []);
    if (existing.has(placeId)) {
      existing.delete(placeId);
    } else {
      existing.add(placeId);
    }

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      savedPlaceIds: Array.from(existing),
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 3. Remove Activity from Trip (preserves catalog & other days)
  const handleRemoveActivity = (activityId: string) => {
    if (!currentTrip) return;

    const updatedActivities = removeActivityAndReindex(currentTrip.activities, activityId);
    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: updatedActivities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 4. Move Activity between days
  const handleMoveActivityToDay = (activityId: string, targetDayNumber: number) => {
    if (!currentTrip) return;

    const updatedActivities = moveActivityToDayAndIndex(
      currentTrip.activities,
      activityId,
      targetDayNumber
    );

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: updatedActivities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 5. Drag and Drop: Move Activity to target day & specific index
  const handleMoveActivityPosition = (
    activityId: string,
    targetDayNumber: number,
    targetIndex: number
  ) => {
    if (!currentTrip) return;

    const updatedActivities = moveActivityToDayAndIndex(
      currentTrip.activities,
      activityId,
      targetDayNumber,
      targetIndex
    );

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: updatedActivities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 6. Reorder activities within a day using ordered ID list
  const handleReorderActivitiesForDay = (dayNumber: number, orderedActivityIds: string[]) => {
    if (!currentTrip) return;

    const updatedActivities = reorderDayActivities(
      currentTrip.activities,
      dayNumber,
      orderedActivityIds
    );

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: updatedActivities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 7. Step Reorder Activity within Day (Up/Down)
  const handleReorderActivity = (activityId: string, direction: 'up' | 'down') => {
    if (!currentTrip) return;

    const activity = currentTrip.activities.find((a) => a.id === activityId);
    if (!activity) return;

    const dayActivities = currentTrip.activities
      .filter((a) => a.dayNumber === activity.dayNumber)
      .sort((a, b) => a.order - b.order);

    const currentIndex = dayActivities.findIndex((a) => a.id === activityId);
    const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;

    if (targetIndex < 0 || targetIndex >= dayActivities.length) return;

    const targetActivity = dayActivities[targetIndex];

    const updatedActivities = currentTrip.activities.map((a) => {
      if (a.id === activity.id) return { ...a, order: targetActivity.order };
      if (a.id === targetActivity.id) return { ...a, order: activity.order };
      return a;
    });

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: updatedActivities,
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 8. Add Manual Activity
  const handleAddManualActivity = (
    dayNumber: number,
    title: string,
    timeSlot?: string,
    notes?: string
  ) => {
    if (!currentTrip) return;

    const dayActivities = currentTrip.activities.filter((a) => a.dayNumber === dayNumber);

    const newActivity: TripActivity = {
      id: `act_man_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      tripId: currentTrip.id,
      placeId: `custom_${Date.now()}`,
      customTitle: title,
      dayNumber,
      order: dayActivities.length + 1,
      timeSlot,
      notes,
      isVisited: false,
      createdAt: new Date().toISOString(),
    };

    const updatedTrip: TripItinerary = {
      ...currentTrip,
      activities: [...currentTrip.activities, newActivity],
      updatedAt: new Date().toISOString(),
    };

    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  // 9. Update Notes
  const handleUpdateNotes = (notes: string) => {
    if (!currentTrip) return;
    const updatedTrip: TripItinerary = { ...currentTrip, notes, updatedAt: new Date().toISOString() };
    setCurrentTrip(updatedTrip);
    setSavedTrips((prev) => prev.map((t) => (t.id === updatedTrip.id ? updatedTrip : t)));
  };

  if (currentRoute === 'admin') {
    if (isAdmin) {
      return <AdminLayout onGoToPublicApp={() => navigateTo('public')} />;
    }
    return (
      <LoginPage
        portalType="admin"
        onBackToApp={() => navigateTo('public')}
        onLoginSuccess={() => navigateTo('admin')}
      />
    );
  }

  if (currentRoute === 'login' || currentRoute === 'register') {
    return (
      <LoginPage
        portalType="public"
        initialMode={currentRoute === 'register' ? 'register' : 'login'}
        onModeChange={(nextMode) => navigateTo(nextMode)}
        onBackToApp={() => navigateTo('public')}
        onLoginSuccess={() => {
          setActiveView('workspace');
          navigateTo('public');
        }}
      />
    );
  }

  // ==========================================
  // PANTALLA 1: CREAR UN NUEVO VIAJE (INDEPENDIENTE)
  // Sin mapa, sin barra lateral, sin paneles del planificador
  // ==========================================
  if (!currentTrip) {
    if (activeView === 'destinations') {
      return (
        <div className="min-h-dvh flex flex-col bg-white text-[#263B35] antialiased">
          <PublicTopHeader
            activeNav="destinations"
            onNavigatePlan={() => setActiveView('workspace')}
            onNavigateDestinations={() => setActiveView('destinations')}
          />
          <main className="flex-1 overflow-y-auto">
            <DestinationsGallery
              onSelectDestinationForTrip={(locId) => {
                setPrefillDestinationId(locId);
                setActiveView('workspace');
              }}
            />
          </main>
        </div>
      );
    }

    return (
      <TripCreationScreen
        onTripCreated={handleTripCreated}
        initialDestinationId={prefillDestinationId}
        onNavigateDestinations={() => setActiveView('destinations')}
      />
    );
  }

  // ==========================================
  // PANTALLA 2: ESPACIO DE TRABAJO DEL PLANIFICADOR
  // ==========================================
  return (
    <div className="h-dvh flex flex-col overflow-hidden bg-[#F7F2E8]/40 text-[#263B35] antialiased">
      {/* 
        Single Unified Header Bar:
        Always visible, fixed height (h-14 shrink-0), consistent across all views.
      */}
      <Header
        currentTrip={currentTrip}
        activeView={activeView}
        setActiveView={(view) => {
          setActiveView(view);
          if (view === 'workspace') {
            setActiveSection('overview');
            window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
          }
        }}
        onOpenCreateModal={() => {
          setModalTargetDestinationId('trujillo');
          setIsCreateModalOpen(true);
        }}
        onEditTrip={() => {
          if (currentTrip) {
            setModalTargetDestinationId(currentTrip.destinationId);
            setIsCreateModalOpen(true);
          }
        }}
        onUpdateTripTitle={handleUpdateTripTitle}
        onOpenArchitectureModal={() => setIsArchitectureModalOpen(true)}
        onOpenAdmin={() => navigateTo('admin')}
        mobileTab={mobileTab}
        setMobileTab={setMobileTab}
        isMapCollapsed={isMapCollapsed}
        onToggleMapCollapse={() => setIsMapCollapsed((prev) => !prev)}
      />

      {/* Main Viewport Container: strictly bounded to available height */}
      <main className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
        {activeView === 'destinations' ? (
          <div className="flex-1 min-h-0 min-w-0 overflow-y-auto">
            <DestinationsGallery
              onSelectDestinationForTrip={(locId) => {
                setModalTargetDestinationId(locId);
                setIsCreateModalOpen(true);
              }}
            />
          </div>
        ) : (
          /* Workspace: Sidebar + Contenido Central + Mapa Persistente (soporta currentTrip === null) */
          <div className="h-full flex-1 min-h-0 min-w-0 flex flex-col lg:flex-row overflow-hidden">
            {/* Contenedor de Planificación (Sidebar + Contenido Central) */}
            <div
              className={`h-full min-h-0 ${
                mobileTab === 'content' ? 'flex flex-col md:flex-row flex-1 min-w-0' : 'hidden'
              } lg:flex ${isMapCollapsed ? 'flex-1 min-w-0' : 'lg:flex-initial min-w-0'} transition-all z-10 shrink-0`}
            >
              {/* Barra lateral de navegación */}
              <WorkspaceSidebar
                trip={currentTrip}
                activeSection={activeSection}
                onSelectSection={(section) => {
                  setActiveSection(section);
                  setPreviousSection(null);
                  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                }}
                selectedDayNumber={selectedDayNumber}
                onSelectDayNumber={setSelectedDayNumber}
                totalPlacesCount={places.length}
                onOpenCreateModal={() => {
                  setModalTargetDestinationId('trujillo');
                  setIsCreateModalOpen(true);
                }}
              />

              {/* Área central con el contenido de la sección activa */}
              <WorkspaceContent
                trip={currentTrip}
                savedTrips={savedTrips}
                onSelectSavedTrip={handleSelectSavedTrip}
                onOpenCreateModal={() => {
                  setModalTargetDestinationId('trujillo');
                  setIsCreateModalOpen(true);
                }}
                onClearActiveTrip={handleClearActiveTrip}
                places={places}
                selectedPlace={selectedPlace}
                onSelectPlace={handleSelectPlace}
                activeSection={activeSection}
                onSelectSection={setActiveSection}
                selectedDayNumber={selectedDayNumber}
                onSelectDayNumber={setSelectedDayNumber}
                onAddPlaceToDay={handleAddPlaceToDay}
                onToggleSavePlace={handleToggleSavePlace}
                onRemoveActivity={handleRemoveActivity}
                onMoveActivityToDay={handleMoveActivityToDay}
                onMoveActivityPosition={handleMoveActivityPosition}
                onReorderActivitiesForDay={handleReorderActivitiesForDay}
                onReorderActivity={handleReorderActivity}
                onAddManualActivity={handleAddManualActivity}
                onUpdateNotes={handleUpdateNotes}
                isMapCollapsed={isMapCollapsed}
                previousSection={previousSection}
                onReturnToPreviousSection={handleReturnToPreviousSection}
                selectedCategory={selectedCategory}
                onCategoryChange={handleCategoryChange}
                selectedLocality={selectedLocality}
                onLocalityChange={handleLocalityChange}
                searchQuery={searchQuery}
                onSearchChange={handleSearchChange}
              />
            </div>

            {/* Panel Derecho: Mapa Persistente MapLibre */}
            <div
              className={`h-full min-h-0 ${
                mobileTab === 'map' ? 'flex flex-1 min-w-0' : 'hidden'
              } ${isMapCollapsed ? 'lg:flex lg:w-12 lg:flex-none' : 'lg:flex flex-1 min-w-0'} relative overflow-hidden transition-all`}
            >
              <MapPanel
                trip={currentTrip}
                onOpenCreateModal={() => {
                  setModalTargetDestinationId('trujillo');
                  setIsCreateModalOpen(true);
                }}
                places={places}
                selectedPlace={selectedPlace}
                onSelectPlace={handleSelectPlace}
                onAddPlaceToDay={(place, day) => handleAddPlaceToDay(place, day)}
                onRemoveActivity={handleRemoveActivity}
                onToggleSavePlace={handleToggleSavePlace}
                selectedDayNumber={selectedDayNumber}
                onSelectDayNumber={setSelectedDayNumber}
                activeSection={activeSection}
                onSelectSection={setActiveSection}
                isCollapsed={isMapCollapsed}
                onToggleCollapse={() => setIsMapCollapsed((prev) => !prev)}
                mobileTab={mobileTab}
                onSwitchToContent={() => setMobileTab('content')}
                selectedCategory={selectedCategory}
                onCategoryChange={handleCategoryChange}
                selectedLocality={selectedLocality}
                onLocalityChange={handleLocalityChange}
                searchQuery={searchQuery}
                onSearchChange={handleSearchChange}
              />
            </div>
          </div>
        )}
      </main>

      {/* Modal de Creación / Edición de Viaje */}
      <CreateTripModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onTripCreated={handleTripCreated}
        initialDestinationId={modalTargetDestinationId}
      />

      {/* Modal de Arquitectura MVP */}
      <ArchitectureModal
        isOpen={isArchitectureModalOpen}
        onClose={() => setIsArchitectureModalOpen(false)}
      />
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <MainAppContent />
    </AuthProvider>
  );
}

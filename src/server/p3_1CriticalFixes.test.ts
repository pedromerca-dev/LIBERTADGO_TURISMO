import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

import { PostgresPlaceRepository } from './repositories/postgresPlaceRepository.ts';
import { PostgresCreatorsRepository } from './repositories/postgresCreatorsRepository.ts';
import { MemoryCreatorsRepository } from './repositories/memoryCreatorsRepository.ts';
import { setActiveDatabaseAdapterForTesting, resetRepositoriesForTesting } from './repositories/index.ts';
import { setPlaceRepositoryInstance, PlaceRepository, resetPlaceRepositoryForTesting } from './repositories/placeRepository.ts';
import { sanitizePublicVideo, INTERNAL_VIDEO_FIELDS } from './videoSanitizer.ts';
import { apiRouter } from './routes.ts';
import { createToken } from './authService.ts';
import { scopedJsonBodyParser, apiBodyErrorHandler } from './uploadBodyParser.ts';
import { resolveAvatarDeletionTarget, MAX_IMAGE_SIZE_BYTES } from './services/storageService.ts';
import { itineraryMutationRateLimiter } from './rateLimiter.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Minimal valid 1x1 PNG buffer (68 bytes)
const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

interface StartedServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestApp(app: express.Express): Promise<StartedServer> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makePlaceRow(id: string, name: string, status = 'PUBLISHED') {
  return {
    id,
    slug: id,
    name,
    category: 'cultura',
    subcategory: null,
    locality_id: 'trujillo',
    locality_name: 'Trujillo',
    address: 'Centro Histórico, Trujillo',
    latitude: -8.1118,
    longitude: -79.0287,
    geohash: '6nxcc2n',
    short_description: 'Descripción corta',
    full_description: 'Descripción completa',
    phone: null,
    website: null,
    email: null,
    suggested_duration_minutes: 60,
    price_range: '$',
    accessibility_info: null,
    tags: ['historia'],
    status,
    is_verified: true,
    verified_by: null,
    verified_at: null,
    verification_notes: null,
    created_by: null,
    updated_by: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

describe('P3.1.1 — mergeDuplicatesAsync (pruebas unitarias/integración SIMULADAS con PoolClient mock)', () => {
  test('usa exclusivamente client dentro de TX, bloquea FOR UPDATE, reasigna video_places, resuelve conflictos preservando is_primary y reconoce usr_*', async () => {
    const poolQueries: string[] = [];
    const clientQueries: Array<{ sql: string; params?: any[] }> = [];
    let released = false;

    const placeRows = new Map<string, any>([
      ['p_primary', makePlaceRow('p_primary', 'Plaza Mayor')],
      ['p_dup', makePlaceRow('p_dup', 'Plaza Mayor Duplicada')],
    ]);

    const videoPlaces: Array<{ id: string; video_id: string; place_id: string; is_primary: boolean; notes: string | null }> = [
      // Non-conflicting link on duplicate (must be reassigned preserving is_primary = true)
      { id: 'vp_move', video_id: 'vid_1', place_id: 'p_dup', is_primary: true, notes: 'Video principal del dup' },
      // Conflicting link on both primary (is_primary: false) and duplicate (is_primary: true)
      { id: 'vp_prim_conflict', video_id: 'vid_2', place_id: 'p_primary', is_primary: false, notes: null },
      { id: 'vp_dup_conflict', video_id: 'vid_2', place_id: 'p_dup', is_primary: true, notes: 'Nota heredada' },
    ];

    const auditLogs: Array<any[]> = [];
    const users = new Map<string, { id: string; name: string }>([
      ['usr_admin_real_01', { id: 'usr_admin_real_01', name: 'Admin Real RiyMo' }],
    ]);

    const mockClient = {
      query: async (sql: string, params?: any[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        clientQueries.push({ sql: normalized, params });

        if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
          return { rows: [] };
        }
        if (normalized.includes('FROM places WHERE id = ANY($1::text[]) ORDER BY id ASC FOR UPDATE')) {
          const ids: string[] = params?.[0] || [];
          return { rows: ids.filter((id) => placeRows.has(id)).map((id) => ({ id })) };
        }
        if (normalized.startsWith('SELECT * FROM places WHERE id = $1')) {
          const row = placeRows.get(params?.[0]);
          return { rows: row ? [row] : [] };
        }
        if (normalized.startsWith('SELECT * FROM place_images') || normalized.startsWith('SELECT * FROM place_sources') || normalized.startsWith('SELECT * FROM place_opening_hours')) {
          return { rows: [] };
        }
        if (normalized.startsWith('SELECT id, name FROM users WHERE id = $1')) {
          const u = users.get(params?.[0]);
          return { rows: u ? [u] : [] };
        }
        if (normalized.includes('FROM video_places WHERE place_id = $1 ORDER BY video_id ASC FOR UPDATE')) {
          return {
            rows: videoPlaces
              .filter((vp) => vp.place_id === params?.[0])
              .sort((a, b) => a.video_id.localeCompare(b.video_id)),
          };
        }
        if (normalized.includes('FROM video_places WHERE video_id = $1 AND place_id = $2 FOR UPDATE')) {
          const found = videoPlaces.find((vp) => vp.video_id === params?.[0] && vp.place_id === params?.[1]);
          return { rows: found ? [found] : [] };
        }
        if (normalized.startsWith('UPDATE video_places SET is_primary = $1')) {
          const target = videoPlaces.find((vp) => vp.id === params?.[2]);
          if (target) {
            target.is_primary = Boolean(params?.[0]);
            if (!target.notes && params?.[1]) target.notes = params[1];
          }
          return { rows: [] };
        }
        if (normalized.startsWith('UPDATE video_places SET place_id = $1 WHERE id = $2')) {
          const target = videoPlaces.find((vp) => vp.id === params?.[1]);
          if (target) target.place_id = params![0];
          return { rows: [] };
        }
        if (normalized.startsWith('DELETE FROM video_places WHERE id = $1')) {
          const idx = videoPlaces.findIndex((vp) => vp.id === params?.[0]);
          if (idx !== -1) videoPlaces.splice(idx, 1);
          return { rows: [] };
        }
        if (normalized.startsWith("UPDATE places SET status = 'ARCHIVED'")) {
          const row = placeRows.get(params?.[1]);
          if (row) {
            row.status = 'ARCHIVED';
            row.updated_by = params?.[0];
          }
          return { rows: [] };
        }
        if (normalized.startsWith('INSERT INTO place_audit_log')) {
          auditLogs.push(params || []);
          return { rows: [] };
        }
        throw new Error(`Unexpected query in mockClient: ${normalized}`);
      },
      release: () => {
        released = true;
      },
    };

    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        poolQueries.push(sql);
        throw new Error('mergeDuplicatesAsync NO debe ejecutar lecturas sobre this.pool fuera de la transacción');
      },
    } as unknown as Pool;

    const repo = new PostgresPlaceRepository(mockPool);
    const result = await repo.mergeDuplicatesAsync('p_primary', ['p_dup'], 'usr_admin_real_01', 'Admin Real RiyMo');

    assert.equal(result.success, true);
    assert.equal(result.mergedCount, 1);
    assert.equal(released, true);
    assert.equal(poolQueries.length, 0, 'Cero consultas fuera del cliente transaccional');
    assert.ok(clientQueries.some((q) => q.sql === 'BEGIN'));
    assert.ok(clientQueries.some((q) => q.sql.includes('ORDER BY id ASC FOR UPDATE')));
    assert.ok(clientQueries.some((q) => q.sql === 'COMMIT'));

    // Assert video_places integrity after merge
    assert.equal(videoPlaces.filter((vp) => vp.place_id === 'p_dup').length, 0, 'No deben quedar asociaciones en el lugar duplicado');
    const vid1Link = videoPlaces.find((vp) => vp.video_id === 'vid_1' && vp.place_id === 'p_primary');
    assert.ok(vid1Link, 'vid_1 debe reasignarse al lugar principal');
    assert.equal(vid1Link.is_primary, true);

    const vid2Links = videoPlaces.filter((vp) => vp.video_id === 'vid_2');
    assert.equal(vid2Links.length, 1, 'Conflicto UNIQUE(video_id, place_id) debe consolidarse en una sola fila');
    assert.equal(vid2Links[0].place_id, 'p_primary');
    assert.equal(vid2Links[0].is_primary, true, 'Debe preservar is_primary cuando el duplicado lo tenía');
    assert.equal(vid2Links[0].notes, 'Nota heredada', 'Debe conservar notes cuando el principal no las tenía');

    // Assert admin identity usr_* was NOT downgraded to SYSTEM
    assert.equal(auditLogs.length, 2, 'Debe registrar ARCHIVE en duplicado y MERGE en principal');
    for (const entry of auditLogs) {
      assert.equal(entry[2], 'ADMIN', 'actor_type debe ser ADMIN para usr_*');
      assert.equal(entry[3], 'usr_admin_real_01', 'admin_user_id debe preservarse');
      assert.equal(entry[4], 'Admin Real RiyMo');
    }
    assert.equal(placeRows.get('p_dup').updated_by, 'usr_admin_real_01');
  });

  test('ejecuta ROLLBACK completo ante cualquier error dentro de la transacción', async () => {
    const executed: string[] = [];
    let released = false;

    const mockClient = {
      query: async (sql: string, params?: any[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        executed.push(normalized);
        if (normalized === 'BEGIN' || normalized === 'ROLLBACK') return { rows: [] };
        if (normalized.includes('FOR UPDATE') && normalized.includes('FROM places')) return { rows: [{ id: 'p_primary' }, { id: 'p_dup' }] };
        if (normalized.startsWith('SELECT * FROM places WHERE id = $1')) {
          return { rows: [makePlaceRow(params?.[0], `Place ${params?.[0]}`)] };
        }
        if (normalized.startsWith('SELECT * FROM place_images') || normalized.startsWith('SELECT * FROM place_sources') || normalized.startsWith('SELECT * FROM place_opening_hours')) {
          return { rows: [] };
        }
        if (normalized.startsWith('SELECT id, name FROM users')) return { rows: [] };
        if (normalized.includes('FROM video_places')) {
          throw new Error('Simulated DB failure in video_places');
        }
        return { rows: [] };
      },
      release: () => {
        released = true;
      },
    };

    const mockPool = {
      connect: async () => mockClient,
    } as unknown as Pool;

    const repo = new PostgresPlaceRepository(mockPool);
    await assert.rejects(
      () => repo.mergeDuplicatesAsync('p_primary', ['p_dup'], 'usr_missing_fk', 'Admin'),
      /Simulated DB failure in video_places/
    );

    assert.ok(executed.includes('ROLLBACK'), 'Debe ejecutar ROLLBACK ante fallo');
    assert.ok(!executed.includes('COMMIT'), 'No debe ejecutar COMMIT tras fallo');
    assert.equal(released, true, 'Debe liberar el cliente en finally');
  });
});

describe('P3.1.2 — Sanitización unificada de endpoints públicos de videos', () => {
  test('sanitizePublicVideo oculta userId y campos internos de moderación al público y terceros', () => {
    const raw = {
      id: 'vid_1',
      userId: 'usr_secret_123',
      title: 'Tour en Chan Chan',
      platform: 'tiktok',
      videoUrl: 'https://www.tiktok.com/@creator/video/123456',
      status: 'APPROVED',
      moderationNotes: 'Nota interna confidencial',
      moderatedBy: 'usr_admin_999',
      moderatedAt: '2027-01-01T00:00:00.000Z',
      internalNotes: 'Revisión interna',
      adminNotes: 'Solo admin',
    };

    const anonSafe = sanitizePublicVideo(raw, {} as any) as Record<string, any>;
    for (const field of INTERNAL_VIDEO_FIELDS) {
      assert.equal(field in anonSafe, false, `Campo interno ${field} no debe exponerse`);
    }
    assert.equal(anonSafe.title, 'Tour en Chan Chan');

    const otherUserSafe = sanitizePublicVideo(raw, { user: { userId: 'usr_other', role: 'USER' } } as any) as Record<string, any>;
    assert.equal('userId' in otherUserSafe, false);
    assert.equal('moderationNotes' in otherUserSafe, false);

    // Owner on public endpoint (default allowOwnerPrivateFields: false) still omits internal fields
    const ownerPublic = sanitizePublicVideo(raw, { user: { userId: 'usr_secret_123', role: 'USER' } } as any) as Record<string, any>;
    assert.equal('userId' in ownerPublic, false);
    assert.equal('moderationNotes' in ownerPublic, false);

    // Owner on explicit owner endpoint gets private fields
    const ownerDetail = sanitizePublicVideo(raw, { user: { userId: 'usr_secret_123', role: 'USER' } } as any, { allowOwnerPrivateFields: true }) as Record<string, any>;
    assert.equal(ownerDetail.userId, 'usr_secret_123');
    assert.equal(ownerDetail.moderationNotes, 'Nota interna confidencial');

    // Admin keeps full visibility
    const adminView = sanitizePublicVideo(raw, { user: { userId: 'usr_admin', role: 'ADMIN' } } as any) as Record<string, any>;
    assert.equal(adminView.userId, 'usr_secret_123');
    assert.equal(adminView.moderationNotes, 'Nota interna confidencial');
  });

  test('GET /api/places/:id/videos y /api/creators/* no exponen campos internos y bloquean lugares no PUBLISHED', async () => {
    const placeRepo = new PlaceRepository();
    const creatorsRepo = new MemoryCreatorsRepository();
    setPlaceRepositoryInstance(placeRepo);
    setActiveDatabaseAdapterForTesting(creatorsRepo);

    const published = await placeRepo.createPlace(
      {
        name: 'Huaca del Sol Test',
        category: 'cultura',
        localityId: 'trujillo',
        coordinates: { lat: -8.134, lng: -78.993 },
        shortDescription: 'Sitio arqueológico',
        status: 'PUBLISHED',
      },
      'usr_admin',
      'Admin'
    );
    const draft = await placeRepo.createPlace(
      {
        name: 'Lugar Borrador Test',
        category: 'cultura',
        localityId: 'trujillo',
        coordinates: { lat: -8.135, lng: -78.994 },
        shortDescription: 'No público',
        status: 'DRAFT',
      },
      'usr_admin',
      'Admin'
    );

    const profile = await creatorsRepo.createCreatorProfile({
      userId: 'usr_creator_pub',
      handle: 'sanitizetest',
      displayName: 'Sanitize Test',
      primaryPlatform: 'tiktok',
      isPublic: true,
      isVerified: true,
    });

    const video = await creatorsRepo.createSubmission(
      {
        userId: 'usr_creator_pub',
        creatorProfileId: profile.id,
        platform: 'tiktok',
        externalVideoId: '777888999000111222',
        videoUrl: 'https://www.tiktok.com/@sanitizetest/video/777888999000111222',
        embedUrl: 'https://www.tiktok.com/embed/v2/777888999000111222',
        title: 'Video público sanitizado',
        contentType: 'PLACE',
        category: 'cultura',
        localityId: 'trujillo',
        status: 'APPROVED',
      },
      [published.id, draft.id],
      published.id
    );

    await creatorsRepo.updateSubmissionStatus(video.id, 'APPROVED', 'Nota privada de moderación', 'usr_admin_mod');

    const app = express();
    app.use(scopedJsonBodyParser);
    app.use('/api', apiRouter);
    app.use(apiBodyErrorHandler);
    const srv = await startTestApp(app);

    try {
      // 1. /api/places/:id/videos on PUBLISHED place
      const resPlaceVideos = await fetch(`${srv.baseUrl}/api/places/${published.id}/videos`);
      assert.equal(resPlaceVideos.status, 200);
      const bodyPlaceVideos = await resPlaceVideos.json();
      assert.equal(bodyPlaceVideos.data.length, 1);
      for (const field of INTERNAL_VIDEO_FIELDS) {
        assert.equal(field in bodyPlaceVideos.data[0], false, `/api/places/:id/videos filtró ${field}`);
      }

      // 2. /api/places/:id/videos on DRAFT place -> 404
      const resDraft = await fetch(`${srv.baseUrl}/api/places/${draft.id}/videos`);
      assert.equal(resDraft.status, 404);

      // 3. /api/creators/videos
      const resList = await fetch(`${srv.baseUrl}/api/creators/videos`);
      assert.equal(resList.status, 200);
      const bodyList = await resList.json();
      for (const field of INTERNAL_VIDEO_FIELDS) {
        assert.equal(field in bodyList.data[0], false, `/api/creators/videos filtró ${field}`);
      }

      // 4. /api/creators/profiles/:handle
      const resProfile = await fetch(`${srv.baseUrl}/api/creators/profiles/sanitizetest`);
      assert.equal(resProfile.status, 200);
      const bodyProfile = await resProfile.json();
      assert.equal(bodyProfile.data.videos.length, 1);
      for (const field of INTERNAL_VIDEO_FIELDS) {
        assert.equal(field in bodyProfile.data.videos[0], false, `/api/creators/profiles/:handle filtró ${field}`);
      }

      // 5. /api/creators/places/:placeId/videos
      const resCreatorsPlace = await fetch(`${srv.baseUrl}/api/creators/places/${published.id}/videos`);
      assert.equal(resCreatorsPlace.status, 200);
      const bodyCreatorsPlace = await resCreatorsPlace.json();
      for (const field of INTERNAL_VIDEO_FIELDS) {
        assert.equal(field in bodyCreatorsPlace.data[0], false, `/api/creators/places/:id/videos filtró ${field}`);
      }
    } finally {
      resetRepositoriesForTesting();
      resetPlaceRepositoryForTesting();
      await srv.close();
    }
  });
});

describe('P3.1.3 — Autorización y propiedad en mutaciones de itinerarios', () => {
  test('flujo invitado seguro con X-Itinerary-Token, bloqueo a terceros y propiedad para usuarios autenticados', async () => {
    itineraryMutationRateLimiter.clearForTesting();
    const placeRepo = new PlaceRepository();
    setPlaceRepositoryInstance(placeRepo);
    const place = await placeRepo.createPlace(
      {
        name: 'Plaza Test Itinerario',
        category: 'cultura',
        localityId: 'trujillo',
        coordinates: { lat: -8.1118, lng: -79.0287 },
        shortDescription: 'Lugar de prueba',
        status: 'PUBLISHED',
      },
      'usr_admin',
      'Admin'
    );

    const app = express();
    app.use(scopedJsonBodyParser);
    app.use('/api', apiRouter);
    app.use(apiBodyErrorHandler);
    const srv = await startTestApp(app);

    try {
      // Guest creates itinerary
      const createGuest = await fetch(`${srv.baseUrl}/api/itineraries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destinationId: 'trujillo', title: 'Viaje Invitado' }),
      });
      assert.equal(createGuest.status, 201);
      const guestTokenHeader = createGuest.headers.get('x-itinerary-token');
      const guestJson = await createGuest.json();
      assert.ok(guestTokenHeader, 'Debe emitir X-Itinerary-Token');
      assert.equal(guestJson.editToken, guestTokenHeader);
      assert.equal('editToken' in guestJson.data, false, 'data no debe incluir editToken');
      const guestTripId = guestJson.data.id;

      // GET does not expose token or hash
      const getGuest = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}`);
      assert.equal(getGuest.status, 200);
      const getGuestJson = await getGuest.json();
      assert.equal('editToken' in getGuestJson.data, false);
      assert.equal('editTokenHash' in getGuestJson.data, false);

      // Mutate without auth or token -> 401
      const noAuth = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}/activities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(noAuth.status, 401);
      assert.ok(noAuth.headers.get('x-ratelimit-limit'), 'Debe incluir cabecera de rate limiting');

      // Mutate with wrong token -> 403
      const wrongToken = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}/activities`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Itinerary-Token': 'invalid_token_value',
        },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(wrongToken.status, 403);

      // Mutate with valid guest capability token -> 201
      const addOk = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}/activities`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Itinerary-Token': guestTokenHeader,
        },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(addOk.status, 201);
      const actId = (await addOk.json()).data.id;

      // Delete with wrong token -> 403
      const delBad = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}/activities/${actId}`, {
        method: 'DELETE',
        headers: { 'X-Itinerary-Token': 'wrong_token' },
      });
      assert.equal(delBad.status, 403);

      // Delete with valid guest token -> 200
      const delOk = await fetch(`${srv.baseUrl}/api/itineraries/${guestTripId}/activities/${actId}`, {
        method: 'DELETE',
        headers: { 'X-Itinerary-Token': guestTokenHeader },
      });
      assert.equal(delOk.status, 200);

      // Authenticated user itinerary: owner allowed, third-party rejected
      const ownerJwt = createToken({ id: 'usr_owner_1', email: 'owner@test.pe', name: 'Owner', role: 'USER' });
      const otherJwt = createToken({ id: 'usr_other_2', email: 'other@test.pe', name: 'Other', role: 'USER' });

      const createOwned = await fetch(`${srv.baseUrl}/api/itineraries`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ destinationId: 'huanchaco', title: 'Viaje Privado' }),
      });
      assert.equal(createOwned.status, 201);
      const ownedTripId = (await createOwned.json()).data.id;

      const thirdPartyAdd = await fetch(`${srv.baseUrl}/api/itineraries/${ownedTripId}/activities`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${otherJwt}`,
        },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(thirdPartyAdd.status, 403);

      const ownerAdd = await fetch(`${srv.baseUrl}/api/itineraries/${ownedTripId}/activities`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(ownerAdd.status, 201);

      // Non-existent itinerary with auth -> 404
      const missingTrip = await fetch(`${srv.baseUrl}/api/itineraries/trip_nonexistent/activities`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ placeId: place.id, dayNumber: 1 }),
      });
      assert.equal(missingTrip.status, 404);
    } finally {
      await srv.close();
    }
  });
});

describe('P3.1.4 — Protección de eliminación de avatares (isAvatarUrlInUse y prefijo avatars/)', () => {
  test('isAvatarUrlInUse detecta referencias exactas y por clave en Memory y Postgres (simulado)', async () => {
    const mem = new MemoryCreatorsRepository();
    await mem.createCreatorProfile({
      userId: null,
      handle: 'avatarref',
      displayName: 'Avatar Ref',
      avatarUrl: '/uploads/avatars/creator_avatar_shared_1.png',
      primaryPlatform: 'tiktok',
      isPublic: true,
    });

    assert.equal(await mem.isAvatarUrlInUse('/uploads/avatars/creator_avatar_shared_1.png'), true);
    assert.equal(await mem.isAvatarUrlInUse('avatars/creator_avatar_shared_1.png'), true);
    assert.equal(await mem.isAvatarUrlInUse('avatars/creator_avatar_unused.png'), false);

    // Verify PostgresCreatorsRepository SQL is parameterized (simulated pool without real DB connection)
    const capturedQueries: Array<{ sql: string; params?: any[] }> = [];
    const mockPgRepo = Object.create(PostgresCreatorsRepository.prototype) as PostgresCreatorsRepository;
    (mockPgRepo as any).pool = {
      query: async (sql: string, params?: any[]) => {
        capturedQueries.push({ sql, params });
        return { rows: [{ '?column?': 1 }] };
      },
    };
    assert.equal(await mockPgRepo.isAvatarUrlInUse('avatars/test_1.png'), true);
    assert.ok(capturedQueries[0].sql.includes('creator_profiles'));
    assert.deepEqual(capturedQueries[0].params, ['avatars/test_1.png', '/avatars/test_1.png']);
  });

  test('resolveAvatarDeletionTarget bloquea prefijos externos, places/ y path traversal', () => {
    assert.ok(resolveAvatarDeletionTarget('/uploads/avatars/ok_avatar.png'));
    assert.ok(resolveAvatarDeletionTarget('avatars/ok_avatar.png'));
    assert.equal(resolveAvatarDeletionTarget('/uploads/places/not_an_avatar.png'), null);
    assert.equal(resolveAvatarDeletionTarget('places/not_an_avatar.png'), null);
    assert.equal(resolveAvatarDeletionTarget('https://p16-common-sign.tiktokcdn.com/avatar.jpg'), null);
    assert.equal(resolveAvatarDeletionTarget('/uploads/avatars/../../etc/passwd'), null);
    assert.equal(resolveAvatarDeletionTarget('/uploads/avatars/%2e%2e/secret.png'), null);
  });

  test('DELETE /api/admin/uploads/avatar devuelve 409 si está en uso, 400 en URL externa y borra si no tiene referencias', async () => {
    const creatorsRepo = new MemoryCreatorsRepository();
    setActiveDatabaseAdapterForTesting(creatorsRepo);

    const sharedUrl = '/uploads/avatars/p3_1_shared_test.png';
    const unusedFile = 'p3_1_unused_test.png';
    const unusedUrl = `/uploads/avatars/${unusedFile}`;

    await creatorsRepo.createCreatorProfile({
      userId: null,
      handle: 'sharedavataruser',
      displayName: 'Shared Avatar',
      avatarUrl: sharedUrl,
      primaryPlatform: 'tiktok',
      isPublic: true,
    });

    const uploadsDir = path.resolve(__dirname, '../../public/uploads/avatars');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const unusedPath = path.join(uploadsDir, unusedFile);
    fs.writeFileSync(unusedPath, VALID_PNG_BUFFER);

    const adminJwt = createToken({ id: 'usr_admin_av', email: 'admin@riymo.pe', name: 'Admin', role: 'ADMIN' });
    const app = express();
    app.use(scopedJsonBodyParser);
    app.use('/api', apiRouter);
    app.use(apiBodyErrorHandler);
    const srv = await startTestApp(app);

    try {
      // External URL -> 400
      const extRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ url: 'https://p16-common-sign.tiktokcdn.com/pic.jpg' }),
      });
      assert.equal(extRes.status, 400);

      // places/ prefix -> 400
      const placeRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ url: '/uploads/places/place_1.jpg' }),
      });
      assert.equal(placeRes.status, 400);

      // In-use avatar -> 409 Conflict
      const inUseRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ url: sharedUrl }),
      });
      assert.equal(inUseRes.status, 409);

      // Unused avatar -> 200 and physically deleted
      const okRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ url: unusedUrl }),
      });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.deleted, true);
      assert.equal(fs.existsSync(unusedPath), false);

      // Concurrent delete race protection -> second request returns 409
      const slowFile = 'p3_1_race_test.png';
      const slowUrl = `/uploads/avatars/${slowFile}`;
      const slowPath = path.join(uploadsDir, slowFile);
      fs.writeFileSync(slowPath, VALID_PNG_BUFFER);
      let resolveSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        resolveSlow = resolve;
      });
      let slowCheckEntered = false;
      const origCheck = creatorsRepo.isAvatarUrlInUse.bind(creatorsRepo);
      creatorsRepo.isAvatarUrlInUse = async (candidate: string) => {
        if (candidate.includes(slowFile) && !slowCheckEntered) {
          slowCheckEntered = true;
          await slowGate;
        }
        return origCheck(candidate);
      };

      try {
        const req1Promise = fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminJwt}`,
          },
          body: JSON.stringify({ url: slowUrl }),
        });

        // Wait until req1 enters isAvatarUrlInUse (guaranteed to hold inFlightAvatarDeletions)
        for (let i = 0; i < 40 && !slowCheckEntered; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(slowCheckEntered, true, 'req1 debe estar en curso antes de enviar req2');

        const req2 = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminJwt}`,
          },
          body: JSON.stringify({ url: slowUrl }),
        });
        assert.equal(req2.status, 409, 'Segunda eliminación concurrente debe retornar 409');

        resolveSlow();
        const req1 = await req1Promise;
        assert.equal(req1.status, 200);
      } finally {
        resolveSlow();
        creatorsRepo.isAvatarUrlInUse = origCheck;
        if (fs.existsSync(slowPath)) fs.unlinkSync(slowPath);
      }
    } finally {
      if (fs.existsSync(unusedPath)) fs.unlinkSync(unusedPath);
      resetRepositoriesForTesting();
      await srv.close();
    }
  });
});

describe('P3.1.5 — Límite selectivo de subidas (scopedJsonBodyParser + validaciones reales)', () => {
  test('mantiene 200kb global, permite base64 >200kb y binario válido en subidas, y rechaza >5MB y MIME falso', async () => {
    const adminJwt = createToken({ id: 'usr_admin_up', email: 'admin@riymo.pe', name: 'Admin', role: 'ADMIN' });
    const app = express();
    app.use(scopedJsonBodyParser);
    app.use(apiBodyErrorHandler);
    app.use('/api', apiRouter);
    app.use(apiBodyErrorHandler);
    const srv = await startTestApp(app);

    const createdFiles: string[] = [];
    const trackAndClean = (url?: string) => {
      if (url && url.startsWith('/uploads/avatars/')) {
        const filename = url.replace('/uploads/avatars/', '');
        createdFiles.push(path.resolve(__dirname, '../../public/uploads/avatars', filename));
      }
    };

    try {
      // 1. Valid binary PNG upload -> 201
      const binRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-Filename': 'valid.png',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: VALID_PNG_BUFFER,
      });
      assert.equal(binRes.status, 201);
      const binJson = await binRes.json();
      trackAndClean(binJson.data?.url);

      // 2. Valid base64 PNG > 200kb (padded after valid PNG header/IEND chunk) -> 201
      const paddedPng = Buffer.concat([VALID_PNG_BUFFER, Buffer.alloc(220 * 1024, 0)]);
      const b64Res = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          imageBase64: `data:image/png;base64,${paddedPng.toString('base64')}`,
          filename: 'large_valid.png',
          mimeType: 'image/png',
        }),
      });
      assert.equal(b64Res.status, 201);
      const b64Json = await b64Res.json();
      trackAndClean(b64Json.data?.url);

      // 3. Normal JSON > 200kb on non-upload route -> 413 JSON
      const bigNormalRes = await fetch(`${srv.baseUrl}/api/itineraries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destinationId: 'trujillo', title: 'x'.repeat(250 * 1024) }),
      });
      assert.equal(bigNormalRes.status, 413);
      const bigNormalJson = await bigNormalRes.json();
      assert.equal(bigNormalJson.success, false);

      // 4. DELETE on upload path with >200kb JSON -> 413 (only POST is scoped)
      const bigDeleteRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ url: '/uploads/avatars/' + 'a'.repeat(250 * 1024) }),
      });
      assert.equal(bigDeleteRes.status, 413);

      // 5. Image > 5MB (binary) -> 413
      const hugePng = Buffer.concat([VALID_PNG_BUFFER, Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1024, 0)]);
      const hugeRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: hugePng,
      });
      assert.equal(hugeRes.status, 413);

      // 6. Fake MIME (non-image payload claiming image/png) -> 400
      const fakeMimeRes = await fetch(`${srv.baseUrl}/api/admin/uploads/avatar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: Buffer.from('<?php echo "not an image"; ?>', 'utf8'),
      });
      assert.equal(fakeMimeRes.status, 400);
    } finally {
      for (const file of createdFiles) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
      await srv.close();
    }
  });
});

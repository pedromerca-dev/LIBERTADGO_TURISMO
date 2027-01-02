import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { adminRouter } from './adminRoutes.ts';
import { MemoryCreatorsRepository } from './repositories/memoryCreatorsRepository.ts';
import {
  setActiveDatabaseAdapterForTesting,
  resetRepositoriesForTesting,
} from './repositories/index.ts';
import { authMiddleware, createToken, hashPassword } from './authService.ts';
import {
  serializeInternalNotes,
  parseModerationLogRow,
  escapeLikePattern,
  normalizeModerationSearchQuery,
} from './repositories/postgresCreatorsRepository.ts';
import { VideoHistoryModal } from '../components/admin/VideoHistoryModal.tsx';
import { AdminCreatorModerationView } from '../components/admin/AdminCreatorModerationView.tsx';
import { AdminToastProvider } from '../components/admin/AdminToastContext.tsx';
import { AuthProvider } from '../context/AuthContext.tsx';

let server: http.Server;
let baseUrl: string;
let repo: MemoryCreatorsRepository;
let adminToken: string;
let userToken: string;
let adminId: string;
let creatorProfileId: string;

async function apiJson(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, json };
}

before(async () => {
  repo = new MemoryCreatorsRepository();
  setActiveDatabaseAdapterForTesting(repo);

  const admin = await repo.createUser({
    email: 'admin.mod.adv@riymo.test',
    passwordHash: hashPassword('AdminTest2026!'),
    name: 'Admin Editorial',
    role: 'ADMIN',
  });
  adminId = admin.id;
  adminToken = createToken({ id: admin.id, email: admin.email, name: admin.name, role: 'ADMIN' });

  const normalUser = await repo.createUser({
    email: 'user.mod.adv@riymo.test',
    passwordHash: hashPassword('UserTest2026!'),
    name: 'Usuario Normal',
    role: 'USER',
  });
  userToken = createToken({
    id: normalUser.id,
    email: normalUser.email,
    name: normalUser.name,
    role: 'USER',
  });

  const profile = await repo.saveCreatorProfile({
    userId: normalUser.id,
    handle: 'turismotrujillo',
    displayName: 'Turismo Trujillo Oficial',
    bio: 'Creador verificado de pruebas',
    avatarUrl: null,
    primaryPlatform: 'tiktok',
    tiktokUrl: 'https://www.tiktok.com/@turismotrujillo',
    instagramUrl: null,
    youtubeUrl: null,
    isPublic: true,
    isVerified: true,
  });
  creatorProfileId = profile.id;

  const app = express();
  app.use(express.json());
  app.use(authMiddleware);
  app.use('/api/admin', adminRouter);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
  resetRepositoriesForTesting();
});

test('1. AuthZ: ADMIN allowed, USER rejected (403), unauthenticated rejected (401)', async () => {
  const unauth = await apiJson('/api/admin/moderation/queue');
  assert.equal(unauth.status, 401);

  const forbidden = await apiJson('/api/admin/moderation/queue', { token: userToken });
  assert.equal(forbidden.status, 403);

  const ok = await apiJson('/api/admin/moderation/queue', { token: adminToken });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.success, true);
});

test('2-6 & 12. Moderation workflow: APPROVE, OBSERVE, REJECT, HIDE, RESTORE, strict transitions, counter sync & separated internalNotes', async () => {
  // Create PENDING video linked to creator profile
  const video = await repo.createSubmission({
    userId: adminId,
    creatorProfileId,
    platform: 'tiktok',
    externalVideoId: '7500000000000000001',
    videoUrl: 'https://www.tiktok.com/@turismotrujillo/video/7500000000000000001',
    embedUrl: 'https://www.tiktok.com/embed/v2/7500000000000000001',
    thumbnailUrl: 'https://cdn.example.com/thumb1.jpg',
    title: 'Amanecer en Huanchaco',
    description: 'Video de prueba para flujo editorial completo',
    contentType: 'PLACE',
    category: 'playas',
    localityId: 'huanchaco',
    status: 'PENDING',
  });

  // Counter starts at 0
  let creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 0);

  // RESTORE must fail on PENDING
  const restorePending = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'RESTORE' },
  });
  assert.equal(restorePending.status, 400);

  // HIDE must fail on PENDING (only APPROVED can be hidden)
  const hidePending = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'HIDE', reason: 'No debería permitir ocultar pendiente' },
  });
  assert.equal(hidePending.status, 400);

  // OBSERVE without reason or too short MUST fail with 400
  const obsMissing = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'OBSERVE', reason: '  ' },
  });
  assert.equal(obsMissing.status, 400);

  const obsShort = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'OBSERVE', reason: 'ab' },
  });
  assert.equal(obsShort.status, 400);

  // OBSERVE with valid reason & separate internalNotes
  const obsOk = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: {
      action: 'OBSERVE',
      reason: 'Falta precisar la ubicación exacta en Huanchaco',
      internalNotes: 'Nota confidencial de revisión #1',
    },
  });
  assert.equal(obsOk.status, 200);
  assert.equal(obsOk.json.data.status, 'OBSERVED');

  // RESTORE must fail on OBSERVED
  const restoreObserved = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'RESTORE' },
  });
  assert.equal(restoreObserved.status, 400);

  // APPROVE OBSERVED -> APPROVED (counter 0 -> 1, NO internalNotes contamination)
  const approveOk = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'APPROVE', reason: 'Corregido y listo para publicar' },
  });
  assert.equal(approveOk.status, 200);
  assert.equal(approveOk.json.data.status, 'APPROVED');
  creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 1);

  // RESTORE must fail on APPROVED
  const restoreApproved = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'RESTORE' },
  });
  assert.equal(restoreApproved.status, 400);

  // Duplicate APPROVE must fail on APPROVED
  const approveDup = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'APPROVE' },
  });
  assert.equal(approveDup.status, 400);

  // HIDE without reason MUST fail with 400
  const hideNoReason = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'HIDE' },
  });
  assert.equal(hideNoReason.status, 400);

  // HIDE APPROVED -> HIDDEN (counter 1 -> 0)
  const hideOk = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'HIDE', reason: 'Temporalmente fuera de temporada turística' },
  });
  assert.equal(hideOk.status, 200);
  assert.equal(hideOk.json.data.status, 'HIDDEN');
  creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 0);

  // Generic APPROVE must fail on HIDDEN (must use RESTORE)
  const approveHidden = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'APPROVE' },
  });
  assert.equal(approveHidden.status, 400);

  // RESTORE HIDDEN -> APPROVED (counter 0 -> 1)
  const restoreOk = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'RESTORE' },
  });
  assert.equal(restoreOk.status, 200);
  assert.equal(restoreOk.json.data.status, 'APPROVED');
  creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 1);

  // REJECT without reason MUST fail with 400
  const rejectNoReason = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'REJECT', reason: '' },
  });
  assert.equal(rejectNoReason.status, 400);

  // REJECT APPROVED -> REJECTED (counter 1 -> 0)
  const rejectOk = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'REJECT', reason: 'Derechos de música no autorizados' },
  });
  assert.equal(rejectOk.status, 200);
  assert.equal(rejectOk.json.data.status, 'REJECTED');
  creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 0);

  // RESTORE must fail on REJECTED
  const restoreRejected = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'RESTORE' },
  });
  assert.equal(restoreRejected.status, 400);

  // APPROVE REJECTED -> APPROVED (counter 0 -> 1)
  const reapprove = await apiJson(`/api/admin/moderation/${video.id}/action`, {
    method: 'POST',
    token: adminToken,
    body: { action: 'APPROVE', reason: 'Audio reemplazado con licencia válida' },
  });
  assert.equal(reapprove.status, 200);
  creator = await repo.findCreatorProfileById(creatorProfileId);
  assert.equal(creator?.totalApprovedVideos, 1);

  // History log check: action types, order, strict separation of internalNotes vs reason
  const histRes = await apiJson(`/api/admin/moderation/${video.id}/history`, {
    token: adminToken,
  });
  assert.equal(histRes.status, 200);
  const logs = histRes.json.data as Array<Record<string, any>>;
  assert.equal(logs.length, 6);

  const observeLog = logs.find((l) => l.action === 'OBSERVE');
  assert.ok(observeLog);
  assert.equal(observeLog.reason, 'Falta precisar la ubicación exacta en Huanchaco');
  assert.equal(observeLog.internalNotes, 'Nota confidencial de revisión #1');

  const approveLog = logs.find((l) => l.action === 'APPROVE' && l.previousStatus === 'OBSERVED');
  assert.ok(approveLog);
  assert.equal(approveLog.reason, 'Corregido y listo para publicar');
  assert.equal(approveLog.internalNotes, null, 'reason must NEVER leak into internalNotes');

  const restoreLog = logs.find((l) => l.action === 'RESTORE');
  assert.ok(restoreLog);
  assert.equal(restoreLog.previousStatus, 'HIDDEN');
  assert.equal(restoreLog.newStatus, 'APPROVED');
  assert.equal(restoreLog.adminName, 'Admin Editorial');
});

test('7. PUT /api/admin/videos/:id blocks silent status changes while allowing metadata updates', async () => {
  const video = await repo.createSubmission({
    userId: adminId,
    creatorProfileId: null,
    platform: 'youtube',
    externalVideoId: 'vidSilent01',
    videoUrl: 'https://www.youtube.com/watch?v=vidSilent01',
    embedUrl: 'https://www.youtube.com/embed/vidSilent01',
    thumbnailUrl: null,
    title: 'Ruta colonial de Trujillo',
    description: 'Descripción original',
    contentType: 'ROUTE',
    category: 'cultura',
    localityId: 'trujillo',
    status: 'PENDING',
  });

  // Attempting to silently flip PENDING -> APPROVED via PUT must fail with 400
  const silentChange = await apiJson(`/api/admin/videos/${video.id}`, {
    method: 'PUT',
    token: adminToken,
    body: {
      title: 'Ruta colonial de Trujillo',
      status: 'APPROVED',
    },
  });
  assert.equal(silentChange.status, 400);

  // Editing metadata WITHOUT changing status must succeed and keep PENDING
  const metaUpdate = await apiJson(`/api/admin/videos/${video.id}`, {
    method: 'PUT',
    token: adminToken,
    body: {
      title: 'Ruta colonial de Trujillo (Editado)',
      description: 'Descripción actualizada',
    },
  });
  assert.equal(metaUpdate.status, 200);
  assert.equal(metaUpdate.json.data.status, 'PENDING');
  assert.equal(metaUpdate.json.data.title, 'Ruta colonial de Trujillo (Editado)');
});

test('8. History parser maintains legacy __AUDIT_META__ compatibility and supports RESTORE', () => {
  const serializedRestore = serializeInternalNotes('RESTORE', null, 'Verificado con editor');
  const parsedRestore = parseModerationLogRow({
    id: 'log_r1',
    videoId: 'vid_1',
    adminUserId: 'adm_1',
    previousStatus: 'HIDDEN',
    newStatus: 'APPROVED',
    reason: 'Restaurado tras corrección',
    internalNotes: serializedRestore,
    createdAt: new Date().toISOString(),
    adminName: 'Admin Prueba',
  });
  assert.equal(parsedRestore.action, 'RESTORE');
  assert.equal(parsedRestore.previousStatus, 'HIDDEN');
  assert.equal(parsedRestore.newStatus, 'APPROVED');
  assert.equal(parsedRestore.internalNotes, 'Verificado con editor');
  assert.equal(parsedRestore.reason, 'Restaurado tras corrección');

  // Legacy row without __AUDIT_META__
  const parsedLegacy = parseModerationLogRow({
    id: 'log_legacy',
    videoId: 'vid_legacy',
    adminUserId: 'adm_legacy',
    previousStatus: 'PENDING',
    newStatus: 'REJECTED',
    reason: 'Contenido fuera de tema',
    internalNotes: 'Nota plana histórica',
    createdAt: '2026-01-10T10:00:00.000Z',
    adminName: 'Admin Histórico',
  });
  assert.equal(parsedLegacy.action, 'REJECT');
  assert.equal(parsedLegacy.internalNotes, 'Nota plana histórica');
  assert.equal(parsedLegacy.reason, 'Contenido fuera de tema');
});

test('9-11. Pagination, combined filters, and search work accurately on moderation queue', async () => {
  // Seed 14 additional videos across platforms, localities, categories, thumbnails, and creator links
  for (let i = 1; i <= 14; i++) {
    await repo.createSubmission({
      userId: adminId,
      creatorProfileId: i % 3 === 0 ? creatorProfileId : null,
      externalCreatorHandle: i % 3 === 0 ? null : `externo_${i}`,
      externalCreatorDisplayName: i % 3 === 0 ? null : `Creador Externo ${i}`,
      platform: i % 2 === 0 ? 'tiktok' : 'instagram',
      externalVideoId: `ext_pag_${1000 + i}`,
      videoUrl:
        i % 2 === 0
          ? `https://www.tiktok.com/@externo_${i}/video/760000000000000${100 + i}`
          : `https://www.instagram.com/reel/pag_${i}/`,
      embedUrl:
        i % 2 === 0
          ? `https://www.tiktok.com/embed/v2/760000000000000${100 + i}`
          : `https://www.instagram.com/reel/pag_${i}/embed`,
      thumbnailUrl: i % 4 === 0 ? `https://cdn.example.com/p_${i}.jpg` : null,
      title: `Video Editorial #${i} — ${i % 2 === 0 ? 'Gastronomía Moche' : 'Playas Norte'}`,
      description: `Descripción editorial ${i}`,
      contentType: 'PLACE',
      category: i % 2 === 0 ? 'restaurantes' : 'playas',
      localityId: i % 2 === 0 ? 'moche' : 'pacasmayo',
      status: i <= 3 ? 'HIDDEN' : i <= 6 ? 'PENDING' : 'APPROVED',
    });
  }

  // Page 1 (limit=12)
  const p1 = await apiJson('/api/admin/moderation/queue?status=ALL&page=1&limit=12', {
    token: adminToken,
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.data.length, 12);
  assert.equal(p1.json.total, 16); // 2 from earlier tests + 14 seeded
  assert.equal(p1.json.totalPages, 2);
  assert.equal(p1.json.page, 1);
  assert.equal(p1.json.countsByStatus.ALL, 16);
  assert.equal(p1.json.countsByStatus.HIDDEN, 3);
  assert.equal(p1.json.countsByStatus.PENDING, 4); // 1 from test 7 + 3 seeded
  assert.equal(p1.json.countsByStatus.APPROVED, 9); // 1 from test 2 + 8 seeded

  // Page 2 (limit=12)
  const p2 = await apiJson('/api/admin/moderation/queue?status=ALL&page=2&limit=12', {
    token: adminToken,
  });
  assert.equal(p2.status, 200);
  assert.equal(p2.json.data.length, 4);
  assert.equal(p2.json.page, 2);
  assert.equal(p2.json.countsByStatus.ALL, 16);

  // Combined filters: tiktok + moche + restaurantes + external + without thumbnail + APPROVED
  const combined = await apiJson(
    '/api/admin/moderation/queue?status=APPROVED&platform=tiktok&localityId=moche&category=restaurantes&hasCreator=external&hasThumbnail=without',
    { token: adminToken }
  );
  assert.equal(combined.status, 200);
  assert.ok(combined.json.data.length >= 1);
  for (const item of combined.json.data) {
    assert.equal(item.status, 'APPROVED');
    assert.equal(item.platform, 'tiktok');
    assert.equal(item.localityId, 'moche');
    assert.equal(item.category, 'restaurantes');
    assert.equal(item.creatorProfileId, null);
    assert.equal(item.thumbnailUrl, null);
  }

  // Search by @handle (with leading @)
  const searchHandle = await apiJson('/api/admin/moderation/queue?status=ALL&q=@externo_10', {
    token: adminToken,
  });
  assert.equal(searchHandle.status, 200);
  assert.equal(searchHandle.json.total, 1);
  assert.equal(searchHandle.json.data[0].externalCreatorHandle, 'externo_10');

  // Search by linked RiyMo creator displayName
  const searchCreatorName = await apiJson(
    '/api/admin/moderation/queue?status=ALL&q=Turismo%20Trujillo%20Oficial',
    { token: adminToken }
  );
  assert.equal(searchCreatorName.status, 200);
  assert.ok(searchCreatorName.json.total >= 5);

  // Search by external video ID
  const searchExtId = await apiJson('/api/admin/moderation/queue?status=ALL&q=ext_pag_1014', {
    token: adminToken,
  });
  assert.equal(searchExtId.status, 200);
  assert.equal(searchExtId.json.total, 1);
  assert.equal(searchExtId.json.data[0].externalVideoId, 'ext_pag_1014');

  // Filter hasThumbnail=with
  const withThumb = await apiJson('/api/admin/moderation/queue?status=ALL&hasThumbnail=with', {
    token: adminToken,
  });
  assert.equal(withThumb.status, 200);
  assert.equal(withThumb.json.total, 4); // thumb1.jpg + p_4, p_8, p_12
});

test('11b. Search helper escapes LIKE wildcards (%, _, \\) and ignores @/@@-only queries', () => {
  // Blank & @-only queries must return null (never LIKE '%%')
  assert.equal(normalizeModerationSearchQuery(''), null);
  assert.equal(normalizeModerationSearchQuery('   '), null);
  assert.equal(normalizeModerationSearchQuery('@'), null);
  assert.equal(normalizeModerationSearchQuery('@@'), null);
  assert.equal(normalizeModerationSearchQuery('  @@@  '), null);
  assert.equal(normalizeModerationSearchQuery(null), null);
  assert.equal(normalizeModerationSearchQuery(undefined), null);

  // Escaping LIKE wildcards & backslash
  assert.equal(escapeLikePattern('100%'), '100\\%');
  assert.equal(escapeLikePattern('externo_10'), 'externo\\_10');
  assert.equal(escapeLikePattern('a\\b%c_d'), 'a\\\\b\\%c\\_d');

  // Combined leading @ + wildcards + uppercase
  const norm = normalizeModerationSearchQuery('  @Ruta_100%\\Test  ');
  assert.ok(norm);
  assert.equal(norm.textTerm, '@ruta_100%\\test');
  assert.equal(norm.handleTerm, 'ruta_100%\\test');
  assert.equal(norm.textPattern, '%@ruta\\_100\\%\\\\test%');
  assert.equal(norm.handlePattern, '%ruta\\_100\\%\\\\test%');
});

test('11c. Queue search treats @/@@ safely and matches %, _, title, description, ID, handle & displayName literally', async () => {
  const specialVideo = await repo.createSubmission({
    userId: adminId,
    creatorProfileId: null,
    externalCreatorHandle: 'eco_trujillo',
    externalCreatorDisplayName: 'Eco 100% Norte',
    platform: 'tiktok',
    externalVideoId: 'vid_pct_99',
    videoUrl: 'https://www.tiktok.com/@eco_trujillo/video/7700000000000000099',
    embedUrl: 'https://www.tiktok.com/embed/v2/7700000000000000099',
    thumbnailUrl: null,
    title: 'Guía 100% real de ruta_verde',
    description: 'Incluye mapa_base detallado para viajeros',
    contentType: 'PLACE',
    category: 'naturaleza',
    localityId: 'trujillo',
    status: 'APPROVED',
  });

  // Search with @ or @@ returns full queue safely without crashing or creating empty LIKE
  const baseline = await apiJson('/api/admin/moderation/queue?status=ALL&page=1&limit=50', {
    token: adminToken,
  });
  const totalCount = baseline.json.total;
  const searchAt = await apiJson('/api/admin/moderation/queue?status=ALL&q=%40', { token: adminToken });
  const searchDoubleAt = await apiJson('/api/admin/moderation/queue?status=ALL&q=%40%40', {
    token: adminToken,
  });
  assert.equal(searchAt.status, 200);
  assert.equal(searchDoubleAt.status, 200);
  assert.equal(searchAt.json.total, totalCount);
  assert.equal(searchDoubleAt.json.total, totalCount);

  // Literal '%' only matches records containing '%'
  const searchPct = await apiJson('/api/admin/moderation/queue?status=ALL&q=100%25', {
    token: adminToken,
  });
  assert.equal(searchPct.status, 200);
  assert.equal(searchPct.json.total, 1);
  assert.equal(searchPct.json.data[0].id, specialVideo.id);

  // Standalone '%' must NOT act as wildcard matching all videos
  const searchOnlyPct = await apiJson('/api/admin/moderation/queue?status=ALL&q=%25', {
    token: adminToken,
  });
  assert.equal(searchOnlyPct.status, 200);
  assert.equal(searchOnlyPct.json.total, 1);

  // Literal '_' must NOT match arbitrary characters
  const searchUnderscoreMiss = await apiJson(
    '/api/admin/moderation/queue?status=ALL&q=rutaXverde',
    { token: adminToken }
  );
  assert.equal(searchUnderscoreMiss.json.total, 0);

  const searchUnderscoreHit = await apiJson(
    '/api/admin/moderation/queue?status=ALL&q=ruta_verde',
    { token: adminToken }
  );
  assert.equal(searchUnderscoreHit.json.total, 1);
  assert.equal(searchUnderscoreHit.json.data[0].id, specialVideo.id);

  // Matches title, description, internal id, external handle, and external displayName
  const byDesc = await apiJson('/api/admin/moderation/queue?status=ALL&q=mapa_base', {
    token: adminToken,
  });
  assert.equal(byDesc.json.total, 1);
  assert.equal(byDesc.json.data[0].id, specialVideo.id);

  const byId = await apiJson(
    `/api/admin/moderation/queue?status=ALL&q=${encodeURIComponent(specialVideo.id)}`,
    { token: adminToken }
  );
  assert.equal(byId.json.total, 1);
  assert.equal(byId.json.data[0].id, specialVideo.id);

  const byHandle = await apiJson('/api/admin/moderation/queue?status=ALL&q=%40eco_trujillo', {
    token: adminToken,
  });
  assert.equal(byHandle.json.total, 1);
  assert.equal(byHandle.json.data[0].id, specialVideo.id);

  const byDisplayName = await apiJson(
    `/api/admin/moderation/queue?status=ALL&q=${encodeURIComponent('Eco 100% Norte')}`,
    { token: adminToken }
  );
  assert.equal(byDisplayName.json.total, 1);
  assert.equal(byDisplayName.json.data[0].id, specialVideo.id);
});

test('14. SSR render check: AdminCreatorModerationView & VideoHistoryModal render cleanly without fabricated handles', () => {
  const viewHtml = renderToStaticMarkup(
    React.createElement(
      AuthProvider,
      null,
      React.createElement(
        AdminToastProvider,
        null,
        React.createElement(AdminCreatorModerationView)
      )
    )
  );
  assert.ok(viewHtml.includes('Gestión de Videos y Creadores'));
  assert.ok(viewHtml.includes('Perfil RiyMo'));
  assert.ok(viewHtml.includes('Creador externo'));
  assert.ok(viewHtml.includes('Con miniatura'));
  assert.ok(!viewHtml.includes('@creador_de_contenido'));

  const historyHtml = renderToStaticMarkup(
    React.createElement(
      AuthProvider,
      null,
      React.createElement(VideoHistoryModal, {
        isOpen: true,
        onClose: () => {},
        videoId: 'vid_ssr',
        videoTitle: 'Video de prueba SSR',
      })
    )
  );
  assert.ok(historyHtml.includes('Historial de Moderación del Video'));
  assert.ok(historyHtml.includes('Video de prueba SSR'));
});

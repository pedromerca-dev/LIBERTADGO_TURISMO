import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  MemoryCreatorsRepository,
} from './repositories/memoryCreatorsRepository.ts';
import { PostgresCreatorsRepository } from './repositories/postgresCreatorsRepository.ts';
import { CreatorAuditUnavailableError } from './repositories/interfaces.ts';
import {
  setActiveDatabaseAdapterForTesting,
  resetRepositoriesForTesting,
} from './repositories/index.ts';
import { adminRouter } from './adminRoutes.ts';
import { AdminCreateCreatorSchema, AdminUpdateCreatorSchema } from './creatorsSchemas.ts';
import { authMiddleware, createToken } from './authService.ts';

async function withServer(
  repo: MemoryCreatorsRepository,
  fn: (baseUrl: string, token: string) => Promise<void>
) {
  setActiveDatabaseAdapterForTesting(repo);
  const adminUser = await repo.createUser({
    email: 'admin_p2@riymo.pe',
    passwordHash: 'hashed_pw',
    name: 'Admin P2',
    role: 'ADMIN',
  });
  const token = createToken({
    id: adminUser.id,
    email: adminUser.email,
    name: adminUser.name,
    role: 'ADMIN',
  });

  const app = express();
  app.use(express.json());
  app.use(authMiddleware);
  app.use('/api/admin', adminRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await fn(baseUrl, token);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    resetRepositoriesForTesting();
  }
}

test('P2 schemas: AdminCreateCreatorSchema and AdminUpdateCreatorSchema accept null userId', () => {
  const createNull = AdminCreateCreatorSchema.safeParse({
    handle: 'creator_indep',
    displayName: 'Creador Independiente',
    primaryPlatform: 'tiktok',
    userId: null,
  });
  assert.equal(createNull.success, true);
  assert.equal(createNull.data.userId, null);

  const updateNull = AdminUpdateCreatorSchema.safeParse({
    userId: null,
  });
  assert.equal(updateNull.success, true);
  assert.equal(updateNull.data.userId, null);
});

test('P2 MemoryCreatorsRepository: queryAdminCreators filters, search, sorting, pagination & summary', async () => {
  const repo = new MemoryCreatorsRepository();
  const user1 = await repo.createUser({
    email: 'u1@riymo.pe',
    passwordHash: 'h',
    name: 'Usuario Uno',
    role: 'USER',
  });

  const c1 = await repo.createCreatorProfile({
    userId: user1.id,
    handle: 'trujillo_food',
    displayName: 'Trujillo Food',
    bio: 'Gastronomía norteña 100%_real',
    avatarUrl: '/uploads/avatars/c1.jpg',
    primaryPlatform: 'tiktok',
    isPublic: true,
    isVerified: true,
  });

  const c2 = await repo.createCreatorProfile({
    userId: null,
    handle: 'huanchaco_surf',
    displayName: 'Ana Surf',
    bio: 'Olas y playas en Huanchaco',
    avatarUrl: null,
    primaryPlatform: 'instagram',
    isPublic: false,
    isVerified: false,
  });

  await repo.createCreatorProfile({
    userId: null,
    handle: 'sierra_andes',
    displayName: 'Moche Rutas',
    bio: 'Aventura en la sierra liberteña',
    avatarUrl: 'https://example.com/avatar.jpg',
    primaryPlatform: 'youtube',
    isPublic: true,
    isVerified: false,
  });

  // Link 1 approved video to c1 so totalApprovedVideos = 1
  await repo.createSubmission({
    userId: user1.id,
    creatorProfileId: c1.id,
    platform: 'tiktok',
    externalVideoId: 'vid_p2_1',
    videoUrl: 'https://www.tiktok.com/@trujillo_food/video/7000000000000000001',
    embedUrl: 'https://www.tiktok.com/embed/v2/7000000000000000001',
    title: 'Ceviche en Trujillo',
    contentType: 'PLACE',
    category: 'gastronomia',
    status: 'APPROVED',
  });

  // Summary reflects full set
  const full = await repo.queryAdminCreators({ page: 1, limit: 2, sortBy: 'displayName', sortOrder: 'asc' });
  assert.equal(full.total, 3);
  assert.equal(full.totalPages, 2);
  assert.equal(full.creators.length, 2);
  assert.equal(full.creators[0].displayName, 'Ana Surf');
  assert.equal(full.summary.total, 3);
  assert.equal(full.summary.publicCount, 2);
  assert.equal(full.summary.hiddenCount, 1);
  assert.equal(full.summary.verifiedCount, 1);
  assert.equal(full.summary.linkedUserCount, 1);
  assert.equal(full.summary.withApprovedVideosCount, 1);
  assert.equal(full.summary.withoutAvatarCount, 1);

  // @ / @@ search must not crash or filter out everything
  const atOnly = await repo.queryAdminCreators({ q: '@@' });
  assert.equal(atOnly.total, 3);

  // Literal search in bio
  const bioSearch = await repo.queryAdminCreators({ q: '100%_real' });
  assert.equal(bioSearch.total, 1);
  assert.equal(bioSearch.creators[0].id, c1.id);

  // Combined filters
  const hiddenNoAvatar = await repo.queryAdminCreators({
    isPublic: false,
    isVerified: false,
    hasAvatar: 'without',
    hasUserLink: 'independent',
    hasApprovedVideos: 'without',
    platform: 'instagram',
  });
  assert.equal(hiddenNoAvatar.total, 1);
  assert.equal(hiddenNoAvatar.creators[0].id, c2.id);

  // Sort by approved videos DESC
  const byVideos = await repo.queryAdminCreators({
    sortBy: 'totalApprovedVideos',
    sortOrder: 'desc',
  });
  assert.equal(byVideos.creators[0].id, c1.id);
});

test('P2 PostgresCreatorsRepository: reads/writes 0006 audience columns, protects omitted fields, escapes LIKE wildcards, validates non-negative ints, and handles creator_audit_logs', async () => {
  const executedQueries: Array<{ text: string; params?: unknown[] }> = [];
  let simulateMissingAudit = false;
  const createdAtDate = new Date('2027-01-01T10:00:00.000Z');
  const updatedAtDate = new Date('2027-01-01T11:00:00.000Z');
  const audienceDate = new Date('2027-01-01T12:00:00.000Z');

  const sampleDbRow = {
    id: 'cp_pg_1',
    userId: null,
    handle: 'trujillo_pg',
    displayName: 'Trujillo PG',
    bio: 'Bio de prueba',
    avatarUrl: null,
    primaryPlatform: 'tiktok',
    tiktokUrl: 'https://www.tiktok.com/@trujillo_pg',
    instagramUrl: null,
    youtubeUrl: null,
    tiktokFollowers: '150000',
    instagramFollowers: 42000,
    youtubeSubscribers: 0,
    audienceUpdatedAt: audienceDate,
    isPublic: true,
    isVerified: true,
    totalApprovedVideos: 1,
    createdAt: createdAtDate,
    updatedAt: updatedAtDate,
  };

  const fakeRepo = new PostgresCreatorsRepository('postgres://fake:fake@127.0.0.1:5432/fake');

  (fakeRepo as any).pool = {
    query: async (text: string, params?: unknown[]) => {
      executedQueries.push({ text, params });
      if (text.includes('creator_audit_logs')) {
        if (simulateMissingAudit) {
          const err = new Error('relation "creator_audit_logs" does not exist') as any;
          err.code = '42P01';
          throw err;
        }
        if (text.trimStart().startsWith('SELECT')) {
          return {
            rows: [
              {
                id: 'caudit_1',
                creatorId: 'cp_pg_1',
                adminUserId: 'admin_1',
                adminName: 'Admin PG',
                action: 'VISIBILITY_CHANGE',
                previousData: { isPublic: true, handle: 'trujillo_pg', displayName: 'Trujillo PG' },
                newData: { isPublic: false, handle: 'trujillo_pg', displayName: 'Trujillo PG' },
                changeSummary: 'Cambiado estado de visibilidad a OCULTO para @trujillo_pg.',
                createdAt: audienceDate,
                creatorHandle: 'trujillo_pg',
                creatorDisplayName: 'Trujillo PG',
              },
            ],
          };
        }
        return { rows: [] };
      }
      if (text.includes('FILTER (WHERE')) {
        return {
          rows: [
            {
              total: 8,
              publicCount: 8,
              hiddenCount: 0,
              verifiedCount: 7,
              linkedUserCount: 0,
              withApprovedVideosCount: 5,
              withoutAvatarCount: 2,
            },
          ],
        };
      }
      if (text.includes('SELECT COUNT(*)')) {
        return { rows: [{ total: 1 }] };
      }
      return { rows: [sampleDbRow] };
    },
  };

  // 1. queryAdminCreators selects all 4 audience columns, maps rows, and escapes LIKE wildcards
  const queryRes = await fakeRepo.queryAdminCreators({
    q: '@foo%bar_baz',
    platform: 'tiktok',
    isVerified: true,
    isPublic: true,
    hasAvatar: 'with',
    hasUserLink: 'independent',
    hasApprovedVideos: 'with',
    sortBy: 'displayName',
    sortOrder: 'asc',
    page: 1,
    limit: 12,
  });

  const combinedSql = executedQueries.map((q) => q.text).join('\n');
  assert.equal(combinedSql.includes('tiktok_followers as "tiktokFollowers"'), true);
  assert.equal(combinedSql.includes('instagram_followers as "instagramFollowers"'), true);
  assert.equal(combinedSql.includes('youtube_subscribers as "youtubeSubscribers"'), true);
  assert.equal(combinedSql.includes('audience_updated_at as "audienceUpdatedAt"'), true);
  assert.equal(combinedSql.includes("ESCAPE '\\'"), true);

  // Verify mapper normalized numeric string, integer, zero, and Date -> ISO string
  assert.equal(queryRes.creators[0].tiktokFollowers, 150000);
  assert.equal(queryRes.creators[0].instagramFollowers, 42000);
  assert.equal(queryRes.creators[0].youtubeSubscribers, 0);
  assert.equal(queryRes.creators[0].audienceUpdatedAt, audienceDate.toISOString());
  assert.equal(queryRes.creators[0].totalApprovedVideos, 1);

  const countQuery = executedQueries.find(
    (q) => q.text.includes('SELECT COUNT(*)') && q.text.includes('WHERE') && !q.text.includes('FILTER (WHERE')
  );
  assert.ok(countQuery?.params?.includes('%@foo\\%bar\\_baz%'));
  assert.ok(countQuery?.params?.includes('%foo\\%bar\\_baz%'));

  // 2. Search containing only @@ must NOT generate LIKE clause
  executedQueries.length = 0;
  await fakeRepo.queryAdminCreators({ q: '@@' });
  const atOnlySql = executedQueries.map((q) => q.text).join('\n');
  assert.equal(atOnlySql.includes('LIKE'), false);

  // 3. createCreatorProfile persists all 4 audience columns and does NOT touch total_approved_videos
  executedQueries.length = 0;
  await fakeRepo.createCreatorProfile({
    userId: null,
    handle: 'nuevo_pg',
    displayName: 'Nuevo PG',
    primaryPlatform: 'tiktok',
    tiktokFollowers: 25000,
    instagramFollowers: 0,
    youtubeSubscribers: null,
    isPublic: true,
    isVerified: false,
  });
  const insertCreator = executedQueries[0];
  assert.equal(insertCreator.text.includes('tiktok_followers, instagram_followers, youtube_subscribers, audience_updated_at'), true);
  assert.equal(insertCreator.text.includes('total_approved_videos ='), false);
  assert.equal(insertCreator.params?.[10], 25000);
  assert.equal(insertCreator.params?.[11], 0);
  assert.equal(insertCreator.params?.[12], null);
  assert.equal(typeof insertCreator.params?.[13], 'string');

  // 4. updateCreatorProfile MUST NOT overwrite omitted audience fields with NULL
  executedQueries.length = 0;
  await fakeRepo.updateCreatorProfile('cp_pg_1', { isPublic: false });
  const updateOnlyPublic = executedQueries[0];
  const setSegment = updateOnlyPublic.text.split('SET')[1]?.split('WHERE')[0] || '';
  assert.equal(setSegment.includes('is_public'), true);
  assert.equal(setSegment.includes('tiktok_followers'), false);
  assert.equal(setSegment.includes('instagram_followers'), false);
  assert.equal(setSegment.includes('youtube_subscribers'), false);
  assert.equal(setSegment.includes('audience_updated_at'), false);
  assert.equal(setSegment.includes('total_approved_videos'), false);

  // 5. updateCreatorProfile explicitly sets NULL when clearing an audience field
  executedQueries.length = 0;
  await fakeRepo.updateCreatorProfile('cp_pg_1', { tiktokFollowers: null, instagramFollowers: 5000 });
  const updateAudience = executedQueries[0];
  const audSetSegment = updateAudience.text.split('SET')[1]?.split('WHERE')[0] || '';
  assert.equal(audSetSegment.includes('tiktok_followers ='), true);
  assert.equal(audSetSegment.includes('instagram_followers ='), true);
  assert.equal(audSetSegment.includes('youtube_subscribers ='), false);
  assert.equal(updateAudience.params?.[0], null);
  assert.equal(updateAudience.params?.[1], 5000);

  // 6. saveCreatorProfile preserves omitted fields on ON CONFLICT DO UPDATE
  executedQueries.length = 0;
  await fakeRepo.saveCreatorProfile({
    userId: 'usr_1',
    handle: 'linked_pg',
    displayName: 'Linked PG',
    primaryPlatform: 'tiktok',
    isPublic: true,
  });
  const upsertQuery = executedQueries[0];
  assert.equal(upsertQuery.text.includes('CASE WHEN $17::boolean THEN EXCLUDED.tiktok_followers ELSE creator_profiles.tiktok_followers END'), true);
  assert.equal(upsertQuery.params?.[16], false);
  assert.equal(upsertQuery.params?.[17], false);
  assert.equal(upsertQuery.params?.[18], false);
  assert.equal(upsertQuery.params?.[19], false);

  // 7. Reject negative, decimal, and overflow integers at repository level
  await assert.rejects(() =>
    fakeRepo.createCreatorProfile({
      handle: 'bad_neg',
      displayName: 'Bad Neg',
      primaryPlatform: 'tiktok',
      tiktokFollowers: -1,
      isPublic: true,
    })
  );
  await assert.rejects(() =>
    fakeRepo.updateCreatorProfile('cp_pg_1', { instagramFollowers: 12.5 })
  );
  await assert.rejects(() =>
    fakeRepo.updateCreatorProfile('cp_pg_1', { youtubeSubscribers: 2147483648 })
  );

  // 8. creator_audit_logs persists CREATE, UPDATE, VISIBILITY_CHANGE and reads mapped entries
  executedQueries.length = 0;
  await fakeRepo.addCreatorAuditLog({
    creatorId: 'cp_pg_1',
    creatorHandle: 'trujillo_pg',
    adminUserId: 'admin_1',
    adminName: 'Admin PG',
    action: 'CREATE',
    newData: { handle: 'trujillo_pg', tiktokFollowers: 150000 },
    changeSummary: 'Creación',
  });
  await fakeRepo.addCreatorAuditLog({
    creatorId: 'cp_pg_1',
    creatorHandle: 'trujillo_pg',
    adminUserId: 'admin_1',
    adminName: 'Admin PG',
    action: 'UPDATE',
    previousData: { tiktokFollowers: 150000 },
    newData: { tiktokFollowers: 180000 },
    changeSummary: 'Actualización',
  });
  await fakeRepo.addCreatorAuditLog({
    creatorId: 'cp_pg_1',
    creatorHandle: 'trujillo_pg',
    adminUserId: 'admin_1',
    adminName: 'Admin PG',
    action: 'VISIBILITY_CHANGE',
    previousData: { isPublic: true },
    newData: { isPublic: false },
    changeSummary: 'Ocultado',
  });
  const insertedActions = executedQueries.map((q) => q.params?.[4]);
  assert.deepEqual(insertedActions, ['CREATE', 'UPDATE', 'VISIBILITY_CHANGE']);

  const logs = await fakeRepo.getCreatorAuditLogs('cp_pg_1', 20);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'VISIBILITY_CHANGE');
  assert.equal(logs[0].creatorHandle, 'trujillo_pg');
  assert.equal(logs[0].createdAt, audienceDate.toISOString());

  // 9. Missing creator_audit_logs table (42P01) still throws CreatorAuditUnavailableError defensively
  simulateMissingAudit = true;
  await assert.rejects(
    () =>
      fakeRepo.addCreatorAuditLog({
        creatorId: 'cp_1',
        creatorHandle: 'test',
        adminUserId: 'admin_1',
        adminName: 'Admin',
        action: 'CREATE',
        changeSummary: 'test',
      }),
    (err: unknown) => err instanceof CreatorAuditUnavailableError && err.code === 'AUDIT_TABLE_MISSING'
  );

  await assert.rejects(
    () => fakeRepo.getCreatorAuditLogs('cp_1', 20),
    (err: unknown) => err instanceof CreatorAuditUnavailableError && err.code === 'AUDIT_TABLE_MISSING'
  );
});

test('P2 Admin routes: options compatibility, manual user link/unlink, manual video link/unlink, no DELETE, and honest 503 audit missing', async () => {
  const repo = new MemoryCreatorsRepository();
  const regularUser = await repo.createUser({
    email: 'creator_user@riymo.pe',
    passwordHash: 'h',
    name: 'Creator User',
    role: 'USER',
  });

  await withServer(repo, async (baseUrl, token) => {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 1. Create creator linked to regularUser
    const createRes = await fetch(`${baseUrl}/api/admin/creators`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        handle: 'ruta_norte',
        displayName: 'Ruta Norte',
        primaryPlatform: 'tiktok',
        userId: regularUser.id,
        isPublic: true,
        isVerified: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const createJson = await createRes.json();
    assert.equal(createJson.data.userId, regularUser.id);
    const creator1Id = createJson.data.id;

    // 2. Reject duplicate userId link on a second creator
    const dupUserRes = await fetch(`${baseUrl}/api/admin/creators`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        handle: 'otro_creador',
        displayName: 'Otro Creador',
        primaryPlatform: 'instagram',
        userId: regularUser.id,
      }),
    });
    assert.equal(dupUserRes.status, 409);

    // 3. Create independent creator with userId: null
    const create2Res = await fetch(`${baseUrl}/api/admin/creators`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        handle: 'otro_creador',
        displayName: 'Otro Creador',
        primaryPlatform: 'instagram',
        userId: null,
      }),
    });
    assert.equal(create2Res.status, 201);
    const creator2Id = (await create2Res.json()).data.id;

    // 4. Reject nonexistent userId
    const badUserRes = await fetch(`${baseUrl}/api/admin/creators/${creator2Id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ userId: 'usr_inexistente' }),
    });
    assert.equal(badUserRes.status, 400);

    // 5. Manual unlink userId -> null
    const unlinkUserRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ userId: null }),
    });
    assert.equal(unlinkUserRes.status, 200);
    assert.equal((await unlinkUserRes.json()).data.userId, null);

    // 6. Quick verify toggle
    const verifyRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ isVerified: true }),
    });
    assert.equal(verifyRes.status, 200);
    assert.equal((await verifyRes.json()).data.isVerified, true);

    // 7. Dedicated selector options endpoint & backward-compatible GET /creators
    const optionsRes = await fetch(`${baseUrl}/api/admin/creators/options`, { headers });
    assert.equal(optionsRes.status, 200);
    const optionsJson = await optionsRes.json();
    assert.equal(optionsJson.data.length, 2);

    const pagedRes = await fetch(`${baseUrl}/api/admin/creators?page=1&limit=1&isVerified=true`, { headers });
    assert.equal(pagedRes.status, 200);
    const pagedJson = await pagedRes.json();
    assert.equal(pagedJson.total, 1);
    assert.equal(pagedJson.data.length, 1);
    assert.equal(pagedJson.data[0].id, creator1Id);
    assert.equal(pagedJson.summary.total, 2);

    // 8. Physical DELETE MUST NOT exist
    const deleteRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(deleteRes.status, 404);

    // 9. Manual link & unlink external approved video with transactional counter sync
    const extVideo = await repo.createSubmission({
      userId: regularUser.id,
      creatorProfileId: null,
      platform: 'tiktok',
      externalVideoId: 'ext_p2_999',
      videoUrl: 'https://www.tiktok.com/@ruta_norte/video/7000000000000000999',
      embedUrl: 'https://www.tiktok.com/embed/v2/7000000000000000999',
      title: 'Video externo Huanchaco',
      contentType: 'PLACE',
      category: 'playas',
      status: 'APPROVED',
      externalCreatorHandle: 'ruta_norte',
    });

    const linkRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}/videos/${extVideo.id}/link`, {
      method: 'POST',
      headers,
    });
    assert.equal(linkRes.status, 200);
    const linkJson = await linkRes.json();
    assert.equal(linkJson.data.creator.totalApprovedVideos, 1);

    // Linking already-linked video to creator2 MUST return 409
    const stealRes = await fetch(`${baseUrl}/api/admin/creators/${creator2Id}/videos/${extVideo.id}/link`, {
      method: 'POST',
      headers,
    });
    assert.equal(stealRes.status, 409);

    // GET creator videos
    const listVidsRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}/videos`, { headers });
    assert.equal(listVidsRes.status, 200);
    const listVidsJson = await listVidsRes.json();
    assert.equal(listVidsJson.total, 1);
    assert.equal(listVidsJson.approvedCount, 1);

    // Manual unlink preserves video & resets counter to 0
    const unlinkVidRes = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}/videos/${extVideo.id}/link`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(unlinkVidRes.status, 200);
    assert.equal((await unlinkVidRes.json()).data.creator.totalApprovedVideos, 0);
    const stillExists = await repo.findSubmissionById(extVideo.id);
    assert.ok(stillExists);
    assert.equal(stillExists?.creatorProfileId, null);
    assert.equal(stillExists?.status, 'APPROVED');

    // 10. Simulate missing creator_audit_logs table -> 503 on history & auditPersisted: false on create/update
    const origGetLogs = repo.getCreatorAuditLogs.bind(repo);
    const origAddLog = repo.addCreatorAuditLog.bind(repo);
    repo.getCreatorAuditLogs = async () => {
      throw new CreatorAuditUnavailableError();
    };
    repo.addCreatorAuditLog = async () => {
      throw new CreatorAuditUnavailableError();
    };

    const hist503 = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}/history`, { headers });
    assert.equal(hist503.status, 503);
    const hist503Json = await hist503.json();
    assert.equal(hist503Json.code, 'AUDIT_TABLE_MISSING');

    const updateNoAudit = await fetch(`${baseUrl}/api/admin/creators/${creator1Id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ isPublic: false }),
    });
    assert.equal(updateNoAudit.status, 200);
    const updateNoAuditJson = await updateNoAudit.json();
    assert.equal(updateNoAuditJson.auditPersisted, false);
    assert.ok(updateNoAuditJson.auditWarning);

    repo.getCreatorAuditLogs = origGetLogs;
    repo.addCreatorAuditLog = origAddLog;
  });
});

test('P2 Audience & Audit integration: create/update audience, omit fields safely, reject invalid numbers, and log CREATE/UPDATE/VISIBILITY_CHANGE', async () => {
  const repo = new MemoryCreatorsRepository();

  await withServer(repo, async (baseUrl, token) => {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 1. Create with audience metrics (including 0)
    const createRes = await fetch(`${baseUrl}/api/admin/creators`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        handle: 'aud_creator',
        displayName: 'Audiencia Creator',
        primaryPlatform: 'tiktok',
        tiktokFollowers: 150000,
        instagramFollowers: 0,
        youtubeSubscribers: null,
        isPublic: true,
        isVerified: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const createJson = await createRes.json();
    assert.equal(createJson.auditPersisted, true);
    assert.equal(createJson.data.tiktokFollowers, 150000);
    assert.equal(createJson.data.instagramFollowers, 0);
    assert.equal(createJson.data.youtubeSubscribers, null);
    assert.ok(createJson.data.audienceUpdatedAt);
    const creatorId = createJson.data.id;
    const initialAudienceUpdatedAt = createJson.data.audienceUpdatedAt;

    // 2. Reject negative, decimal, and overflow (> PG INT max) values
    for (const badBody of [
      { tiktokFollowers: -10 },
      { instagramFollowers: 15.5 },
      { youtubeSubscribers: 2147483648 },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/admin/creators/${creatorId}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(badBody),
      });
      assert.equal(badRes.status, 400);
    }

    // 3. Toggle visibility omitting audience fields -> must preserve audience & record VISIBILITY_CHANGE
    const hideRes = await fetch(`${baseUrl}/api/admin/creators/${creatorId}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ isPublic: false }),
    });
    assert.equal(hideRes.status, 200);
    const hideJson = await hideRes.json();
    assert.equal(hideJson.data.isPublic, false);
    assert.equal(hideJson.data.tiktokFollowers, 150000);
    assert.equal(hideJson.data.instagramFollowers, 0);
    assert.equal(hideJson.data.youtubeSubscribers, null);
    assert.equal(hideJson.data.audienceUpdatedAt, initialAudienceUpdatedAt);

    // 4. Update audience only -> persists new values and logs UPDATE with audience details
    const updAudRes = await fetch(`${baseUrl}/api/admin/creators/${creatorId}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        tiktokFollowers: 200000,
        youtubeSubscribers: 12000,
      }),
    });
    assert.equal(updAudRes.status, 200);
    const updAudJson = await updAudRes.json();
    assert.equal(updAudJson.data.tiktokFollowers, 200000);
    assert.equal(updAudJson.data.instagramFollowers, 0);
    assert.equal(updAudJson.data.youtubeSubscribers, 12000);
    assert.ok(updAudJson.data.audienceUpdatedAt);

    // 5. Query directory confirms audience fields returned
    const dirRes = await fetch(`${baseUrl}/api/admin/creators?page=1&limit=10&q=aud_creator`, { headers });
    assert.equal(dirRes.status, 200);
    const dirJson = await dirRes.json();
    assert.equal(dirJson.data.length, 1);
    assert.equal(dirJson.data[0].tiktokFollowers, 200000);
    assert.equal(dirJson.data[0].instagramFollowers, 0);
    assert.equal(dirJson.data[0].youtubeSubscribers, 12000);

    // 6. History returns CREATE, VISIBILITY_CHANGE, and UPDATE
    const histRes = await fetch(`${baseUrl}/api/admin/creators/${creatorId}/history`, { headers });
    assert.equal(histRes.status, 200);
    const histJson = await histRes.json();
    const actions = histJson.data.map((entry: { action: string }) => entry.action);
    assert.ok(actions.includes('CREATE'));
    assert.ok(actions.includes('VISIBILITY_CHANGE'));
    assert.ok(actions.includes('UPDATE'));
    const updateEntry = histJson.data.find((entry: { action: string }) => entry.action === 'UPDATE');
    assert.ok(updateEntry.changeSummary.includes('TikTok: 200000'));
    assert.ok(updateEntry.changeSummary.includes('YouTube: 12000'));
  });
});

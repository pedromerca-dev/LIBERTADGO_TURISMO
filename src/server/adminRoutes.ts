import express, { Router, Request, Response } from 'express';
import {
  ModerationActionSchema,
  AdminCreateVideoSchema,
  AdminUpdateVideoSchema,
  AdminCreateCreatorSchema,
  AdminUpdateCreatorSchema,
  AdminUpdateVideoPlacesSchema,
} from './creatorsSchemas.ts';
import { getCreatorsRepository, getAuthRepository, ICreatorsRepository } from './repositories/index.ts';
import {
  AdminCreatorFilters,
  AdminCreatorSortBy,
  CreatorAuditUnavailableError,
} from './repositories/interfaces.ts';
import {
  getPlaceRepository,
  IPlaceRepository,
  validatePlaceIdsForAssociation,
  formatPlaceValidationError,
} from './repositories/placeRepository.ts';
import { requireAuth, requireAdmin } from './authService.ts';
import {
  ModerationStatus,
  ModerationAuditPayload,
} from '../types/creators.ts';
import {
  AdminDashboardMetrics,
  AuditModule,
  UnifiedAuditEntry,
} from '../types/adminCatalog.ts';
import { INITIAL_PLACES } from '../data/initialPlaces.ts';
import { parseAndValidateVideoUrl } from '../utils/videoUrlParser.ts';
import {
  uploadCreatorAvatar,
  deleteAvatar,
  uploadPlaceImage,
  deletePlaceImage,
  resolveAvatarDeletionTarget,
  resolvePlaceImageDeletionTarget,
  getR2ConfigStatus,
  MAX_AVATAR_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
  ALLOWED_MIME_TYPES,
} from './services/storageService.ts';
import { UPLOAD_RAW_LIMIT, UPLOAD_JSON_LIMIT } from './uploadBodyParser.ts';
import { MergeDuplicatesSchema } from './placesSchemas.ts';
import { placesRouter } from './adminPlacesRoutes.ts';

export const adminRouter = Router();

adminRouter.use(requireAuth, requireAdmin);
adminRouter.use('/places', placesRouter);

const SHORT_MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const ALL_VIDEO_STATUSES: ModerationStatus[] = ['PENDING', 'APPROVED', 'OBSERVED', 'REJECTED', 'HIDDEN'];
const SENSITIVE_AUDIT_KEYS = new Set(['passwordHash', 'password_hash', 'sessionSecret', 'session_secret', 'password']);

function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_AUDIT_KEYS.has(k)) continue;
      out[k] = sanitizeAuditValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function toIsoDate(value: unknown): string {
  if (!value) return new Date().toISOString();
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

async function buildUnifiedAuditEntries(
  placeRepo: IPlaceRepository,
  creatorsRepo: ICreatorsRepository
): Promise<UnifiedAuditEntry[]> {
  const [placeLogs, creatorLogs, videoLogs, placesResult] = await Promise.all([
    placeRepo.getAuditLogs('all', 250),
    creatorsRepo.getCreatorAuditLogs('all', 250).catch((err) => {
      if (err instanceof CreatorAuditUnavailableError) {
        console.warn('[Admin Audit] creator_audit_logs no disponible en PostgreSQL; se omiten logs de creadores sin usar respaldo en memoria.');
        return [];
      }
      throw err;
    }),
    creatorsRepo.getAllModerationLogs(250),
    placeRepo.listPlaces({ limit: 500 }),
  ]);

  const placeNamesById = new Map<string, string>();
  for (const p of INITIAL_PLACES) {
    placeNamesById.set(p.id, p.name);
  }
  for (const p of placesResult.places) {
    placeNamesById.set(p.id, p.name);
  }

  const unified: UnifiedAuditEntry[] = [];

  for (const log of placeLogs) {
    const prevObj = log.previousData && typeof log.previousData === 'object' ? (log.previousData as Record<string, any>) : null;
    const newObj = log.newData && typeof log.newData === 'object' ? (log.newData as Record<string, any>) : null;
    const entityName =
      placeNamesById.get(log.placeId) ||
      newObj?.name ||
      prevObj?.name ||
      (log.placeId === 'all' ? 'Catálogo Regional' : log.placeId);

    unified.push({
      id: `places_${log.id}`,
      module: 'places',
      entityId: log.placeId,
      entityName,
      action: log.action,
      adminUserId: log.adminUserId || 'system',
      adminName: log.adminName || 'Sistema RiyMo',
      previousStatus: prevObj?.status ?? null,
      newStatus: newObj?.status ?? null,
      changeSummary: log.changeSummary,
      details: sanitizeAuditValue({
        previousData: log.previousData ?? null,
        newData: log.newData ?? null,
      }) as Record<string, any>,
      createdAt: toIsoDate(log.createdAt),
    });
  }

  for (const log of creatorLogs) {
    const isVisibility = log.action === 'VISIBILITY_CHANGE';
    const prevPublic = log.previousData?.isPublic;
    const newPublic = log.newData?.isPublic;

    unified.push({
      id: `creators_${log.id}`,
      module: 'creators',
      entityId: log.creatorId,
      entityName: log.creatorDisplayName
        ? `${log.creatorDisplayName} (@${log.creatorHandle})`
        : log.creatorHandle
          ? `@${log.creatorHandle}`
          : log.creatorId,
      action: log.action,
      adminUserId: log.adminUserId || 'system',
      adminName: log.adminName || 'Administrador',
      previousStatus: isVisibility && typeof prevPublic === 'boolean' ? (prevPublic ? 'Público' : 'Oculto') : null,
      newStatus: isVisibility && typeof newPublic === 'boolean' ? (newPublic ? 'Público' : 'Oculto') : null,
      changeSummary: log.changeSummary,
      details: sanitizeAuditValue({
        creatorHandle: log.creatorHandle,
        previousData: log.previousData ?? null,
        newData: log.newData ?? null,
      }) as Record<string, any>,
      createdAt: toIsoDate(log.createdAt),
    });
  }

  for (const log of videoLogs) {
    const summaryParts: string[] = [];
    if (log.reason) summaryParts.push(log.reason);
    if (log.changedFields && log.changedFields.length > 0) {
      summaryParts.push(`Campos: ${log.changedFields.join(', ')}`);
    }
    const changeSummary =
      summaryParts.join(' • ') ||
      `Acción ${log.action} (${log.previousStatus ? `${log.previousStatus} → ` : ''}${log.newStatus})`;

    unified.push({
      id: `videos_${log.id}`,
      module: 'videos',
      entityId: log.videoId,
      entityName: log.videoTitle || log.videoId,
      action: log.action,
      adminUserId: log.adminUserId || 'system',
      adminName: log.adminName || 'Administrador',
      previousStatus: log.previousStatus ?? null,
      newStatus: log.newStatus ?? null,
      changeSummary,
      details: sanitizeAuditValue({
        platform: log.videoPlatform ?? null,
        internalNotes: log.internalNotes ?? null,
        changedFields: log.changedFields ?? null,
      }) as Record<string, any>,
      createdAt: toIsoDate(log.createdAt),
    });
  }

  return unified.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

adminRouter.get('/dashboard', async (_req: Request, res: Response) => {
  const placeRepo = getPlaceRepository();
  const creatorsRepo = getCreatorsRepository();

  try {
    const [placeMetrics, placesResult, allCreators, videoBatches, unifiedAudit] = await Promise.all([
      placeRepo.getDashboardMetrics(),
      placeRepo.listPlaces({ limit: 500 }),
      creatorsRepo.listAllCreators(),
      Promise.all(ALL_VIDEO_STATUSES.map((status) => creatorsRepo.listModerationQueue(status))),
      buildUnifiedAuditEntries(placeRepo, creatorsRepo),
    ]);

    const allVideos = videoBatches.flat();
    const videoIds = allVideos.map((v) => v.id);
    const placesMap =
      typeof creatorsRepo.getPlacesForVideos === 'function'
        ? await creatorsRepo.getPlacesForVideos(videoIds)
        : {};

    // Creators cluster (100% real data)
    const creatorByPlatform = { tiktok: 0, instagram: 0, youtube: 0 };
    let publicCreators = 0;
    let hiddenCreators = 0;
    let verifiedCreators = 0;
    let totalAudienceFollowers = 0;

    const topCreators = allCreators
      .map((c) => {
        if (c.isPublic) publicCreators++;
        else hiddenCreators++;
        if (c.isVerified) verifiedCreators++;

        if (c.primaryPlatform === 'tiktok') creatorByPlatform.tiktok++;
        else if (c.primaryPlatform === 'instagram') creatorByPlatform.instagram++;
        else if (c.primaryPlatform === 'youtube') creatorByPlatform.youtube++;

        const followers =
          (Number(c.tiktokFollowers) || 0) +
          (Number(c.instagramFollowers) || 0) +
          (Number(c.youtubeSubscribers) || 0);
        totalAudienceFollowers += followers;

        return {
          id: c.id,
          handle: c.handle,
          displayName: c.displayName,
          avatarUrl: c.avatarUrl ?? null,
          platform: c.primaryPlatform,
          followers,
          isVerified: Boolean(c.isVerified),
          approvedVideos: c.totalApprovedVideos || 0,
        };
      })
      .sort((a, b) => b.followers - a.followers || b.approvedVideos - a.approvedVideos)
      .slice(0, 6)
      .map(({ approvedVideos: _ignored, ...rest }) => rest);

    // Videos & engagement clusters (100% real data)
    const videoByPlatform = { tiktok: 0, instagram: 0, youtube: 0 };
    const categoryCounts: Record<string, number> = {};
    const placesWithVideosSet = new Set<string>();

    let approved = 0;
    let pending = 0;
    let observed = 0;
    let rejected = 0;
    let totalInternalViews = 0;
    let totalInternalSaves = 0;
    let totalExternalViews = 0;
    let totalExternalLikes = 0;
    let totalExternalComments = 0;

    for (const v of allVideos) {
      if (v.status === 'APPROVED') approved++;
      else if (v.status === 'PENDING') pending++;
      else if (v.status === 'OBSERVED') observed++;
      else if (v.status === 'REJECTED') rejected++;

      if (v.platform === 'tiktok') videoByPlatform.tiktok++;
      else if (v.platform === 'instagram') videoByPlatform.instagram++;
      else if (v.platform === 'youtube') videoByPlatform.youtube++;

      if (v.category) {
        categoryCounts[v.category] = (categoryCounts[v.category] || 0) + 1;
      }

      const linkedPlaces = placesMap[v.id] || [];
      for (const lp of linkedPlaces) {
        placesWithVideosSet.add(lp.id);
      }

      totalInternalViews += Number(v.internalViewsCount) || 0;
      totalInternalSaves += Number(v.internalSavesCount) || 0;
      totalExternalViews += Number(v.externalMetrics?.views) || 0;
      totalExternalLikes += Number(v.externalMetrics?.likes) || 0;
      totalExternalComments += Number(v.externalMetrics?.comments) || 0;
    }

    const placesWithVideosCount = placesWithVideosSet.size;
    const catalogCoveragePercent =
      placeMetrics.totalPlaces > 0
        ? Math.round((placesWithVideosCount / placeMetrics.totalPlaces) * 1000) / 10
        : 0;

    // Real chronological monthly timeline (last 6 months minimum + any active months in data)
    const now = new Date();
    const monthKeys = new Set<string>();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      monthKeys.add(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }

    const getMonthKey = (iso?: string | null): string | null => {
      if (!iso) return null;
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return null;
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };

    const buckets = new Map<string, { places: number; creators: number; videos: number; audits: number }>();
    const ensureBucket = (key: string) => {
      if (!buckets.has(key)) {
        buckets.set(key, { places: 0, creators: 0, videos: 0, audits: 0 });
      }
      return buckets.get(key)!;
    };

    for (const key of monthKeys) ensureBucket(key);

    for (const p of placesResult.places) {
      const key = getMonthKey(p.createdAt);
      if (key && buckets.has(key)) ensureBucket(key).places++;
    }
    for (const c of allCreators) {
      const key = getMonthKey(c.createdAt);
      if (key) ensureBucket(key).creators++;
    }
    for (const v of allVideos) {
      const key = getMonthKey(v.createdAt);
      if (key) ensureBucket(key).videos++;
    }
    for (const a of unifiedAudit) {
      const key = getMonthKey(a.createdAt);
      if (key) ensureBucket(key).audits++;
    }

    const timeline = Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-12)
      .map(([dateKey, counts]) => {
        const [yearStr, monthStr] = dateKey.split('-');
        const monthIdx = Math.max(0, Math.min(11, parseInt(monthStr, 10) - 1));
        return {
          date: dateKey,
          label: `${SHORT_MONTHS_ES[monthIdx]} ${yearStr}`,
          places: counts.places,
          creators: counts.creators,
          videos: counts.videos,
          audits: counts.audits,
          total: counts.places + counts.creators + counts.videos + counts.audits,
        };
      });

    const payload: AdminDashboardMetrics = {
      ...placeMetrics,
      creators: {
        total: allCreators.length,
        publicCount: publicCreators,
        hiddenCount: hiddenCreators,
        verifiedCount: verifiedCreators,
        byPlatform: creatorByPlatform,
        totalAudienceFollowers,
        topCreators,
      },
      videos: {
        total: allVideos.length,
        approved,
        pending,
        observed,
        rejected,
        byPlatform: videoByPlatform,
        byCategory: Object.entries(categoryCounts)
          .map(([category, count]) => ({ category, count }))
          .sort((a, b) => b.count - a.count),
        placesWithVideosCount,
        catalogCoveragePercent,
      },
      engagement: {
        totalInternalViews,
        totalInternalSaves,
        totalExternalViews,
        totalExternalLikes,
        totalExternalComments,
      },
      recentActivity: unifiedAudit.slice(0, 20),
      timeline,
    };

    res.json({ success: true, data: payload, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('[Admin Error] Error generating dashboard metrics:', err);
    res.status(500).json({ success: false, error: 'Error al consolidar métricas del panel administrativo' });
  }
});

adminRouter.get('/audit', async (req: Request, res: Response) => {
  const placeRepo = getPlaceRepository();
  const creatorsRepo = getCreatorsRepository();

  try {
    const rawModule = typeof req.query.module === 'string' ? req.query.module : 'ALL';
    const moduleFilter: 'ALL' | AuditModule =
      rawModule === 'places' || rawModule === 'creators' || rawModule === 'videos' ? rawModule : 'ALL';
    const actionFilter = typeof req.query.action === 'string' ? req.query.action.trim().toUpperCase() : 'ALL';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : '';
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const startTs = startDate ? new Date(`${startDate}T00:00:00.000Z`).getTime() : null;
    const endTs = endDate ? new Date(`${endDate}T23:59:59.999Z`).getTime() : null;

    const allEntries = await buildUnifiedAuditEntries(placeRepo, creatorsRepo);

    const baseFiltered = allEntries.filter((entry) => {
      if (actionFilter && actionFilter !== 'ALL' && entry.action.toUpperCase() !== actionFilter) {
        return false;
      }
      if (search) {
        const haystack = [
          entry.entityName,
          entry.entityId,
          entry.changeSummary,
          entry.adminName,
          entry.adminUserId,
          entry.action,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      const entryTs = new Date(entry.createdAt).getTime();
      if (startTs !== null && !Number.isNaN(startTs) && entryTs < startTs) return false;
      if (endTs !== null && !Number.isNaN(endTs) && entryTs > endTs) return false;
      return true;
    });

    const counts = {
      all: baseFiltered.length,
      places: baseFiltered.filter((e) => e.module === 'places').length,
      creators: baseFiltered.filter((e) => e.module === 'creators').length,
      videos: baseFiltered.filter((e) => e.module === 'videos').length,
    };

    const moduleFiltered =
      moduleFilter === 'ALL' ? baseFiltered : baseFiltered.filter((e) => e.module === moduleFilter);

    const total = moduleFiltered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const offset = (page - 1) * limit;
    const paginated = moduleFiltered.slice(offset, offset + limit);

    res.json({
      success: true,
      data: paginated,
      total,
      page,
      limit,
      totalPages,
      counts,
    });
  } catch (err) {
    console.error('[Admin Error] Error fetching unified audit trail:', err);
    res.status(500).json({ success: false, error: 'Error al consultar historial de auditoría' });
  }
});

adminRouter.get('/categories', async (_req: Request, res: Response) => {
  try {
    const data = await getPlaceRepository().getCategoriesStats();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[Admin Error] Error fetching categories stats:', err);
    res.status(500).json({ success: false, error: 'Error al consultar categorías' });
  }
});

adminRouter.get('/localities', async (_req: Request, res: Response) => {
  try {
    const data = await getPlaceRepository().getLocalitiesStats();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[Admin Error] Error fetching localities stats:', err);
    res.status(500).json({ success: false, error: 'Error al consultar localidades' });
  }
});

adminRouter.get('/sources', async (_req: Request, res: Response) => {
  try {
    const data = await getPlaceRepository().getSourcesStats();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[Admin Error] Error fetching sources stats:', err);
    res.status(500).json({ success: false, error: 'Error al consultar fuentes de datos' });
  }
});

adminRouter.get('/duplicates', async (_req: Request, res: Response) => {
  try {
    const data = await getPlaceRepository().findDuplicates();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[Admin Error] Error finding duplicate places:', err);
    res.status(500).json({ success: false, error: 'Error al detectar lugares duplicados' });
  }
});

adminRouter.post('/duplicates/merge', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  const parsed = MergeDuplicatesSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(', '),
    });
    return;
  }
  try {
    const result = await getPlaceRepository().mergeDuplicates(
      parsed.data.primaryId,
      parsed.data.duplicateIds,
      req.user.userId,
      req.user.name
    );
    res.json({
      success: true,
      data: result,
      message: `Fusión completada (${result.mergedCount} duplicado(s) integrado(s))`,
    });
  } catch (err) {
    console.error('[Admin Error] Error merging duplicate places:', err);
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : 'Error al fusionar lugares duplicados',
    });
  }
});

adminRouter.get('/metrics', async (_req: Request, res: Response) => {
  const repo = getCreatorsRepository();
  try {
    const metrics = await repo.getAdminMetrics();
    res.json({ success: true, data: metrics, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('[Admin Error] Error fetching admin metrics:', err);
    res.status(500).json({ success: false, error: 'Error al consultar métricas del sistema' });
  }
});

adminRouter.get('/moderation/queue', async (req: Request, res: Response) => {
  const repo = getCreatorsRepository();
  const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : 'ALL';
  const validStatuses: ModerationStatus[] = ['PENDING', 'APPROVED', 'OBSERVED', 'REJECTED', 'HIDDEN'];
  const statusFilter: ModerationStatus | 'ALL' = rawStatus === 'ALL'
    ? 'ALL'
    : validStatuses.includes(rawStatus as ModerationStatus)
      ? rawStatus as ModerationStatus
      : 'ALL';

  const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : undefined;
  const localityId = typeof req.query.localityId === 'string' ? req.query.localityId.trim() : undefined;
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : undefined;
  const rawHasCreator = typeof req.query.hasCreator === 'string' ? req.query.hasCreator.trim().toLowerCase() : 'all';
  const hasCreator: 'all' | 'linked' | 'external' =
    rawHasCreator === 'linked' || rawHasCreator === 'external' ? rawHasCreator : 'all';
  const rawHasThumbnail = typeof req.query.hasThumbnail === 'string' ? req.query.hasThumbnail.trim().toLowerCase() : 'all';
  const hasThumbnail: 'all' | 'with' | 'without' =
    rawHasThumbnail === 'with' || rawHasThumbnail === 'without' ? rawHasThumbnail : 'all';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const limit = Math.min(50, Math.max(1, Math.floor(Number(req.query.limit) || 12)));

  try {
    const result = await repo.queryModerationQueue({
      status: statusFilter,
      platform: platform && platform !== 'ALL' ? platform : undefined,
      localityId: localityId && localityId !== 'ALL' ? localityId : undefined,
      category: category && category !== 'ALL' ? category : undefined,
      hasCreator,
      hasThumbnail,
      q: q || undefined,
      page,
      limit,
    });

    const videoIds = result.videos.map((v) => v.id);
    const placesMap = typeof repo.getPlacesForVideos === 'function'
      ? await repo.getPlacesForVideos(videoIds)
      : null;

    const enriched = await Promise.all(result.videos.map(async (v) => ({
      ...v,
      places: placesMap ? (placesMap[v.id] || []) : await repo.getPlacesForVideo(v.id),
    })));

    res.json({
      success: true,
      data: enriched,
      count: enriched.length,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      countsByStatus: result.countsByStatus,
      status: statusFilter,
    });
  } catch (err) {
    console.error('[Admin Error] Error fetching moderation queue:', err);
    res.status(500).json({ success: false, error: 'Error al consultar la bandeja de moderación' });
  }
});

adminRouter.post('/moderation/:id/action', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }

  const parseResult = ModerationActionSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }

  const { action, reason, internalNotes, verifiedPlaceIds } = parseResult.data;
  const repo = getCreatorsRepository();

  try {
    const submission = await repo.findSubmissionById(req.params.id);
    if (!submission) {
      res.status(404).json({ success: false, error: 'Publicación no encontrada' });
      return;
    }

    const previousStatus = submission.status;

    // Enforce explicit moderation state transitions
    if (action === 'RESTORE' && previousStatus !== 'HIDDEN') {
      res.status(400).json({
        success: false,
        error: `Solo se pueden restaurar videos en estado HIDDEN (oculto). Estado actual: ${previousStatus}.`,
      });
      return;
    }
    if (action === 'APPROVE' && previousStatus === 'HIDDEN') {
      res.status(400).json({
        success: false,
        error: 'Los videos ocultos deben reactivarse mediante la acción explícita «Restaurar video» (RESTORE).',
      });
      return;
    }
    if (action === 'APPROVE' && previousStatus === 'APPROVED') {
      res.status(400).json({
        success: false,
        error: 'Este video ya se encuentra aprobado y visible públicamente.',
      });
      return;
    }
    if (action === 'HIDE' && previousStatus !== 'APPROVED') {
      res.status(400).json({
        success: false,
        error: `Solo se pueden ocultar videos que estén actualmente publicados (APPROVED). Estado actual: ${previousStatus}.`,
      });
      return;
    }
    if (action === 'OBSERVE' && previousStatus === 'OBSERVED') {
      res.status(400).json({
        success: false,
        error: 'Este video ya se encuentra en estado OBSERVED.',
      });
      return;
    }
    if (action === 'REJECT' && previousStatus === 'REJECTED') {
      res.status(400).json({
        success: false,
        error: 'Este video ya se encuentra en estado REJECTED.',
      });
      return;
    }

    const actionToStatusMap: Record<'APPROVE' | 'REJECT' | 'OBSERVE' | 'HIDE' | 'RESTORE', ModerationStatus> = {
      APPROVE: 'APPROVED',
      REJECT: 'REJECTED',
      OBSERVE: 'OBSERVED',
      HIDE: 'HIDDEN',
      RESTORE: 'APPROVED',
    };
    const newStatus = actionToStatusMap[action];
    const resolvedReason =
      reason && reason.trim().length > 0
        ? reason.trim()
        : action === 'RESTORE'
        ? 'Video restaurado al catálogo público desde estado oculto.'
        : action === 'APPROVE'
        ? 'Aprobado por el equipo editorial.'
        : null;
    const resolvedInternalNotes =
      internalNotes && internalNotes.trim().length > 0 ? internalNotes.trim() : null;

    let validPlaceIds: string[] | undefined = undefined;
    if (verifiedPlaceIds && Array.isArray(verifiedPlaceIds)) {
      const placeValidation = await validatePlaceIdsForAssociation(verifiedPlaceIds);
      const placeValidationError = formatPlaceValidationError(placeValidation);
      if (placeValidationError) {
        res.status(400).json({ success: false, error: placeValidationError });
        return;
      }
      validPlaceIds = placeValidation.uniqueIds;
    }

    const auditPayload: ModerationAuditPayload = {
      adminUserId: req.user.userId,
      adminName: req.user.name,
      action,
      previousStatus,
      newStatus,
      reason: resolvedReason,
      internalNotes: resolvedInternalNotes,
    };

    const updated = await repo.updateSubmissionStatus(
      submission.id,
      newStatus,
      resolvedReason,
      req.user.userId,
      auditPayload,
      validPlaceIds
    );

    const successMessages: Record<'APPROVE' | 'REJECT' | 'OBSERVE' | 'HIDE' | 'RESTORE', string> = {
      APPROVE: 'Video aprobado y publicado correctamente.',
      OBSERVE: 'Video marcado como observado.',
      REJECT: 'Video rechazado correctamente.',
      HIDE: 'Video ocultado del catálogo público.',
      RESTORE: 'Video restaurado correctamente. Ya vuelve a estar disponible públicamente.',
    };

    res.json({ success: true, data: updated, message: successMessages[action] });
  } catch (err) {
    console.error('[Admin Error] Error performing moderation action:', err);
    res.status(500).json({ success: false, error: 'Error interno al procesar acción de moderación' });
  }
});

adminRouter.get('/moderation/:id/history', async (req: Request, res: Response) => {
  try {
    const repo = getCreatorsRepository();
    const logs = await repo.getModerationLogs(req.params.id);
    res.json({ success: true, data: logs });
  } catch (err) {
    console.error('[Admin Error] Error fetching moderation logs:', err);
    res.status(500).json({ success: false, error: 'Error al consultar historial de moderación' });
  }
});

adminRouter.put('/moderation/:id/places', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }

  const parseResult = AdminUpdateVideoPlacesSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }

  const { placeIds, primaryPlaceId } = parseResult.data;
  const uniquePlaceIds = Array.from(new Set(placeIds));
  if (primaryPlaceId && uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
    res.status(400).json({ success: false, error: 'El lugar principal debe pertenecer a la lista de lugares asociados' });
    return;
  }

  const repo = getCreatorsRepository();
  try {
    const existing = await repo.findSubmissionById(req.params.id);
    if (!existing) {
      res.status(404).json({ success: false, error: 'Publicación no encontrada' });
      return;
    }

    const previousPlaces = await repo.getPlacesForVideo(req.params.id);
    const existingPlaceIdsSet = new Set(previousPlaces.map((p) => p.id));
    const placeValidation = await validatePlaceIdsForAssociation(uniquePlaceIds, existingPlaceIdsSet);
    const placeValidationError = formatPlaceValidationError(placeValidation);
    if (placeValidationError) {
      res.status(400).json({ success: false, error: placeValidationError });
      return;
    }

    await repo.associatePlaces(req.params.id, placeValidation.uniqueIds, primaryPlaceId);
    const updatedPlaces = await repo.getPlacesForVideo(req.params.id);

    const addedPlaceIds = uniquePlaceIds.filter((id) => !previousPlaces.some((p) => p.id === id));
    const removedPlaceIds = previousPlaces.map((p) => p.id).filter((id) => !uniquePlaceIds.includes(id));

    if (addedPlaceIds.length > 0 || removedPlaceIds.length > 0) {
      await repo.addModerationLog({
        videoId: req.params.id,
        adminUserId: req.user.userId,
        adminName: req.user.name,
        action: 'UPDATE',
        previousStatus: existing.status,
        newStatus: existing.status,
        reason: 'Cambio de asociaciones con lugares turísticos',
        internalNotes: `Añadidos: ${addedPlaceIds.join(', ') || 'ninguno'}; retirados: ${removedPlaceIds.join(', ') || 'ninguno'}`,
        changedFields: ['placeIds'],
      });
    }

    res.json({ success: true, data: updatedPlaces, message: 'Lugares vinculados actualizados correctamente' });
  } catch (err) {
    console.error('[Admin Error] Error updating linked places:', err);
    res.status(500).json({ success: false, error: 'Error al actualizar lugares asociados' });
  }
});

adminRouter.post('/videos', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }

  const parseResult = AdminCreateVideoSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }

  const {
    videoUrl, title, description, contentType, category, localityId, thumbnailUrl,
    creatorProfileId, placeIds, primaryPlaceId, status,
    externalCreatorHandle, externalCreatorDisplayName, externalCreatorAvatarUrl,
  } = parseResult.data;

  const parsed = parseAndValidateVideoUrl(videoUrl);
  if (!parsed.isValid || !parsed.data) {
    res.status(400).json({ success: false, error: parsed.error || 'URL no soportada' });
    return;
  }

  const repo = getCreatorsRepository();
  try {
    const existing = await repo.findSubmissionByPlatformAndExternalId(parsed.data.platform, parsed.data.externalVideoId);
    if (existing) {
      res.status(409).json({ success: false, error: `Este video ya se encuentra registrado con estado: ${existing.status}` });
      return;
    }

    const placeValidation = await validatePlaceIdsForAssociation(placeIds);
    const placeValidationError = formatPlaceValidationError(placeValidation);
    if (placeValidationError) {
      res.status(400).json({ success: false, error: placeValidationError });
      return;
    }

    const uniquePlaceIds = placeValidation.uniqueIds;
    if (primaryPlaceId && uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
      res.status(400).json({ success: false, error: 'El lugar principal debe pertenecer a la lista de lugares asociados' });
      return;
    }

    const resultingStatus = status || 'PENDING';
    const auditPayload: ModerationAuditPayload = {
      adminUserId: req.user.userId,
      adminName: req.user.name,
      action: 'CREATE',
      previousStatus: null,
      newStatus: resultingStatus,
      reason: 'Registro desde el panel de administración',
      internalNotes: `Creado por administrador ${req.user.name}`,
    };

    const submission = await repo.createSubmission(
      {
        userId: req.user.userId,
        creatorProfileId: creatorProfileId || null,
        platform: parsed.data.platform,
        externalVideoId: parsed.data.externalVideoId,
        videoUrl: parsed.data.canonicalUrl,
        embedUrl: parsed.data.embedUrl,
        thumbnailUrl: thumbnailUrl || null,
        title,
        description: description || null,
        contentType,
        category,
        localityId: localityId || null,
        status: resultingStatus,
        externalCreatorHandle: externalCreatorHandle || (!creatorProfileId ? parsed.data.authorHandle || null : null),
        externalCreatorDisplayName: externalCreatorDisplayName || null,
        externalCreatorAvatarUrl: externalCreatorAvatarUrl || null,
      },
      uniquePlaceIds,
      primaryPlaceId || (uniquePlaceIds[0] || null),
      auditPayload
    );

    res.status(201).json({ success: true, data: submission, message: 'Video registrado y enviado a revisión' });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({
        success: false,
        error: 'Este video ya se encuentra registrado en el catálogo.',
      });
      return;
    }
    console.error('[Admin Error] Error creating video:', err);
    res.status(500).json({ success: false, error: 'Error interno al registrar el video' });
  }
});

adminRouter.put('/videos/:id', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }

  const parseResult = AdminUpdateVideoSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }

  const repo = getCreatorsRepository();
  try {
    const existing = await repo.findSubmissionById(req.params.id);
    if (!existing) {
      res.status(404).json({ success: false, error: 'Publicación de video no encontrada' });
      return;
    }

    const { placeIds, primaryPlaceId, status: requestedStatus, ...updateFields } = parseResult.data;

    // Prevent silent status transitions via PUT /api/admin/videos/:id
    if (requestedStatus !== undefined && requestedStatus !== existing.status) {
      res.status(400).json({
        success: false,
        error:
          'El estado de moderación no puede modificarse directamente desde la edición de metadatos. Utiliza el flujo de moderación (Aprobar, Observar, Rechazar, Ocultar o Restaurar) para conservar la trazabilidad.',
      });
      return;
    }

    const previousPlaces = await repo.getPlacesForVideo(req.params.id);

    let uniquePlaceIds: string[] | undefined = undefined;
    if (placeIds !== undefined) {
      const existingPlaceIdsSet = new Set(previousPlaces.map((p) => p.id));
      const placeValidation = await validatePlaceIdsForAssociation(placeIds, existingPlaceIdsSet);
      const placeValidationError = formatPlaceValidationError(placeValidation);
      if (placeValidationError) {
        res.status(400).json({ success: false, error: placeValidationError });
        return;
      }
      uniquePlaceIds = placeValidation.uniqueIds;
    }

    if (uniquePlaceIds !== undefined && primaryPlaceId && !uniquePlaceIds.includes(primaryPlaceId)) {
      res.status(400).json({ success: false, error: 'El lugar principal debe pertenecer a la lista de lugares asociados' });
      return;
    }

    const changedFields: string[] = [];
    for (const [key, val] of Object.entries(updateFields)) {
      if (val !== undefined && (existing as any)[key] !== val) changedFields.push(key);
    }

    let placeChangeSummary = '';
    if (uniquePlaceIds !== undefined) {
      changedFields.push('placeIds');
      const previousIds = previousPlaces.map((p) => p.id);
      const addedPlaceIds = uniquePlaceIds.filter((id) => !previousIds.includes(id));
      const removedPlaceIds = previousIds.filter((id) => !uniquePlaceIds.includes(id));
      placeChangeSummary = ` Añadidos: ${addedPlaceIds.join(', ') || 'ninguno'}; retirados: ${removedPlaceIds.join(', ') || 'ninguno'}.`;
    }
    if (primaryPlaceId !== undefined) changedFields.push('primaryPlaceId');

    const auditPayload: ModerationAuditPayload = {
      adminUserId: req.user.userId,
      adminName: req.user.name,
      action: 'UPDATE',
      previousStatus: existing.status,
      newStatus: existing.status,
      reason: 'Edición administrativa de metadatos o lugares asociados',
      internalNotes: `Modificado por ${req.user.name}.${placeChangeSummary}`,
      changedFields: changedFields.length > 0 ? changedFields : null,
    };

    const updated = await repo.updateSubmission(req.params.id, updateFields, uniquePlaceIds, primaryPlaceId, auditPayload);
    res.json({ success: true, data: updated, message: 'Metadatos de video actualizados exitosamente' });
  } catch (err) {
    console.error('[Admin Error] Error updating video:', err);
    res.status(500).json({ success: false, error: 'Error interno al actualizar el video' });
  }
});

const VALID_CREATOR_PLATFORMS = new Set(['tiktok', 'instagram', 'youtube']);
const VALID_CREATOR_SORT_BY = new Set<AdminCreatorSortBy>([
  'displayName',
  'createdAt',
  'updatedAt',
  'totalApprovedVideos',
]);

function parseOptionalBoolFilter(raw: unknown): boolean | 'ALL' {
  if (raw === 'true' || raw === true) return true;
  if (raw === 'false' || raw === false) return false;
  return 'ALL';
}

function normalizeUserIdInput(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildCreatorChangeSummary(
  existing: {
    displayName: string;
    handle: string;
    isPublic: boolean;
    isVerified: boolean;
    userId: string | null;
    avatarUrl?: string | null;
    tiktokFollowers?: number | null;
    instagramFollowers?: number | null;
    youtubeSubscribers?: number | null;
  },
  updated: {
    displayName: string;
    handle: string;
    isPublic: boolean;
    isVerified: boolean;
    userId: string | null;
    avatarUrl?: string | null;
    tiktokFollowers?: number | null;
    instagramFollowers?: number | null;
    youtubeSubscribers?: number | null;
  },
  changedKeys: string[]
): { action: 'UPDATE' | 'VISIBILITY_CHANGE'; summary: string } {
  if (changedKeys.length === 1 && changedKeys[0] === 'isPublic') {
    return {
      action: 'VISIBILITY_CHANGE',
      summary: `Cambiado estado de visibilidad a ${updated.isPublic ? 'PÚBLICO' : 'OCULTO'} para @${updated.handle}.`,
    };
  }
  if (changedKeys.length === 1 && changedKeys[0] === 'isVerified') {
    return {
      action: 'UPDATE',
      summary: updated.isVerified
        ? `Otorgada verificación oficial al creador @${updated.handle}.`
        : `Retirada verificación oficial del creador @${updated.handle}.`,
    };
  }
  if (changedKeys.length === 1 && changedKeys[0] === 'userId') {
    return {
      action: 'UPDATE',
      summary: updated.userId
        ? `Vinculada cuenta de usuario (${updated.userId}) al perfil @${updated.handle}.`
        : `Desvinculada la cuenta de usuario del perfil @${updated.handle}. Ahora es un perfil independiente.`,
    };
  }

  const notes: string[] = [];
  if (existing.isPublic !== updated.isPublic) {
    notes.push(`visibilidad: ${updated.isPublic ? 'PÚBLICO' : 'OCULTO'}`);
  }
  if (existing.isVerified !== updated.isVerified) {
    notes.push(`verificación: ${updated.isVerified ? 'VERIFICADO' : 'NO VERIFICADO'}`);
  }
  if (existing.userId !== updated.userId) {
    notes.push(updated.userId ? `cuenta vinculada: ${updated.userId}` : 'cuenta desvinculada');
  }
  if ((existing.avatarUrl || null) !== (updated.avatarUrl || null)) {
    notes.push(updated.avatarUrl ? 'fotografía actualizada' : 'fotografía retirada');
  }
  if ((existing.tiktokFollowers ?? null) !== (updated.tiktokFollowers ?? null)) {
    notes.push(`TikTok: ${updated.tiktokFollowers ?? 'sin dato'}`);
  }
  if ((existing.instagramFollowers ?? null) !== (updated.instagramFollowers ?? null)) {
    notes.push(`Instagram: ${updated.instagramFollowers ?? 'sin dato'}`);
  }
  if ((existing.youtubeSubscribers ?? null) !== (updated.youtubeSubscribers ?? null)) {
    notes.push(`YouTube: ${updated.youtubeSubscribers ?? 'sin dato'}`);
  }
  const suffix = notes.length > 0 ? ` — ${notes.join('; ')}` : '';
  return {
    action: 'UPDATE',
    summary: `Actualizado perfil de creador @${updated.handle} (${changedKeys.join(', ')})${suffix}.`,
  };
}

// Dedicated selector endpoint for P1 VideoEditorModal & dropdown consumers
adminRouter.get('/creators/options', async (_req: Request, res: Response) => {
  try {
    const repo = getCreatorsRepository();
    const creators = await repo.listAllCreators();
    res.json({ success: true, data: creators, total: creators.length });
  } catch (err) {
    console.error('[Admin Error] Error listing creator selector options:', err);
    res.status(500).json({ success: false, error: 'Error al consultar perfiles de creadores' });
  }
});

adminRouter.get('/creators', async (req: Request, res: Response) => {
  try {
    const repo = getCreatorsRepository();
    const query = req.query as Record<string, unknown>;
    const wantsSelector = query.mode === 'selector';
    const hasDirectoryParams =
      query.page !== undefined ||
      query.limit !== undefined ||
      query.q !== undefined ||
      query.platform !== undefined ||
      query.isVerified !== undefined ||
      query.isPublic !== undefined ||
      query.hasAvatar !== undefined ||
      query.hasUserLink !== undefined ||
      query.hasApprovedVideos !== undefined ||
      query.sortBy !== undefined ||
      query.sortOrder !== undefined;

    if (wantsSelector || !hasDirectoryParams) {
      const creators = await repo.listAllCreators();
      res.json({ success: true, data: creators, total: creators.length });
      return;
    }

    const rawPlatform = typeof query.platform === 'string' ? query.platform.toLowerCase() : 'all';
    const rawHasAvatar = typeof query.hasAvatar === 'string' ? query.hasAvatar : 'all';
    const rawHasUserLink = typeof query.hasUserLink === 'string' ? query.hasUserLink : 'all';
    const rawHasApprovedVideos = typeof query.hasApprovedVideos === 'string' ? query.hasApprovedVideos : 'all';
    const rawSortBy = typeof query.sortBy === 'string' ? (query.sortBy as AdminCreatorSortBy) : 'totalApprovedVideos';

    const filters: AdminCreatorFilters = {
      q: typeof query.q === 'string' ? query.q : undefined,
      platform: VALID_CREATOR_PLATFORMS.has(rawPlatform)
        ? (rawPlatform as AdminCreatorFilters['platform'])
        : 'ALL',
      isVerified: parseOptionalBoolFilter(query.isVerified),
      isPublic: parseOptionalBoolFilter(query.isPublic),
      hasAvatar: rawHasAvatar === 'with' || rawHasAvatar === 'without' ? rawHasAvatar : 'all',
      hasUserLink: rawHasUserLink === 'linked' || rawHasUserLink === 'independent' ? rawHasUserLink : 'all',
      hasApprovedVideos:
        rawHasApprovedVideos === 'with' || rawHasApprovedVideos === 'without' ? rawHasApprovedVideos : 'all',
      sortBy: VALID_CREATOR_SORT_BY.has(rawSortBy) ? rawSortBy : 'totalApprovedVideos',
      sortOrder: query.sortOrder === 'asc' ? 'asc' : 'desc',
      page: query.page ? Number(query.page) : 1,
      limit: query.limit ? Number(query.limit) : 12,
    };

    const result = await repo.queryAdminCreators(filters);
    res.json({
      success: true,
      data: result.creators,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      summary: result.summary,
    });
  } catch (err) {
    console.error('[Admin Error] Error listing creators:', err);
    res.status(500).json({ success: false, error: 'Error al consultar directorio de creadores' });
  }
});

adminRouter.post('/creators', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  const parseResult = AdminCreateCreatorSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }
  const repo = getCreatorsRepository();
  const authRepo = getAuthRepository();
  try {
    const existing = await repo.findCreatorProfileByHandle(parseResult.data.handle);
    if (existing) {
      res.status(409).json({ success: false, error: `El identificador @${parseResult.data.handle} ya está registrado` });
      return;
    }

    const normalizedUserId = normalizeUserIdInput(parseResult.data.userId);
    if (normalizedUserId) {
      const targetUser = await authRepo.findUserById(normalizedUserId);
      if (!targetUser) {
        res.status(400).json({ success: false, error: 'La cuenta de usuario seleccionada no existe' });
        return;
      }
      const alreadyLinked = await repo.findCreatorProfileByUserId(normalizedUserId);
      if (alreadyLinked) {
        res.status(409).json({
          success: false,
          error: `Esta cuenta de usuario ya está vinculada al creador @${alreadyLinked.handle}`,
        });
        return;
      }
    }

    const hasAudienceData =
      parseResult.data.tiktokFollowers != null ||
      parseResult.data.instagramFollowers != null ||
      parseResult.data.youtubeSubscribers != null;

    const profile = await repo.createCreatorProfile({
      userId: normalizedUserId,
      handle: parseResult.data.handle,
      displayName: parseResult.data.displayName,
      bio: parseResult.data.bio || null,
      avatarUrl: parseResult.data.avatarUrl || null,
      primaryPlatform: parseResult.data.primaryPlatform,
      tiktokUrl: parseResult.data.tiktokUrl || null,
      instagramUrl: parseResult.data.instagramUrl || null,
      youtubeUrl: parseResult.data.youtubeUrl || null,
      tiktokFollowers: parseResult.data.tiktokFollowers ?? null,
      instagramFollowers: parseResult.data.instagramFollowers ?? null,
      youtubeSubscribers: parseResult.data.youtubeSubscribers ?? null,
      audienceUpdatedAt: parseResult.data.audienceUpdatedAt || (hasAudienceData ? new Date().toISOString() : null),
      isPublic: parseResult.data.isPublic ?? true,
      isVerified: parseResult.data.isVerified ?? false,
    });

    let auditPersisted = true;
    let auditWarning: string | undefined;
    try {
      await repo.addCreatorAuditLog({
        creatorId: profile.id,
        creatorHandle: profile.handle,
        adminUserId: req.user.userId,
        adminName: req.user.name,
        action: 'CREATE',
        previousData: null,
        newData: profile,
        changeSummary: `Creado perfil de creador @${profile.handle} (${profile.displayName}) con plataforma ${profile.primaryPlatform}${normalizedUserId ? ` vinculado a usuario ${normalizedUserId}` : ' como perfil independiente'}.`,
      });
    } catch (auditErr) {
      if (auditErr instanceof CreatorAuditUnavailableError) {
        auditPersisted = false;
        auditWarning = auditErr.message;
        console.warn('[Admin Audit]', auditErr.message);
      } else {
        throw auditErr;
      }
    }

    res.status(201).json({
      success: true,
      data: profile,
      auditPersisted,
      ...(auditWarning ? { auditWarning } : {}),
      message: auditPersisted
        ? 'Perfil de creador registrado exitosamente'
        : 'Perfil registrado. Aviso: la auditoría persistente no se guardó porque creator_audit_logs aún no existe en PostgreSQL.',
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      const detail = String(err?.constraint || err?.detail || '').toLowerCase();
      res.status(409).json({
        success: false,
        error: detail.includes('user_id')
          ? 'Esta cuenta de usuario ya está vinculada a otro perfil de creador'
          : `El identificador @${parseResult.data.handle} ya está registrado`,
      });
      return;
    }
    console.error('[Admin Error] Error registering creator profile:', err);
    res.status(500).json({ success: false, error: 'Error interno al registrar perfil de creador' });
  }
});

adminRouter.put('/creators/:id', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  const parseResult = AdminUpdateCreatorSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ success: false, error: parseResult.error.issues.map((i) => i.message).join(', ') });
    return;
  }
  const repo = getCreatorsRepository();
  const authRepo = getAuthRepository();
  try {
    const existing = await repo.findCreatorProfileById(req.params.id);
    if (!existing) {
      res.status(404).json({ success: false, error: 'Perfil de creador no encontrado' });
      return;
    }
    if (parseResult.data.handle && parseResult.data.handle !== existing.handle) {
      const handleOwner = await repo.findCreatorProfileByHandle(parseResult.data.handle);
      if (handleOwner && handleOwner.id !== existing.id) {
        res.status(409).json({ success: false, error: `El identificador @${parseResult.data.handle} ya está registrado` });
        return;
      }
    }

    const updatePayload: Record<string, any> = { ...parseResult.data };
    if (Object.prototype.hasOwnProperty.call(parseResult.data, 'userId')) {
      const normalizedUserId = normalizeUserIdInput(parseResult.data.userId);
      if (normalizedUserId && normalizedUserId !== existing.userId) {
        const targetUser = await authRepo.findUserById(normalizedUserId);
        if (!targetUser) {
          res.status(400).json({ success: false, error: 'La cuenta de usuario seleccionada no existe' });
          return;
        }
        const linkedProfile = await repo.findCreatorProfileByUserId(normalizedUserId);
        if (linkedProfile && linkedProfile.id !== existing.id) {
          res.status(409).json({
            success: false,
            error: `Esta cuenta de usuario ya está vinculada al creador @${linkedProfile.handle}`,
          });
          return;
        }
      }
      updatePayload.userId = normalizedUserId;
    }

    if (Object.prototype.hasOwnProperty.call(parseResult.data, 'avatarUrl')) {
      updatePayload.avatarUrl = parseResult.data.avatarUrl || null;
    }

    const audienceChanged =
      (Object.prototype.hasOwnProperty.call(parseResult.data, 'tiktokFollowers') &&
        (existing.tiktokFollowers ?? null) !== (parseResult.data.tiktokFollowers ?? null)) ||
      (Object.prototype.hasOwnProperty.call(parseResult.data, 'instagramFollowers') &&
        (existing.instagramFollowers ?? null) !== (parseResult.data.instagramFollowers ?? null)) ||
      (Object.prototype.hasOwnProperty.call(parseResult.data, 'youtubeSubscribers') &&
        (existing.youtubeSubscribers ?? null) !== (parseResult.data.youtubeSubscribers ?? null));

    if (
      audienceChanged &&
      !Object.prototype.hasOwnProperty.call(parseResult.data, 'audienceUpdatedAt')
    ) {
      const nextTiktok = Object.prototype.hasOwnProperty.call(parseResult.data, 'tiktokFollowers')
        ? parseResult.data.tiktokFollowers ?? null
        : existing.tiktokFollowers ?? null;
      const nextInstagram = Object.prototype.hasOwnProperty.call(parseResult.data, 'instagramFollowers')
        ? parseResult.data.instagramFollowers ?? null
        : existing.instagramFollowers ?? null;
      const nextYoutube = Object.prototype.hasOwnProperty.call(parseResult.data, 'youtubeSubscribers')
        ? parseResult.data.youtubeSubscribers ?? null
        : existing.youtubeSubscribers ?? null;
      updatePayload.audienceUpdatedAt =
        nextTiktok !== null || nextInstagram !== null || nextYoutube !== null
          ? new Date().toISOString()
          : null;
    }

    const updatedProfile = await repo.updateCreatorProfile(req.params.id, updatePayload);
    if (!updatedProfile) {
      res.status(404).json({ success: false, error: 'No se pudo actualizar el perfil de creador' });
      return;
    }

    // Safe cleanup of replaced/removed avatar ONLY after DB update succeeds and ONLY if no other profile shares it
    let avatarCleanup: { attempted: boolean; deleted: boolean; reason?: string } = {
      attempted: false,
      deleted: false,
    };
    const previousAvatar = existing.avatarUrl?.trim() || null;
    const nextAvatar = updatedProfile.avatarUrl?.trim() || null;
    if (previousAvatar && previousAvatar !== nextAvatar) {
      const allProfiles = await repo.listAllCreators();
      const stillReferenced = allProfiles.some(
        (c) => c.id !== updatedProfile.id && (c.avatarUrl?.trim() || null) === previousAvatar
      );
      if (stillReferenced) {
        avatarCleanup = {
          attempted: false,
          deleted: false,
          reason: 'La imagen sigue referenciada por otro perfil de creador',
        };
      } else {
        const deleted = await deleteAvatar(previousAvatar);
        avatarCleanup = {
          attempted: true,
          deleted,
          reason: deleted ? undefined : 'La imagen anterior era externa o no pertenecía al prefijo gestionado avatars/',
        };
      }
    }

    const changedKeys = Object.keys(updatePayload).filter(
      (k) => updatePayload[k] !== undefined && ((existing as any)[k] ?? null) !== (updatePayload[k] ?? null)
    );
    const { action, summary } = buildCreatorChangeSummary(
      existing,
      updatedProfile,
      changedKeys.length > 0 ? changedKeys : Object.keys(updatePayload)
    );

    let auditPersisted = true;
    let auditWarning: string | undefined;
    try {
      await repo.addCreatorAuditLog({
        creatorId: updatedProfile.id,
        creatorHandle: updatedProfile.handle,
        adminUserId: req.user.userId,
        adminName: req.user.name,
        action,
        previousData: existing,
        newData: updatedProfile,
        changeSummary: summary,
      });
    } catch (auditErr) {
      if (auditErr instanceof CreatorAuditUnavailableError) {
        auditPersisted = false;
        auditWarning = auditErr.message;
        console.warn('[Admin Audit]', auditErr.message);
      } else {
        throw auditErr;
      }
    }

    res.json({
      success: true,
      data: updatedProfile,
      avatarCleanup,
      auditPersisted,
      ...(auditWarning ? { auditWarning } : {}),
      message: auditPersisted
        ? 'Perfil de creador actualizado exitosamente'
        : 'Perfil actualizado. Aviso: la auditoría persistente no se guardó porque creator_audit_logs aún no existe en PostgreSQL.',
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      const detail = String(err?.constraint || err?.detail || '').toLowerCase();
      res.status(409).json({
        success: false,
        error: detail.includes('user_id')
          ? 'Esta cuenta de usuario ya está vinculada a otro perfil de creador'
          : 'El identificador @handle ya está registrado por otro creador',
      });
      return;
    }
    console.error('[Admin Error] Error updating creator profile:', err);
    res.status(500).json({ success: false, error: 'Error interno al actualizar perfil de creador' });
  }
});

adminRouter.get('/creators/:id/history', async (req: Request, res: Response) => {
  try {
    const repo = getCreatorsRepository();
    const logs = await repo.getCreatorAuditLogs(req.params.id, 50);
    res.json({ success: true, data: logs, creatorId: req.params.id });
  } catch (err) {
    if (err instanceof CreatorAuditUnavailableError) {
      res.status(503).json({
        success: false,
        code: err.code,
        error: err.message,
      });
      return;
    }
    console.error('[Admin Error] Error fetching creator history:', err);
    res.status(500).json({ success: false, error: 'Error al consultar historial del creador' });
  }
});

adminRouter.get('/creators/:id/videos', async (req: Request, res: Response) => {
  try {
    const repo = getCreatorsRepository();
    const creator = await repo.findCreatorProfileById(req.params.id);
    if (!creator) {
      res.status(404).json({ success: false, error: 'Perfil de creador no encontrado' });
      return;
    }
    const videos = await repo.listSubmissionsByCreatorProfileId(creator.id);
    const approvedCount = videos.filter((v) => v.status === 'APPROVED').length;
    res.json({
      success: true,
      data: videos,
      creatorId: creator.id,
      total: videos.length,
      approvedCount,
    });
  } catch (err) {
    console.error('[Admin Error] Error listing creator videos:', err);
    res.status(500).json({ success: false, error: 'Error al consultar los videos asociados al creador' });
  }
});

adminRouter.post('/creators/:id/videos/:videoId/link', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  try {
    const repo = getCreatorsRepository();
    const creator = await repo.findCreatorProfileById(req.params.id);
    if (!creator) {
      res.status(404).json({ success: false, error: 'Perfil de creador no encontrado' });
      return;
    }
    const video = await repo.findSubmissionById(req.params.videoId);
    if (!video) {
      res.status(404).json({ success: false, error: 'Video no encontrado' });
      return;
    }
    if (video.creatorProfileId === creator.id) {
      res.status(409).json({ success: false, error: 'Este video ya está vinculado a este creador' });
      return;
    }
    if (video.creatorProfileId) {
      res.status(409).json({
        success: false,
        error: 'Este video ya está vinculado a otro perfil de creador. Desvincúlalo primero antes de reasignarlo.',
      });
      return;
    }

    const auditPayload: ModerationAuditPayload = {
      adminUserId: req.user.userId,
      adminName: req.user.name,
      action: 'UPDATE',
      previousStatus: video.status,
      newStatus: video.status,
      reason: `Vinculación manual al creador @${creator.handle}`,
      internalNotes: `Video vinculado manualmente desde el directorio de creadores por ${req.user.name}.`,
      changedFields: ['creatorProfileId'],
    };

    const updatedVideo = await repo.updateSubmission(
      video.id,
      { creatorProfileId: creator.id },
      undefined,
      undefined,
      auditPayload
    );
    const updatedCreator = await repo.findCreatorProfileById(creator.id);

    res.json({
      success: true,
      data: { video: updatedVideo, creator: updatedCreator },
      message: `Video vinculado manualmente a @${creator.handle}.`,
    });
  } catch (err) {
    console.error('[Admin Error] Error manually linking video to creator:', err);
    res.status(500).json({ success: false, error: 'Error interno al vincular el video al creador' });
  }
});

adminRouter.delete('/creators/:id/videos/:videoId/link', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  try {
    const repo = getCreatorsRepository();
    const creator = await repo.findCreatorProfileById(req.params.id);
    if (!creator) {
      res.status(404).json({ success: false, error: 'Perfil de creador no encontrado' });
      return;
    }
    const video = await repo.findSubmissionById(req.params.videoId);
    if (!video) {
      res.status(404).json({ success: false, error: 'Video no encontrado' });
      return;
    }
    if (video.creatorProfileId !== creator.id) {
      res.status(400).json({ success: false, error: 'Este video no está vinculado a este creador' });
      return;
    }

    const auditPayload: ModerationAuditPayload = {
      adminUserId: req.user.userId,
      adminName: req.user.name,
      action: 'UPDATE',
      previousStatus: video.status,
      newStatus: video.status,
      reason: `Desvinculación manual del creador @${creator.handle}`,
      internalNotes: `Video desvinculado manualmente desde el directorio de creadores por ${req.user.name}. El video se conserva intacto como externo.`,
      changedFields: ['creatorProfileId'],
    };

    const updatedVideo = await repo.updateSubmission(
      video.id,
      { creatorProfileId: null },
      undefined,
      undefined,
      auditPayload
    );
    const updatedCreator = await repo.findCreatorProfileById(creator.id);

    res.json({
      success: true,
      data: { video: updatedVideo, creator: updatedCreator },
      message: `Video desvinculado de @${creator.handle}. El registro del video se conserva intacto.`,
    });
  } catch (err) {
    console.error('[Admin Error] Error manually unlinking video from creator:', err);
    res.status(500).json({ success: false, error: 'Error interno al desvincular el video del creador' });
  }
});

adminRouter.get('/users', async (_req: Request, res: Response) => {
  try {
    const authRepo = getAuthRepository();
    if (typeof authRepo.listUsers === 'function') {
      res.json({ success: true, data: await authRepo.listUsers() });
      return;
    }
    res.json({ success: true, data: [] });
  } catch (err) {
    console.error('[Admin Error] Error listing users:', err);
    res.status(500).json({ success: false, error: 'Error al consultar lista de usuarios' });
  }
});

adminRouter.get('/storage/status', async (_req: Request, res: Response) => {
  try {
    const r2Status = getR2ConfigStatus();
    res.json({
      success: true,
      storage: r2Status.mode,
      r2Configured: r2Status.isConfigured,
      missingConfig: r2Status.missingVariables,
      bucketName: r2Status.bucketName,
      publicUrl: r2Status.publicUrl,
      endpoint: r2Status.endpoint,
      maxSizeBytes: MAX_AVATAR_SIZE_BYTES,
      allowedMimeTypes: ALLOWED_MIME_TYPES,
    });
  } catch (err) {
    console.error('[Admin Error] Error querying storage status:', err);
    res.status(500).json({ success: false, error: 'Error al consultar estado de almacenamiento' });
  }
});

const MAX_BASE64_PAYLOAD_LENGTH = Math.ceil((MAX_IMAGE_SIZE_BYTES * 4) / 3) + 128;
const inFlightAvatarDeletions = new Set<string>();

function decodeBase64ImageSafely(rawBase64: string): { buffer?: Buffer; error?: string; status?: number } {
  const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').replace(/\s+/g, '');
  if (!cleanBase64) {
    return { error: 'No se recibió ningún archivo de imagen para cargar', status: 400 };
  }
  if (cleanBase64.length > MAX_BASE64_PAYLOAD_LENGTH) {
    return {
      error: 'La imagen codificada excede el tamaño máximo permitido de 5 MB',
      status: 413,
    };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
    return { error: 'La cadena base64 de la imagen no es válida', status: 400 };
  }
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0) {
    return { error: 'No se recibió ningún archivo de imagen para cargar', status: 400 };
  }
  if (buffer.length > MAX_IMAGE_SIZE_BYTES) {
    return {
      error: `El tamaño del archivo (${(buffer.length / (1024 * 1024)).toFixed(2)} MB) excede el límite máximo permitido de 5 MB`,
      status: 413,
    };
  }
  return { buffer };
}

adminRouter.post(
  '/uploads/avatar',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'], limit: UPLOAD_RAW_LIMIT }),
  express.json({ limit: UPLOAD_JSON_LIMIT }),
  async (req: Request, res: Response) => {
    try {
      let fileBuffer: Buffer | null = null;
      let filename = 'avatar.jpg';
      let mimeType = 'image/jpeg';

      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        fileBuffer = req.body;
        const rawFilename = req.headers['x-filename'] as string | undefined;
        if (rawFilename) {
          try {
            filename = decodeURIComponent(rawFilename);
          } catch {
            filename = rawFilename;
          }
        }
        mimeType = (req.headers['content-type'] as string) || 'image/jpeg';
      } else if (req.body && typeof req.body.imageBase64 === 'string') {
        const decoded = decodeBase64ImageSafely(req.body.imageBase64);
        if (decoded.error || !decoded.buffer) {
          res.status(decoded.status || 400).json({ success: false, error: decoded.error });
          return;
        }
        fileBuffer = decoded.buffer;
        filename = typeof req.body.filename === 'string' ? req.body.filename : 'avatar.jpg';
        mimeType = typeof req.body.mimeType === 'string' ? req.body.mimeType : 'image/jpeg';
      }

      if (!fileBuffer || fileBuffer.length === 0) {
        res.status(400).json({ success: false, error: 'No se recibió ningún archivo de imagen para cargar' });
        return;
      }

      if (fileBuffer.length > MAX_AVATAR_SIZE_BYTES) {
        res.status(413).json({
          success: false,
          error: `El tamaño del archivo (${(fileBuffer.length / (1024 * 1024)).toFixed(2)} MB) excede el límite máximo permitido de 5 MB`,
        });
        return;
      }

      const result = await uploadCreatorAvatar(fileBuffer, filename, mimeType);
      res.status(201).json({ success: true, data: result, message: 'Fotografía de perfil de creador cargada exitosamente' });
    } catch (err) {
      console.error('[Admin Error] Error uploading creator avatar:', err instanceof Error ? err.message : err);
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : 'Error al procesar la imagen' });
    }
  }
);

adminRouter.delete('/uploads/avatar', async (req: Request, res: Response) => {
  const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const rawKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  const targetRef = rawKey || rawUrl;

  if (!targetRef) {
    res.status(400).json({ success: false, error: 'URL o clave de almacenamiento requerida para eliminar la imagen' });
    return;
  }

  // Strictly enforce avatars/ prefix (rejects places/, external URLs, traversal, foreign origins, etc.)
  const resolved = resolveAvatarDeletionTarget(targetRef);
  if (!resolved) {
    res.status(400).json({
      success: false,
      error: 'Solo se permite eliminar avatares pertenecientes al prefijo avatars/ del almacenamiento autorizado.',
    });
    return;
  }

  // Prevent concurrent delete/check race for the same avatar key
  if (inFlightAvatarDeletions.has(resolved.key)) {
    res.status(409).json({
      success: false,
      error: 'Ya existe una operación de eliminación en curso para este avatar.',
    });
    return;
  }

  inFlightAvatarDeletions.add(resolved.key);
  try {
    const creatorsRepo = getCreatorsRepository();
    const checkCandidates = Array.from(new Set([resolved.key, rawUrl].filter(Boolean)));
    for (const candidate of checkCandidates) {
      const inUse = await creatorsRepo.isAvatarUrlInUse(candidate);
      if (inUse) {
        res.status(409).json({
          success: false,
          error: 'El avatar sigue asignado a uno o más perfiles de creadores y no puede eliminarse.',
        });
        return;
      }
    }

    const deleted = await deleteAvatar(targetRef);
    res.json({ success: true, deleted, key: resolved.key });
  } catch (err) {
    console.error('[Admin Error] Error deleting avatar:', err instanceof Error ? err.message : err);
    res.status(500).json({ success: false, error: 'Error al eliminar imagen' });
  } finally {
    inFlightAvatarDeletions.delete(resolved.key);
  }
});

adminRouter.post(
  '/uploads/place-image',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'], limit: UPLOAD_RAW_LIMIT }),
  express.json({ limit: UPLOAD_JSON_LIMIT }),
  async (req: Request, res: Response) => {
    try {
      let fileBuffer: Buffer | null = null;
      let filename = 'place.jpg';
      let mimeType = 'image/jpeg';

      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        fileBuffer = req.body;
        const rawFilename = req.headers['x-filename'] as string | undefined;
        if (rawFilename) {
          try {
            filename = decodeURIComponent(rawFilename);
          } catch {
            filename = rawFilename;
          }
        }
        mimeType = (req.headers['content-type'] as string) || 'image/jpeg';
      } else if (req.body && typeof req.body.imageBase64 === 'string') {
        const decoded = decodeBase64ImageSafely(req.body.imageBase64);
        if (decoded.error || !decoded.buffer) {
          res.status(decoded.status || 400).json({ success: false, error: decoded.error });
          return;
        }
        fileBuffer = decoded.buffer;
        filename = typeof req.body.filename === 'string' ? req.body.filename : 'place.jpg';
        mimeType = typeof req.body.mimeType === 'string' ? req.body.mimeType : 'image/jpeg';
      }

      if (!fileBuffer || fileBuffer.length === 0) {
        res.status(400).json({ success: false, error: 'No se recibió ningún archivo de imagen para cargar' });
        return;
      }

      if (fileBuffer.length > MAX_IMAGE_SIZE_BYTES) {
        res.status(413).json({
          success: false,
          error: `El tamaño del archivo (${(fileBuffer.length / (1024 * 1024)).toFixed(2)} MB) excede el límite máximo permitido de 5 MB`,
        });
        return;
      }

      const result = await uploadPlaceImage(fileBuffer, filename, mimeType);
      res.status(201).json({
        success: true,
        data: result,
        message: 'Fotografía del lugar turístico cargada exitosamente',
      });
    } catch (err) {
      console.error('[Admin Error] Error uploading place image:', err instanceof Error ? err.message : err);
      res.status(400).json({
        success: false,
        error: err instanceof Error ? err.message : 'Error al procesar la imagen del lugar',
      });
    }
  }
);

adminRouter.delete('/uploads/place-image', async (req: Request, res: Response) => {
  const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const rawKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  const targetRef = rawKey || rawUrl;

  if (!targetRef) {
    res.status(400).json({ success: false, error: 'URL o clave de almacenamiento requerida para eliminar la imagen' });
    return;
  }

  // Strictly enforce places/ prefix (rejects avatars/, /images/places/, traversal, foreign origins, etc.)
  const resolved = resolvePlaceImageDeletionTarget(targetRef);
  if (!resolved) {
    res.status(400).json({
      success: false,
      error: 'Solo se permite eliminar objetos pertenecientes al prefijo places/ del almacenamiento autorizado.',
    });
    return;
  }

  try {
    const placeRepo = getPlaceRepository();
    if (typeof placeRepo.isImageUrlInUse === 'function') {
      const checkCandidates = [resolved.key];
      if (rawUrl) checkCandidates.push(rawUrl);
      for (const candidate of checkCandidates) {
        const inUse = await placeRepo.isImageUrlInUse(candidate);
        if (inUse) {
          res.status(409).json({
            success: false,
            error: 'La imagen sigue asociada a uno o más lugares turísticos y no puede eliminarse.',
          });
          return;
        }
      }
    }

    const deleted = await deletePlaceImage(targetRef);
    res.json({ success: true, deleted, key: resolved.key });
  } catch (err) {
    console.error('[Admin Error] Error deleting place image:', err instanceof Error ? err.message : err);
    res.status(500).json({ success: false, error: 'Error al eliminar imagen del lugar' });
  }
});

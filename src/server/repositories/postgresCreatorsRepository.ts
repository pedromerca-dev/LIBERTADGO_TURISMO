/**
 * PostgreSQL Implementation of IAuthRepository and ICreatorsRepository
 * Connects to PostgreSQL using 'pg' connection pooling.
 * Activated whenever process.env.DATABASE_URL is provided.
 */

import { Pool, PoolClient } from 'pg';
import {
  IAuthRepository,
  ICreatorsRepository,
  VideoFilterOptions,
  AdminModerationQueueFilters,
  AdminModerationQueueResult,
  AdminCreatorFilters,
  AdminCreatorsQueryResult,
  AdminCreatorSortBy,
  CreatorAuditUnavailableError,
  AdminMetrics,
} from './interfaces.ts';
import {
  User,
  CreatorProfile,
  VideoSubmission,
  VideoModerationLog,
  VideoPlatform,
  ModerationStatus,
  ModerationActionType,
  ModerationAuditPayload,
  VideoExternalMetrics,
} from '../../types/creators.ts';
import { Place } from '../../types/catalog.ts';
import { AdminPlaceRecord, CreatorAuditEntry } from '../../types/adminCatalog.ts';
import { getPlacesByIdsMap } from './placeRepository.ts';

function toCatalogPlace(place: AdminPlaceRecord): Place {
  const { createdBy: _createdBy, updatedBy: _updatedBy, ...rest } = place;
  return rest;
}

const AUDIT_META_PREFIX = '__AUDIT_META__:';
const AUDIT_META_SUFFIX = ':__AUDIT_END__';

/**
 * Escapes PostgreSQL LIKE/ILIKE wildcard characters (\, %, _) so user input
 * is matched literally when paired with `ESCAPE '\'`.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export interface NormalizedModerationSearch {
  textTerm: string;
  handleTerm: string;
  textPattern: string;
  handlePattern: string;
}

/**
 * Normalizes a moderation queue search string.
 * Returns null if the query is blank or consists exclusively of `@` characters
 * so searches like `@` or `@@` never generate `LIKE '%%'`.
 */
export function normalizeModerationSearchQuery(
  raw?: string | null
): NormalizedModerationSearch | null {
  if (!raw) return null;
  const textTerm = raw.trim().toLowerCase();
  if (!textTerm) return null;
  const handleTerm = textTerm.replace(/^@+/, '');
  if (!handleTerm) return null;
  return {
    textTerm,
    handleTerm,
    textPattern: `%${escapeLikePattern(textTerm)}%`,
    handlePattern: `%${escapeLikePattern(handleTerm)}%`,
  };
}

export function serializeInternalNotes(
  action: ModerationActionType,
  changedFields?: string[] | null,
  internalNotes?: string | null
): string {
  const meta = {
    action,
    changedFields: changedFields || null,
  };
  const metaStr = `${AUDIT_META_PREFIX}${JSON.stringify(meta)}${AUDIT_META_SUFFIX}`;
  return internalNotes ? `${metaStr} ${internalNotes}` : metaStr;
}

export function parseModerationLogRow(row: any): VideoModerationLog {
  let action: ModerationActionType = 'UPDATE';
  let changedFields: string[] | null = null;
  let cleanNotes = row.internalNotes;

  if (row.action) {
    action = row.action;
    changedFields = row.changedFields || null;
  } else if (typeof row.internalNotes === 'string' && row.internalNotes.includes(AUDIT_META_PREFIX)) {
    try {
      const start = row.internalNotes.indexOf(AUDIT_META_PREFIX);
      const end = row.internalNotes.indexOf(AUDIT_META_SUFFIX, start);
      if (start !== -1 && end !== -1) {
        const jsonStr = row.internalNotes.substring(start + AUDIT_META_PREFIX.length, end);
        const meta = JSON.parse(jsonStr);
        if (meta.action) action = meta.action;
        if (meta.changedFields) changedFields = meta.changedFields;
        cleanNotes = (row.internalNotes.substring(0, start) + row.internalNotes.substring(end + AUDIT_META_SUFFIX.length)).trim() || null;
      }
    } catch {
      // fallback
    }
  } else {
    // Inference from status transition
    if (row.previousStatus === 'NONE' || !row.previousStatus) {
      action = 'CREATE';
    } else if (row.previousStatus === row.newStatus) {
      action = 'UPDATE';
    } else if (row.newStatus === 'APPROVED') {
      action = 'APPROVE';
    } else if (row.newStatus === 'REJECTED') {
      action = 'REJECT';
    } else if (row.newStatus === 'OBSERVED') {
      action = 'OBSERVE';
    } else if (row.newStatus === 'HIDDEN') {
      action = 'HIDE';
    }
  }

  return {
    id: row.id,
    videoId: row.videoId,
    adminUserId: row.adminUserId,
    adminName: row.adminName,
    action,
    previousStatus: row.previousStatus === 'NONE' || !row.previousStatus ? null : row.previousStatus,
    newStatus: row.newStatus,
    reason: row.reason || null,
    internalNotes: cleanNotes,
    changedFields,
    videoTitle: row.videoTitle || null,
    videoPlatform: row.videoPlatform || null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

const MAX_PG_INTEGER = 2147483647;

function normalizeNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) return null;
  return num;
}

function validateAudienceCount(
  value: number | null | undefined,
  fieldName: string
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_PG_INTEGER
  ) {
    throw new Error(`${fieldName} debe ser un número entero mayor o igual a 0`);
  }
  return value;
}

export function mapCreatorProfileRow(row: any): CreatorProfile {
  if (!row) return row;
  return {
    id: row.id,
    userId: row.userId ?? null,
    handle: row.handle,
    displayName: row.displayName,
    bio: row.bio ?? null,
    avatarUrl: row.avatarUrl ?? null,
    primaryPlatform: row.primaryPlatform,
    tiktokUrl: row.tiktokUrl ?? null,
    instagramUrl: row.instagramUrl ?? null,
    youtubeUrl: row.youtubeUrl ?? null,
    tiktokFollowers: normalizeNullableInt(row.tiktokFollowers),
    instagramFollowers: normalizeNullableInt(row.instagramFollowers),
    youtubeSubscribers: normalizeNullableInt(row.youtubeSubscribers),
    audienceUpdatedAt: row.audienceUpdatedAt
      ? row.audienceUpdatedAt instanceof Date
        ? row.audienceUpdatedAt.toISOString()
        : String(row.audienceUpdatedAt)
      : null,
    isPublic: Boolean(row.isPublic),
    isVerified: Boolean(row.isVerified),
    totalApprovedVideos: Number(row.totalApprovedVideos ?? 0),
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

const CREATOR_PROFILE_SELECT_COLUMNS = `id, user_id as "userId", handle, display_name as "displayName",
  bio, avatar_url as "avatarUrl",
  primary_platform as "primaryPlatform",
  tiktok_url as "tiktokUrl",
  instagram_url as "instagramUrl",
  youtube_url as "youtubeUrl",
  tiktok_followers as "tiktokFollowers",
  instagram_followers as "instagramFollowers",
  youtube_subscribers as "youtubeSubscribers",
  audience_updated_at as "audienceUpdatedAt",
  is_public as "isPublic",
  is_verified as "isVerified",
  total_approved_videos as "totalApprovedVideos",
  created_at as "createdAt",
  updated_at as "updatedAt"`;

export function mapVideoSubmissionRow(row: any): VideoSubmission {
  if (!row) return row;
  let metrics = row.externalMetrics;
  if (typeof metrics === 'string') {
    try {
      metrics = JSON.parse(metrics);
    } catch {
      metrics = null;
    }
  }

  return {
    ...row,
    externalMetrics: metrics || null,
    externalCreatorHandle: row.externalCreatorHandle || metrics?.creatorHandle || null,
    externalCreatorDisplayName: row.externalCreatorDisplayName || metrics?.creatorDisplayName || null,
    externalCreatorAvatarUrl: row.externalCreatorAvatarUrl || metrics?.creatorAvatarUrl || null,
    ...(Object.prototype.hasOwnProperty.call(row, 'tiktokFollowers')
      ? { tiktokFollowers: normalizeNullableInt(row.tiktokFollowers) }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(row, 'instagramFollowers')
      ? { instagramFollowers: normalizeNullableInt(row.instagramFollowers) }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(row, 'youtubeSubscribers')
      ? { youtubeSubscribers: normalizeNullableInt(row.youtubeSubscribers) }
      : {}),
  };
}

export class PostgresCreatorsRepository implements IAuthRepository, ICreatorsRepository {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: process.env.NODE_ENV === 'production' ? 10000 : 2000,
    });

    // Handle idle client errors without leaking sensitive connection details
    this.pool.on('error', (err) => {
      console.error('[Neon Pool Idle Error]', err?.message || err);
    });
  }

  /**
   * Verify database connectivity with a lightweight ping query
   */
  async testConnection(): Promise<void> {
    const res = await this.pool.query('SELECT 1 as ping');
    if (!res || !res.rows || res.rows.length === 0) {
      throw new Error('Database ping query returned no results.');
    }
  }

  /**
   * Close all active and idle connections in the pool
   */
  async close(): Promise<void> {
    await this.pool.end();
  }

  private async syncCreatorApprovedVideoCount(
    client: PoolClient,
    creatorProfileId: string | null | undefined
  ): Promise<void> {
    if (!creatorProfileId) return;
    await client.query(
      `UPDATE creator_profiles
       SET total_approved_videos = (
         SELECT COUNT(*) FILTER (WHERE status = 'APPROVED')::int
         FROM video_submissions
         WHERE creator_profile_id = $1
       ),
       updated_at = NOW()
       WHERE id = $1`,
      [creatorProfileId]
    );
  }


  // --- IAuthRepository ---

  async findUserByEmail(email: string): Promise<User | null> {
    const res = await this.pool.query(
      `SELECT id, email, password_hash as "passwordHash", name, avatar_url as "avatarUrl", role, created_at as "createdAt", updated_at as "updatedAt"
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email]
    );
    return res.rows[0] || null;
  }

  async findUserById(id: string): Promise<User | null> {
    const res = await this.pool.query(
      `SELECT id, email, password_hash as "passwordHash", name, avatar_url as "avatarUrl", role, created_at as "createdAt", updated_at as "updatedAt"
       FROM users WHERE id = $1 LIMIT 1`,
      [id]
    );
    return res.rows[0] || null;
  }

  async createUser(data: {
    email: string;
    passwordHash: string;
    name: string;
    role?: 'USER' | 'ADMIN';
    avatarUrl?: string | null;
  }): Promise<User> {
    const id = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const role = data.role || 'USER';
    const res = await this.pool.query(
      `INSERT INTO users (id, email, password_hash, name, avatar_url, role)
       VALUES ($1, LOWER($2), $3, $4, $5, $6)
       RETURNING id, email, password_hash as "passwordHash", name, avatar_url as "avatarUrl", role, created_at as "createdAt", updated_at as "updatedAt"`,
      [id, data.email, data.passwordHash, data.name, data.avatarUrl || null, role]
    );
    return res.rows[0];
  }

  async countUsers(): Promise<number> {
    const res = await this.pool.query(`SELECT COUNT(*)::int as count FROM users`);
    return res.rows[0]?.count || 0;
  }

  async listUsers(): Promise<Omit<User, 'passwordHash'>[]> {
    const res = await this.pool.query(`
      SELECT id, email, name, avatar_url as "avatarUrl", role, created_at as "createdAt", updated_at as "updatedAt"
      FROM users
      ORDER BY created_at DESC
    `);
    return res.rows;
  }

  // --- ICreatorsRepository ---

  async findSubmissionById(id: string): Promise<VideoSubmission | null> {
    const res = await this.pool.query(
      `SELECT id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
              video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
              content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
              moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
              internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM video_submissions WHERE id = $1 LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapVideoSubmissionRow(res.rows[0]) : null;
  }

  async findSubmissionByPlatformAndExternalId(
    platform: VideoPlatform,
    externalVideoId: string
  ): Promise<VideoSubmission | null> {
    const res = await this.pool.query(
      `SELECT id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
              video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
              content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
              moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
              internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM video_submissions WHERE platform = $1 AND external_video_id = $2 LIMIT 1`,
      [platform, externalVideoId]
    );
    return res.rows[0] ? mapVideoSubmissionRow(res.rows[0]) : null;
  }

  async createSubmission(
    data: {
      userId: string;
      creatorProfileId?: string | null;
      platform: VideoPlatform;
      externalVideoId: string;
      videoUrl: string;
      embedUrl: string;
      thumbnailUrl?: string | null;
      title: string;
      description?: string | null;
      contentType: 'PLACE' | 'ROUTE' | 'GENERAL';
      category: string;
      localityId?: string | null;
      status?: ModerationStatus;
      externalCreatorHandle?: string | null;
      externalCreatorDisplayName?: string | null;
      externalCreatorAvatarUrl?: string | null;
    },
    placeIds: string[] = [],
    primaryPlaceId?: string | null,
    audit?: ModerationAuditPayload
  ): Promise<VideoSubmission> {
    const id = `vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const client = await this.pool.connect();
    const initialStatus = data.status || 'PENDING';

    const externalMetrics = {
      ...(data.externalCreatorHandle ? { creatorHandle: data.externalCreatorHandle } : {}),
      ...(data.externalCreatorDisplayName ? { creatorDisplayName: data.externalCreatorDisplayName } : {}),
      ...(data.externalCreatorAvatarUrl ? { creatorAvatarUrl: data.externalCreatorAvatarUrl } : {}),
    };
    const metricsParam = Object.keys(externalMetrics).length > 0 ? JSON.stringify(externalMetrics) : null;

    try {
      await client.query('BEGIN');

      const res = await client.query(
        `INSERT INTO video_submissions (
          id, user_id, creator_profile_id, platform, external_video_id,
          video_url, embed_url, thumbnail_url, title, description,
          content_type, category, locality_id, status, external_metrics
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
        RETURNING id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
                  video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
                  content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
                  moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
                  internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
                  created_at as "createdAt", updated_at as "updatedAt"`,
        [
          id,
          data.userId,
          data.creatorProfileId || null,
          data.platform,
          data.externalVideoId,
          data.videoUrl,
          data.embedUrl,
          data.thumbnailUrl || null,
          data.title,
          data.description || null,
          data.contentType,
          data.category,
          data.localityId || null,
          initialStatus,
          metricsParam,
        ]
      );

      const submission: VideoSubmission = mapVideoSubmissionRow(res.rows[0]);

      // Deduplicate placeIds and validate primaryPlaceId
      const uniquePlaceIds = Array.from(new Set(placeIds || []));
      if (primaryPlaceId && uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
        throw new Error('primaryPlaceId must be one of the associated placeIds');
      }
      const effectivePrimaryId = primaryPlaceId || (uniquePlaceIds.length > 0 ? uniquePlaceIds[0] : null);

      // Associate places
      for (const pId of uniquePlaceIds) {
        const isPrimary = effectivePrimaryId === pId;
        const vpId = `vp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        await client.query(
          `INSERT INTO video_places (id, video_id, place_id, is_primary)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (video_id, place_id) DO NOTHING`,
          [vpId, id, pId, isPrimary]
        );
      }

      // Record audit log within the SAME atomic transaction
      if (audit) {
        const logId = `mod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const encodedNotes = serializeInternalNotes(audit.action, audit.changedFields, audit.internalNotes);
        const dbPrevStatus = audit.previousStatus || 'NONE';
        await client.query(
          `INSERT INTO video_moderation_logs (id, video_id, admin_user_id, admin_name, previous_status, new_status, reason, internal_notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [logId, id, audit.adminUserId, audit.adminName, dbPrevStatus, audit.newStatus, audit.reason || null, encodedNotes]
        );
      }

      // Synchronize creator approved video counter inside the same transaction
      if (submission.creatorProfileId) {
        await this.syncCreatorApprovedVideoCount(client, submission.creatorProfileId);
      }

      await client.query('COMMIT');
      return submission;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateSubmission(
    id: string,
    data: Partial<{
      title: string;
      description: string | null;
      contentType: 'PLACE' | 'ROUTE' | 'GENERAL';
      category: string;
      localityId: string | null;
      thumbnailUrl: string | null;
      creatorProfileId: string | null;
      status: ModerationStatus;
      externalCreatorHandle: string | null;
      externalCreatorDisplayName: string | null;
      externalCreatorAvatarUrl: string | null;
      externalMetrics?: VideoExternalMetrics | null;
    }>,
    placeIds?: string[],
    primaryPlaceId?: string | null,
    audit?: ModerationAuditPayload
  ): Promise<VideoSubmission | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existingRes = await client.query(
        `SELECT id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
                video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
                content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
                moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
                internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
                created_at as "createdAt", updated_at as "updatedAt"
         FROM video_submissions WHERE id = $1 FOR UPDATE`,
        [id]
      );

      if (existingRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      const existing = mapVideoSubmissionRow(existingRes.rows[0]);

      let metricsJson: string | null = null;
      if (
        data.externalCreatorHandle !== undefined ||
        data.externalCreatorDisplayName !== undefined ||
        data.externalCreatorAvatarUrl !== undefined ||
        data.externalMetrics !== undefined
      ) {
        const mergedMetrics = {
          ...(existing.externalMetrics || {}),
          ...(data.externalMetrics !== undefined ? data.externalMetrics : {}),
          ...(data.externalCreatorHandle !== undefined ? { creatorHandle: data.externalCreatorHandle } : {}),
          ...(data.externalCreatorDisplayName !== undefined ? { creatorDisplayName: data.externalCreatorDisplayName } : {}),
          ...(data.externalCreatorAvatarUrl !== undefined ? { creatorAvatarUrl: data.externalCreatorAvatarUrl } : {}),
        };
        metricsJson = JSON.stringify(mergedMetrics);
      }

      const setClauses: string[] = [];
      const params: any[] = [];

      if (data.title !== undefined) {
        params.push(data.title);
        setClauses.push(`title = $${params.length}`);
      }
      if (data.description !== undefined) {
        params.push(data.description);
        setClauses.push(`description = $${params.length}`);
      }
      if (data.contentType !== undefined) {
        params.push(data.contentType);
        setClauses.push(`content_type = $${params.length}`);
      }
      if (data.category !== undefined) {
        params.push(data.category);
        setClauses.push(`category = $${params.length}`);
      }
      if (data.localityId !== undefined) {
        params.push(data.localityId);
        setClauses.push(`locality_id = $${params.length}`);
      }
      if (data.thumbnailUrl !== undefined) {
        params.push(data.thumbnailUrl);
        setClauses.push(`thumbnail_url = $${params.length}`);
      }
      if (data.creatorProfileId !== undefined) {
        params.push(data.creatorProfileId);
        setClauses.push(`creator_profile_id = $${params.length}`);
      }
      if (data.status !== undefined) {
        params.push(data.status);
        setClauses.push(`status = $${params.length}`);
      }
      if (metricsJson !== null) {
        params.push(metricsJson);
        setClauses.push(`external_metrics = $${params.length}::jsonb`);
      }

      setClauses.push('updated_at = NOW()');

      params.push(id);
      const idParamIndex = params.length;

      const res = await client.query(
        `UPDATE video_submissions
         SET ${setClauses.join(', ')}
         WHERE id = $${idParamIndex}
         RETURNING id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
                   video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
                   content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
                   moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
                   internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
                   created_at as "createdAt", updated_at as "updatedAt"`,
        params
      );

      // Handle places association within the same atomic transaction
      if (placeIds !== undefined && Array.isArray(placeIds)) {
        const uniquePlaceIds = Array.from(new Set(placeIds));
        let effectivePrimaryId: string | null = null;

        if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
          if (uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
            throw new Error('primaryPlaceId must be one of the associated placeIds');
          }
          effectivePrimaryId = primaryPlaceId;
        } else {
          // Check if previous primary place is still among the new uniquePlaceIds
          const currentPrimaryRes = await client.query(
            `SELECT place_id FROM video_places WHERE video_id = $1 AND is_primary = true LIMIT 1`,
            [id]
          );
          const currentPrimaryId = currentPrimaryRes.rows[0]?.place_id;
          if (currentPrimaryId && uniquePlaceIds.includes(currentPrimaryId)) {
            effectivePrimaryId = currentPrimaryId;
          } else {
            effectivePrimaryId = uniquePlaceIds.length > 0 ? uniquePlaceIds[0] : null;
          }
        }

        await client.query(`DELETE FROM video_places WHERE video_id = $1`, [id]);
        for (const pId of uniquePlaceIds) {
          const isPrimary = effectivePrimaryId === pId;
          const vpId = `vp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          await client.query(
            `INSERT INTO video_places (id, video_id, place_id, is_primary)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (video_id, place_id) DO NOTHING`,
            [vpId, id, pId, isPrimary]
          );
        }
      } else if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
        // Only primaryPlaceId changed without changing placeIds
        const existingPlacesRes = await client.query(
          `SELECT place_id FROM video_places WHERE video_id = $1`,
          [id]
        );
        const existingPlaceIds = existingPlacesRes.rows.map((r: { place_id: string }) => r.place_id);
        if (!existingPlaceIds.includes(primaryPlaceId)) {
          throw new Error('primaryPlaceId must be one of the associated placeIds');
        }
        await client.query(
          `UPDATE video_places SET is_primary = (place_id = $1) WHERE video_id = $2`,
          [primaryPlaceId, id]
        );
      }

      // Record audit log within the SAME atomic transaction
      if (audit) {
        const logId = `mod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const encodedNotes = serializeInternalNotes(audit.action, audit.changedFields, audit.internalNotes);
        const dbPrevStatus = audit.previousStatus || existing.status || 'NONE';
        await client.query(
          `INSERT INTO video_moderation_logs (id, video_id, admin_user_id, admin_name, previous_status, new_status, reason, internal_notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [logId, id, audit.adminUserId, audit.adminName, dbPrevStatus, audit.newStatus, audit.reason || null, encodedNotes]
        );
      }

      const updated = res.rows[0] ? mapVideoSubmissionRow(res.rows[0]) : null;
      const statusChanged = data.status !== undefined && data.status !== existing.status;
      const creatorChanged =
        data.creatorProfileId !== undefined && data.creatorProfileId !== existing.creatorProfileId;

      if (updated && (statusChanged || creatorChanged)) {
        const affectedCreatorIds = Array.from(
          new Set(
            [existing.creatorProfileId, updated.creatorProfileId].filter(
              (cpId): cpId is string => Boolean(cpId)
            )
          )
        ).sort();
        for (const cpId of affectedCreatorIds) {
          await this.syncCreatorApprovedVideoCount(client, cpId);
        }
      }

      await client.query('COMMIT');
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateSubmissionStatus(
    id: string,
    status: ModerationStatus,
    notes?: string | null,
    adminUserId?: string,
    audit?: ModerationAuditPayload,
    placeIds?: string[]
  ): Promise<VideoSubmission | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existingRes = await client.query(
        `SELECT id, status, creator_profile_id as "creatorProfileId" FROM video_submissions WHERE id = $1 FOR UPDATE`,
        [id]
      );

      if (existingRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      const prevStatus = existingRes.rows[0].status;
      const creatorProfileId = (existingRes.rows[0].creatorProfileId as string | null) || null;

      const res = await client.query(
        `UPDATE video_submissions
         SET status = $1,
             moderation_notes = $2,
             moderated_by = $3,
             moderated_at = NOW(),
             updated_at = NOW()
         WHERE id = $4
         RETURNING id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
                   video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
                   content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
                   moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
                   internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
                   created_at as "createdAt", updated_at as "updatedAt"`,
        [status, notes || null, adminUserId || null, id]
      );

      // Update places if verified places provided
      if (placeIds && Array.isArray(placeIds)) {
        await client.query(`DELETE FROM video_places WHERE video_id = $1`, [id]);
        for (let i = 0; i < placeIds.length; i++) {
          const pId = placeIds[i];
          const isPrimary = i === 0;
          const vpId = `vp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          await client.query(
            `INSERT INTO video_places (id, video_id, place_id, is_primary)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (video_id, place_id) DO NOTHING`,
            [vpId, id, pId, isPrimary]
          );
        }
      }

      // Record audit log within the SAME atomic transaction
      if (audit) {
        const logId = `mod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const encodedNotes = serializeInternalNotes(audit.action, audit.changedFields, audit.internalNotes || null);
        const dbPrevStatus = audit.previousStatus || prevStatus || 'NONE';
        await client.query(
          `INSERT INTO video_moderation_logs (id, video_id, admin_user_id, admin_name, previous_status, new_status, reason, internal_notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [logId, id, audit.adminUserId, audit.adminName, dbPrevStatus, audit.newStatus, audit.reason || null, encodedNotes]
        );
      }

      // Synchronize creator approved video counter inside the same transaction
      if (creatorProfileId && prevStatus !== status) {
        await this.syncCreatorApprovedVideoCount(client, creatorProfileId);
      }

      await client.query('COMMIT');
      return res.rows[0] ? mapVideoSubmissionRow(res.rows[0]) : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listApprovedVideos(
    filters: VideoFilterOptions = {}
  ): Promise<{ videos: (VideoSubmission & { places: Place[] })[]; total: number }> {
    const page = Math.max(1, filters.page || 1);
    const limit = Math.min(50, Math.max(1, filters.limit || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = [`vs.status = 'APPROVED'`];
    const params: unknown[] = [];

    if (filters.localityId && filters.localityId !== 'todas') {
      params.push(filters.localityId);
      conditions.push(`vs.locality_id = $${params.length}`);
    }

    if (filters.category && filters.category !== 'todas') {
      params.push(filters.category);
      conditions.push(`vs.category = $${params.length}`);
    }

    if (filters.contentType) {
      params.push(filters.contentType);
      conditions.push(`vs.content_type = $${params.length}`);
    }

    if (filters.platform) {
      params.push(filters.platform);
      conditions.push(`vs.platform = $${params.length}`);
    }

    if (filters.q) {
      params.push(`%${filters.q.toLowerCase()}%`);
      conditions.push(`(LOWER(vs.title) LIKE $${params.length} OR LOWER(vs.description) LIKE $${params.length})`);
    }

    if (filters.placeId) {
      params.push(filters.placeId);
      conditions.push(`EXISTS (SELECT 1 FROM video_places vp WHERE vp.video_id = vs.id AND vp.place_id = $${params.length})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int as total FROM video_submissions vs ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total || 0;

    const queryParams = [...params, limit, offset];
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;

    const res = await this.pool.query(
      `SELECT vs.id, vs.user_id as "userId", vs.creator_profile_id as "creatorProfileId", vs.platform,
              vs.external_video_id as "externalVideoId", vs.video_url as "videoUrl", vs.embed_url as "embedUrl",
              vs.thumbnail_url as "thumbnailUrl", vs.title, vs.description, vs.content_type as "contentType",
              vs.category, vs.locality_id as "localityId", vs.status, vs.moderation_notes as "moderationNotes",
              vs.moderated_by as "moderatedBy", vs.moderated_at as "moderatedAt", vs.internal_views_count as "internalViewsCount",
              vs.internal_saves_count as "internalSavesCount", vs.external_metrics as "externalMetrics",
              vs.created_at as "createdAt", vs.updated_at as "updatedAt",
              cp.display_name as "creatorDisplayName",
              cp.handle as "creatorHandle",
              cp.avatar_url as "creatorAvatarUrl",
              cp.tiktok_followers as "tiktokFollowers",
              cp.instagram_followers as "instagramFollowers",
              cp.youtube_subscribers as "youtubeSubscribers",
              u.name as "userName"
       FROM video_submissions vs
       LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
       LEFT JOIN users u ON u.id = vs.user_id
       ${whereClause}
       ORDER BY vs.created_at DESC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      queryParams
    );

    if (res.rows.length === 0) {
      return { videos: [], total };
    }

    // Batch fetch associated places in a single query instead of N+1
    const videoIds = res.rows.map((r: { id: string }) => r.id);
    const placesRes = await this.pool.query(
      `SELECT video_id as "videoId", place_id as "placeId", is_primary as "isPrimary"
       FROM video_places
       WHERE video_id = ANY($1)
       ORDER BY is_primary DESC`,
      [videoIds]
    );

    const placeRows = placesRes.rows as { videoId: string; placeId: string; isPrimary: boolean }[];
    const placesMap = await getPlacesByIdsMap(placeRows.map((r) => r.placeId));

    const placesByVideoId: Record<string, Place[]> = {};
    for (const row of placeRows) {
      const place = placesMap.get(row.placeId);
      if (place) {
        if (!placesByVideoId[row.videoId]) {
          placesByVideoId[row.videoId] = [];
        }
        placesByVideoId[row.videoId].push(toCatalogPlace(place));
      }
    }

    const videosWithPlaces = res.rows.map((v: VideoSubmission) => ({
      ...mapVideoSubmissionRow(v),
      places: placesByVideoId[v.id] || [],
    }));

    return { videos: videosWithPlaces, total };
  }

  async listSubmissionsByUser(userId: string): Promise<VideoSubmission[]> {
    const res = await this.pool.query(
      `SELECT id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
              video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
              content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
              moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
              internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM video_submissions
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );
    return res.rows.map(mapVideoSubmissionRow);
  }

  async listSubmissionsByCreatorProfileId(
    creatorProfileId: string
  ): Promise<VideoSubmission[]> {
    const res = await this.pool.query(
      `SELECT id, user_id as "userId", creator_profile_id as "creatorProfileId", platform, external_video_id as "externalVideoId",
              video_url as "videoUrl", embed_url as "embedUrl", thumbnail_url as "thumbnailUrl", title, description,
              content_type as "contentType", category, locality_id as "localityId", status, moderation_notes as "moderationNotes",
              moderated_by as "moderatedBy", moderated_at as "moderatedAt", internal_views_count as "internalViewsCount",
              internal_saves_count as "internalSavesCount", external_metrics as "externalMetrics",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM video_submissions
       WHERE creator_profile_id = $1
       ORDER BY created_at DESC`,
      [creatorProfileId]
    );
  
    return res.rows.map(mapVideoSubmissionRow);
  }

  async listModerationQueue(status: ModerationStatus = 'PENDING'): Promise<VideoSubmission[]> {
    const res = await this.pool.query(
      `SELECT vs.id, vs.user_id as "userId", vs.creator_profile_id as "creatorProfileId", vs.platform,
              vs.external_video_id as "externalVideoId", vs.video_url as "videoUrl", vs.embed_url as "embedUrl",
              vs.thumbnail_url as "thumbnailUrl", vs.title, vs.description, vs.content_type as "contentType",
              vs.category, vs.locality_id as "localityId", vs.status, vs.moderation_notes as "moderationNotes",
              vs.moderated_by as "moderatedBy", vs.moderated_at as "moderatedAt",
              vs.internal_views_count as "internalViewsCount", vs.internal_saves_count as "internalSavesCount",
              vs.external_metrics as "externalMetrics", vs.created_at as "createdAt", vs.updated_at as "updatedAt",
              cp.display_name as "creatorDisplayName",
              cp.handle as "creatorHandle",
              cp.avatar_url as "creatorAvatarUrl"
       FROM video_submissions vs
       LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
       WHERE vs.status = $1
       ORDER BY vs.created_at ASC`,
      [status]
    );
    return res.rows.map(mapVideoSubmissionRow);
  }

  async queryModerationQueue(
    filters: AdminModerationQueueFilters = {}
  ): Promise<AdminModerationQueueResult> {
    const validStatuses: ModerationStatus[] = ['PENDING', 'APPROVED', 'OBSERVED', 'REJECTED', 'HIDDEN'];
    const page = Math.max(1, Math.floor(Number(filters.page) || 1));
    const limit = Math.min(50, Math.max(1, Math.floor(Number(filters.limit) || 12)));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.status && filters.status !== 'ALL' && validStatuses.includes(filters.status)) {
      params.push(filters.status);
      conditions.push(`vs.status = $${params.length}`);
    }

    if (filters.platform && filters.platform !== 'ALL') {
      params.push(filters.platform.trim().toLowerCase());
      conditions.push(`LOWER(vs.platform) = $${params.length}`);
    }

    if (filters.localityId && filters.localityId !== 'ALL') {
      params.push(filters.localityId.trim().toLowerCase());
      conditions.push(`LOWER(COALESCE(vs.locality_id, '')) = $${params.length}`);
    }

    if (filters.category && filters.category !== 'ALL') {
      params.push(filters.category.trim().toLowerCase());
      conditions.push(`LOWER(COALESCE(vs.category, '')) = $${params.length}`);
    }

    if (filters.hasCreator === 'linked') {
      conditions.push(`vs.creator_profile_id IS NOT NULL`);
    } else if (filters.hasCreator === 'external') {
      conditions.push(`vs.creator_profile_id IS NULL`);
    }

    if (filters.hasThumbnail === 'with') {
      conditions.push(`vs.thumbnail_url IS NOT NULL AND BTRIM(vs.thumbnail_url) <> ''`);
    } else if (filters.hasThumbnail === 'without') {
      conditions.push(`(vs.thumbnail_url IS NULL OR BTRIM(vs.thumbnail_url) = '')`);
    }

    const normalizedSearch = normalizeModerationSearchQuery(filters.q);
    if (normalizedSearch) {
      params.push(normalizedSearch.textPattern);
      const qIdx = params.length;
      params.push(normalizedSearch.handlePattern);
      const qHandleIdx = params.length;

      conditions.push(`(
        LOWER(vs.title) LIKE $${qIdx} ESCAPE '\\'
        OR LOWER(COALESCE(vs.description, '')) LIKE $${qIdx} ESCAPE '\\'
        OR LOWER(vs.id) LIKE $${qIdx} ESCAPE '\\'
        OR LOWER(vs.external_video_id) LIKE $${qIdx} ESCAPE '\\'
        OR LOWER(COALESCE(cp.handle, '')) LIKE $${qHandleIdx} ESCAPE '\\'
        OR LOWER(COALESCE(cp.display_name, '')) LIKE $${qIdx} ESCAPE '\\'
        OR LOWER(COALESCE(vs.external_metrics->>'creatorHandle', '')) LIKE $${qHandleIdx} ESCAPE '\\'
        OR LOWER(COALESCE(vs.external_metrics->>'creatorDisplayName', '')) LIKE $${qIdx} ESCAPE '\\'
      )`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const sql = `
      WITH counts AS (
        SELECT
          COUNT(*)::int AS "ALL",
          COUNT(*) FILTER (WHERE status = 'PENDING')::int AS "PENDING",
          COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS "APPROVED",
          COUNT(*) FILTER (WHERE status = 'OBSERVED')::int AS "OBSERVED",
          COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS "REJECTED",
          COUNT(*) FILTER (WHERE status = 'HIDDEN')::int AS "HIDDEN"
        FROM video_submissions
      ),
      filtered_ids AS (
        SELECT vs.id
        FROM video_submissions vs
        LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
        ${whereClause}
      ),
      filtered_total AS (
        SELECT COUNT(*)::int AS total FROM filtered_ids
      ),
      paged AS (
        SELECT vs.id, vs.user_id as "userId", vs.creator_profile_id as "creatorProfileId", vs.platform,
               vs.external_video_id as "externalVideoId", vs.video_url as "videoUrl", vs.embed_url as "embedUrl",
               vs.thumbnail_url as "thumbnailUrl", vs.title, vs.description, vs.content_type as "contentType",
               vs.category, vs.locality_id as "localityId", vs.status, vs.moderation_notes as "moderationNotes",
               vs.moderated_by as "moderatedBy", vs.moderated_at as "moderatedAt",
               vs.internal_views_count as "internalViewsCount", vs.internal_saves_count as "internalSavesCount",
               vs.external_metrics as "externalMetrics", vs.created_at as "createdAt", vs.updated_at as "updatedAt",
               cp.display_name as "creatorDisplayName",
               cp.handle as "creatorHandle",
               cp.avatar_url as "creatorAvatarUrl"
        FROM video_submissions vs
        INNER JOIN filtered_ids fi ON fi.id = vs.id
        LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
        ORDER BY vs.created_at DESC, vs.id DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}
      )
      SELECT
        (SELECT row_to_json(counts) FROM counts) AS "countsByStatus",
        (SELECT total FROM filtered_total) AS "total",
        COALESCE((SELECT json_agg(p ORDER BY p."createdAt" DESC, p.id DESC) FROM paged p), '[]'::json) AS "videos"
    `;

    const res = await this.pool.query(sql, [...params, limit, offset]);
    const row = res.rows[0] || {};
    const total = Number(row.total) || 0;
    const rawCounts = row.countsByStatus || {};
    const countsByStatus: Record<ModerationStatus | 'ALL', number> = {
      ALL: Number(rawCounts.ALL) || 0,
      PENDING: Number(rawCounts.PENDING) || 0,
      APPROVED: Number(rawCounts.APPROVED) || 0,
      OBSERVED: Number(rawCounts.OBSERVED) || 0,
      REJECTED: Number(rawCounts.REJECTED) || 0,
      HIDDEN: Number(rawCounts.HIDDEN) || 0,
    };
    const rawVideos = Array.isArray(row.videos) ? row.videos : [];

    return {
      videos: rawVideos.map(mapVideoSubmissionRow),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      countsByStatus,
    };
  }

  async addModerationLog(log: {
    videoId: string;
    adminUserId: string;
    adminName: string;
    previousStatus?: ModerationStatus | null;
    newStatus: ModerationStatus;
    reason?: string | null;
    internalNotes?: string | null;
    action?: ModerationActionType;
    changedFields?: string[] | null;
  }): Promise<VideoModerationLog> {
    const id = `mod_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    let action = log.action;
    if (!action) {
      if (log.previousStatus === null || log.previousStatus === undefined) {
        action = 'CREATE';
      } else if (log.previousStatus === log.newStatus) {
        action = 'UPDATE';
      } else if (log.newStatus === 'APPROVED') {
        action = 'APPROVE';
      } else if (log.newStatus === 'REJECTED') {
        action = 'REJECT';
      } else if (log.newStatus === 'OBSERVED') {
        action = 'OBSERVE';
      } else if (log.newStatus === 'HIDDEN') {
        action = 'HIDE';
      } else {
        action = 'UPDATE';
      }
    }
    const encodedNotes = serializeInternalNotes(action, log.changedFields, log.internalNotes);
    const dbPrevStatus = log.previousStatus || 'NONE';
    const res = await this.pool.query(
      `INSERT INTO video_moderation_logs (id, video_id, admin_user_id, admin_name, previous_status, new_status, reason, internal_notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, video_id as "videoId", admin_user_id as "adminUserId", admin_name as "adminName",
                 previous_status as "previousStatus", new_status as "newStatus", reason, internal_notes as "internalNotes",
                 created_at as "createdAt"`,
      [id, log.videoId, log.adminUserId, log.adminName, dbPrevStatus, log.newStatus, log.reason || null, encodedNotes]
    );
    return parseModerationLogRow(res.rows[0]);
  }

  async getModerationLogs(videoId: string): Promise<VideoModerationLog[]> {
    const res = await this.pool.query(
      `SELECT id, video_id as "videoId", admin_user_id as "adminUserId", admin_name as "adminName",
              previous_status as "previousStatus", new_status as "newStatus", reason, internal_notes as "internalNotes",
              created_at as "createdAt"
       FROM video_moderation_logs
       WHERE video_id = $1
       ORDER BY created_at DESC`,
      [videoId]
    );
    return res.rows.map(parseModerationLogRow);
  }

  async getAllModerationLogs(limit: number = 100): Promise<VideoModerationLog[]> {
    const res = await this.pool.query(
      `SELECT vml.id, vml.video_id as "videoId", vml.admin_user_id as "adminUserId", vml.admin_name as "adminName",
              vml.previous_status as "previousStatus", vml.new_status as "newStatus", vml.reason, vml.internal_notes as "internalNotes",
              vml.created_at as "createdAt",
              vs.title as "videoTitle", vs.platform as "videoPlatform"
       FROM video_moderation_logs vml
       LEFT JOIN video_submissions vs ON vs.id = vml.video_id
       ORDER BY vml.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return res.rows.map(parseModerationLogRow);
  }

  async addCreatorAuditLog(entry: {
    creatorId: string;
    creatorHandle: string;
    adminUserId: string;
    adminName: string;
    action: 'CREATE' | 'UPDATE' | 'VISIBILITY_CHANGE';
    previousData?: any | null;
    newData?: any | null;
    changeSummary: string;
  }): Promise<CreatorAuditEntry> {
    const id = `caudit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();
    const record: CreatorAuditEntry = {
      id,
      creatorId: entry.creatorId,
      creatorHandle: entry.creatorHandle,
      creatorDisplayName: entry.newData?.displayName || entry.previousData?.displayName || null,
      adminUserId: entry.adminUserId,
      adminName: entry.adminName,
      action: entry.action,
      previousData: entry.previousData || null,
      newData: entry.newData || null,
      changeSummary: entry.changeSummary,
      createdAt: now,
    };

    try {
      await this.pool.query(
        `INSERT INTO creator_audit_logs (
          id, creator_id, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          entry.creatorId,
          entry.adminUserId,
          entry.adminName,
          entry.action,
          entry.previousData ? JSON.stringify(entry.previousData) : null,
          entry.newData ? JSON.stringify(entry.newData) : null,
          entry.changeSummary,
          now,
        ]
      );
    } catch (err: any) {
      if (err?.code === '42P01') {
        throw new CreatorAuditUnavailableError();
      }
      throw err;
    }

    return record;
  }

  async getCreatorAuditLogs(creatorId?: string, limit: number = 50): Promise<CreatorAuditEntry[]> {
    try {
      const query =
        creatorId && creatorId !== 'all'
          ? `SELECT cal.id, cal.creator_id as "creatorId", cal.admin_user_id as "adminUserId", cal.admin_name as "adminName",
                    cal.action, cal.previous_data as "previousData", cal.new_data as "newData",
                    cal.change_summary as "changeSummary", cal.created_at as "createdAt",
                    COALESCE(cp.handle, '') as "creatorHandle",
                    COALESCE(cp.display_name, '') as "creatorDisplayName"
             FROM creator_audit_logs cal
             LEFT JOIN creator_profiles cp ON cp.id = cal.creator_id
             WHERE cal.creator_id = $1
             ORDER BY cal.created_at DESC LIMIT $2`
          : `SELECT cal.id, cal.creator_id as "creatorId", cal.admin_user_id as "adminUserId", cal.admin_name as "adminName",
                    cal.action, cal.previous_data as "previousData", cal.new_data as "newData",
                    cal.change_summary as "changeSummary", cal.created_at as "createdAt",
                    COALESCE(cp.handle, '') as "creatorHandle",
                    COALESCE(cp.display_name, '') as "creatorDisplayName"
             FROM creator_audit_logs cal
             LEFT JOIN creator_profiles cp ON cp.id = cal.creator_id
             ORDER BY cal.created_at DESC LIMIT $1`;
      const params = creatorId && creatorId !== 'all' ? [creatorId, limit] : [limit];
      const res = await this.pool.query(query, params);
      return res.rows.map((r) => {
        const handle = r.creatorHandle || r.newData?.handle || r.previousData?.handle || '';
        const displayName = r.creatorDisplayName || r.newData?.displayName || r.previousData?.displayName || null;
        return {
          id: r.id,
          creatorId: r.creatorId,
          creatorHandle: handle,
          creatorDisplayName: displayName,
          adminUserId: r.adminUserId,
          adminName: r.adminName,
          action: r.action,
          previousData: r.previousData,
          newData: r.newData,
          changeSummary: r.changeSummary,
          createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
        };
      });
    } catch (err: any) {
      if (err?.code === '42P01') {
        throw new CreatorAuditUnavailableError();
      }
      throw err;
    }
  }

  async associatePlaces(
    videoId: string,
    placeIds: string[],
    primaryPlaceId?: string | null
  ): Promise<void> {
    const uniquePlaceIds = Array.from(new Set(placeIds || []));
    if (primaryPlaceId && uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
      throw new Error('primaryPlaceId must be one of the associated placeIds');
    }
    const effectivePrimaryId = primaryPlaceId || (uniquePlaceIds.length > 0 ? uniquePlaceIds[0] : null);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM video_places WHERE video_id = $1`, [videoId]);
      for (const pId of uniquePlaceIds) {
        const isPrimary = effectivePrimaryId === pId;
        const vpId = `vp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        await client.query(
          `INSERT INTO video_places (id, video_id, place_id, is_primary)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (video_id, place_id) DO NOTHING`,
          [vpId, videoId, pId, isPrimary]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async getPlacesForVideo(videoId: string): Promise<Place[]> {
    const res = await this.pool.query(
      `SELECT place_id as "placeId" FROM video_places WHERE video_id = $1 ORDER BY is_primary DESC, created_at ASC`,
      [videoId]
    );
    const placeIds = res.rows.map((r: { placeId: string }) => r.placeId);
    const placesMap = await getPlacesByIdsMap(placeIds);
    return placeIds
      .map((id) => {
        const place = placesMap.get(id);
        return place ? toCatalogPlace(place) : undefined;
      })
      .filter((p): p is Place => p !== undefined);
  }

  async getPlacesForVideos(videoIds: string[]): Promise<Record<string, Place[]>> {
    const map: Record<string, Place[]> = {};
    if (!videoIds || videoIds.length === 0) return map;
    for (const id of videoIds) {
      map[id] = [];
    }
    const res = await this.pool.query(
      `SELECT video_id as "videoId", place_id as "placeId" FROM video_places WHERE video_id = ANY($1::text[]) ORDER BY is_primary DESC, created_at ASC`,
      [videoIds]
    );
    const placesMap = await getPlacesByIdsMap(res.rows.map((r: { placeId: string }) => r.placeId));
    for (const r of res.rows) {
      const place = placesMap.get(r.placeId);
      if (place && map[r.videoId]) {
        map[r.videoId].push(toCatalogPlace(place));
      }
    }
    return map;
  }

  async getVideosForPlace(placeId: string): Promise<VideoSubmission[]> {
    const res = await this.pool.query(
      `SELECT vs.id, vs.user_id as "userId", vs.creator_profile_id as "creatorProfileId", vs.platform,
              vs.external_video_id as "externalVideoId", vs.video_url as "videoUrl", vs.embed_url as "embedUrl",
              vs.thumbnail_url as "thumbnailUrl", vs.title, vs.description, vs.content_type as "contentType",
              vs.category, vs.locality_id as "localityId", vs.status, vs.moderation_notes as "moderationNotes",
              vs.moderated_by as "moderatedBy", vs.moderated_at as "moderatedAt", vs.internal_views_count as "internalViewsCount",
              vs.internal_saves_count as "internalSavesCount", vs.external_metrics as "externalMetrics",
              vs.created_at as "createdAt", vs.updated_at as "updatedAt",
              cp.display_name as "creatorDisplayName",
              cp.handle as "creatorHandle",
              cp.avatar_url as "creatorAvatarUrl",
              cp.tiktok_followers as "tiktokFollowers",
              cp.instagram_followers as "instagramFollowers",
              cp.youtube_subscribers as "youtubeSubscribers",
              u.name as "userName"
       FROM video_submissions vs
       INNER JOIN video_places vp ON vp.video_id = vs.id
       LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
       LEFT JOIN users u ON u.id = vs.user_id
       WHERE vp.place_id = $1 AND vs.status = 'APPROVED'
       ORDER BY vs.created_at DESC`,
      [placeId]
    );
    return res.rows.map(mapVideoSubmissionRow);
  }

 
  async findCreatorProfileByUserId(userId: string): Promise<CreatorProfile | null> {
    const res = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       WHERE user_id = $1
       LIMIT 1`,
      [userId]
    );

    return res.rows[0] ? mapCreatorProfileRow(res.rows[0]) : null;
  }

  async findCreatorProfileById(id: string): Promise<CreatorProfile | null> {
    const res = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       WHERE id = $1
       LIMIT 1`,
      [id]
    );

    return res.rows[0] ? mapCreatorProfileRow(res.rows[0]) : null;
  }

  async findCreatorProfileByHandle(handle: string): Promise<CreatorProfile | null> {
    const res = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       WHERE LOWER(handle) = LOWER($1)
       LIMIT 1`,
      [handle]
    );

    return res.rows[0] ? mapCreatorProfileRow(res.rows[0]) : null;
  }

  // Mantiene la compatibilidad con perfiles vinculados a una cuenta.
  async saveCreatorProfile(data: {
    userId: string;
    handle: string;
    displayName: string;
    bio?: string | null;
    avatarUrl?: string | null;
    primaryPlatform: VideoPlatform;
    tiktokUrl?: string | null;
    instagramUrl?: string | null;
    youtubeUrl?: string | null;
    tiktokFollowers?: number | null;
    instagramFollowers?: number | null;
    youtubeSubscribers?: number | null;
    audienceUpdatedAt?: string | null;
    isPublic: boolean;
    isVerified?: boolean;
  }): Promise<CreatorProfile> {
    const id = `cp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const hasTiktok = data.tiktokFollowers !== undefined;
    const hasInstagram = data.instagramFollowers !== undefined;
    const hasYoutube = data.youtubeSubscribers !== undefined;
    const hasAudienceUpdatedAt = data.audienceUpdatedAt !== undefined;

    const tiktokFollowers = hasTiktok
      ? validateAudienceCount(data.tiktokFollowers, 'Seguidores de TikTok') ?? null
      : null;
    const instagramFollowers = hasInstagram
      ? validateAudienceCount(data.instagramFollowers, 'Seguidores de Instagram') ?? null
      : null;
    const youtubeSubscribers = hasYoutube
      ? validateAudienceCount(data.youtubeSubscribers, 'Suscriptores de YouTube') ?? null
      : null;
    const audienceUpdatedAt = hasAudienceUpdatedAt
      ? data.audienceUpdatedAt ?? null
      : tiktokFollowers !== null || instagramFollowers !== null || youtubeSubscribers !== null
        ? new Date().toISOString()
        : null;

    const res = await this.pool.query(
      `INSERT INTO creator_profiles (
        id, user_id, handle, display_name, bio, avatar_url,
        primary_platform, tiktok_url, instagram_url, youtube_url,
        tiktok_followers, instagram_followers, youtube_subscribers, audience_updated_at,
        is_public, is_verified
      )
      VALUES ($1, $2, LOWER($3), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (user_id) WHERE user_id IS NOT NULL
      DO UPDATE SET
        handle = EXCLUDED.handle,
        display_name = EXCLUDED.display_name,
        bio = EXCLUDED.bio,
        avatar_url = EXCLUDED.avatar_url,
        primary_platform = EXCLUDED.primary_platform,
        tiktok_url = EXCLUDED.tiktok_url,
        instagram_url = EXCLUDED.instagram_url,
        youtube_url = EXCLUDED.youtube_url,
        tiktok_followers = CASE WHEN $17::boolean THEN EXCLUDED.tiktok_followers ELSE creator_profiles.tiktok_followers END,
        instagram_followers = CASE WHEN $18::boolean THEN EXCLUDED.instagram_followers ELSE creator_profiles.instagram_followers END,
        youtube_subscribers = CASE WHEN $19::boolean THEN EXCLUDED.youtube_subscribers ELSE creator_profiles.youtube_subscribers END,
        audience_updated_at = CASE
          WHEN $20::boolean THEN EXCLUDED.audience_updated_at
          WHEN ($17::boolean AND EXCLUDED.tiktok_followers IS DISTINCT FROM creator_profiles.tiktok_followers)
            OR ($18::boolean AND EXCLUDED.instagram_followers IS DISTINCT FROM creator_profiles.instagram_followers)
            OR ($19::boolean AND EXCLUDED.youtube_subscribers IS DISTINCT FROM creator_profiles.youtube_subscribers)
          THEN NOW()
          ELSE creator_profiles.audience_updated_at
        END,
        is_public = EXCLUDED.is_public,
        is_verified = EXCLUDED.is_verified,
        updated_at = NOW()
      RETURNING ${CREATOR_PROFILE_SELECT_COLUMNS}`,
      [
        id,
        data.userId,
        data.handle.trim(),
        data.displayName,
        data.bio ?? null,
        data.avatarUrl ?? null,
        data.primaryPlatform,
        data.tiktokUrl ?? null,
        data.instagramUrl ?? null,
        data.youtubeUrl ?? null,
        tiktokFollowers,
        instagramFollowers,
        youtubeSubscribers,
        audienceUpdatedAt,
        data.isPublic,
        data.isVerified ?? false,
        hasTiktok,
        hasInstagram,
        hasYoutube,
        hasAudienceUpdatedAt,
      ]
    );

    return mapCreatorProfileRow(res.rows[0]);
  }

  // Crea un creador independiente, sin cuenta de usuario obligatoria.
  async createCreatorProfile(data: {
    userId?: string | null;
    handle: string;
    displayName: string;
    bio?: string | null;
    avatarUrl?: string | null;
    primaryPlatform: VideoPlatform;
    tiktokUrl?: string | null;
    instagramUrl?: string | null;
    youtubeUrl?: string | null;
    tiktokFollowers?: number | null;
    instagramFollowers?: number | null;
    youtubeSubscribers?: number | null;
    audienceUpdatedAt?: string | null;
    isPublic: boolean;
    isVerified?: boolean;
  }): Promise<CreatorProfile> {
    const id = `cp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const tiktokFollowers =
      validateAudienceCount(data.tiktokFollowers, 'Seguidores de TikTok') ?? null;
    const instagramFollowers =
      validateAudienceCount(data.instagramFollowers, 'Seguidores de Instagram') ?? null;
    const youtubeSubscribers =
      validateAudienceCount(data.youtubeSubscribers, 'Suscriptores de YouTube') ?? null;
    const hasAudienceValues =
      tiktokFollowers !== null || instagramFollowers !== null || youtubeSubscribers !== null;
    const audienceUpdatedAt =
      data.audienceUpdatedAt !== undefined
        ? data.audienceUpdatedAt
        : hasAudienceValues
          ? new Date().toISOString()
          : null;

    const res = await this.pool.query(
      `INSERT INTO creator_profiles (
        id, user_id, handle, display_name, bio, avatar_url,
        primary_platform, tiktok_url, instagram_url, youtube_url,
        tiktok_followers, instagram_followers, youtube_subscribers, audience_updated_at,
        is_public, is_verified
      )
      VALUES ($1, $2, LOWER($3), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      RETURNING ${CREATOR_PROFILE_SELECT_COLUMNS}`,
      [
        id,
        data.userId ?? null,
        data.handle.trim(),
        data.displayName,
        data.bio ?? null,
        data.avatarUrl ?? null,
        data.primaryPlatform,
        data.tiktokUrl ?? null,
        data.instagramUrl ?? null,
        data.youtubeUrl ?? null,
        tiktokFollowers,
        instagramFollowers,
        youtubeSubscribers,
        audienceUpdatedAt,
        data.isPublic,
        data.isVerified ?? false,
      ]
    );

    return mapCreatorProfileRow(res.rows[0]);
  }

  // Actualiza un creador por su ID, nunca por el usuario administrador.
  async updateCreatorProfile(
    id: string,
    data: Partial<{
      userId: string | null;
      handle: string;
      displayName: string;
      bio: string | null;
      avatarUrl: string | null;
      primaryPlatform: VideoPlatform;
      tiktokUrl: string | null;
      instagramUrl: string | null;
      youtubeUrl: string | null;
      tiktokFollowers: number | null;
      instagramFollowers: number | null;
      youtubeSubscribers: number | null;
      audienceUpdatedAt: string | null;
      isPublic: boolean;
      isVerified: boolean;
    }>
  ): Promise<CreatorProfile | null> {
    if (data.tiktokFollowers !== undefined) {
      validateAudienceCount(data.tiktokFollowers, 'Seguidores de TikTok');
    }
    if (data.instagramFollowers !== undefined) {
      validateAudienceCount(data.instagramFollowers, 'Seguidores de Instagram');
    }
    if (data.youtubeSubscribers !== undefined) {
      validateAudienceCount(data.youtubeSubscribers, 'Suscriptores de YouTube');
    }

    const columnMap: Record<string, string> = {
      userId: 'user_id',
      handle: 'handle',
      displayName: 'display_name',
      bio: 'bio',
      avatarUrl: 'avatar_url',
      primaryPlatform: 'primary_platform',
      tiktokUrl: 'tiktok_url',
      instagramUrl: 'instagram_url',
      youtubeUrl: 'youtube_url',
      tiktokFollowers: 'tiktok_followers',
      instagramFollowers: 'instagram_followers',
      youtubeSubscribers: 'youtube_subscribers',
      audienceUpdatedAt: 'audience_updated_at',
      isPublic: 'is_public',
      isVerified: 'is_verified',
    };

    const params: unknown[] = [];
    const setClauses: string[] = [];

    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;

      const column = columnMap[key];
      if (!column) continue;

      params.push(
        key === 'handle' && typeof value === 'string'
          ? value.trim().toLowerCase()
          : value
      );

      setClauses.push(`${column} = $${params.length}`);
    }

    if (setClauses.length === 0) {
      return this.findCreatorProfileById(id);
    }

    setClauses.push('updated_at = NOW()');

    params.push(id);

    const res = await this.pool.query(
      `UPDATE creator_profiles
       SET ${setClauses.join(', ')}
       WHERE id = $${params.length}
       RETURNING ${CREATOR_PROFILE_SELECT_COLUMNS}`,
      params
    );

    return res.rows[0] ? mapCreatorProfileRow(res.rows[0]) : null;
  }


  async listPublicCreators(): Promise<CreatorProfile[]> {
    const res = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       WHERE is_public = TRUE
       ORDER BY total_approved_videos DESC, created_at DESC`
    );
    return res.rows.map(mapCreatorProfileRow);
  }

  async listAllCreators(): Promise<CreatorProfile[]> {
    const res = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       ORDER BY total_approved_videos DESC, created_at DESC`
    );
    return res.rows.map(mapCreatorProfileRow);
  }

  async queryAdminCreators(filters: AdminCreatorFilters = {}): Promise<AdminCreatorsQueryResult> {
    const page = Math.max(1, Math.floor(Number(filters.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(filters.limit) || 12)));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    const normalizedSearch = normalizeModerationSearchQuery(filters.q);
    if (normalizedSearch) {
      params.push(normalizedSearch.textPattern, normalizedSearch.handlePattern);
      const textIdx = params.length - 1;
      const handleIdx = params.length;
      conditions.push(
        `(LOWER(handle) LIKE $${handleIdx} ESCAPE '\\' OR LOWER(display_name) LIKE $${textIdx} ESCAPE '\\' OR LOWER(COALESCE(bio, '')) LIKE $${textIdx} ESCAPE '\\')`
      );
    }

    if (filters.platform && filters.platform !== 'ALL') {
      params.push(filters.platform);
      conditions.push(`primary_platform = $${params.length}`);
    }

    if (typeof filters.isVerified === 'boolean') {
      params.push(filters.isVerified);
      conditions.push(`is_verified = $${params.length}`);
    }

    if (typeof filters.isPublic === 'boolean') {
      params.push(filters.isPublic);
      conditions.push(`is_public = $${params.length}`);
    }

    if (filters.hasAvatar === 'with') {
      conditions.push(`NULLIF(BTRIM(COALESCE(avatar_url, '')), '') IS NOT NULL`);
    } else if (filters.hasAvatar === 'without') {
      conditions.push(`NULLIF(BTRIM(COALESCE(avatar_url, '')), '') IS NULL`);
    }

    if (filters.hasUserLink === 'linked') {
      conditions.push(`user_id IS NOT NULL`);
    } else if (filters.hasUserLink === 'independent') {
      conditions.push(`user_id IS NULL`);
    }

    if (filters.hasApprovedVideos === 'with') {
      conditions.push(`total_approved_videos > 0`);
    } else if (filters.hasApprovedVideos === 'without') {
      conditions.push(`total_approved_videos = 0`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sortColumnMap: Record<AdminCreatorSortBy, string> = {
      displayName: 'LOWER(display_name)',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      totalApprovedVideos: 'total_approved_videos',
    };
    const sortBy: AdminCreatorSortBy =
      filters.sortBy && filters.sortBy in sortColumnMap ? filters.sortBy : 'totalApprovedVideos';
    const sortOrder = filters.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const orderByClause = `ORDER BY ${sortColumnMap[sortBy]} ${sortOrder}, created_at DESC, id ASC`;

    const summaryRes = await this.pool.query(
      `SELECT COUNT(*)::int as total,
              COUNT(*) FILTER (WHERE is_public = TRUE)::int as "publicCount",
              COUNT(*) FILTER (WHERE is_public = FALSE)::int as "hiddenCount",
              COUNT(*) FILTER (WHERE is_verified = TRUE)::int as "verifiedCount",
              COUNT(*) FILTER (WHERE user_id IS NOT NULL)::int as "linkedUserCount",
              COUNT(*) FILTER (WHERE total_approved_videos > 0)::int as "withApprovedVideosCount",
              COUNT(*) FILTER (WHERE NULLIF(BTRIM(COALESCE(avatar_url, '')), '') IS NULL)::int as "withoutAvatarCount"
       FROM creator_profiles`
    );

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int as total FROM creator_profiles ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const dataParams = [...params, limit, offset];
    const limitIdx = dataParams.length - 1;
    const offsetIdx = dataParams.length;

    const dataRes = await this.pool.query(
      `SELECT ${CREATOR_PROFILE_SELECT_COLUMNS}
       FROM creator_profiles
       ${whereClause}
       ${orderByClause}
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      dataParams
    );

    const summaryRow = summaryRes.rows[0] || {};
    return {
      creators: dataRes.rows.map(mapCreatorProfileRow),
      total,
      page,
      limit,
      totalPages,
      summary: {
        total: Number(summaryRow.total || 0),
        publicCount: Number(summaryRow.publicCount || 0),
        hiddenCount: Number(summaryRow.hiddenCount || 0),
        verifiedCount: Number(summaryRow.verifiedCount || 0),
        linkedUserCount: Number(summaryRow.linkedUserCount || 0),
        withApprovedVideosCount: Number(summaryRow.withApprovedVideosCount || 0),
        withoutAvatarCount: Number(summaryRow.withoutAvatarCount || 0),
      },
    };
  }

  async incrementInternalViews(videoId: string): Promise<void> {
    await this.pool.query(
      `UPDATE video_submissions SET internal_views_count = internal_views_count + 1 WHERE id = $1`,
      [videoId]
    );
  }

  async toggleSaveVideo(userId: string, videoId: string): Promise<{ saved: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Verify that video exists
      const videoCheck = await client.query(
        `SELECT id, status FROM video_submissions WHERE id = $1 FOR UPDATE`,
        [videoId]
      );

      if (videoCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        throw new Error('Video no encontrado');
      }

      const existing = await client.query(
        `SELECT id FROM saved_videos WHERE user_id = $1 AND video_id = $2 FOR UPDATE`,
        [userId, videoId]
      );

      let isSaved: boolean;
      if (existing.rows.length > 0) {
        await client.query(`DELETE FROM saved_videos WHERE user_id = $1 AND video_id = $2`, [userId, videoId]);
        isSaved = false;
      } else {
        const svId = `sv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        await client.query(
          `INSERT INTO saved_videos (id, user_id, video_id) VALUES ($1, $2, $3)
           ON CONFLICT (user_id, video_id) DO NOTHING`,
          [svId, userId, videoId]
        );
        isSaved = true;
      }

      // Exact count sync: guarantees counter consistency under concurrency and non-negative counts
      await client.query(
        `UPDATE video_submissions 
         SET internal_saves_count = (SELECT COUNT(*)::int FROM saved_videos WHERE video_id = $1)
         WHERE id = $1`,
        [videoId]
      );

      await client.query('COMMIT');
      return { saved: isSaved };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async isSavedByUser(userId: string, videoId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM saved_videos WHERE user_id = $1 AND video_id = $2 LIMIT 1`,
      [userId, videoId]
    );
    return res.rows.length > 0;
  }

  async listSavedVideosByUser(userId: string): Promise<(VideoSubmission & { places?: Place[] })[]> {
    const res = await this.pool.query(
      `SELECT vs.id, vs.user_id as "userId", vs.creator_profile_id as "creatorProfileId", vs.platform,
              vs.external_video_id as "externalVideoId", vs.video_url as "videoUrl", vs.embed_url as "embedUrl",
              vs.thumbnail_url as "thumbnailUrl", vs.title, vs.description, vs.content_type as "contentType",
              vs.category, vs.locality_id as "localityId", vs.status,
              vs.internal_views_count as "internalViewsCount",
              vs.internal_saves_count as "internalSavesCount", vs.external_metrics as "externalMetrics",
              vs.created_at as "createdAt", vs.updated_at as "updatedAt",
              cp.display_name as "creatorDisplayName",
              cp.handle as "creatorHandle",
              cp.avatar_url as "creatorAvatarUrl"
       FROM saved_videos sv
       INNER JOIN video_submissions vs ON vs.id = sv.video_id
       LEFT JOIN creator_profiles cp ON cp.id = vs.creator_profile_id
       WHERE sv.user_id = $1 AND vs.status = 'APPROVED'
       ORDER BY sv.saved_at DESC`,
      [userId]
    );

    if (res.rows.length === 0) {
      return [];
    }

    const videoIds = res.rows.map((r: { id: string }) => r.id);
    const placesRes = await this.pool.query(
      `SELECT video_id as "videoId", place_id as "placeId", is_primary as "isPrimary"
       FROM video_places
       WHERE video_id = ANY($1)
       ORDER BY is_primary DESC`,
      [videoIds]
    );

    const placeRows = placesRes.rows as { videoId: string; placeId: string; isPrimary: boolean }[];
    const placesMap = await getPlacesByIdsMap(placeRows.map((r) => r.placeId));

    const placesByVideoId: Record<string, Place[]> = {};
    for (const row of placeRows) {
      const place = placesMap.get(row.placeId);
      if (place) {
        if (!placesByVideoId[row.videoId]) {
          placesByVideoId[row.videoId] = [];
        }
        placesByVideoId[row.videoId].push(toCatalogPlace(place));
      }
    }

    return res.rows.map((row: any) => ({
      ...mapVideoSubmissionRow(row),
      places: placesByVideoId[row.id] || [],
    }));
  }

  async getAdminMetrics(): Promise<AdminMetrics> {
    const res = await this.pool.query(`
      SELECT
        COUNT(*)::int as "totalSubmissions",
        COUNT(CASE WHEN status = 'PENDING' THEN 1 END)::int as "pendingCount",
        COUNT(CASE WHEN status = 'APPROVED' THEN 1 END)::int as "approvedCount",
        COUNT(CASE WHEN status = 'OBSERVED' THEN 1 END)::int as "observedCount",
        COUNT(CASE WHEN status = 'REJECTED' THEN 1 END)::int as "rejectedCount"
      FROM video_submissions
    `);

    const creatorCountRes = await this.pool.query(`SELECT COUNT(*)::int as count FROM creator_profiles`);

    return {
      totalSubmissions: res.rows[0]?.totalSubmissions || 0,
      pendingCount: res.rows[0]?.pendingCount || 0,
      approvedCount: res.rows[0]?.approvedCount || 0,
      observedCount: res.rows[0]?.observedCount || 0,
      rejectedCount: res.rows[0]?.rejectedCount || 0,
      totalCreators: creatorCountRes.rows[0]?.count || 0,
    };
  }

  async isAvatarUrlInUse(urlOrKey: string): Promise<boolean> {
    const needle = (urlOrKey || '').trim();
    if (!needle) return false;
    const isScopedKey = needle.startsWith('avatars/');
    const res = isScopedKey
      ? await this.pool.query(
          `SELECT 1 FROM creator_profiles
           WHERE avatar_url = $1
              OR RIGHT(SPLIT_PART(SPLIT_PART(avatar_url, '?', 1), '#', 1), LENGTH($2)) = $2
           LIMIT 1`,
          [needle, `/${needle}`]
        )
      : await this.pool.query(
          'SELECT 1 FROM creator_profiles WHERE avatar_url = $1 LIMIT 1',
          [needle]
        );
    return res.rows.length > 0;
  }
}

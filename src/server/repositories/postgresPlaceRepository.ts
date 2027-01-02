/**
 * PostgreSQL / Neon Implementation of IPlaceRepository
 * Uses connection pooling, parameterized queries, and ACID transactions.
 * Strict fail-fast behavior: All writes and deduplications are atomic.
 */

import { Pool, PoolClient } from 'pg';
import { IPlaceRepository, PublicPlaceFilters, PublicPlacePage } from './placeRepository.ts';
import { Place, PlaceCategory, PlaceVerification, PlaceSource, PlaceImage, PlaceOpeningHours } from '../../types/catalog.ts';
import {
  AdminPlaceRecord,
  PlaceStatus,
  PlaceAuditEntry,
  PlaceAdminFilters,
  DuplicatePair,
  AdminDashboardMetrics,
} from '../../types/adminCatalog.ts';
import { INITIAL_PLACES } from '../../data/initialPlaces.ts';
import { isWithinLaLibertad } from '../../utils/geoBoundary.ts';
import { LA_LIBERTAD_BOUNDS, LA_LIBERTAD_LOCALITIES } from '../../types/geo.ts';
import crypto from 'crypto';

// Distance calculation using Haversine formula (meters)
function calculateDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
}

// Normalized string similarity (Levenshtein, token Jaccard, and Dice coefficient hybrid)
function calculateStringSimilarity(str1: string, str2: string): number {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .trim();

  const s1 = clean(str1);
  const s2 = clean(str2);

  if (s1 === s2) return 1.0;
  if (!s1 || !s2) return 0.0;
  if (s1.includes(s2) || s2.includes(s1)) {
    const longer = Math.max(s1.length, s2.length);
    const shorter = Math.min(s1.length, s2.length);
    return Math.max(0.8, shorter / longer);
  }

  const words1 = new Set(s1.split(/\s+/).filter((w) => w.length > 2));
  const words2 = new Set(s2.split(/\s+/).filter((w) => w.length > 2));

  let wordMatches = 0;
  words1.forEach((w) => {
    if (words2.has(w)) wordMatches++;
  });
  const wordUnion = new Set([...words1, ...words2]).size;
  const jaccard = wordUnion > 0 ? wordMatches / wordUnion : 0;

  const getBigrams = (str: string) => {
    const s = new Set<string>();
    for (let i = 0; i < str.length - 1; i++) {
      s.add(str.slice(i, i + 2));
    }
    return s;
  };

  const bg1 = getBigrams(s1);
  const bg2 = getBigrams(s2);
  let intersection = 0;
  bg1.forEach((b) => {
    if (bg2.has(b)) intersection++;
  });

  const dice = (2.0 * intersection) / (bg1.size + bg2.size || 1);
  return Math.max(jaccard, dice);
}

export class PostgresPlaceRepository implements IPlaceRepository {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async testConnection(): Promise<void> {
    const res = await this.pool.query('SELECT 1 as ping');
    if (!res || !res.rows || res.rows.length === 0) {
      throw new Error('Database ping query returned no results.');
    }
  }

  /**
   * Idempotent seed of the 297 verified places of La Libertad.
   * Uses ON CONFLICT (id) DO NOTHING so existing administrator edits are preserved.
   */
  async seedInitialPlaces(): Promise<{ inserted: number; total: number }> {
    const client = await this.pool.connect();
    let insertedCount = 0;

    try {
      await client.query('BEGIN');

      for (const p of INITIAL_PLACES) {
        if (!isWithinLaLibertad(p.coordinates)) continue;

        const checkRes = await client.query('SELECT id FROM places WHERE id = $1', [p.id]);
        if (checkRes.rows.length > 0) continue;

        await client.query(
          `INSERT INTO places (
            id, slug, name, category, subcategory, locality_id, locality_name,
            address, latitude, longitude, geohash, description, short_description,
            phone, email, website, maps_url, google_place_id, price_level,
            rating, reviews_count, recommended_duration_minutes, tags,
            safety_data, prediction_data, status, verification_level,
            is_verified, verified_by, verified_at, verification_notes,
            created_by, updated_by, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $11, $12, $13,
            $14, $15, $16, $17, $18, $19,
            $20, $21, $22, $23,
            $24, $25, $26, $27,
            $28, $29, $30, $31,
            $32, $33, NOW(), NOW()
          ) ON CONFLICT (id) DO NOTHING`,
          [
            p.id,
            p.slug,
            p.name,
            p.category,
            p.subcategory || null,
            p.localityId,
            p.localityName,
            p.address,
            p.coordinates.lat,
            p.coordinates.lng,
            p.geohash || null,
            p.fullDescription || null,
            p.shortDescription,
            p.phone || null,
            p.email || null,
            p.website || null,
            p.mapsUrl || null,
            p.googlePlaceId || null,
            p.priceLevel || 2,
            p.rating || 4.5,
            p.reviewsCount || 0,
            p.recommendedDurationMinutes || 60,
            p.tags || [],
            p.safetyReport ? JSON.stringify(p.safetyReport) : null,
            p.predictionScore ? JSON.stringify(p.predictionScore) : null,
            'PUBLISHED',
            p.verification?.verificationLevel || 'partner_verified',
            Boolean(p.verification?.isVerified),
            p.verification?.verifiedBy || null,
            p.verification?.verifiedAt || null,
            p.verification?.notes || null,
            null, // admin_user_id null for system seed
            null,
          ]
        );

        // Images
        if (Array.isArray(p.images)) {
          for (let i = 0; i < p.images.length; i++) {
            const img = p.images[i];
            await client.query(
              `INSERT INTO place_images (
                id, place_id, url, caption, author, license, is_cover, order_index, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
              ON CONFLICT (id) DO NOTHING`,
              [
                img.id || `img_${p.id}_${i}`,
                p.id,
                img.url,
                img.caption || null,
                img.author || null,
                img.license || null,
                Boolean(img.isCover),
                i,
              ]
            );
          }
        }

        // Sources
        if (Array.isArray(p.sources)) {
          for (let i = 0; i < p.sources.length; i++) {
            const src = p.sources[i];
            await client.query(
              `INSERT INTO place_sources (
                id, place_id, source_id, external_id, raw_data_ref, last_synced_at, created_at
              ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
              ON CONFLICT DO NOTHING`,
              [
                `src_${p.id}_${i}`,
                p.id,
                src.sourceId,
                src.externalId,
                src.rawDataRef || null,
              ]
            );
          }
        }

        // Opening Hours
        if (Array.isArray(p.openingHours)) {
          for (const h of p.openingHours) {
            await client.query(
              `INSERT INTO place_opening_hours (
                id, place_id, day_of_week, open_time, close_time, is_closed
              ) VALUES ($1, $2, $3, $4, $5, $6)
              ON CONFLICT DO NOTHING`,
              [
                `hrs_${p.id}_${h.dayOfWeek}`,
                p.id,
                h.dayOfWeek,
                h.openTime,
                h.closeTime,
                Boolean(h.isClosed),
              ]
            );
          }
        }

        insertedCount++;
      }

      // Record seed audit log
      if (insertedCount > 0) {
        await client.query(
          `INSERT INTO place_audit_log (
            id, place_id, actor_type, admin_user_id, admin_name, action,
            previous_data, new_data, change_summary, created_at
          ) VALUES ($1, $2, 'SYSTEM', NULL, $3, $4, NULL, NULL, $5, NOW())`,
          [
            `audit_seed_${Date.now()}`,
            'all',
            'Sistema LibertadGO',
            'CREATE',
            `Catálogo inicial migrado a PostgreSQL Neon con ${insertedCount} lugares verificados de La Libertad.`,
          ]
        );
      }

      await client.query('COMMIT');

      const totalRes = await client.query('SELECT COUNT(*) as total FROM places');
      const total = parseInt(totalRes.rows[0].total, 10);

      return { inserted: insertedCount, total };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // --- Helpers to map rows to domain objects ---
  private mapRowToPlace(row: any, images: PlaceImage[] = [], sources: PlaceSource[] = [], hours: PlaceOpeningHours[] = []): AdminPlaceRecord {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      category: row.category,
      subcategory: row.subcategory || undefined,
      localityId: row.locality_id,
      localityName: row.locality_name,
      address: row.address,
      coordinates: {
        lat: parseFloat(row.latitude),
        lng: parseFloat(row.longitude),
      },
      geohash: row.geohash || '',
      shortDescription: row.short_description || '',
      fullDescription: row.description || undefined,
      phone: row.phone || undefined,
      email: row.email || undefined,
      website: row.website || undefined,
      mapsUrl: row.maps_url || undefined,
      googlePlaceId: row.google_place_id || undefined,
      priceLevel: row.price_level || 2,
      rating: row.rating ? parseFloat(row.rating) : 4.5,
      reviewsCount: row.reviews_count || 0,
      images,
      openingHours: hours,
      verification: {
        isVerified: Boolean(row.is_verified),
        verificationLevel: row.verification_level || 'partner_verified',
        verifiedBy: row.verified_by || undefined,
        verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : undefined,
        notes: row.verification_notes || undefined,
      },
      sources,
      tags: row.tags || [],
      recommendedDurationMinutes: row.recommended_duration_minutes || 60,
      safetyScore: row.safety_data?.score || 85,
      safetyReport: row.safety_data || undefined,
      predictionScore: row.prediction_data || undefined,
      status: row.status as PlaceStatus,
      createdBy: row.created_by || undefined,
      updatedBy: row.updated_by || undefined,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
    };
  }

  async listPlaces(filters?: PlaceAdminFilters): Promise<{
    places: AdminPlaceRecord[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    return this.listPlacesAsync(filters);
  }

  async listPlacesAsync(filters?: PlaceAdminFilters): Promise<{
    places: AdminPlaceRecord[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    const conditions: string[] = [];
    const values: any[] = [];
    let idx = 1;

    const trimmedSearch = filters?.search?.trim();
    if (trimmedSearch) {
      const q = `%${trimmedSearch.toLowerCase()}%`;
      conditions.push(`(
        LOWER(name) LIKE $${idx} OR
        LOWER(address) LIKE $${idx} OR
        LOWER(locality_name) LIKE $${idx} OR
        LOWER(category) LIKE $${idx} OR
        LOWER(id) LIKE $${idx} OR
        EXISTS (
          SELECT 1
          FROM unnest(COALESCE(tags, ARRAY[]::text[])) AS tag
          WHERE LOWER(tag) LIKE $${idx}
        )
      )`);
      values.push(q);
      idx++;
    }

    if (filters?.status && filters.status !== 'ALL') {
      conditions.push(`status = $${idx}`);
      values.push(filters.status);
      idx++;
    }

    if (filters?.category && filters.category !== 'todas') {
      conditions.push(`category = $${idx}`);
      values.push(filters.category.toLowerCase());
      idx++;
    }

    if (filters?.localityId && filters.localityId !== 'todas') {
      conditions.push(`locality_id = $${idx}`);
      values.push(filters.localityId.toLowerCase());
      idx++;
    }

    if (filters?.isVerified !== undefined && filters.isVerified !== 'ALL') {
      conditions.push(`is_verified = $${idx}`);
      values.push(Boolean(filters.isVerified));
      idx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countQuery = `SELECT COUNT(*) as total FROM places ${whereClause}`;
    const countRes = await this.pool.query(countQuery, values);
    const total = parseInt(countRes.rows[0].total, 10);

    const sortBy = filters?.sortBy || 'updatedAt';
    const sortOrder = filters?.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const colMap: Record<string, string> = {
      name: 'name',
      rating: 'rating',
      reviewsCount: 'reviews_count',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    };
    const orderCol = colMap[sortBy] || 'updated_at';

    const page = Math.max(1, filters?.page || 1);
    const limit = Math.max(1, Math.min(500, filters?.limit || 20));
    const offset = (page - 1) * limit;

    const dataQuery = `
      SELECT * FROM places
      ${whereClause}
      ORDER BY ${orderCol} ${sortOrder}
      LIMIT $${idx} OFFSET $${idx + 1}
    `;
    const dataRes = await this.pool.query(dataQuery, [...values, limit, offset]);

    const placeIds = dataRes.rows.map((row) => row.id);
    const imagesByPlaceId = new Map<string, PlaceImage[]>();
    const sourcesByPlaceId = new Map<string, PlaceSource[]>();
    const hoursByPlaceId = new Map<string, PlaceOpeningHours[]>();
    if (placeIds.length > 0) {
      const [imgRes, sourceRes, hoursRes] = await Promise.all([
        this.pool.query(
          'SELECT * FROM place_images WHERE place_id = ANY($1::text[]) ORDER BY order_index ASC',
          [placeIds]
        ),
        this.pool.query(
          'SELECT * FROM place_sources WHERE place_id = ANY($1::text[]) ORDER BY created_at ASC',
          [placeIds]
        ),
        this.pool.query(
          'SELECT * FROM place_opening_hours WHERE place_id = ANY($1::text[]) ORDER BY day_of_week ASC',
          [placeIds]
        ),
      ]);
      for (const img of imgRes.rows) {
        const list = imagesByPlaceId.get(img.place_id) || [];
        list.push({ id: img.id, url: img.url, caption: img.caption || undefined,
          author: img.author || undefined, license: img.license || undefined,
          isCover: Boolean(img.is_cover) });
        imagesByPlaceId.set(img.place_id, list);
      }
      for (const source of sourceRes.rows) {
        const list = sourcesByPlaceId.get(source.place_id) || [];
        list.push({ placeId: source.place_id, sourceId: source.source_id,
          externalId: source.external_id, rawDataRef: source.raw_data_ref || undefined,
          lastSyncedAt: source.last_synced_at ? new Date(source.last_synced_at).toISOString() : new Date().toISOString() });
        sourcesByPlaceId.set(source.place_id, list);
      }
      for (const hour of hoursRes.rows) {
        const list = hoursByPlaceId.get(hour.place_id) || [];
        list.push({ dayOfWeek: hour.day_of_week, openTime: hour.open_time,
          closeTime: hour.close_time, isClosed: Boolean(hour.is_closed) });
        hoursByPlaceId.set(hour.place_id, list);
      }
    }

    const places: AdminPlaceRecord[] = dataRes.rows.map((row) =>
      this.mapRowToPlace(row, imagesByPlaceId.get(row.id) || [],
        sourcesByPlaceId.get(row.id) || [], hoursByPlaceId.get(row.id) || [])
    );

    return {
      places,
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async getPlaceById(id: string): Promise<AdminPlaceRecord | null> {
    return this.getPlaceByIdAsync(id);
  }

  async getPlaceByIdAsync(id: string): Promise<AdminPlaceRecord | null> {
    const res = await this.pool.query('SELECT * FROM places WHERE id = $1', [id]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];

    const imgRes = await this.pool.query(
      'SELECT * FROM place_images WHERE place_id = $1 ORDER BY order_index ASC',
      [id]
    );
    const images: PlaceImage[] = imgRes.rows.map((img) => ({
      id: img.id,
      url: img.url,
      caption: img.caption || undefined,
      author: img.author || undefined,
      license: img.license || undefined,
      isCover: Boolean(img.is_cover),
    }));

    const srcRes = await this.pool.query('SELECT * FROM place_sources WHERE place_id = $1', [id]);
    const sources: PlaceSource[] = srcRes.rows.map((s) => ({
      placeId: s.place_id,
      sourceId: s.source_id,
      externalId: s.external_id,
      rawDataRef: s.raw_data_ref || undefined,
      lastSyncedAt: s.last_synced_at ? new Date(s.last_synced_at).toISOString() : new Date().toISOString(),
    }));

    const hrsRes = await this.pool.query('SELECT * FROM place_opening_hours WHERE place_id = $1', [id]);
    const hours: PlaceOpeningHours[] = hrsRes.rows.map((h) => ({
      dayOfWeek: h.day_of_week,
      openTime: h.open_time,
      closeTime: h.close_time,
      isClosed: Boolean(h.is_closed),
    }));

    return this.mapRowToPlace(row, images, sources, hours);
  }

  async getPlacesByIds(ids: string[]): Promise<AdminPlaceRecord[]> {
    const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];

    const dataRes = await this.pool.query('SELECT * FROM places WHERE id = ANY($1::text[])', [uniqueIds]);
    if (dataRes.rows.length === 0) return [];

    const foundIds = dataRes.rows.map((row) => row.id);
    const [imgRes, sourceRes, hoursRes] = await Promise.all([
      this.pool.query(
        'SELECT * FROM place_images WHERE place_id = ANY($1::text[]) ORDER BY order_index ASC',
        [foundIds]
      ),
      this.pool.query(
        'SELECT * FROM place_sources WHERE place_id = ANY($1::text[]) ORDER BY created_at ASC',
        [foundIds]
      ),
      this.pool.query(
        'SELECT * FROM place_opening_hours WHERE place_id = ANY($1::text[]) ORDER BY day_of_week ASC',
        [foundIds]
      ),
    ]);

    const imagesByPlaceId = new Map<string, PlaceImage[]>();
    const sourcesByPlaceId = new Map<string, PlaceSource[]>();
    const hoursByPlaceId = new Map<string, PlaceOpeningHours[]>();

    for (const img of imgRes.rows) {
      const list = imagesByPlaceId.get(img.place_id) || [];
      list.push({
        id: img.id,
        url: img.url,
        caption: img.caption || undefined,
        author: img.author || undefined,
        license: img.license || undefined,
        isCover: Boolean(img.is_cover),
      });
      imagesByPlaceId.set(img.place_id, list);
    }
    for (const source of sourceRes.rows) {
      const list = sourcesByPlaceId.get(source.place_id) || [];
      list.push({
        placeId: source.place_id,
        sourceId: source.source_id,
        externalId: source.external_id,
        rawDataRef: source.raw_data_ref || undefined,
        lastSyncedAt: source.last_synced_at
          ? new Date(source.last_synced_at).toISOString()
          : new Date().toISOString(),
      });
      sourcesByPlaceId.set(source.place_id, list);
    }
    for (const hour of hoursRes.rows) {
      const list = hoursByPlaceId.get(hour.place_id) || [];
      list.push({
        dayOfWeek: hour.day_of_week,
        openTime: hour.open_time,
        closeTime: hour.close_time,
        isClosed: Boolean(hour.is_closed),
      });
      hoursByPlaceId.set(hour.place_id, list);
    }

    return dataRes.rows.map((row) =>
      this.mapRowToPlace(
        row,
        imagesByPlaceId.get(row.id) || [],
        sourcesByPlaceId.get(row.id) || [],
        hoursByPlaceId.get(row.id) || []
      )
    );
  }

  async getPlaceBySlug(slug: string): Promise<AdminPlaceRecord | null> {
    return this.getPlaceBySlugAsync(slug);
  }

  async getPlaceBySlugAsync(slug: string): Promise<AdminPlaceRecord | null> {
    const res = await this.pool.query('SELECT * FROM places WHERE slug = $1', [slug]);
    if (res.rows.length === 0) return null;
    return this.getPlaceByIdAsync(res.rows[0].id);
  }

  async createPlace(
    data: Partial<AdminPlaceRecord>,
    adminUserId: string,
    adminName: string
  ): Promise<AdminPlaceRecord> {
    return this.createPlaceAsync(data, adminUserId, adminName);
  }

  async createPlaceAsync(
    data: Partial<AdminPlaceRecord>,
    adminUserId: string,
    adminName: string
  ): Promise<AdminPlaceRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const id = data.id || `place_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const baseSlug = (data.name || 'nuevo-lugar')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '') || 'nuevo-lugar';
      let slug = baseSlug;
      let counter = 1;
      while (true) {
        const check = await client.query('SELECT id FROM places WHERE slug = $1', [slug]);
        if (check.rows.length === 0) break;
        slug = `${baseSlug}-${counter++}`;
      }

      await client.query(
        `INSERT INTO places (
          id, slug, name, category, subcategory, locality_id, locality_name,
          address, latitude, longitude, geohash, description, short_description,
          phone, email, website, maps_url, google_place_id, price_level,
          rating, reviews_count, recommended_duration_minutes, tags,
          safety_data, prediction_data, status, verification_level,
          is_verified, verified_by, verified_at, verification_notes,
          created_by, updated_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18, $19,
          $20, $21, $22, $23,
          $24, $25, $26, $27,
          $28, $29, $30, $31,
          $32, $33, NOW(), NOW()
        )`,
        [
          id,
          data.slug || slug,
          data.name || 'Nuevo Lugar Turístico',
          data.category || 'atractivos',
          data.subcategory || null,
          data.localityId || 'trujillo',
          data.localityName || 'Trujillo',
          data.address || 'Trujillo, La Libertad',
          data.coordinates?.lat ?? -8.1118,
          data.coordinates?.lng ?? -79.0287,
          data.geohash || null,
          data.fullDescription || null,
          data.shortDescription || '',
          data.phone || null,
          data.email || null,
          data.website || null,
          data.mapsUrl || null,
          data.googlePlaceId || null,
          data.priceLevel ?? 2,
          data.rating !== undefined ? data.rating : 4.5,
          data.reviewsCount ?? 0,
          data.recommendedDurationMinutes ?? 60,
          data.tags || ['turismo', 'la-libertad'],
          data.safetyReport ? JSON.stringify(data.safetyReport) : (data.safetyScore !== undefined ? JSON.stringify({ score: data.safetyScore }) : null),
          data.predictionScore != null ? JSON.stringify(data.predictionScore) : null,
          data.status || 'PUBLISHED',
          data.verification?.verificationLevel || 'partner_verified',
          Boolean(data.verification?.isVerified ?? true),
          data.verification?.verifiedBy && data.verification.verifiedBy.startsWith('user_')
            ? data.verification.verifiedBy
            : adminUserId.startsWith('user_')
              ? adminUserId
              : null,
          data.verification?.verifiedAt || new Date().toISOString(),
          data.verification?.notes || null,
          adminUserId.startsWith('user_') ? adminUserId : null,
          adminUserId.startsWith('user_') ? adminUserId : null,
        ]
      );

      // Images
      const images: PlaceImage[] = Array.isArray(data.images) ? data.images : [];

      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        await client.query(
          `INSERT INTO place_images (
            id, place_id, url, caption, author, license, is_cover, order_index, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
          [
            img.id || `img_${id}_${i}`,
            id,
            img.url,
            img.caption || null,
            img.author || null,
            img.license || null,
            Boolean(img.isCover),
            i,
          ]
        );
      }

      // Opening hours: persist all submitted days in the same transaction.
      if (Array.isArray(data.openingHours)) {
        for (const hour of data.openingHours) {
          await client.query(
            `INSERT INTO place_opening_hours (
              id, place_id, day_of_week, open_time, close_time, is_closed
            ) VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              `hrs_${id}_${hour.dayOfWeek}`,
              id,
              hour.dayOfWeek,
              hour.openTime || '00:00',
              hour.closeTime || '00:00',
              Boolean(hour.isClosed),
            ]
          );
        }
      }

      // Sources: persist source provenance when supplied.
      if (Array.isArray(data.sources)) {
        for (let i = 0; i < data.sources.length; i++) {
          const source = data.sources[i];
          await client.query(
            `INSERT INTO place_sources (
              id, place_id, source_id, external_id, raw_data_ref, last_synced_at, created_at
            ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
            [
              `src_${id}_${i}_${crypto.randomBytes(3).toString('hex')}`,
              id,
              source.sourceId,
              source.externalId,
              source.rawDataRef || null,
            ]
          );
        }
      }

      // Audit Log
      const isCreateSystem = !adminUserId || adminUserId === 'system' || !adminUserId.startsWith('user_');
      await client.query(
        `INSERT INTO place_audit_log (
          id, place_id, actor_type, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, NOW())`,
        [
          `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          id,
          isCreateSystem ? 'SYSTEM' : 'ADMIN',
          isCreateSystem ? null : adminUserId,
          adminName || (isCreateSystem ? 'Sistema LibertadGO' : 'Administrador'),
          'CREATE',
          JSON.stringify(data),
          `Creado nuevo lugar: "${data.name}" (${data.category}) con estado ${data.status || 'PUBLISHED'}.`,
        ]
      );

      await client.query('COMMIT');

      const created = await this.getPlaceByIdAsync(id);
      return created!;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updatePlace(
    id: string,
    data: Partial<AdminPlaceRecord>,
    adminUserId: string,
    adminName: string,
    summary?: string
  ): Promise<AdminPlaceRecord | null> {
    return this.updatePlaceAsync(id, data, adminUserId, adminName, summary);
  }

  async updatePlaceAsync(
    id: string,
    data: Partial<AdminPlaceRecord>,
    adminUserId: string,
    adminName: string,
    summary?: string
  ): Promise<AdminPlaceRecord | null> {
    const existing = await this.getPlaceByIdAsync(id);
    if (!existing) return null;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const isUpdateSystem = !adminUserId || adminUserId === 'system' || !adminUserId.startsWith('user_');
      const resolvedUserId = isUpdateSystem ? null : adminUserId;

      await client.query(
        `UPDATE places SET
          name = $1,
          category = $2,
          subcategory = $3,
          locality_id = $4,
          locality_name = $5,
          address = $6,
          latitude = $7,
          longitude = $8,
          short_description = $9,
          description = $10,
          phone = $11,
          email = $12,
          website = $13,
          maps_url = $14,
          price_level = $15,
          recommended_duration_minutes = $16,
          status = $17,
          tags = $18,
          safety_data = $19,
          verification_level = $20,
          is_verified = $21,
          verification_notes = $22,
          verified_by = $23,
          verified_at = $24,
          updated_by = $25,
          updated_at = NOW()
        WHERE id = $26`,
        [
          data.name !== undefined ? data.name : existing.name,
          data.category !== undefined ? data.category : existing.category,
          data.subcategory !== undefined ? data.subcategory : existing.subcategory ?? null,
          data.localityId !== undefined ? data.localityId : existing.localityId,
          data.localityName !== undefined ? data.localityName : existing.localityName,
          data.address !== undefined ? data.address : existing.address,
          data.coordinates?.lat !== undefined ? data.coordinates.lat : existing.coordinates.lat,
          data.coordinates?.lng !== undefined ? data.coordinates.lng : existing.coordinates.lng,
          data.shortDescription !== undefined ? data.shortDescription : existing.shortDescription,
          data.fullDescription !== undefined ? data.fullDescription : existing.fullDescription ?? null,
          data.phone !== undefined ? data.phone : existing.phone ?? null,
          data.email !== undefined ? data.email : existing.email ?? null,
          data.website !== undefined ? data.website : existing.website ?? null,
          data.mapsUrl !== undefined ? data.mapsUrl : existing.mapsUrl ?? null,
          data.priceLevel !== undefined ? data.priceLevel : existing.priceLevel ?? null,
          data.recommendedDurationMinutes !== undefined ? data.recommendedDurationMinutes : existing.recommendedDurationMinutes,
          data.status !== undefined ? data.status : existing.status,
          data.tags !== undefined ? data.tags : existing.tags,
          data.safetyReport !== undefined ? JSON.stringify(data.safetyReport) : (data.safetyScore !== undefined ? JSON.stringify({ ...(existing.safetyReport || {}), score: data.safetyScore }) : (existing.safetyReport ? JSON.stringify(existing.safetyReport) : null)),
          data.verification?.verificationLevel ?? existing.verification?.verificationLevel ?? 'partner_verified',
          data.verification?.isVerified ?? existing.verification?.isVerified ?? false,
          data.verification?.notes !== undefined ? data.verification.notes : existing.verification?.notes ?? null,
          data.verification?.verifiedBy !== undefined ? data.verification.verifiedBy : existing.verification?.verifiedBy ?? null,
          data.verification?.verifiedAt !== undefined ? data.verification.verifiedAt : existing.verification?.verifiedAt ?? null,
          resolvedUserId,
          id,
        ]
      );

      // Synchronize child collections only when the caller explicitly includes them.
      // Preserves existing image IDs, metadata (caption/author/license), created_at, and order_index atomically.
      // Never deletes objects from Cloudflare R2 during place edits.
      if (data.images !== undefined) {
        const existingImagesRes = await client.query(
          'SELECT id, url, caption, author, license, is_cover, order_index FROM place_images WHERE place_id = $1',
          [id]
        );
        const existingById = new Map<string, { id: string; url: string; caption: string | null; author: string | null; license: string | null }>();
        for (const row of existingImagesRes.rows) {
          existingById.set(row.id, row);
        }

        const images = Array.isArray(data.images) ? data.images : [];
        const keptIds: string[] = [];
        const usedIdsInPayload = new Set<string>();

        for (let i = 0; i < images.length; i++) {
          const image = images[i];
          const candidateId = typeof image.id === 'string' ? image.id.trim() : '';
          const matchingExisting =
            candidateId && !usedIdsInPayload.has(candidateId) ? existingById.get(candidateId) : undefined;

          if (matchingExisting) {
            usedIdsInPayload.add(matchingExisting.id);
            keptIds.push(matchingExisting.id);
            await client.query(
              `UPDATE place_images
               SET url = $1,
                   caption = $2,
                   author = $3,
                   license = $4,
                   is_cover = $5,
                   order_index = $6
               WHERE id = $7 AND place_id = $8`,
              [
                image.url,
                image.caption !== undefined ? (image.caption || null) : matchingExisting.caption,
                image.author !== undefined ? (image.author || null) : matchingExisting.author,
                image.license !== undefined ? (image.license || null) : matchingExisting.license,
                Boolean(image.isCover),
                i,
                matchingExisting.id,
                id,
              ]
            );
          } else {
            // Ensure primary key uniqueness if an incoming ID already exists on a different place
            let newId = candidateId && !usedIdsInPayload.has(candidateId)
              ? candidateId
              : `img_${id}_${Date.now()}_${i}_${crypto.randomBytes(3).toString('hex')}`;
            if (candidateId) {
              const collisionCheck = await client.query(
                'SELECT place_id FROM place_images WHERE id = $1',
                [newId]
              );
              if (collisionCheck.rows.length > 0) {
                newId = `img_${id}_${Date.now()}_${i}_${crypto.randomBytes(3).toString('hex')}`;
              }
            }
            usedIdsInPayload.add(newId);
            keptIds.push(newId);
            await client.query(
              `INSERT INTO place_images (
                id, place_id, url, caption, author, license, is_cover, order_index, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
              [
                newId,
                id,
                image.url,
                image.caption || null,
                image.author || null,
                image.license || null,
                Boolean(image.isCover),
                i,
              ]
            );
          }
        }

        if (keptIds.length === 0) {
          await client.query('DELETE FROM place_images WHERE place_id = $1', [id]);
        } else {
          await client.query(
            'DELETE FROM place_images WHERE place_id = $1 AND NOT (id = ANY($2::text[]))',
            [id, keptIds]
          );
        }
      }

      if (data.openingHours !== undefined) {
        await client.query('DELETE FROM place_opening_hours WHERE place_id = $1', [id]);
        const hours = Array.isArray(data.openingHours) ? data.openingHours : [];
        for (const hour of hours) {
          await client.query(
            `INSERT INTO place_opening_hours (
              id, place_id, day_of_week, open_time, close_time, is_closed
            ) VALUES ($1, $2, $3, $4, $5, $6)`,
            [`hrs_${id}_${hour.dayOfWeek}`, id, hour.dayOfWeek,
              hour.openTime || '00:00', hour.closeTime || '00:00', Boolean(hour.isClosed)]
          );
        }
      }

      if (data.sources !== undefined) {
        await client.query('DELETE FROM place_sources WHERE place_id = $1', [id]);
        const sources = Array.isArray(data.sources) ? data.sources : [];
        for (let i = 0; i < sources.length; i++) {
          const source = sources[i];
          await client.query(
            `INSERT INTO place_sources (
              id, place_id, source_id, external_id, raw_data_ref, last_synced_at, created_at
            ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
            [`src_${id}_${i}_${crypto.randomBytes(3).toString('hex')}`,
              id, source.sourceId, source.externalId, source.rawDataRef || null]
          );
        }
      }

      // Audit log
      await client.query(
        `INSERT INTO place_audit_log (
          id, place_id, actor_type, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          id,
          isUpdateSystem ? 'SYSTEM' : 'ADMIN',
          resolvedUserId,
          adminName || (isUpdateSystem ? 'Sistema LibertadGO' : 'Administrador'),
          'UPDATE',
          JSON.stringify(existing),
          JSON.stringify(data),
          summary || `Actualizados datos de "${data.name || existing.name}" por ${adminName}.`,
        ]
      );

      await client.query('COMMIT');
      return await this.getPlaceByIdAsync(id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateStatus(
    id: string,
    status: PlaceStatus,
    adminUserId: string,
    adminName: string,
    reason?: string
  ): Promise<AdminPlaceRecord | null> {
    return this.updateStatusAsync(id, status, adminUserId, adminName, reason);
  }

  async updateStatusAsync(
    id: string,
    status: PlaceStatus,
    adminUserId: string,
    adminName: string,
    reason?: string
  ): Promise<AdminPlaceRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await this.getPlaceByIdAsync(id);
      if (!existing) {
        await client.query('ROLLBACK');
        return null;
      }

      const isStatusSystem = !adminUserId || adminUserId === 'system' || !adminUserId.startsWith('user_');
      const resolvedUserId = isStatusSystem ? null : adminUserId;

      await client.query('UPDATE places SET status = $1, updated_by = $2, updated_at = NOW() WHERE id = $3', [
        status,
        resolvedUserId,
        id,
      ]);

      await client.query(
        `INSERT INTO place_audit_log (
          id, place_id, actor_type, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          id,
          isStatusSystem ? 'SYSTEM' : 'ADMIN',
          resolvedUserId,
          adminName || (isStatusSystem ? 'Sistema LibertadGO' : 'Administrador'),
          status === 'ARCHIVED' ? 'ARCHIVE' : 'STATUS_CHANGE',
          JSON.stringify({ status: existing.status }),
          JSON.stringify({ status }),
          `Cambio de estado en "${existing.name}": de ${existing.status} a ${status}.${reason ? ` Motivo: ${reason}` : ''}`,
        ]
      );

      await client.query('COMMIT');
      return await this.getPlaceByIdAsync(id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async verifyPlace(
    id: string,
    isVerified: boolean,
    level: PlaceVerification['verificationLevel'],
    notes: string | undefined,
    adminUserId: string,
    adminName: string
  ): Promise<AdminPlaceRecord | null> {
    return this.verifyPlaceAsync(id, isVerified, level, notes, adminUserId, adminName);
  }

  async verifyPlaceAsync(
    id: string,
    isVerified: boolean,
    level: PlaceVerification['verificationLevel'],
    notes: string | undefined,
    adminUserId: string,
    adminName: string
  ): Promise<AdminPlaceRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await this.getPlaceByIdAsync(id);
      if (!existing) {
        await client.query('ROLLBACK');
        return null;
      }

      const isVerifySystem = !adminUserId || adminUserId === 'system' || !adminUserId.startsWith('user_');
      const resolvedUserId = isVerifySystem ? null : adminUserId;

      await client.query(
        `UPDATE places SET
          is_verified = $1,
          verification_level = $2,
          verified_by = $3,
          verified_at = NOW(),
          verification_notes = $4,
          updated_at = NOW()
        WHERE id = $5`,
        [isVerified, level, resolvedUserId, notes || null, id]
      );

      await client.query(
        `INSERT INTO place_audit_log (
          id, place_id, actor_type, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          id,
          isVerifySystem ? 'SYSTEM' : 'ADMIN',
          resolvedUserId,
          adminName || (isVerifySystem ? 'Sistema LibertadGO' : 'Administrador'),
          'VERIFY',
          JSON.stringify({ verification: existing.verification }),
          JSON.stringify({ isVerified, level, notes }),
          `${isVerified ? 'Verificado' : 'Desverificado'} "${existing.name}" (Nivel: ${level}).${notes ? ` Notas: ${notes}` : ''}`,
        ]
      );

      await client.query('COMMIT');
      return await this.getPlaceByIdAsync(id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getAuditLogs(placeId?: string, limit: number = 50): Promise<PlaceAuditEntry[]> {
    return this.getAuditLogsAsync(placeId, limit);
  }

  async getAuditLogsAsync(placeId?: string, limit: number = 50): Promise<PlaceAuditEntry[]> {
    const query =
      placeId && placeId !== 'all'
        ? 'SELECT * FROM place_audit_log WHERE place_id = $1 ORDER BY created_at DESC LIMIT $2'
        : 'SELECT * FROM place_audit_log ORDER BY created_at DESC LIMIT $1';

    const params = placeId && placeId !== 'all' ? [placeId, limit] : [limit];
    const res = await this.pool.query(query, params);

    return res.rows.map((r) => ({
      id: r.id,
      placeId: r.place_id,
      adminUserId: r.admin_user_id || 'system',
      adminName: r.admin_name,
      action: r.action,
      previousData: r.previous_data,
      newData: r.new_data,
      changeSummary: r.change_summary,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    }));
  }

  async findDuplicates(): Promise<DuplicatePair[]> {
    return this.findDuplicatesAsync();
  }

  async findDuplicatesAsync(): Promise<DuplicatePair[]> {
    const res = await this.pool.query("SELECT * FROM places WHERE status != 'ARCHIVED'");
    const all: AdminPlaceRecord[] = [];

    for (const r of res.rows) {
      all.push(this.mapRowToPlace(r));
    }

    const pairs: DuplicatePair[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const p1 = all[i];
        const p2 = all[j];
        const pairKey = [p1.id, p2.id].sort().join('___');
        if (seen.has(pairKey)) continue;

        const distanceMeters = calculateDistanceMeters(
          p1.coordinates.lat,
          p1.coordinates.lng,
          p2.coordinates.lat,
          p2.coordinates.lng
        );
        const nameSimilarity = calculateStringSimilarity(p1.name, p2.name);
        const sameCategory = p1.category === p2.category;
        const sameLocality = p1.localityId === p2.localityId;

        const reasons: string[] = [];
        if (nameSimilarity > 0.82) {
          reasons.push(`Nombres similares (${Math.round(nameSimilarity * 100)}%)`);
        }
        if (distanceMeters < 150 && (sameCategory || sameLocality)) {
          reasons.push(`Distancia física muy cercana (${distanceMeters}m)`);
        }

        if ((nameSimilarity > 0.82 && distanceMeters < 1500) || (nameSimilarity > 0.60 && distanceMeters < 150)) {
          seen.add(pairKey);
          const primary = p1.verification.isVerified ? p1 : p2;
          const duplicate = p1.verification.isVerified ? p2 : p1;

          pairs.push({
            id: pairKey,
            primaryPlace: primary,
            duplicatePlace: duplicate,
            similarityScore: Math.round(nameSimilarity * 100) / 100,
            distanceMeters,
            reasons,
          });
        }
      }
    }

    return pairs.sort((a, b) => b.similarityScore - a.similarityScore);
  }

  async mergeDuplicates(
    primaryId: string,
    duplicateIds: string[],
    adminUserId: string,
    adminName: string
  ): Promise<{ success: boolean; primaryPlace: AdminPlaceRecord; mergedCount: number }> {
    return this.mergeDuplicatesAsync(primaryId, duplicateIds, adminUserId, adminName);
  }

  /**
   * Checks whether an actor identifier follows the application's user ID conventions (`usr_*` or `user_*`).
   */
  private isRecognizedUserId(userId?: string | null): boolean {
    if (!userId || userId === 'system') return false;
    return userId.startsWith('usr_') || userId.startsWith('user_');
  }

  /**
   * Loads a complete place aggregate using an active transaction client so all reads
   * stay within the same PostgreSQL snapshot/transaction.
   */
  private async getPlaceByIdWithClient(
    client: PoolClient,
    id: string,
    forUpdate = false
  ): Promise<AdminPlaceRecord | null> {
    const lockClause = forUpdate ? ' FOR UPDATE' : '';
    const res = await client.query(`SELECT * FROM places WHERE id = $1${lockClause}`, [id]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];

    const imgRes = await client.query(
      'SELECT * FROM place_images WHERE place_id = $1 ORDER BY order_index ASC',
      [id]
    );
    const images: PlaceImage[] = imgRes.rows.map((img) => ({
      id: img.id,
      url: img.url,
      caption: img.caption || undefined,
      author: img.author || undefined,
      license: img.license || undefined,
      isCover: Boolean(img.is_cover),
    }));

    const srcRes = await client.query('SELECT * FROM place_sources WHERE place_id = $1', [id]);
    const sources: PlaceSource[] = srcRes.rows.map((s) => ({
      placeId: s.place_id,
      sourceId: s.source_id,
      externalId: s.external_id,
      rawDataRef: s.raw_data_ref || undefined,
      lastSyncedAt: s.last_synced_at ? new Date(s.last_synced_at).toISOString() : new Date().toISOString(),
    }));

    const hrsRes = await client.query('SELECT * FROM place_opening_hours WHERE place_id = $1', [id]);
    const hours: PlaceOpeningHours[] = hrsRes.rows.map((h) => ({
      dayOfWeek: h.day_of_week,
      openTime: h.open_time,
      closeTime: h.close_time,
      isClosed: Boolean(h.is_closed),
    }));

    return this.mapRowToPlace(row, images, sources, hours);
  }

  /**
   * Resolves the acting admin against `users` inside the active transaction,
   * supporting both `usr_*` and legacy `user_*` identifiers without risking FK errors.
   */
  private async resolveMergeActorWithClient(
    client: PoolClient,
    adminUserId: string,
    adminName: string
  ): Promise<{ actorType: 'ADMIN' | 'SYSTEM'; resolvedUserId: string | null; resolvedAdminName: string }> {
    const trimmedId = (adminUserId || '').trim();
    const trimmedName = (adminName || '').trim();

    if (!this.isRecognizedUserId(trimmedId)) {
      return {
        actorType: 'SYSTEM',
        resolvedUserId: null,
        resolvedAdminName: trimmedName || 'Sistema LibertadGO',
      };
    }

    const userRes = await client.query('SELECT id, name FROM users WHERE id = $1 LIMIT 1', [trimmedId]);
    const matchedUser = userRes.rows[0];

    return {
      actorType: 'ADMIN',
      resolvedUserId: matchedUser?.id ?? null,
      resolvedAdminName: trimmedName || matchedUser?.name || 'Administrador',
    };
  }

  /**
   * Reassigns video_places associations from a duplicate place to the surviving primary place
   * inside the active transaction, resolving UNIQUE(video_id, place_id) conflicts and
   * preserving `is_primary` whenever applicable.
   */
  private async reassignVideoPlacesWithClient(
    client: PoolClient,
    primaryId: string,
    dupId: string
  ): Promise<{ reassigned: number; mergedConflicts: number }> {
    const dupLinksRes = await client.query(
      'SELECT id, video_id, is_primary, notes FROM video_places WHERE place_id = $1 ORDER BY video_id ASC FOR UPDATE',
      [dupId]
    );

    let reassigned = 0;
    let mergedConflicts = 0;

    for (const dupLink of dupLinksRes.rows) {
      const existingPrimaryRes = await client.query(
        'SELECT id, is_primary, notes FROM video_places WHERE video_id = $1 AND place_id = $2 FOR UPDATE',
        [dupLink.video_id, primaryId]
      );

      if (existingPrimaryRes.rows.length > 0) {
        const primaryLink = existingPrimaryRes.rows[0];
        const shouldPromotePrimary = Boolean(dupLink.is_primary) && !Boolean(primaryLink.is_primary);
        const shouldMergeNotes = !primaryLink.notes && Boolean(dupLink.notes);

        if (shouldPromotePrimary || shouldMergeNotes) {
          await client.query(
            `UPDATE video_places
             SET is_primary = $1,
                 notes = COALESCE(notes, $2)
             WHERE id = $3`,
            [
              shouldPromotePrimary ? true : Boolean(primaryLink.is_primary),
              dupLink.notes || null,
              primaryLink.id,
            ]
          );
        }

        await client.query('DELETE FROM video_places WHERE id = $1', [dupLink.id]);
        mergedConflicts++;
      } else {
        await client.query(
          'UPDATE video_places SET place_id = $1 WHERE id = $2',
          [primaryId, dupLink.id]
        );
        reassigned++;
      }
    }

    return { reassigned, mergedConflicts };
  }

  /**
   * ATOMIC TRANSACTION:
   * BEGIN -> lock involved places (FOR UPDATE) -> resolve actor -> copy non-duplicate images
   * and sources -> reassign video_places (preserving is_primary & handling conflicts) ->
   * archive duplicates -> record audit logs -> COMMIT.
   * On any failure -> ROLLBACK.
   */
  async mergeDuplicatesAsync(
    primaryId: string,
    duplicateIds: string[],
    adminUserId: string,
    adminName: string
  ): Promise<{ success: boolean; primaryPlace: AdminPlaceRecord; mergedCount: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const uniqueDupIds = Array.from(
        new Set(duplicateIds.map((id) => (id || '').trim()).filter((id) => id && id !== primaryId))
      );

      // Deterministic row locking order to prevent deadlocks on concurrent merges
      const lockIds = Array.from(new Set([primaryId, ...uniqueDupIds])).sort();
      await client.query(
        'SELECT id FROM places WHERE id = ANY($1::text[]) ORDER BY id ASC FOR UPDATE',
        [lockIds]
      );

      const primary = await this.getPlaceByIdWithClient(client, primaryId);
      if (!primary) {
        throw new Error(`Lugar principal ${primaryId} no encontrado`);
      }

      const { actorType, resolvedUserId, resolvedAdminName } = await this.resolveMergeActorWithClient(
        client,
        adminUserId,
        adminName
      );

      const knownImageUrls = new Set(primary.images.map((pi) => pi.url));
      let mergedCount = 0;
      let totalVideosReassigned = 0;
      let totalVideoConflictsMerged = 0;

      for (const dupId of uniqueDupIds) {
        const dup = await this.getPlaceByIdWithClient(client, dupId);
        if (!dup) continue;

        // 1. Transfer non-duplicate images
        for (const img of dup.images) {
          if (!knownImageUrls.has(img.url)) {
            await client.query(
              `INSERT INTO place_images (
                id, place_id, url, caption, author, license, is_cover, order_index, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, 99, NOW())
              ON CONFLICT DO NOTHING`,
              [
                `img_mrg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
                primaryId,
                img.url,
                img.caption || null,
                img.author || null,
                img.license || null,
              ]
            );
            knownImageUrls.add(img.url);
          }
        }

        // 2. Transfer sources
        for (const src of dup.sources) {
          await client.query(
            `INSERT INTO place_sources (
              id, place_id, source_id, external_id, raw_data_ref, last_synced_at, created_at
            ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
            ON CONFLICT DO NOTHING`,
            [
              `src_mrg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              primaryId,
              src.sourceId,
              src.externalId,
              src.rawDataRef || null,
            ]
          );
        }

        // 3. Reassign video_places safely inside the same transaction
        const videoResult = await this.reassignVideoPlacesWithClient(client, primaryId, dupId);
        totalVideosReassigned += videoResult.reassigned;
        totalVideoConflictsMerged += videoResult.mergedConflicts;

        // 4. Archive duplicate place
        await client.query(
          `UPDATE places SET status = 'ARCHIVED', updated_by = $1, updated_at = NOW() WHERE id = $2`,
          [resolvedUserId, dupId]
        );

        // 5. Audit log for archived duplicate
        const videoNote =
          videoResult.reassigned > 0 || videoResult.mergedConflicts > 0
            ? ` Se reasignaron ${videoResult.reassigned} vinculaciones de video y se consolidaron ${videoResult.mergedConflicts} conflictos.`
            : '';

        await client.query(
          `INSERT INTO place_audit_log (
            id, place_id, actor_type, admin_user_id, admin_name, action,
            previous_data, new_data, change_summary, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
          [
            `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            dupId,
            actorType,
            resolvedUserId,
            resolvedAdminName,
            'ARCHIVE',
            JSON.stringify({ status: dup.status }),
            JSON.stringify({ status: 'ARCHIVED' }),
            `Lugar archivado por fusión hacia el lugar principal "${primary.name}" (${primary.id}).${videoNote}`,
          ]
        );

        mergedCount++;
      }

      // 6. Audit log for primary place
      const primaryVideoSummary =
        totalVideosReassigned > 0 || totalVideoConflictsMerged > 0
          ? ` Videos reasignados: ${totalVideosReassigned}; conflictos consolidados: ${totalVideoConflictsMerged}.`
          : '';

      await client.query(
        `INSERT INTO place_audit_log (
          id, place_id, actor_type, admin_user_id, admin_name, action,
          previous_data, new_data, change_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, NOW())`,
        [
          `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          primaryId,
          actorType,
          resolvedUserId,
          resolvedAdminName,
          'MERGE',
          `Fusión atómica exitosa: se integraron ${mergedCount} lugares duplicados hacia "${primary.name}".${primaryVideoSummary}`,
        ]
      );

      // Read updated primary within the same transaction before committing
      const updatedPrimary = await this.getPlaceByIdWithClient(client, primaryId);

      await client.query('COMMIT');

      return {
        success: true,
        primaryPlace: updatedPrimary!,
        mergedCount,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve original transaction failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getCategoriesStats(): Promise<{ category: string; count: number; published: number }[]> {
    return this.getCategoriesStatsAsync();
  }

  async getCategoriesStatsAsync(): Promise<{ category: string; count: number; published: number }[]> {
    const res = await this.pool.query(`
      SELECT
        category,
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'PUBLISHED') as published
      FROM places
      GROUP BY category
    `);

    return res.rows.map((r) => ({
      category: r.category,
      count: parseInt(r.total, 10),
      published: parseInt(r.published, 10),
    }));
  }

  async getLocalitiesStats(): Promise<{ localityId: string; localityName: string; count: number; published: number }[]> {
    return this.getLocalitiesStatsAsync();
  }

  async getLocalitiesStatsAsync(): Promise<{ localityId: string; localityName: string; count: number; published: number }[]> {
    const res = await this.pool.query(`
      SELECT
        locality_id,
        locality_name,
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'PUBLISHED') as published
      FROM places
      GROUP BY locality_id, locality_name
    `);

    return res.rows.map((r) => ({
      localityId: r.locality_id,
      localityName: r.locality_name,
      count: parseInt(r.total, 10),
      published: parseInt(r.published, 10),
    }));
  }

  async getSourcesStats(): Promise<{ sourceId: string; count: number }[]> {
    return this.getSourcesStatsAsync();
  }

  async getSourcesStatsAsync(): Promise<{ sourceId: string; count: number }[]> {
    const res = await this.pool.query(`
      SELECT source_id, COUNT(*) as count
      FROM place_sources
      GROUP BY source_id
    `);

    return res.rows.map((r) => ({
      sourceId: r.source_id,
      count: parseInt(r.count, 10),
    }));
  }

  async getDashboardMetrics(): Promise<AdminDashboardMetrics> {
    return this.getDashboardMetricsAsync();
  }

  async getDashboardMetricsAsync(): Promise<AdminDashboardMetrics> {
    const totalRes = await this.pool.query(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'PUBLISHED') as published,
        COUNT(*) FILTER (WHERE status = 'DRAFT') as draft,
        COUNT(*) FILTER (WHERE status = 'FLAGGED') as flagged,
        COUNT(*) FILTER (WHERE status = 'ARCHIVED') as archived,
        COUNT(*) FILTER (WHERE is_verified = TRUE) as verified
      FROM places
    `);

    const r = totalRes.rows[0];
    const total = parseInt(r.total, 10);
    const verified = parseInt(r.verified, 10);

    const categories = await this.getCategoriesStatsAsync();
    const localities = await this.getLocalitiesStatsAsync();
    const sources = await this.getSourcesStatsAsync();
    const duplicates = await this.findDuplicatesAsync();
    const auditLogs = await this.getAuditLogsAsync('all', 12);

    return {
      totalPlaces: total,
      publishedCount: parseInt(r.published, 10),
      draftCount: parseInt(r.draft, 10),
      flaggedCount: parseInt(r.flagged, 10),
      archivedCount: parseInt(r.archived, 10),
      verifiedCount: verified,
      unverifiedCount: total - verified,
      placesByCategory: categories,
      placesByLocality: localities,
      sourcesDistribution: sources,
      potentialDuplicatesCount: duplicates.length,
      recentAuditLogs: auditLogs,
    };
  }

  async getPublicPlaces(filters?: PublicPlaceFilters): Promise<Place[]> {
    return this.getPublicPlacesAsync(filters);
  }

  async getPublicPlacesAsync(filters?: PublicPlaceFilters): Promise<Place[]> {
    const result = await this.queryPublicPlaces(filters);
    return result.places;
  }

  async getPublicPlacesPage(
    filters: PublicPlaceFilters | undefined,
    page: number,
    limit: number
  ): Promise<PublicPlacePage> {
    return this.queryPublicPlaces(filters, { page, limit });
  }

  private async queryPublicPlaces(
    filters?: PublicPlaceFilters,
    pagination?: { page: number; limit: number }
  ): Promise<PublicPlacePage> {
    const conditions = ["p.status = 'PUBLISHED'"];
    const values: (string | number)[] = [];
    let idx = 1;

    conditions.push(`p.latitude BETWEEN $${idx} AND $${idx + 1}`);
    values.push(LA_LIBERTAD_BOUNDS.minLat, LA_LIBERTAD_BOUNDS.maxLat);
    idx += 2;
    conditions.push(`p.longitude BETWEEN $${idx} AND $${idx + 1}`);
    values.push(LA_LIBERTAD_BOUNDS.minLng, LA_LIBERTAD_BOUNDS.maxLng);
    idx += 2;

    if (filters?.localityId && filters.localityId !== 'todas') {
      conditions.push(`LOWER(p.locality_id) = $${idx}`);
      values.push(filters.localityId.toLowerCase().trim());
      idx++;
    }

    if (filters?.category && filters.category !== 'todas') {
      conditions.push(`(
        LOWER(p.category) = $${idx} OR
        LOWER(COALESCE(p.subcategory, '')) LIKE '%' || $${idx} || '%'
      )`);
      values.push(filters.category.toLowerCase().trim());
      idx++;
    }

    if (filters?.search) {
      const q = `%${filters.search.toLowerCase().trim()}%`;
      conditions.push(`(
        LOWER(p.name) LIKE $${idx} OR
        LOWER(p.address) LIKE $${idx} OR
        LOWER(p.short_description) LIKE $${idx} OR
        EXISTS (
          SELECT 1
          FROM unnest(COALESCE(p.tags, ARRAY[]::TEXT[])) AS place_tag(tag)
          WHERE LOWER(place_tag.tag) LIKE $${idx}
        )
      )`);
      values.push(q);
      idx++;
    }

    const queryValues: (string | number)[] = [...values];
    const paginationSql = pagination
      ? `LIMIT $${idx} OFFSET $${idx + 1}`
      : '';
    const totalCountSql = pagination
      ? 'COUNT(*) OVER() AS total_count,'
      : '';
    if (pagination) {
      queryValues.push(pagination.limit, (pagination.page - 1) * pagination.limit);
    }

    const query = `
      SELECT p.*,
        ${totalCountSql}
        COALESCE(img.images_json, '[]') as images_json,
        COALESCE(src.sources_json, '[]') as sources_json,
        COALESCE(hrs.hours_json, '[]') as hours_json
      FROM places p
      LEFT JOIN LATERAL (
        SELECT json_agg(to_jsonb(img) ORDER BY img.order_index ASC, img.id ASC) as images_json
        FROM place_images img
        WHERE img.place_id = p.id
      ) img ON TRUE
      LEFT JOIN LATERAL (
        SELECT json_agg(to_jsonb(src) ORDER BY src.source_id) as sources_json
        FROM place_sources src
        WHERE src.place_id = p.id
      ) src ON TRUE
      LEFT JOIN LATERAL (
        SELECT json_agg(to_jsonb(hrs) ORDER BY hrs.day_of_week) as hours_json
        FROM place_opening_hours hrs
        WHERE hrs.place_id = p.id
      ) hrs ON TRUE
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.name COLLATE "C" ASC, p.id COLLATE "C" ASC
      ${paginationSql}
    `;

    const res = await this.pool.query(query, queryValues);
    let total = res.rows.length;

    if (pagination) {
      if (res.rows.length > 0) {
        total = Number(res.rows[0].total_count);
      } else {
        const countRes = await this.pool.query(
          `SELECT COUNT(*) AS total FROM places p WHERE ${conditions.join(' AND ')}`,
          values
        );
        total = Number(countRes.rows[0].total);
      }
    }

    const places = res.rows
      .map((row) => {
        const images: PlaceImage[] = (row.images_json || []).map((img: any) => ({
          id: img.id,
          url: img.url,
          caption: img.caption || undefined,
          author: img.author || undefined,
          license: img.license || undefined,
          isCover: Boolean(img.is_cover),
        }));

        const sources: PlaceSource[] = (row.sources_json || []).map((s: any) => ({
          placeId: s.place_id,
          sourceId: s.source_id,
          externalId: s.external_id,
          rawDataRef: s.raw_data_ref || undefined,
          lastSyncedAt: s.last_synced_at ? new Date(s.last_synced_at).toISOString() : new Date().toISOString(),
        }));

        const hours: PlaceOpeningHours[] = (row.hours_json || []).map((h: any) => ({
          dayOfWeek: h.day_of_week,
          openTime: h.open_time,
          closeTime: h.close_time,
          isClosed: Boolean(h.is_closed),
        }));

        return this.mapRowToPlace(row, images, sources, hours);
      })
      .filter((p) => isWithinLaLibertad(p.coordinates));

    return { places, total };
  }

  async isImageUrlInUse(urlOrKey: string): Promise<boolean> {
    const needle = urlOrKey.trim();
    if (!needle) return false;
    const isScopedKey = needle.startsWith('places/');
    const res = isScopedKey
      ? await this.pool.query(
          'SELECT 1 FROM place_images WHERE url = $1 OR RIGHT(url, LENGTH($2)) = $2 LIMIT 1',
          [needle, `/${needle}`]
        )
      : await this.pool.query(
          'SELECT 1 FROM place_images WHERE url = $1 LIMIT 1',
          [needle]
        );
    return res.rows.length > 0;
  }
}

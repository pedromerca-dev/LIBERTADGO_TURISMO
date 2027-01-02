/**
 * Memory Adapter Implementation of IAuthRepository and ICreatorsRepository
 * Used in local development or test suites when PostgreSQL (DATABASE_URL) is not provisioned.
 * Implements the exact same interface contracts, relationships, and constraints.
 */

import {
  IAuthRepository,
  ICreatorsRepository,
  VideoFilterOptions,
  AdminModerationQueueFilters,
  AdminModerationQueueResult,
  AdminCreatorFilters,
  AdminCreatorsQueryResult,
  AdminCreatorSortBy,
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
  VideoPlace,
  SavedVideo,
  VideoExternalMetrics,
} from '../../types/creators.ts';
import { Place } from '../../types/catalog.ts';
import { AdminPlaceRecord, CreatorAuditEntry } from '../../types/adminCatalog.ts';
import { getPlacesByIdsMap } from './placeRepository.ts';

function toCatalogPlace(place: AdminPlaceRecord): Place {
  const { createdBy: _createdBy, updatedBy: _updatedBy, ...rest } = place;
  return rest;
}

export class MemoryCreatorsRepository implements IAuthRepository, ICreatorsRepository {
  private users: Map<string, User> = new Map();
  private creatorProfiles: Map<string, CreatorProfile> = new Map(); // key: creatorProfileId
  private videoSubmissions: Map<string, VideoSubmission> = new Map();
  private videoPlaces: Map<string, VideoPlace> = new Map();
  private moderationLogs: VideoModerationLog[] = [];
  private creatorAuditLogs: CreatorAuditEntry[] = [];
  private savedVideos: Map<string, SavedVideo> = new Map(); // key: `${userId}_${videoId}`

  private syncCreatorApprovedVideoCount(creatorProfileId: string | null | undefined): void {
    if (!creatorProfileId) return;
    const profile = this.creatorProfiles.get(creatorProfileId);
    if (!profile) return;
    let count = 0;
    for (const sub of this.videoSubmissions.values()) {
      if (sub.creatorProfileId === creatorProfileId && sub.status === 'APPROVED') {
        count += 1;
      }
    }
    profile.totalApprovedVideos = count;
    profile.updatedAt = new Date().toISOString();
  }

  // --- IAuthRepository ---

  async findUserByEmail(email: string): Promise<User | null> {
    const normalized = email.toLowerCase().trim();
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === normalized) {
        return { ...user };
      }
    }
    return null;
  }

  async findUserById(id: string): Promise<User | null> {
    const user = this.users.get(id);
    return user ? { ...user } : null;
  }

  async createUser(data: {
    email: string;
    passwordHash: string;
    name: string;
    role?: 'USER' | 'ADMIN';
    avatarUrl?: string | null;
  }): Promise<User> {
    const id = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();
    const newUser: User = {
      id,
      email: data.email.toLowerCase().trim(),
      passwordHash: data.passwordHash,
      name: data.name,
      avatarUrl: data.avatarUrl || null,
      role: data.role || 'USER',
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(id, newUser);
    return { ...newUser };
  }

  async countUsers(): Promise<number> {
    return this.users.size;
  }

  async listUsers(): Promise<Omit<User, 'passwordHash'>[]> {
    return Array.from(this.users.values()).map(({ passwordHash, ...rest }) => ({ ...rest }));
  }

  // --- ICreatorsRepository ---

  async findSubmissionById(id: string): Promise<VideoSubmission | null> {
    const sub = this.videoSubmissions.get(id);
    return sub ? { ...sub } : null;
  }

  async findSubmissionByPlatformAndExternalId(
    platform: VideoPlatform,
    externalVideoId: string
  ): Promise<VideoSubmission | null> {
    for (const sub of this.videoSubmissions.values()) {
      if (sub.platform === platform && sub.externalVideoId === externalVideoId) {
        return { ...sub };
      }
    }
    return null;
  }

  async createSubmission(
    data: {
      userId: string ;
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
    if (
      data.creatorProfileId &&
      !this.creatorProfiles.has(data.creatorProfileId)
    ) {
      throw new Error('El perfil del creador no existe');
    }
    const id = `vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();

    const submission: VideoSubmission = {
      ...data,
      id,
      creatorProfileId: data.creatorProfileId || null,
      thumbnailUrl: data.thumbnailUrl || null,
      description: data.description || null,
      localityId: data.localityId || null,
      status: data.status || 'PENDING',
      externalCreatorHandle: data.externalCreatorHandle || null,
      externalCreatorDisplayName: data.externalCreatorDisplayName || null,
      externalCreatorAvatarUrl: data.externalCreatorAvatarUrl || null,
      moderationNotes: null,
      moderatedBy: data.status === 'APPROVED' ? data.userId : null,
      moderatedAt: data.status === 'APPROVED' ? now : null,
      internalViewsCount: 0,
      internalSavesCount: 0,
      externalMetrics: data.externalCreatorHandle || data.externalCreatorDisplayName ? {
        creatorHandle: data.externalCreatorHandle,
        creatorDisplayName: data.externalCreatorDisplayName,
        creatorAvatarUrl: data.externalCreatorAvatarUrl,
      } : null,
      createdAt: now,
      updatedAt: now,
    };

    // Validate primaryPlaceId upfront before mutating state
    const uniquePlaceIds = Array.from(new Set(placeIds || []));
    if (primaryPlaceId && uniquePlaceIds.length > 0 && !uniquePlaceIds.includes(primaryPlaceId)) {
      throw new Error('primaryPlaceId must be one of the associated placeIds');
    }

    this.videoSubmissions.set(id, submission);

    // Associate places
    if (uniquePlaceIds.length > 0) {
      await this.associatePlaces(id, uniquePlaceIds, primaryPlaceId);
    }

    if (audit) {
      await this.addModerationLog({
        videoId: id,
        adminUserId: audit.adminUserId,
        adminName: audit.adminName,
        action: audit.action || 'CREATE',
        previousStatus: audit.previousStatus ?? null,
        newStatus: audit.newStatus,
        reason: audit.reason || null,
        internalNotes: audit.internalNotes || null,
        changedFields: audit.changedFields || null,
      });
    }

    if (submission.creatorProfileId) {
      this.syncCreatorApprovedVideoCount(submission.creatorProfileId);
    }

    return { ...submission };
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
    const sub = this.videoSubmissions.get(id);
    if (!sub) return null;
        // Validar que el nuevo perfil del creador exista
        if (
          data.creatorProfileId !== undefined &&
          data.creatorProfileId !== null &&
          !this.creatorProfiles.has(data.creatorProfileId)
        ) {
          throw new Error('El perfil del creador no existe');
        }

    // Validate primaryPlaceId against placeIds or existing places before mutating
    if (placeIds !== undefined) {
      const uniqueIds = Array.from(new Set(placeIds));
      if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
        if (uniqueIds.length > 0 && !uniqueIds.includes(primaryPlaceId)) {
          throw new Error('primaryPlaceId must be one of the associated placeIds');
        }
      }
    } else if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
      const currentPlaces = await this.getPlacesForVideo(id);
      if (!currentPlaces.some((p) => p.id === primaryPlaceId)) {
        throw new Error('primaryPlaceId must be one of the associated placeIds');
      }
    }

    const updated: VideoSubmission = {
      ...sub,
      title: data.title ?? sub.title,
      description: data.description !== undefined ? data.description : sub.description,
      contentType: data.contentType ?? sub.contentType,
      category: data.category ?? sub.category,
      localityId: data.localityId !== undefined ? data.localityId : sub.localityId,
      thumbnailUrl: data.thumbnailUrl !== undefined ? data.thumbnailUrl : sub.thumbnailUrl,
      creatorProfileId: data.creatorProfileId !== undefined ? data.creatorProfileId : sub.creatorProfileId,
      status: data.status ?? sub.status,
      externalCreatorHandle: data.externalCreatorHandle !== undefined ? data.externalCreatorHandle : sub.externalCreatorHandle,
      externalCreatorDisplayName: data.externalCreatorDisplayName !== undefined ? data.externalCreatorDisplayName : sub.externalCreatorDisplayName,
      externalCreatorAvatarUrl: data.externalCreatorAvatarUrl !== undefined ? data.externalCreatorAvatarUrl : sub.externalCreatorAvatarUrl,
      externalMetrics:
        data.externalCreatorHandle !== undefined ||
        data.externalCreatorDisplayName !== undefined ||
        data.externalCreatorAvatarUrl !== undefined ||
        data.externalMetrics !== undefined
          ? {
              ...(sub.externalMetrics || {}),
              ...(data.externalMetrics !== undefined ? data.externalMetrics : {}),
              ...(data.externalCreatorHandle !== undefined ? { creatorHandle: data.externalCreatorHandle } : {}),
              ...(data.externalCreatorDisplayName !== undefined ? { creatorDisplayName: data.externalCreatorDisplayName } : {}),
              ...(data.externalCreatorAvatarUrl !== undefined ? { creatorAvatarUrl: data.externalCreatorAvatarUrl } : {}),
            }
          : sub.externalMetrics,
      updatedAt: new Date().toISOString(),
    };

    this.videoSubmissions.set(id, updated);

    if (placeIds !== undefined && Array.isArray(placeIds)) {
      const uniquePlaceIds = Array.from(new Set(placeIds));
      let effectivePrimaryId: string | null = null;

      if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
        effectivePrimaryId = primaryPlaceId;
      } else {
        // Find existing primary place
        const currentPlaces = Array.from(this.videoPlaces.values()).filter((vp) => vp.videoId === id);
        const existingPrimary = currentPlaces.find((vp) => vp.isPrimary)?.placeId;
        if (existingPrimary && uniquePlaceIds.includes(existingPrimary)) {
          effectivePrimaryId = existingPrimary;
        } else {
          effectivePrimaryId = uniquePlaceIds.length > 0 ? uniquePlaceIds[0] : null;
        }
      }

      await this.associatePlaces(id, uniquePlaceIds, effectivePrimaryId);
    } else if (primaryPlaceId !== undefined && primaryPlaceId !== null) {
      for (const vp of this.videoPlaces.values()) {
        if (vp.videoId === id) {
          vp.isPrimary = vp.placeId === primaryPlaceId;
        }
      }
    }

    if (audit) {
      await this.addModerationLog({
        videoId: id,
        adminUserId: audit.adminUserId,
        adminName: audit.adminName,
        action: audit.action || 'UPDATE',
        previousStatus: audit.previousStatus ?? sub.status,
        newStatus: audit.newStatus ?? (data.status ?? sub.status),
        reason: audit.reason || null,
        internalNotes: audit.internalNotes || null,
        changedFields: audit.changedFields || null,
      });
    }

    const statusChanged = data.status !== undefined && data.status !== sub.status;
    const creatorChanged =
      data.creatorProfileId !== undefined && data.creatorProfileId !== sub.creatorProfileId;
    if (statusChanged || creatorChanged) {
      const affectedCreatorIds = new Set<string>();
      if (sub.creatorProfileId) affectedCreatorIds.add(sub.creatorProfileId);
      if (updated.creatorProfileId) affectedCreatorIds.add(updated.creatorProfileId);
      for (const cpId of affectedCreatorIds) {
        this.syncCreatorApprovedVideoCount(cpId);
      }
    }

    return { ...updated };
  }

  async updateSubmissionStatus(
    id: string,
    status: ModerationStatus,
    notes?: string | null,
    adminUserId?: string,
    audit?: ModerationAuditPayload,
    placeIds?: string[]
  ): Promise<VideoSubmission | null> {
    const sub = this.videoSubmissions.get(id);
    if (!sub) return null;

    const prevStatus = sub.status;
    const updated: VideoSubmission = {
      ...sub,
      status,
      moderationNotes: notes || null,
      moderatedBy: adminUserId || null,
      moderatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.videoSubmissions.set(id, updated);

    if (placeIds && Array.isArray(placeIds)) {
      await this.associatePlaces(id, placeIds);
    }

    if (audit) {
      await this.addModerationLog({
        videoId: id,
        adminUserId: audit.adminUserId,
        adminName: audit.adminName,
        action: audit.action || (status === 'APPROVED' ? 'APPROVE' : status === 'REJECTED' ? 'REJECT' : status === 'OBSERVED' ? 'OBSERVE' : status === 'HIDDEN' ? 'HIDE' : 'UPDATE'),
        previousStatus: audit.previousStatus ?? prevStatus,
        newStatus: audit.newStatus ?? status,
        reason: audit.reason || null,
        internalNotes: audit.internalNotes || null,
        changedFields: audit.changedFields || null,
      });
    }

    if (sub.creatorProfileId && prevStatus !== status) {
      this.syncCreatorApprovedVideoCount(sub.creatorProfileId);
    }

    return { ...updated };
  }

  async listApprovedVideos(
    filters: VideoFilterOptions = {}
  ): Promise<{ videos: (VideoSubmission & { places: Place[] })[]; total: number }> {
    let list = Array.from(this.videoSubmissions.values()).filter(
      (v) => v.status === 'APPROVED'
    );

    if (filters.localityId && filters.localityId !== 'todas') {
      const loc = filters.localityId.toLowerCase();
      list = list.filter((v) => v.localityId?.toLowerCase() === loc);
    }

    if (filters.category && filters.category !== 'todas') {
      const cat = filters.category.toLowerCase();
      list = list.filter((v) => v.category.toLowerCase() === cat);
    }

    if (filters.contentType) {
      list = list.filter((v) => v.contentType === filters.contentType);
    }

    if (filters.platform) {
      list = list.filter((v) => v.platform === filters.platform);
    }

    if (filters.q) {
      const q = filters.q.toLowerCase().trim();
      list = list.filter(
        (v) =>
          v.title.toLowerCase().includes(q) ||
          (v.description && v.description.toLowerCase().includes(q))
      );
    }

    if (filters.placeId) {
      const placeId = filters.placeId;
      const matchingVideoIds = new Set(
        Array.from(this.videoPlaces.values())
          .filter((vp) => vp.placeId === placeId)
          .map((vp) => vp.videoId)
      );
      list = list.filter((v) => matchingVideoIds.has(v.id));
    }

    // Sort newest first
    list.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    const total = list.length;
    const page = Math.max(1, filters.page || 1);
    const limit = Math.min(50, Math.max(1, filters.limit || 20));
    const start = (page - 1) * limit;
    const paginated = list.slice(start, start + limit);

    const videosWithPlaces = await Promise.all(
      paginated.map(async (v) => {
        const places = await this.getPlacesForVideo(v.id);
        const creatorProfile = v.creatorProfileId
          ? this.creatorProfiles.get(v.creatorProfileId) || null
          : (v.userId ? Array.from(this.creatorProfiles.values()).find((cp) => cp.userId === v.userId) || null : null);
        const user = this.users.get(v.userId);

        return {
          ...v,
          creatorDisplayName: creatorProfile?.displayName || null,
          creatorHandle: creatorProfile?.handle || null,
          creatorAvatarUrl: creatorProfile?.avatarUrl || null,
          tiktokFollowers: creatorProfile?.tiktokFollowers ?? null,
          instagramFollowers: creatorProfile?.instagramFollowers ?? null,
          youtubeSubscribers: creatorProfile?.youtubeSubscribers ?? null,
          audienceUpdatedAt: creatorProfile?.audienceUpdatedAt ?? null,
          externalCreatorHandle: v.externalCreatorHandle || (v.externalMetrics as any)?.creatorHandle || null,
          externalCreatorDisplayName: v.externalCreatorDisplayName || (v.externalMetrics as any)?.creatorDisplayName || null,
          externalCreatorAvatarUrl: v.externalCreatorAvatarUrl || (v.externalMetrics as any)?.creatorAvatarUrl || null,
          userName: user?.name || null,
          places,
        };
      })
    );

    return { videos: videosWithPlaces, total };
  }

  async listSubmissionsByUser(userId: string): Promise<VideoSubmission[]> {
    const list = Array.from(this.videoSubmissions.values())
      .filter((v) => v.userId === userId)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    return list.map((v) => ({ ...v }));
  }

 async listSubmissionsByCreatorProfileId(
  creatorProfileId: string
): Promise<VideoSubmission[]> {
  const list = Array.from(this.videoSubmissions.values())
    .filter(
      (video) => video.creatorProfileId === creatorProfileId
    )
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() -
        new Date(a.createdAt).getTime()
    );

  return list.map((video) => ({ ...video }));
}

  async listModerationQueue(
    status: ModerationStatus = 'PENDING'
  ): Promise<VideoSubmission[]> {
    const list = Array.from(this.videoSubmissions.values())
      .filter((v) => v.status === status)
      .sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
    return list.map((v) => {
      const creatorProfile = v.creatorProfileId
        ? this.creatorProfiles.get(v.creatorProfileId) || null
        : null;
      return {
        ...v,
        creatorDisplayName: creatorProfile?.displayName || null,
        creatorHandle: creatorProfile?.handle || null,
        creatorAvatarUrl: creatorProfile?.avatarUrl || null,
        externalCreatorHandle:
          v.externalCreatorHandle || (v.externalMetrics as any)?.creatorHandle || null,
        externalCreatorDisplayName:
          v.externalCreatorDisplayName || (v.externalMetrics as any)?.creatorDisplayName || null,
        externalCreatorAvatarUrl:
          v.externalCreatorAvatarUrl || (v.externalMetrics as any)?.creatorAvatarUrl || null,
      };
    });
  }

  async queryModerationQueue(
    filters: AdminModerationQueueFilters = {}
  ): Promise<AdminModerationQueueResult> {
    const validStatuses: ModerationStatus[] = ['PENDING', 'APPROVED', 'OBSERVED', 'REJECTED', 'HIDDEN'];
    const allItems = Array.from(this.videoSubmissions.values());

    const countsByStatus: Record<ModerationStatus | 'ALL', number> = {
      ALL: allItems.length,
      PENDING: 0,
      APPROVED: 0,
      OBSERVED: 0,
      REJECTED: 0,
      HIDDEN: 0,
    };
    for (const item of allItems) {
      countsByStatus[item.status] += 1;
    }

    const enriched = allItems.map((v) => {
      const creatorProfile = v.creatorProfileId
        ? this.creatorProfiles.get(v.creatorProfileId) || null
        : null;
      return {
        ...v,
        creatorDisplayName: creatorProfile?.displayName || null,
        creatorHandle: creatorProfile?.handle || null,
        creatorAvatarUrl: creatorProfile?.avatarUrl || null,
        externalCreatorHandle:
          v.externalCreatorHandle || (v.externalMetrics as any)?.creatorHandle || null,
        externalCreatorDisplayName:
          v.externalCreatorDisplayName || (v.externalMetrics as any)?.creatorDisplayName || null,
        externalCreatorAvatarUrl:
          v.externalCreatorAvatarUrl || (v.externalMetrics as any)?.creatorAvatarUrl || null,
      };
    });

    const filtered = enriched.filter((v) => {
      if (filters.status && filters.status !== 'ALL' && validStatuses.includes(filters.status)) {
        if (v.status !== filters.status) return false;
      }
      if (filters.platform && filters.platform !== 'ALL') {
        if (v.platform.toLowerCase() !== filters.platform.trim().toLowerCase()) return false;
      }
      if (filters.localityId && filters.localityId !== 'ALL') {
        if ((v.localityId || '').toLowerCase() !== filters.localityId.trim().toLowerCase()) return false;
      }
      if (filters.category && filters.category !== 'ALL') {
        if ((v.category || '').toLowerCase() !== filters.category.trim().toLowerCase()) return false;
      }
      if (filters.hasCreator === 'linked' && !v.creatorProfileId) return false;
      if (filters.hasCreator === 'external' && v.creatorProfileId) return false;
      if (filters.hasThumbnail === 'with' && (!v.thumbnailUrl || !v.thumbnailUrl.trim())) return false;
      if (filters.hasThumbnail === 'without' && v.thumbnailUrl && v.thumbnailUrl.trim()) return false;
      if (filters.q && filters.q.trim().length > 0) {
        const q = filters.q.trim().toLowerCase();
        const qNoAt = q.replace(/^@+/, '');
        if (qNoAt.length > 0) {
          const match =
            v.title.toLowerCase().includes(q) ||
            (v.description || '').toLowerCase().includes(q) ||
            v.id.toLowerCase().includes(q) ||
            v.externalVideoId.toLowerCase().includes(q) ||
            (v.creatorHandle || '').toLowerCase().includes(qNoAt) ||
            (v.creatorDisplayName || '').toLowerCase().includes(q) ||
            (v.externalCreatorHandle || '').toLowerCase().includes(qNoAt) ||
            (v.externalCreatorDisplayName || '').toLowerCase().includes(q);
          if (!match) return false;
        }
      }
      return true;
    });

    filtered.sort((a, b) => {
      const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    const page = Math.max(1, Math.floor(Number(filters.page) || 1));
    const limit = Math.min(50, Math.max(1, Math.floor(Number(filters.limit) || 12)));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const offset = (page - 1) * limit;

    return {
      videos: filtered.slice(offset, offset + limit),
      total,
      page,
      limit,
      totalPages,
      countsByStatus,
    };
  }

  async addModerationLog(log: {
    videoId: string;
    adminUserId: string;
    adminName: string;
    action?: ModerationActionType;
    previousStatus?: ModerationStatus | null;
    newStatus: ModerationStatus;
    reason?: string | null;
    internalNotes?: string | null;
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
    const newLog: VideoModerationLog = {
      id,
      videoId: log.videoId,
      adminUserId: log.adminUserId,
      adminName: log.adminName,
      action,
      previousStatus: log.previousStatus === undefined ? null : log.previousStatus,
      newStatus: log.newStatus,
      reason: log.reason || null,
      internalNotes: log.internalNotes || null,
      changedFields: log.changedFields || null,
      createdAt: new Date().toISOString(),
    };
    this.moderationLogs.unshift(newLog);
    return { ...newLog };
  }

  async getModerationLogs(videoId: string): Promise<VideoModerationLog[]> {
    return this.moderationLogs
      .filter((l) => l.videoId === videoId)
      .map((l) => ({ ...l }));
  }

  async getAllModerationLogs(limit: number = 100): Promise<VideoModerationLog[]> {
    return this.moderationLogs.slice(0, limit).map((l) => {
      const v = this.videoSubmissions.get(l.videoId);
      return {
        ...l,
        videoTitle: v?.title || null,
        videoPlatform: v?.platform || null,
      };
    });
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
      createdAt: new Date().toISOString(),
    };
    this.creatorAuditLogs.unshift(record);
    return { ...record };
  }

  async getCreatorAuditLogs(creatorId?: string, limit: number = 50): Promise<CreatorAuditEntry[]> {
    let list = this.creatorAuditLogs;
    if (creatorId && creatorId !== 'all') {
      list = list.filter((l) => l.creatorId === creatorId);
    }
    return list.slice(0, limit).map((l) => ({ ...l }));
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

    // Remove previous associations
    for (const [k, vp] of this.videoPlaces.entries()) {
      if (vp.videoId === videoId) {
        this.videoPlaces.delete(k);
      }
    }

    uniquePlaceIds.forEach((pId) => {
      const isPrimary = effectivePrimaryId === pId;
      const id = `vp_${videoId}_${pId}`;
      this.videoPlaces.set(id, {
        id,
        videoId,
        placeId: pId,
        isPrimary,
        createdAt: new Date().toISOString(),
      });
    });
  }

  async getPlacesForVideo(videoId: string): Promise<Place[]> {
    const pIds = Array.from(this.videoPlaces.values())
      .filter((vp) => vp.videoId === videoId)
      .sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0))
      .map((vp) => vp.placeId);

    const placesMap = await getPlacesByIdsMap(pIds);
    return pIds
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
    const videoIdSet = new Set(videoIds);
    const matchingLinks = Array.from(this.videoPlaces.values())
      .filter((vp) => videoIdSet.has(vp.videoId))
      .sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0));

    const placesMap = await getPlacesByIdsMap(matchingLinks.map((vp) => vp.placeId));
    for (const vp of matchingLinks) {
      const place = placesMap.get(vp.placeId);
      if (place && map[vp.videoId]) {
        map[vp.videoId].push(toCatalogPlace(place));
      }
    }
    return map;
  }

  async getVideosForPlace(placeId: string): Promise<VideoSubmission[]> {
    const videoIds = new Set(
      Array.from(this.videoPlaces.values())
        .filter((vp) => vp.placeId === placeId)
        .map((vp) => vp.videoId)
    );

    const matching = Array.from(this.videoSubmissions.values())
      .filter((v) => videoIds.has(v.id) && v.status === 'APPROVED')
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );

    return Promise.all(
      matching.map(async (v) => {
        const places = await this.getPlacesForVideo(v.id);
        const creatorProfile = v.creatorProfileId
        ? this.creatorProfiles.get(v.creatorProfileId) || null
         : null;
        const user = this.users.get(v.userId);

        return {
          ...v,
          creatorDisplayName: creatorProfile?.displayName || null,
          creatorHandle: creatorProfile?.handle || null,
          creatorAvatarUrl: creatorProfile?.avatarUrl || null,
          tiktokFollowers: creatorProfile?.tiktokFollowers ?? null,
          instagramFollowers: creatorProfile?.instagramFollowers ?? null,
          youtubeSubscribers: creatorProfile?.youtubeSubscribers ?? null,
          audienceUpdatedAt: creatorProfile?.audienceUpdatedAt ?? null,
          externalCreatorHandle: v.externalCreatorHandle || (v.externalMetrics as any)?.creatorHandle || null,
          externalCreatorDisplayName: v.externalCreatorDisplayName || (v.externalMetrics as any)?.creatorDisplayName || null,
          externalCreatorAvatarUrl: v.externalCreatorAvatarUrl || (v.externalMetrics as any)?.creatorAvatarUrl || null,
          userName: user?.name || null,
          places,
        };
      })
    );
  }

  async findCreatorProfileByUserId(userId: string): Promise<CreatorProfile | null> {
    const profile = Array.from(this.creatorProfiles.values())
      .find((item) => item.userId === userId);

    return profile ? { ...profile } : null;
  }

  async findCreatorProfileById(id: string): Promise<CreatorProfile | null> {
    const profile = this.creatorProfiles.get(id);
    return profile ? { ...profile } : null;
  }

  async findCreatorProfileByHandle(handle: string): Promise<CreatorProfile | null> {
    const normalizedHandle = handle.toLowerCase().trim();

    const profile = Array.from(this.creatorProfiles.values())
      .find((item) => item.handle.toLowerCase() === normalizedHandle);

    return profile ? { ...profile } : null;
  }

  // Crear o actualizar un perfil vinculado a una cuenta de usuario.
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
    const existing = Array.from(this.creatorProfiles.values())
      .find((profile) => profile.userId === data.userId);

    const profile = await this.createOrUpdateProfile(
      existing?.id ?? null,
      data
    );

    return profile;
  }

  // Crear un perfil independiente, sin exigir una cuenta de usuario.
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
    return this.createOrUpdateProfile(null, data);
  }

  // Actualizar un perfil existente mediante su ID.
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
    const existing = this.creatorProfiles.get(id);

    if (!existing) return null;

    return this.createOrUpdateProfile(id, {
      ...existing,
      ...data,
    });
  }

  // Método interno para centralizar validaciones y persistencia.
  private async createOrUpdateProfile(
    existingId: string | null,
    data: {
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
    }
  ): Promise<CreatorProfile> {
    const normalizedHandle = data.handle.toLowerCase().trim();

    if (!normalizedHandle) {
      throw new Error('El handle del creador es obligatorio');
    }

    const duplicateHandle = Array.from(this.creatorProfiles.values())
      .find((profile) =>
        profile.handle.toLowerCase() === normalizedHandle &&
        profile.id !== existingId
      );

    if (duplicateHandle) {
      throw new Error('Ya existe un creador con ese handle');
    }

    if (data.userId) {
      const duplicateUser = Array.from(this.creatorProfiles.values())
        .find((profile) =>
          profile.userId === data.userId &&
          profile.id !== existingId
        );

      if (duplicateUser) {
        throw new Error('Este usuario ya tiene un perfil de creador');
      }
    }

    const existing = existingId
      ? this.creatorProfiles.get(existingId)
      : undefined;

    const now = new Date().toISOString();

    const validateAudience = (val: number | null | undefined, label: string): void => {
      if (val === undefined || val === null) return;
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
        throw new Error(`${label} debe ser un número entero mayor o igual a 0`);
      }
    };
    validateAudience(data.tiktokFollowers, 'Seguidores de TikTok');
    validateAudience(data.instagramFollowers, 'Seguidores de Instagram');
    validateAudience(data.youtubeSubscribers, 'Suscriptores de YouTube');

    const nextTiktok =
      data.tiktokFollowers !== undefined
        ? data.tiktokFollowers
        : existing?.tiktokFollowers ?? null;
    const nextInstagram =
      data.instagramFollowers !== undefined
        ? data.instagramFollowers
        : existing?.instagramFollowers ?? null;
    const nextYoutube =
      data.youtubeSubscribers !== undefined
        ? data.youtubeSubscribers
        : existing?.youtubeSubscribers ?? null;

    const audienceChanged =
      (existing?.tiktokFollowers ?? null) !== nextTiktok ||
      (existing?.instagramFollowers ?? null) !== nextInstagram ||
      (existing?.youtubeSubscribers ?? null) !== nextYoutube;

    const nextAudienceUpdatedAt =
      data.audienceUpdatedAt !== undefined
        ? data.audienceUpdatedAt
        : audienceChanged
          ? nextTiktok !== null || nextInstagram !== null || nextYoutube !== null
            ? now
            : null
          : existing?.audienceUpdatedAt ?? null;

    const profile: CreatorProfile = {
      id: existing?.id ??
        `cp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
      userId: data.userId ?? null,
      handle: normalizedHandle,
      displayName: data.displayName,
      bio: data.bio ?? null,
      avatarUrl: data.avatarUrl ?? null,
      primaryPlatform: data.primaryPlatform,
      tiktokUrl: data.tiktokUrl ?? null,
      instagramUrl: data.instagramUrl ?? null,
      youtubeUrl: data.youtubeUrl ?? null,
      tiktokFollowers: nextTiktok,
      instagramFollowers: nextInstagram,
      youtubeSubscribers: nextYoutube,
      audienceUpdatedAt: nextAudienceUpdatedAt,
      isPublic: data.isPublic,
      isVerified: data.isVerified ?? existing?.isVerified ?? false,
      totalApprovedVideos: existing?.totalApprovedVideos ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.creatorProfiles.set(profile.id, profile);

    return { ...profile };
  }


  async listPublicCreators(): Promise<CreatorProfile[]> {
    return Array.from(this.creatorProfiles.values())
      .filter((c) => c.isPublic)
      .sort((a, b) => b.totalApprovedVideos - a.totalApprovedVideos);
  }

  async listAllCreators(): Promise<CreatorProfile[]> {
    return Array.from(this.creatorProfiles.values())
      .sort((a, b) => b.totalApprovedVideos - a.totalApprovedVideos);
  }

  async queryAdminCreators(filters: AdminCreatorFilters = {}): Promise<AdminCreatorsQueryResult> {
    const all = Array.from(this.creatorProfiles.values());
    const page = Math.max(1, Math.floor(Number(filters.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(filters.limit) || 12)));

    const summary = {
      total: all.length,
      publicCount: all.filter((c) => c.isPublic).length,
      hiddenCount: all.filter((c) => !c.isPublic).length,
      verifiedCount: all.filter((c) => c.isVerified).length,
      linkedUserCount: all.filter((c) => Boolean(c.userId)).length,
      withApprovedVideosCount: all.filter((c) => c.totalApprovedVideos > 0).length,
      withoutAvatarCount: all.filter((c) => !c.avatarUrl || !c.avatarUrl.trim()).length,
    };

    let filtered = all;

    const rawQ = filters.q?.trim().toLowerCase() || '';
    const handleTerm = rawQ.replace(/^@+/, '');
    if (rawQ && handleTerm) {
      filtered = filtered.filter(
        (c) =>
          c.handle.toLowerCase().includes(handleTerm) ||
          c.displayName.toLowerCase().includes(rawQ) ||
          (c.bio ? c.bio.toLowerCase().includes(rawQ) : false)
      );
    }

    if (filters.platform && filters.platform !== 'ALL') {
      filtered = filtered.filter((c) => c.primaryPlatform === filters.platform);
    }

    if (typeof filters.isVerified === 'boolean') {
      filtered = filtered.filter((c) => c.isVerified === filters.isVerified);
    }

    if (typeof filters.isPublic === 'boolean') {
      filtered = filtered.filter((c) => c.isPublic === filters.isPublic);
    }

    if (filters.hasAvatar === 'with') {
      filtered = filtered.filter((c) => Boolean(c.avatarUrl && c.avatarUrl.trim()));
    } else if (filters.hasAvatar === 'without') {
      filtered = filtered.filter((c) => !c.avatarUrl || !c.avatarUrl.trim());
    }

    if (filters.hasUserLink === 'linked') {
      filtered = filtered.filter((c) => Boolean(c.userId));
    } else if (filters.hasUserLink === 'independent') {
      filtered = filtered.filter((c) => !c.userId);
    }

    if (filters.hasApprovedVideos === 'with') {
      filtered = filtered.filter((c) => c.totalApprovedVideos > 0);
    } else if (filters.hasApprovedVideos === 'without') {
      filtered = filtered.filter((c) => c.totalApprovedVideos === 0);
    }

    const sortBy: AdminCreatorSortBy = filters.sortBy || 'totalApprovedVideos';
    const dir = filters.sortOrder === 'asc' ? 1 : -1;

    filtered.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'displayName') {
        cmp = a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase(), 'es');
      } else if (sortBy === 'createdAt') {
        cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      } else if (sortBy === 'updatedAt') {
        cmp = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
      } else {
        cmp = a.totalApprovedVideos - b.totalApprovedVideos;
      }
      if (cmp !== 0) return cmp * dir;
      const createdCmp = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (createdCmp !== 0) return createdCmp;
      return a.id.localeCompare(b.id);
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const offset = (page - 1) * limit;
    const creators = filtered.slice(offset, offset + limit).map((c) => ({ ...c }));

    return {
      creators,
      total,
      page,
      limit,
      totalPages,
      summary,
    };
  }

  async incrementInternalViews(videoId: string): Promise<void> {
    const sub = this.videoSubmissions.get(videoId);
    if (sub) {
      sub.internalViewsCount += 1;
    }
  }

  async toggleSaveVideo(userId: string, videoId: string): Promise<{ saved: boolean }> {
    const sub = this.videoSubmissions.get(videoId);
    if (!sub) {
      throw new Error('Video no encontrado');
    }
    const key = `${userId}_${videoId}`;

    let isSaved: boolean;
    if (this.savedVideos.has(key)) {
      this.savedVideos.delete(key);
      isSaved = false;
    } else {
      this.savedVideos.set(key, {
        id: `sv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        userId,
        videoId,
        savedAt: new Date().toISOString(),
      });
      isSaved = true;
    }

    // Exact count sync: guarantees counter consistency and prevents drift/negatives
    let actualCount = 0;
    for (const sv of this.savedVideos.values()) {
      if (sv.videoId === videoId) actualCount++;
    }
    sub.internalSavesCount = actualCount;

    return { saved: isSaved };
  }

  async isSavedByUser(userId: string, videoId: string): Promise<boolean> {
    return this.savedVideos.has(`${userId}_${videoId}`);
  }

  async listSavedVideosByUser(userId: string): Promise<(VideoSubmission & { places?: Place[] })[]> {
    const userSaved = Array.from(this.savedVideos.values())
      .filter((sv) => sv.userId === userId)
      .sort((a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime());

    const result: (VideoSubmission & { places?: Place[] })[] = [];
    for (const sv of userSaved) {
      const sub = this.videoSubmissions.get(sv.videoId);
      if (sub && sub.status === 'APPROVED') {
        const places = await this.getPlacesForVideo(sub.id);
        const creatorProfile = sub.creatorProfileId
         ? this.creatorProfiles.get(sub.creatorProfileId) || null
         : null;

        result.push({
          ...sub,
          creatorDisplayName: creatorProfile?.displayName || null,
          creatorHandle: creatorProfile?.handle || null,
          creatorAvatarUrl: creatorProfile?.avatarUrl || null,
          places,
        });
      }
    }

    return result;
  }

  async getAdminMetrics(): Promise<AdminMetrics> {
    const subs = Array.from(this.videoSubmissions.values());
    return {
      totalSubmissions: subs.length,
      pendingCount: subs.filter((s) => s.status === 'PENDING').length,
      approvedCount: subs.filter((s) => s.status === 'APPROVED').length,
      observedCount: subs.filter((s) => s.status === 'OBSERVED').length,
      rejectedCount: subs.filter((s) => s.status === 'REJECTED').length,
      totalCreators: this.creatorProfiles.size,
    };
  }

  async isAvatarUrlInUse(urlOrKey: string): Promise<boolean> {
    const needle = (urlOrKey || '').trim();
    if (!needle) return false;
    const isScopedKey = needle.startsWith('avatars/');
    for (const profile of this.creatorProfiles.values()) {
      const stored = (profile.avatarUrl || '').trim();
      if (!stored) continue;
      if (stored === needle) return true;
      if (isScopedKey) {
        const cleanStored = stored.split('?')[0].split('#')[0];
        if (cleanStored.endsWith(`/${needle}`)) return true;
      }
    }
    return false;
  }

  async testConnection(): Promise<void> {
    // Memory adapter is always connected in development
    return Promise.resolve();
  }

  async close(): Promise<void> {
    this.users.clear();
    this.creatorProfiles.clear();
    this.videoSubmissions.clear();
    this.videoPlaces.clear();
    this.savedVideos.clear();
    this.moderationLogs = [];
    return Promise.resolve();
  }
}

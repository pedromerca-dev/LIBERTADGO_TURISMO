/**
 * Repository Interfaces for LibertadGO Creators & Auth Modules
 * Strict separation of concerns to allow seamless switching between PostgreSQL and testing adapters.
 */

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
import { CreatorAuditEntry } from '../../types/adminCatalog.ts';

export interface VideoFilterOptions {
  localityId?: string;
  category?: string;
  contentType?: string;
  platform?: string;
  q?: string;
  placeId?: string;
  page?: number;
  limit?: number;
}

export interface AdminModerationQueueFilters {
  status?: ModerationStatus | 'ALL';
  platform?: string;
  localityId?: string;
  category?: string;
  hasCreator?: 'all' | 'linked' | 'external';
  hasThumbnail?: 'all' | 'with' | 'without';
  q?: string;
  page?: number;
  limit?: number;
}

export interface AdminModerationQueueResult {
  videos: VideoSubmission[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  countsByStatus: Record<ModerationStatus | 'ALL', number>;
}

export type AdminCreatorSortBy = 'displayName' | 'createdAt' | 'updatedAt' | 'totalApprovedVideos';

export interface AdminCreatorFilters {
  q?: string;
  platform?: VideoPlatform | 'ALL';
  isVerified?: boolean | 'ALL';
  isPublic?: boolean | 'ALL';
  hasAvatar?: 'all' | 'with' | 'without';
  hasUserLink?: 'all' | 'linked' | 'independent';
  hasApprovedVideos?: 'all' | 'with' | 'without';
  sortBy?: AdminCreatorSortBy;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface AdminCreatorSummary {
  total: number;
  publicCount: number;
  hiddenCount: number;
  verifiedCount: number;
  linkedUserCount: number;
  withApprovedVideosCount: number;
  withoutAvatarCount: number;
}

export interface AdminCreatorsQueryResult {
  creators: CreatorProfile[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  summary: AdminCreatorSummary;
}

export class CreatorAuditUnavailableError extends Error {
  public readonly code = 'AUDIT_TABLE_MISSING';
  constructor(
    message = 'La tabla persistente de auditoría (creator_audit_logs) no está disponible en PostgreSQL. Confirma la migración 0008_creator_audit_logs.sql en Neon.'
  ) {
    super(message);
    this.name = 'CreatorAuditUnavailableError';
  }
}

export interface AdminMetrics {
  totalSubmissions: number;
  pendingCount: number;
  approvedCount: number;
  observedCount: number;
  rejectedCount: number;
  totalCreators: number;
}

export interface IAuthRepository {
  findUserByEmail(email: string): Promise<User | null>;
  findUserById(id: string): Promise<User | null>;
  createUser(data: {
    email: string;
    passwordHash: string;
    name: string;
    role?: 'USER' | 'ADMIN';
    avatarUrl?: string | null;
  }): Promise<User>;
  countUsers(): Promise<number>;
  listUsers(): Promise<Omit<User, 'passwordHash'>[]>;
}

export interface ICreatorsRepository {
  // Video Submissions
  findSubmissionById(id: string): Promise<VideoSubmission | null>;
  findSubmissionByPlatformAndExternalId(
    platform: VideoPlatform,
    externalVideoId: string
  ): Promise<VideoSubmission | null>;
  createSubmission(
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
    placeIds?: string[],
    primaryPlaceId?: string | null,
    audit?: ModerationAuditPayload
  ): Promise<VideoSubmission>;
  updateSubmission(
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
  ): Promise<VideoSubmission | null>;
  updateSubmissionStatus(
    id: string,
    status: ModerationStatus,
    notes?: string | null,
    adminUserId?: string,
    audit?: ModerationAuditPayload,
    placeIds?: string[]
  ): Promise<VideoSubmission | null>;
  listApprovedVideos(
    filters?: VideoFilterOptions
  ): Promise<{ videos: (VideoSubmission & { places: Place[] })[]; total: number }>;
  listSubmissionsByUser(userId: string): Promise<VideoSubmission[]>;
  listSubmissionsByCreatorProfileId(
    creatorProfileId: string
  ): Promise<VideoSubmission[]>;
  listModerationQueue(status?: ModerationStatus): Promise<VideoSubmission[]>;
  queryModerationQueue(filters?: AdminModerationQueueFilters): Promise<AdminModerationQueueResult>;

  // Moderation & Audit
  addModerationLog(log: {
    videoId: string;
    adminUserId: string;
    adminName: string;
    action?: ModerationActionType;
    previousStatus?: ModerationStatus | null;
    newStatus: ModerationStatus;
    reason?: string | null;
    internalNotes?: string | null;
    changedFields?: string[] | null;
  }): Promise<VideoModerationLog>;
  getModerationLogs(videoId: string): Promise<VideoModerationLog[]>;
  getAllModerationLogs(limit?: number): Promise<VideoModerationLog[]>;

  // Creator Audit Trail
  addCreatorAuditLog(entry: {
    creatorId: string;
    creatorHandle: string;
    adminUserId: string;
    adminName: string;
    action: 'CREATE' | 'UPDATE' | 'VISIBILITY_CHANGE';
    previousData?: any | null;
    newData?: any | null;
    changeSummary: string;
  }): Promise<CreatorAuditEntry>;
  getCreatorAuditLogs(creatorId?: string, limit?: number): Promise<CreatorAuditEntry[]>;

  // Places Association (N:M with Place)
  associatePlaces(
    videoId: string,
    placeIds: string[],
    primaryPlaceId?: string | null
  ): Promise<void>;
  getPlacesForVideo(videoId: string): Promise<Place[]>;
  getPlacesForVideos?(videoIds: string[]): Promise<Record<string, Place[]>>;
  getVideosForPlace(placeId: string): Promise<VideoSubmission[]>;

 
  // Creator Profiles

  findCreatorProfileByUserId(userId: string): Promise<CreatorProfile | null>;
  findCreatorProfileById(id: string): Promise<CreatorProfile | null>;
  findCreatorProfileByHandle(handle: string): Promise<CreatorProfile | null>;
  // Crear o actualizar un perfil vinculado a una cuenta de usuario.
saveCreatorProfile(data: {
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
}): Promise<CreatorProfile>;

  // Crear un perfil independiente, sin exigir una cuenta de usuario.
  createCreatorProfile(data: {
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
  }): Promise<CreatorProfile>;

  // Actualizar un perfil existente mediante su ID.
  updateCreatorProfile(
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
  ): Promise<CreatorProfile | null>;

  listPublicCreators(): Promise<CreatorProfile[]>;
  listAllCreators(): Promise<CreatorProfile[]>;
  queryAdminCreators(filters?: AdminCreatorFilters): Promise<AdminCreatorsQueryResult>;
  isAvatarUrlInUse(urlOrKey: string): Promise<boolean>;


  // Metrics & Engagement
  incrementInternalViews(videoId: string): Promise<void>;
  toggleSaveVideo(userId: string, videoId: string): Promise<{ saved: boolean }>;
  isSavedByUser(userId: string, videoId: string): Promise<boolean>;
  listSavedVideosByUser(userId: string): Promise<(VideoSubmission & { places?: Place[] })[]>;
  getAdminMetrics(): Promise<AdminMetrics>;
}

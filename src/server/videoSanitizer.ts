import type { Request } from 'express';

/**
 * Campos internos de autoría de sistema y moderación que jamás deben exponerse
 * en respuestas públicas de videos.
 */
export const INTERNAL_VIDEO_FIELDS = [
  'userId',
  'moderationNotes',
  'moderatedBy',
  'moderatedAt',
  'internalNotes',
  'adminNotes',
] as const;

export interface SanitizePublicVideoOptions {
  /**
   * Permite devolver los campos completos al propietario autenticado del envío.
   * Usar únicamente en vistas de detalle o gestión personal (p. ej. /videos/:id).
   */
  allowOwnerPrivateFields?: boolean;
}

/**
 * Sanitizador único para respuestas de videos en APIs públicas y de usuario.
 * - Administradores (`role === 'ADMIN'`) mantienen visibilidad completa.
 * - El propietario autenticado solo recibe campos internos si la ruta lo habilita explícitamente.
 * - El público general y terceros nunca reciben `userId`, `moderationNotes`,
 *   `moderatedBy`, `moderatedAt` ni otros campos internos de moderación.
 */
export function sanitizePublicVideo<T extends Record<string, any>>(
  video: T,
  req?: Request,
  options?: SanitizePublicVideoOptions
): T | Omit<T, (typeof INTERNAL_VIDEO_FIELDS)[number]> {
  if (!video || typeof video !== 'object') {
    return video;
  }

  const isAdmin = req?.user?.role === 'ADMIN';
  const isOwner = Boolean(req?.user?.userId && video.userId && req.user.userId === video.userId);

  if (isAdmin || (options?.allowOwnerPrivateFields && isOwner)) {
    return video;
  }

  const sanitized: Record<string, any> = { ...video };
  for (const field of INTERNAL_VIDEO_FIELDS) {
    delete sanitized[field];
  }

  return sanitized as Omit<T, (typeof INTERNAL_VIDEO_FIELDS)[number]>;
}

/**
 * Sanitiza un arreglo de videos manteniendo el mismo contrato que sanitizePublicVideo.
 */
export function sanitizePublicVideos<T extends Record<string, any>>(
  videos: T[],
  req?: Request,
  options?: SanitizePublicVideoOptions
): Array<T | Omit<T, (typeof INTERNAL_VIDEO_FIELDS)[number]>> {
  return videos.map((video) => sanitizePublicVideo(video, req, options));
}

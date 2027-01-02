import express, { Request, Response, NextFunction } from 'express';

/**
 * Límite JSON global estricto para proteger el servidor contra payloads sobredimensionados.
 */
export const GLOBAL_JSON_LIMIT = '200kb';

/**
 * Límite JSON exclusivo para subidas de imágenes codificadas en base64 (<= 5 MB binarios ≈ 6.67 MB base64).
 */
export const UPLOAD_JSON_LIMIT = '8mb';

/**
 * Límite binario exclusivo para subidas directas image/*.
 */
export const UPLOAD_RAW_LIMIT = '6mb';

/**
 * Rutas POST que administran su propio parser JSON/raw con límite específico.
 * Cualquier otra ruta o método (incluido DELETE) usa estrictamente GLOBAL_JSON_LIMIT.
 */
export const UPLOAD_POST_PATHS = new Set<string>([
  '/api/admin/uploads/avatar',
  '/api/admin/uploads/place-image',
]);

const defaultJsonParser = express.json({ limit: GLOBAL_JSON_LIMIT });

export function isScopedUploadPost(req: Request): boolean {
  if (req.method !== 'POST') return false;
  const normalizedPath = (req.path || '').replace(/\/+$/, '');
  return UPLOAD_POST_PATHS.has(normalizedPath);
}

/**
 * Middleware de parseo JSON selectivo:
 * - Aplica `200kb` de forma global a todas las rutas de la API.
 * - Solo cede el parseo a las rutas POST explícitas de subida de imágenes,
 *   las cuales aplican sus propios parsers (`express.raw` / `express.json(8mb)`),
 *   validación de tamaño máximo de 5 MB y verificación real de magic bytes.
 */
export function scopedJsonBodyParser(req: Request, res: Response, next: NextFunction): void {
  if (isScopedUploadPost(req)) {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
}

/**
 * Traduce errores de parseo de cuerpo (413 payload demasiado grande, JSON inválido)
 * en respuestas JSON consistentes para rutas `/api/*`.
 */
export function apiBodyErrorHandler(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!err || !req.path.startsWith('/api')) {
    next(err);
    return;
  }

  if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
    const message = isScopedUploadPost(req)
      ? 'La imagen enviada excede el tamaño máximo permitido.'
      : `El cuerpo JSON excede el límite máximo permitido (${GLOBAL_JSON_LIMIT}).`;
    res.status(413).json({ success: false, error: message });
    return;
  }

  const status = err.status ?? err.statusCode;
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && (status === 400))) {
    res.status(400).json({ success: false, error: 'El cuerpo JSON enviado no es válido.' });
    return;
  }

  next(err);
}

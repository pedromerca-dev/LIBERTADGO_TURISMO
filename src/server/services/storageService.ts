/**
 * Storage Service for Wayra (LibertadGO)
 * Handles creator profile photos and media uploads.
 *
 * Architectural Rules:
 * 1. Checks if Cloudflare R2 is configured via environment variables.
 * 2. If R2 is configured: uploads object permanently to Cloudflare R2 bucket using S3Client.
 * 3. If R2 is NOT configured:
 *    - In development (NODE_ENV !== 'production'): stores file in persistent public uploads directory (public/uploads/avatars).
 *    - In production (NODE_ENV === 'production'): fails with an explicit configuration error to avoid silent loss in ephemeral Cloud Run containers.
 * 4. Never stores binary BLOBs in PostgreSQL.
 * 5. Validates file size (max 5 MB) and MIME/magic-bytes (JPEG, PNG, WebP).
 * 6. Generates unique collision-free keys and verifies public URLs.
 * 7. Supports S3 client injection / mock for hermetic testing.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MAX_AVATAR_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
];

export const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

export interface R2ConfigStatus {
  isConfigured: boolean;
  missingVariables: string[];
  bucketName?: string;
  publicUrl?: string;
  endpoint?: string;
  mode: 'r2' | 'local';
}

let cachedS3Client: S3Client | null = null;

/**
 * Checks whether Cloudflare R2 environment variables are configured.
 */
export function getR2ConfigStatus(): R2ConfigStatus {
  const requiredVars = [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_PUBLIC_URL',
  ];

  const missing = requiredVars.filter((v) => !process.env[v] || process.env[v]!.trim() === '');
  const isConfigured = missing.length === 0;
  const accountId = process.env.R2_ACCOUNT_ID?.trim();

  return {
    isConfigured,
    missingVariables: missing,
    bucketName: process.env.R2_BUCKET_NAME?.trim() || undefined,
    publicUrl: process.env.R2_PUBLIC_URL?.trim() || undefined,
    endpoint: accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined,
    mode: isConfigured ? 'r2' : 'local',
  };
}

/**
 * Obtains or initializes the S3Client configured for Cloudflare R2.
 */
export function getR2Client(): S3Client {
  if (cachedS3Client) {
    return cachedS3Client;
  }

  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('Configuración incompleta de Cloudflare R2: faltan credenciales o Account ID.');
  }

  cachedS3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });

  return cachedS3Client;
}

/**
 * Injects a mock or custom S3Client for isolated unit testing.
 */
export function setMockS3Client(mockClient: S3Client | null): void {
  cachedS3Client = mockClient;
}

/**
 * Validates file signature (magic bytes) to ensure authenticity.
 */
export function validateImageSignature(buffer: Buffer): { isValid: boolean; detectedMime?: string; error?: string } {
  if (buffer.length < 12) {
    return { isValid: false, error: 'El archivo es demasiado pequeño o está dañado' };
  }

  // 1. JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { isValid: true, detectedMime: 'image/jpeg' };
  }

  // 2. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { isValid: true, detectedMime: 'image/png' };
  }

  // 3. WebP: RIFF....WEBP
  const header = buffer.toString('ascii', 0, 4);
  const format = buffer.toString('ascii', 8, 12);
  if (header === 'RIFF' && format === 'WEBP') {
    return { isValid: true, detectedMime: 'image/webp' };
  }

  return {
    isValid: false,
    error: 'Formato no soportado. Solo se permiten imágenes en formato JPG, JPEG, PNG o WebP.',
  };
}

export const MAX_IMAGE_SIZE_BYTES = MAX_AVATAR_SIZE_BYTES; // 5 MB

export type StorageMediaPrefix = 'avatars' | 'places';

export interface UploadedImageResult {
  url: string;
  filename: string;
  key: string;
  size: number;
  mimeType: string;
  storage: 'r2' | 'local';
}

const SAFE_OBJECT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function isSafeStorageFilename(filename: string): boolean {
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return false;
  }
  return SAFE_OBJECT_FILENAME_RE.test(filename);
}

function getAuthorizedR2Origin(parsedUrl: URL): boolean {
  const publicBaseUrl = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');
  const bucket = (process.env.R2_BUCKET_NAME || '').trim();

  if (publicBaseUrl) {
    try {
      const parsedConfigured = new URL(publicBaseUrl);
      if (parsedUrl.origin === parsedConfigured.origin) {
        return true;
      }
    } catch {
      // invalid configured URL
    }
  }
  if (bucket && (parsedUrl.hostname.endsWith('.r2.dev') || parsedUrl.hostname.endsWith('.r2.cloudflarestorage.com'))) {
    return true;
  }
  if (cachedS3Client && (parsedUrl.hostname === 'media.wayra.pe' || parsedUrl.hostname === 'r2.test')) {
    return true;
  }
  return false;
}

function extractScopedKey(targetUrlOrKey: string, allowedPrefix: StorageMediaPrefix): { kind: 'local' | 'r2'; key: string; filename: string } | null {
  if (!targetUrlOrKey || typeof targetUrlOrKey !== 'string') return null;
  const trimmed = targetUrlOrKey.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || /%[0-9a-f]{2}/i.test(trimmed)) {
    return null;
  }

  const localPrefix = `/uploads/${allowedPrefix}/`;
  if (trimmed.startsWith(localPrefix)) {
    const filename = trimmed.slice(localPrefix.length);
    if (!isSafeStorageFilename(filename)) return null;
    return { kind: 'local', key: `${allowedPrefix}/${filename}`, filename };
  }

  // Direct storage key (e.g. places/place_img_123_abc.webp)
  const keyPrefix = `${allowedPrefix}/`;
  if (trimmed.startsWith(keyPrefix)) {
    const filename = trimmed.slice(keyPrefix.length);
    if (!isSafeStorageFilename(filename)) return null;
    return { kind: 'r2', key: `${allowedPrefix}/${filename}`, filename };
  }

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const parsedUrl = new URL(trimmed);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
      if (!getAuthorizedR2Origin(parsedUrl)) return null;

      // Require pathname to start strictly with /<allowedPrefix>/ (never allow nested/other prefixes)
      const pathPrefix = `/${allowedPrefix}/`;
      if (!parsedUrl.pathname.startsWith(pathPrefix)) return null;

      const filename = parsedUrl.pathname.slice(pathPrefix.length);
      if (!isSafeStorageFilename(filename)) return null;
      return { kind: 'r2', key: `${allowedPrefix}/${filename}`, filename };
    } catch {
      return null;
    }
  }

  return null;
}

export function resolveAvatarDeletionTarget(urlOrKey: string): { kind: 'local' | 'r2'; key: string; filename: string } | null {
  return extractScopedKey(urlOrKey, 'avatars');
}

export function resolvePlaceImageDeletionTarget(urlOrKey: string): { kind: 'local' | 'r2'; key: string; filename: string } | null {
  return extractScopedKey(urlOrKey, 'places');
}

async function uploadScopedImage(
  fileBuffer: Buffer,
  options: {
    prefix: StorageMediaPrefix;
    filenamePrefix: string;
    label: string;
    missingR2ProdError: string;
  }
): Promise<UploadedImageResult> {
  // 1. Check size limit (max 5 MB)
  if (fileBuffer.length > MAX_IMAGE_SIZE_BYTES) {
    throw new Error(
      `El tamaño del archivo (${(fileBuffer.length / (1024 * 1024)).toFixed(2)} MB) excede el límite máximo permitido de 5 MB`
    );
  }

  if (fileBuffer.length === 0) {
    throw new Error('El archivo de imagen está vacío');
  }

  // 2. Validate real magic bytes / signature (never trust original filename or client MIME)
  const sigCheck = validateImageSignature(fileBuffer);
  if (!sigCheck.isValid || !sigCheck.detectedMime) {
    throw new Error(sigCheck.error || 'Formato de imagen inválido. Solo se admiten JPG, PNG y WebP.');
  }

  const mimeType = sigCheck.detectedMime;
  const extMap: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
  };
  const extension = extMap[mimeType] || '.jpg';

  // Generate unique, collision-free filename
  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const safeFilename = `${options.filenamePrefix}_${Date.now()}_${randomSuffix}${extension}`;
  const key = `${options.prefix}/${safeFilename}`;

  // 3. Check Cloudflare R2
  const r2Status = getR2ConfigStatus();

  if (r2Status.isConfigured || cachedS3Client) {
    try {
      const client = getR2Client();
      const bucket = (process.env.R2_BUCKET_NAME || 'wayra-avatars').trim();

      console.log(
        `[Storage] Subiendo ${options.label} a Cloudflare R2 (bucket: "${bucket}", key: "${key}", tamaño: ${(fileBuffer.length / 1024).toFixed(1)} KB)...`
      );

      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: fileBuffer,
          ContentType: mimeType,
          CacheControl: 'public, max-age=31536000, immutable',
        })
      );

      const publicBaseUrl = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');
      const publicUrl = publicBaseUrl ? `${publicBaseUrl}/${key}` : `https://${bucket}.r2.dev/${key}`;

      console.log(`[Storage] ${options.label} persistida exitosamente en Cloudflare R2: ${publicUrl}`);

      return {
        url: publicUrl,
        filename: safeFilename,
        key,
        size: fileBuffer.length,
        mimeType,
        storage: 'r2',
      };
    } catch (err) {
      console.error(`[Storage Error] Falló la subida de ${options.label} a Cloudflare R2:`, err instanceof Error ? err.message : err);
      if (process.env.NODE_ENV === 'production') {
        const errorMsg = err instanceof Error ? err.message : 'Error al comunicar con Cloudflare R2';
        throw new Error(`Error de persistencia en Cloudflare R2: ${errorMsg}`);
      }
      console.warn('[Storage Warning] En desarrollo, recurriendo a almacenamiento local tras error en R2');
    }
  }

  // 4. Production check: Never silently store in ephemeral Cloud Run local disk
  if (process.env.NODE_ENV === 'production') {
    throw new Error(options.missingR2ProdError);
  }

  // 5. Development local storage fallback (public/uploads/<prefix>)
  const publicDir = path.resolve(__dirname, '../../../public');
  const targetDir = path.resolve(publicDir, 'uploads', options.prefix);

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const targetPath = path.resolve(targetDir, safeFilename);
  if (!targetPath.startsWith(targetDir + path.sep)) {
    throw new Error('Ruta de almacenamiento inválida');
  }

  fs.writeFileSync(targetPath, fileBuffer);

  const localUrl = `/uploads/${options.prefix}/${safeFilename}`;
  console.log(`[Storage Dev] ${options.label} guardada localmente: ${localUrl} (${(fileBuffer.length / 1024).toFixed(1)} KB)`);

  return {
    url: localUrl,
    filename: safeFilename,
    key,
    size: fileBuffer.length,
    mimeType,
    storage: 'local',
  };
}

async function deleteScopedImage(targetUrlOrKey: string, allowedPrefix: StorageMediaPrefix): Promise<boolean> {
  const target = extractScopedKey(targetUrlOrKey, allowedPrefix);
  if (!target) {
    console.warn(`[Storage Security] Rechazo de eliminación: destino inválido o fuera del prefijo "${allowedPrefix}/"`);
    return false;
  }

  if (target.kind === 'local') {
    const publicDir = path.resolve(__dirname, '../../../public');
    const baseDir = path.resolve(publicDir, 'uploads', allowedPrefix);
    const targetPath = path.resolve(baseDir, target.filename);
    if (!targetPath.startsWith(baseDir + path.sep)) {
      return false;
    }

    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        console.log(`[Storage] Archivo local eliminado: /uploads/${allowedPrefix}/${target.filename}`);
        return true;
      }
    } catch (err) {
      console.error(`[Storage Error] Falló eliminación local de ${target.key}:`, err instanceof Error ? err.message : err);
    }
    return false;
  }

  try {
    const bucket = (process.env.R2_BUCKET_NAME || '').trim();
    const client = getR2Client();

    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket || 'wayra-avatars',
        Key: target.key,
      })
    );

    console.log(`[Storage] Objeto eliminado exitosamente de Cloudflare R2: ${target.key}`);
    return true;
  } catch (err) {
    console.error(`[Storage Error] Error al eliminar objeto ${target.key} de Cloudflare R2:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Uploads a creator avatar photograph.
 * Preserves existing contract and avatars/ prefix.
 */
export async function uploadCreatorAvatar(
  fileBuffer: Buffer,
  _originalFilename?: string,
  _providedMime?: string
): Promise<UploadedImageResult> {
  return uploadScopedImage(fileBuffer, {
    prefix: 'avatars',
    filenamePrefix: 'creator_avatar',
    label: 'avatar',
    missingR2ProdError:
      'El almacenamiento persistente Cloudflare R2 no está configurado en producción. En Google Cloud Run el almacenamiento local es efímero y se destruye al reiniciar instancias. Configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME y R2_PUBLIC_URL en Cloud Run para habilitar la persistencia de fotografías de creadores.',
  });
}

/**
 * Uploads a tourist place photograph strictly under the places/ prefix.
 */
export async function uploadPlaceImage(
  fileBuffer: Buffer,
  _originalFilename?: string,
  _providedMime?: string
): Promise<UploadedImageResult> {
  return uploadScopedImage(fileBuffer, {
    prefix: 'places',
    filenamePrefix: 'place_img',
    label: 'imagen de lugar',
    missingR2ProdError:
      'El almacenamiento persistente Cloudflare R2 no está configurado en producción. Configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME y R2_PUBLIC_URL para subir fotografías de lugares turísticos.',
  });
}

/**
 * Safely removes an avatar photograph strictly within avatars/.
 */
export async function deleteAvatar(avatarUrl: string): Promise<boolean> {
  return deleteScopedImage(avatarUrl, 'avatars');
}

/**
 * Safely removes a tourist place photograph strictly within places/.
 */
export async function deletePlaceImage(placeImageUrlOrKey: string): Promise<boolean> {
  return deleteScopedImage(placeImageUrlOrKey, 'places');
}

/**
 * Backward compatibility alias for deleteLocalAvatar.
 */
export async function deleteLocalAvatar(avatarUrl: string): Promise<boolean> {
  return deleteAvatar(avatarUrl);
}


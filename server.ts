process.env.DISABLE_HMR = 'true';
import 'dotenv/config';
import fs from 'fs';
import express from 'express';
import helmet from 'helmet';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Server } from 'http';
import { apiRouter } from './src/server/routes.ts';
import { scopedJsonBodyParser, apiBodyErrorHandler } from './src/server/uploadBodyParser.ts';
import { bootstrapAdminFromEnv, validateSecurityConfig, csrfProtectionMiddleware } from './src/server/authService.ts';
import {
  validateDatabaseConfig,
  verifyDatabaseConnectivity,
  checkDatabaseHealth,
  closeDatabaseConnections,
} from './src/server/repositories/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let isShuttingDown = false;

function getAllowedImageSources(): string[] {
  const sources = [
    "'self'",
    'data:',
    'blob:',
    'https://images.unsplash.com',
    'https://img.youtube.com',
    'https://i.ytimg.com',
    'https://*.tiktokcdn.com',
    'https://*.cdninstagram.com',
    'https://*.fbcdn.net',
  ];
  const publicUrl = process.env.R2_PUBLIC_URL?.trim();

  if (publicUrl) {
    try {
      const parsedUrl = new URL(publicUrl);
      if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
        console.warn('[LibertadGO] Ignoring R2_PUBLIC_URL in CSP img-src: must be a valid HTTPS URL without credentials.');
      } else {
        sources.push(parsedUrl.origin);
      }
    } catch {
      console.warn('[LibertadGO] Ignoring invalid R2_PUBLIC_URL in CSP img-src.');
    }
  }

  return sources;
}

function getFrameAncestorsPolicy(): { frameAncestors: string[]; disableFrameguard: boolean } {
  const rawCsp = process.env.CSP_HEADER_VALUE;
  if (!rawCsp) {
    return { frameAncestors: ["'none'"], disableFrameguard: false };
  }

  const match = rawCsp.match(/(?:^|;)\s*frame-ancestors\s+([^;]+)/i);
  if (!match?.[1]) {
    return { frameAncestors: ["'none'"], disableFrameguard: false };
  }

  const allowed = match[1]
    .trim()
    .split(/\s+/)
    .filter((token) => {
      if (token === "'self'" || token === "'none'") return true;
      try {
        const parsed = new URL(token);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    });

  if (allowed.length === 0) {
    return { frameAncestors: ["'none'"], disableFrameguard: false };
  }

  const hasExternalOrigin = allowed.some((token) => token.startsWith('https://'));
  return {
    frameAncestors: allowed,
    disableFrameguard: hasExternalOrigin,
  };
}

function registerGracefulShutdown(server: Server): void {
  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      console.log(`[LibertadGO] Shutdown already in progress. Signal ${signal} ignored.`);
      return;
    }
    isShuttingDown = true;
    console.log(`[LibertadGO] Received ${signal}. Initiating graceful shutdown...`);

    // Safety timer: force exit if termination takes longer than 10 seconds
    const forcedTimeout = setTimeout(() => {
      console.error('[LibertadGO] Graceful shutdown timed out after 10s. Forcing exit.');
      process.exit(1);
    }, 10000);
    forcedTimeout.unref();

    try {
      // 1. Stop accepting new incoming HTTP connections
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) return reject(err);
          console.log('[LibertadGO] HTTP server stopped accepting new requests.');
          resolve();
        });
      });

      // 2. Gracefully close persistent PostgreSQL connection pool
      await closeDatabaseConnections();

      console.log('[LibertadGO] Graceful shutdown completed cleanly.');
      clearTimeout(forcedTimeout);
      process.exit(0);
    } catch (err) {
      console.error('[LibertadGO] Error during graceful shutdown:', err);
      clearTimeout(forcedTimeout);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Cloud Run: 1 proxy hop
  const framePolicy = getFrameAncestorsPolicy();

  app.use(helmet({
    frameguard: framePolicy.disableFrameguard ? false : { action: 'sameorigin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: getAllowedImageSources(),
        fontSrc: ["'self'", 'data:'],
        connectSrc: [
          "'self'",
          'https://router.project-osrm.org',
          'https://tiles.openfreemap.org',
        ],
        frameSrc: [
          "'self'",
          'https://www.tiktok.com',
          'https://www.instagram.com',
          'https://www.youtube-nocookie.com',
        ],
        workerSrc: ["'self'", 'blob:'], // maplibre-gl
        styleSrc: ["'self'", "'unsafe-inline'"],
        frameAncestors: framePolicy.frameAncestors,
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true },
  }));
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    next();
  });

  // AI Studio and development dev-server port handling
  let cliPort: number | null = null;
  let cliHost: string = '0.0.0.0';

  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--port' && process.argv[i + 1]) {
      cliPort = Number(process.argv[i + 1]);
      i++;
    } else if (arg.startsWith('--port=')) {
      cliPort = Number(arg.split('=')[1]);
    } else if (arg === '--host' && process.argv[i + 1]) {
      cliHost = process.argv[i + 1];
      i++;
    } else if (arg.startsWith('--host=')) {
      cliHost = arg.split('=')[1];
    }
  }

  // In AI Studio or development, use port 3000. In production (Cloud Run), honor process.env.PORT (8080).
  const hasCliPort = cliPort !== null && !Number.isNaN(cliPort) && cliPort > 0;
  const envPort = process.env.PORT ? Number(process.env.PORT) : NaN;
  const useEnvPort = !hasCliPort && process.env.NODE_ENV === 'production' && !Number.isNaN(envPort) && envPort > 0;
  const PORT = hasCliPort ? cliPort! : (useEnvPort ? envPort : 3000);
  const portSource = hasCliPort ? 'cli(--port)' : (useEnvPort ? 'env(PORT)' : 'default(3000)');
  const HOST = cliHost || '0.0.0.0';

  const distPath = path.resolve(__dirname, 'dist');
  const hasDistIndex = fs.existsSync(path.join(distPath, 'index.html'));
  const isProduction = process.env.NODE_ENV === 'production' && hasDistIndex;

  console.log(
    `[LibertadGO] Starting server (node=${process.version}, mode=${isProduction ? 'production' : 'development'}, host=${HOST}, port=${PORT}, portSource=${portSource}, distIndex=${hasDistIndex})`
  );
  console.log(
    `[LibertadGO] Config presence: DATABASE_URL=${Boolean(process.env.DATABASE_URL?.trim())}, SESSION_SECRET=${Boolean(process.env.SESSION_SECRET?.trim())}, ADMIN_INITIAL_EMAIL=${Boolean(process.env.ADMIN_INITIAL_EMAIL?.trim())}, CSP_FRAME_OVERRIDE=${framePolicy.disableFrameguard}`
  );

  let configError: string | null = null;

  try {
    // 1. Fail-fast security and database configuration checks
    validateSecurityConfig();
    validateDatabaseConfig();

    // 2. Verify database connectivity before declaring server ready
    await verifyDatabaseConnectivity();

    // 3. Bootstrap initial admin if environment variables are provided
    await bootstrapAdminFromEnv();
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (isProduction) {
      configError = errorMsg;
      console.error(`[LibertadGO Configuration Alert] ${errorMsg}`);
      console.warn(
        `[LibertadGO] The server will listen on ${HOST}:${PORT} to maintain Cloud Run service health. Database-dependent endpoints will return 503 until configuration is set.`
      );
    } else {
      console.log(`[LibertadGO Dev Startup Note] ${errorMsg}`);
    }
  }

  app.use(scopedJsonBodyParser);
  app.use(apiBodyErrorHandler);
  app.use(csrfProtectionMiddleware);

  // High-priority Health Endpoints for Cloud Run & Uptime Monitoring
  const handleHealthCheck = async (_req: express.Request, res: express.Response) => {
    res.setHeader('Content-Type', 'application/json');
    const dbHealth = await checkDatabaseHealth();
    res.json({
      status: dbHealth.connected || !isProduction ? 'healthy' : 'degraded',
      database: dbHealth.connected ? 'connected' : (isProduction ? 'not_configured' : 'in_memory'),
      environment: isProduction ? 'production' : 'development',
      timestamp: new Date().toISOString(),
    });
  };

  app.get('/api/health', handleHealthCheck);
  app.get('/health', handleHealthCheck);

  // If production security or database configuration is incomplete, protect database endpoints
  if (configError) {
    app.use(['/api/auth', '/api/creators', '/api/admin'], (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.status(503).json({
        success: false,
        error: 'Servicio no disponible: configuración de producción incompleta en Cloud Run.',
      });
    });
  }

  // API Router (destinations, places, and catalog routes remain accessible)
  app.use('/api', apiRouter);
  app.use(apiBodyErrorHandler);

  // Archivos públicos
  app.use(express.static(path.resolve(__dirname, 'public')));

  if (isProduction) {
    // Frontend compilado por Vite
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (path.basename(filePath) === 'index.html') {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.split(path.sep).includes('assets')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }));

    // Fallback exclusivo para rutas web de la SPA React
    app.get('*', (req, res) => {
      // Bloquear estrictamente que cualquier solicitud a /api/* devuelva el HTML de la SPA
      if (req.path.startsWith('/api')) {
        res.setHeader('Content-Type', 'application/json');
        res.status(404).json({ success: false, error: 'Endpoint API no encontrado' });
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    // En desarrollo, evitar que solicitudes no coincidentes de /api caigan en el middleware SPA de Vite
    app.use('/api', (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.status(404).json({ success: false, error: 'Endpoint API no encontrado' });
    });

    // Servidor de desarrollo Vite con HMR y WebSocket desactivados para evitar colisiones de puerto
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(
      `[LibertadGO] Server running on ${HOST}:${PORT}`
    );
    console.log(
      `[LibertadGO] Environment: ${isProduction ? 'production' : 'development'}`
    );
    if (configError) {
      console.warn(
        `[LibertadGO] Running in setup/catalog-only mode due to missing production configuration.`
      );
    }
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error('[LibertadGO] HTTP server error:', err.message);
    if (err.code === 'EADDRINUSE') {
      console.error(`[LibertadGO] Port ${PORT} is already in use.`);
      process.exit(1);
    }
  });

  process.on('unhandledRejection', (reason) => {
    console.warn('[LibertadGO Warning] Unhandled Rejection:', reason);
  });

  process.on('uncaughtException', (err) => {
    console.error('[LibertadGO Fatal] Uncaught Exception:', err?.message || err);
    process.exit(1);
  });

  // 4. Register orderly shutdown handlers for Cloud Run SIGTERM / SIGINT
  registerGracefulShutdown(server);
}

startServer().catch((err) => {
  console.error('[LibertadGO] Failed to start server:', err?.message || err);
  process.exit(1);
});

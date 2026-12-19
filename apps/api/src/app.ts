import express, { Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

import routes from './routes';
import { errorHandler } from './middleware/errorHandler';
import { requestIdMiddleware } from './middleware/requestId';
import { tracingMiddleware } from './infrastructure/telemetry/tracingMiddleware';
import { metricsHandler } from './infrastructure/metrics/metricsRoute';
import { generalDistributedLimiter } from './infrastructure/rate-limit';
import { standardTimeout } from './infrastructure/resilience';
import { maintenanceModeMiddleware } from './infrastructure/flags';
import { config } from './config';
import { prisma } from './repositories/db';
import { isOriginAllowed } from './utils/cors';
import { GeminiService } from './services/ai/geminiService';

const app = express();

// Trust first reverse-proxy hop (Render/Nginx/Cloudflare) so req.ip reflects true client IP
// and cannot be spoofed via attacker-injected leftmost X-Forwarded-For headers.
app.set('trust proxy', 1);

// Request ID tracking for all inbound calls
app.use(requestIdMiddleware);

// OpenTelemetry distributed tracing and metrics middleware
app.use(tracingMiddleware);

// Hardened Security Headers (Helmet, CSP, HSTS, X-Content-Type-Options)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://apis.google.com', 'https://accounts.google.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
        connectSrc: ["'self'", 'https://accounts.google.com', 'https://*.googleapis.com', 'ws:', 'wss:'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: config.isProduction ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: config.isProduction ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
);

// CORS: strict allowlist for credentialed APIs (never allow arbitrary *.vercel.app / *.onrender.com)
app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS policy blocked access from origin: ${origin}`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Request-ID', 'X-Trace-ID'],
    exposedHeaders: ['X-Request-ID', 'X-Trace-ID', 'X-Span-ID', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(config.isProduction ? 'combined' : 'dev'));

// Global Maintenance Mode Guard
app.use(maintenanceModeMiddleware);

// ==========================================
// PROMETHEUS METRICS ENDPOINT (PHASE 3E)
// Protected internal endpoint for scrape agents
// ==========================================
app.get('/metrics', metricsHandler);

// ==========================================
// PRODUCTION HEALTH ENDPOINTS
// ==========================================
// 1. Liveness: Process is alive and accepting connections
// (Does not fail if Redis or third-party is temporarily down)
app.get('/health/live', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
    traceId: req.traceId,
  });
});

// 2. Readiness: Critical dependencies (PostgreSQL) and degraded services (Redis)
app.get('/health/ready', async (req: Request, res: Response) => {
  let dbStatus = 'down';
  let redisStatus = 'disabled';

  try {
    // Lightweight real table read (exposes no data) so managed Postgres providers (e.g. Supabase)
    // register active database queries and never auto-pause due to inactivity.
    await prisma.household.findFirst({ select: { id: true } });
    dbStatus = 'up';
  } catch (err) {
    dbStatus = 'down';
  }

  try {
    const { redis } = await import('./infrastructure/redis');
    const health = await redis.getHealth();
    redisStatus = health.status;
  } catch (err) {
    redisStatus = 'down';
  }

  // Database is the critical dependency. If DB is up, service can process and persist data.
  // When Redis is down, system operates in degraded mode (Outbox stores events, cache falls back).
  const isReady = dbStatus === 'up';
  const statusCode = isReady ? 200 : 503;

  res.status(statusCode).json({
    status: isReady ? 'ready' : 'not_ready',
    mode: redisStatus === 'up' ? 'optimal' : 'degraded',
    dependencies: {
      database: dbStatus,
      redis: redisStatus,
      gemini: GeminiService.isConfigured() ? 'configured' : 'missing',
    },
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
    traceId: req.traceId,
  });
});

// 3. Backward-compatible health check
app.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'HomeMind AI Backend',
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
    traceId: req.traceId,
  });
});

// ==========================================
// API ROUTING (Protected by Timeout & Distributed Limiter)
// ==========================================
app.use('/api', standardTimeout);
app.use('/api', generalDistributedLimiter);
app.use('/api/v1', routes);

// Global Error Handler
app.use(errorHandler);

export default app;

/**
 * Express Server Entry Point
 */

import express from 'express';
import dotenv from 'dotenv';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import routes from './routes/index.js';
import { handleError } from './utils/errors.js';
import { defaultLogger } from './utils/logger.js';
import { setupErrorHandlers } from './utils/errorTracker.js';
import { apmMiddleware } from './utils/apm.js';
import { setupUptimeMonitoring } from './utils/uptimeMonitor.js';
import { validateEnvironment } from './utils/envValidation.js';
import { assertN8nLmsBaseUrl, readLmsBaseUrl } from './services/airtable/n8nEndpoints.js';
import { engineProxy } from './routes/engineProxy.routes.js';

dotenv.config();

try {
  assertN8nLmsBaseUrl();
} catch {
  process.exit(1);
}

// Validate environment variables (warn only, don't exit in production)
if (process.env.NODE_ENV === 'production') {
  const envResult = validateEnvironment();
  if (envResult.errors.length > 0) {
    defaultLogger.error('Environment validation failed', { errors: envResult.errors });
    // In production, log but don't exit (to avoid breaking deployments)
    // The validation script can be run separately for pre-deployment checks
  }
  if (envResult.warnings.length > 0) {
    defaultLogger.warn('Environment validation warnings', { warnings: envResult.warnings });
  }
}

// Setup global error handlers (unhandled rejections, uncaught exceptions)
setupErrorHandlers();

// Setup uptime monitoring (if configured)
if (process.env.UPTIME_NOTIFY_URL) {
  setupUptimeMonitoring();
}

const app = express();
const PORT = process.env.PORT || 3001;

// CORS must run BEFORE helmet/other middleware so preflight OPTIONS gets correct headers
// In production, default to lms.sevenfincorp.com + Vercel when CORS_ORIGIN is unset (e.g. Fly.io without secret)
const corsOriginRaw =
  process.env.CORS_ORIGIN ||
  (process.env.NODE_ENV === 'production'
    ? 'https://lms.sevenfincorp.com,https://seven-dashboard-seven.vercel.app'
    : undefined);

function normalizeOrigin(o: string): string {
  const t = o.trim();
  return t.endsWith('/') ? t.slice(0, -1) : t;
}

function isVercelOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname;
    return hostname.endsWith('.vercel.app');
  } catch {
    return false;
  }
}

function isLmsSevenFincorpOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname;
    return hostname === 'lms.sevenfincorp.com' || hostname === 'www.lms.sevenfincorp.com';
  } catch {
    return false;
  }
}

const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    const allowedOrigins = corsOriginRaw
      ? corsOriginRaw.split(',').map((o) => normalizeOrigin(o)).filter(Boolean)
      : ['*'];

    // Allow requests with no origin (curl, Postman, mobile, etc.)
    if (!origin) {
      return callback(null, true);
    }

    const normalizedOrigin = normalizeOrigin(origin);
    const allowed =
      allowedOrigins.includes('*') ||
      allowedOrigins.includes(origin) ||
      allowedOrigins.includes(normalizedOrigin) ||
      isVercelOrigin(origin) ||
      isLmsSevenFincorpOrigin(origin);

    if (allowed) {
      callback(null, true);
    } else {
      defaultLogger.warn('CORS blocked request', { origin, normalizedOrigin, allowedOrigins });
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// Engine webhooks live on the Hostinger LMS n8n.
// Mount before the JSON parser so multipart uploads keep their raw body.
app.use('/engine', engineProxy);
app.use('/api/engine', engineProxy);

// Security Headers (after CORS so preflight succeeds)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", readLmsBaseUrl()],
    },
  },
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },
}));

// APM middleware for performance monitoring
app.use(apmMiddleware);

// Cookie parser middleware (for HTTP-only cookies)
app.use(cookieParser());

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use((_req, res, next) => {
  const send = res.json.bind(res);
  res.json = ((body?: unknown) => {
    if (
      body &&
      typeof body === 'object' &&
      (body as { error?: unknown }).error === 'Upstream slow, retry'
    ) {
      res.status(503);
      const payload = body as { success?: boolean; error_type?: string };
      payload.success = false;
      payload.error_type = payload.error_type || 'server_unavailable';
    }
    return send(body);
  }) as typeof res.json;
  next();
});

// Disable caching for API responses - prevents 304 from serving stale/empty cached bodies
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// Routes - mount at /api for frontend compatibility
// NBFC Tools: /api/nbfc/tools/raad, /api/nbfc/tools/history, etc.
app.use('/api', routes);

// Vercel rewrites /api/* → /api serverless entry; some runtimes deliver the path
// without the /api prefix, so also mount routes at root when on Vercel.
if (process.env.VERCEL) {
  app.use(routes);
}

// Health check at root (platform probes)
// Full health check is also available at /api/health
app.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'API is running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Thrown errors return JSON. Register last so it covers every route.
app.use(handleError);

// Daily summary job disabled: it uses n8nClient.fetchTable (n8n) on a cron and would exhaust n8n executions.
// Reports "Generate" button still triggers the report via API when the user clicks (user-initiated).
// try {
//   const { dailySummaryJob } = await import('./jobs/dailySummary.job.js');
//   dailySummaryJob.start();
// } catch (error: any) { defaultLogger.warn('Failed to start daily summary job', { error: error.message }); }

// Fintree sweeps (15-min loan-status-batch, 12-h dealer-list). No-op until Config fintree_product_ids is set.
if (!process.env.VERCEL && process.env.FINTREE_JOBS !== 'off') {
  try {
    const { startFintreeJobs } = await import('./services/fintree/fintree.jobs.js');
    startFintreeJobs();
  } catch (error: any) { defaultLogger.warn('Failed to start Fintree jobs', { error: error.message }); }
}

// Start HTTP server only for local/long-running hosts (not Vercel serverless).
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    defaultLogger.info('Server started', { port: PORT, environment: process.env.NODE_ENV || 'development' });
  });
}

export default app;


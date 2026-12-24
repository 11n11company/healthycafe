/**
 * Cafe Cloud POS - Express Application Setup
 * Configures security headers, CORS, request parsing, request tracking, and API routing.
 * Decoupled from HTTP listener to allow isolated integration and unit testing.
 */

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const crypto = require('crypto');
const { config } = require('./config/env');
const logger = require('./utils/logger');
const { createHealthRouter } = require('./routes/health.routes');
const { createAuthRouter } = require('./routes/auth.routes');
const { createCompanyRouter } = require('./routes/company.routes');
const { createBrandRouter } = require('./routes/brand.routes');
const { createUserRouter } = require('./routes/user.routes');
const { createRoleRouter } = require('./routes/role.routes');
const { createCategoryRouter } = require('./routes/category.routes');
const { createProductRouter } = require('./routes/product.routes');
const { createMediaRouter } = require('./routes/media.routes');
const { createTaxRateRouter } = require('./routes/tax-rate.routes');
const { createBillingRouter } = require('./routes/billing.routes');
const { createWebhookRouter } = require('./routes/webhook.routes');
const { createInventoryRouter } = require('./routes/inventory.routes');
const { createExpenseRouter } = require('./routes/expense.routes');
const { createReportsRouter } = require('./routes/reports.routes');
const { createKotRouter } = require('./routes/kot.routes');
const { createTableRouter } = require('./routes/table.routes');
const { createParcelRouter } = require('./routes/parcel.routes');
const { createPrinterRouter } = require('./routes/printer.routes');
const { createAuditRouter } = require('./routes/audit.routes');
const { createBackupRouter } = require('./routes/backup.routes');
const { createCustomerRouter } = require('./routes/customer.routes');
const { createLoyaltyRouter } = require('./routes/loyalty.routes');
const { createPublicRegistrationRouter } = require('./routes/public-registration.routes');
const { createGroupCheckinRouter } = require('./routes/group-checkin.routes');
const { createPublicGroupCheckinRouter } = require('./routes/public-group-checkin.routes');
const { createDigitalMenuRouter } = require('./routes/digital-menu.routes');
const { createPublicDigitalMenuRouter } = require('./routes/public-digital-menu.routes');
const { createQrOrderingRouter } = require('./routes/qr-ordering.routes');
const { createPublicQrOrderingRouter } = require('./routes/public-qr-ordering.routes');
const { createPublicCustomerPortalRouter } = require('./routes/public-customer-portal.routes');
const { createCustomerPortalRouter } = require('./routes/customer-portal.routes');
const { createCustomerPortalAdminRouter } = require('./routes/customer-portal-admin.routes');
const { createWhatsappWebhookRouter } = require('./routes/whatsapp-webhook.routes');
const { createWhatsappAutomationRouter } = require('./routes/whatsapp-automation.routes');
const { createRealtimeRouter } = require('./routes/realtime.routes');
const { apiRateLimiter } = require('./middleware/rate-limiter');
const { createGzipMiddleware } = require('./middleware/gzip-compression');
const { recordHttpRequest } = require('./utils/perf-metrics');
const zlib = require('zlib');
const path = require('path');
const fs = require('fs');
const notFoundHandler = require('./middleware/not-found.js');
const errorHandler = require('./middleware/error-handler.js');

/**
 * Creates and configures an Express application instance.
 * @param {Object} [options]
 * @param {Function} [options.dbCheck] Optional custom db check function for readiness testing.
 * @param {Object} [options.corsConfig] Optional CORS overrides for testing.
 * @returns {express.Express}
 */
function createApp(options = {}) {
  const app = express();

  // Configure reverse proxy trust from validated config (default: 1 hop for Railway/Nginx edge proxy).
  // Prevents arbitrary X-Forwarded-For spoofing while preserving accurate req.ip for rate limiting.
  const trustProxySetting = options.trustProxy !== undefined
    ? options.trustProxy
    : config.trustProxy;
  app.set('trust proxy', trustProxySetting);

  let r2MediaOrigin = null;
  if (config.storage?.r2?.mediaPublicUrl) {
    try {
      r2MediaOrigin = new URL(config.storage.r2.mediaPublicUrl).origin;
    } catch {
      r2MediaOrigin = null;
    }
  }

  // 1. Basic security headers via Helmet
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', ...(r2MediaOrigin ? [r2MediaOrigin] : [])],
        connectSrc: ["'self'", ...(config.allowedOrigins || []), ...(r2MediaOrigin ? [r2MediaOrigin] : [])],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"]
      }
    },
    crossOriginEmbedderPolicy: false
  }));

  // 2. CORS configuration
  const allowedOrigins = config.allowedOrigins || ['http://localhost:5173'];
  const corsOptions = {
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, local print agent, or automated tests)
      if (!origin) return callback(null, true);

      const isAllowed = allowedOrigins.some((allowed) => {
        if (allowed === '*') {
          return config.NODE_ENV !== 'production';
        }
        return allowed === origin;
      });

      if (isAllowed) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Request-Id',
      'X-Idempotency-Key',
      'X-Customer-CSRF',
      'Last-Event-ID'
    ],
    optionsSuccessStatus: 204,
    ...(options.corsConfig || {})
  };
  app.use(cors(corsOptions));

  // 3. Request correlation ID & structured HTTP monitoring
  app.use((req, res, next) => {
    const incomingId = req.headers['x-request-id'];
    req.id = (typeof incomingId === 'string' && incomingId.trim().length > 0)
      ? incomingId.trim()
      : `req_${crypto.randomUUID().slice(0, 8)}`;

    res.setHeader('X-Request-Id', req.id);

    const startTime = Date.now();
    res.on('finish', () => {
      const durationMs = Date.now() - startTime;
      const statusCode = res.statusCode;
      recordHttpRequest({ durationMs, statusCode, path: req.originalUrl || req.path });
      const meta = {
        method: req.method,
        path: req.path,
        statusCode,
        durationMs,
        requestId: req.id,
        userId: req.user?.id || null,
        companyId: req.tenant?.companyId || null
      };

      if (statusCode >= 500) {
        logger.error('HTTP 5xx response', meta);
      } else if (statusCode >= 400) {
        logger.warn('HTTP 4xx response', meta);
      } else if (durationMs >= 1000) {
        logger.warn('Slow HTTP request', meta);
      }
    });

    next();
  });

  // 3.5. Mount Payment & WhatsApp Webhook Routers BEFORE express.json()
  // This guarantees that raw request bytes are preserved for HMAC signature verification.
  const whatsappWebhookRouter = createWhatsappWebhookRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/webhooks/whatsapp`, whatsappWebhookRouter);

  const webhookRouter = createWebhookRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/webhooks`, webhookRouter);

  // 3.6. Mount Public QR Registration Router BEFORE global 100kb express.json()
  // so its stricter 16kb JSON payload limit is enforced.
  const publicRegistrationRouter = createPublicRegistrationRouter({
    dbPool: options.dbPool,
    rateLimiter: options.publicRegistrationRateLimiter
  });
  app.use(`${config.API_PREFIX}/public/customer-registration`, apiRateLimiter, publicRegistrationRouter);

  const publicGroupCheckinRouter = createPublicGroupCheckinRouter({
    dbPool: options.dbPool,
    rateLimiter: options.publicGroupCheckinRateLimiter || options.publicRegistrationRateLimiter
  });
  app.use(`${config.API_PREFIX}/public/group-checkins`, apiRateLimiter, publicGroupCheckinRouter);

  const publicDigitalMenuRouter = createPublicDigitalMenuRouter({
    dbPool: options.dbPool,
    rateLimiter: options.publicDigitalMenuRateLimiter
  });
  app.use(`${config.API_PREFIX}/public/digital-menu`, apiRateLimiter, publicDigitalMenuRouter);

  const publicQrOrderingRouter = createPublicQrOrderingRouter({
    dbPool: options.dbPool,
    rateLimiter: options.publicQrOrderingRateLimiter || options.publicDigitalMenuRateLimiter
  });
  app.use(`${config.API_PREFIX}/public/qr-orders`, apiRateLimiter, publicQrOrderingRouter);

  const publicCustomerPortalRouter = createPublicCustomerPortalRouter({
    dbPool: options.dbPool,
    rateLimiter: options.publicCustomerPortalRateLimiter || options.publicRegistrationRateLimiter
  });
  app.use(`${config.API_PREFIX}/public/customer-portal`, apiRateLimiter, publicCustomerPortalRouter);

  // 4. Request payload parsing with safe size limits (100kb limit prevents DoS payload attacks)
  app.use(createGzipMiddleware({ thresholdBytes: 1024 }));
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));

  // 5. Mount API Routes under prefix /api/v1
  app.use(config.API_PREFIX, apiRateLimiter);

  const healthRouter = createHealthRouter({
    dbCheck: options.dbCheck
  });
  app.use(`${config.API_PREFIX}/health`, healthRouter);

  const authRouter = createAuthRouter({
    dbPool: options.dbPool,
    rateLimiter: options.rateLimiter,
    isProduction: options.isProduction !== undefined ? options.isProduction : (config.NODE_ENV === 'production')
  });
  app.use(`${config.API_PREFIX}/auth`, authRouter);

  const companyRouter = createCompanyRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/company`, companyRouter);

  const brandRouter = createBrandRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/brands`, brandRouter);

  const userRouter = createUserRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/users`, userRouter);

  const roleRouter = createRoleRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/roles`, roleRouter);

  const categoryRouter = createCategoryRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/categories`, categoryRouter);

  const productRouter = createProductRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/products`, productRouter);

  // Product image uploads & serving
  app.use(`${config.API_PREFIX}/media`, createMediaRouter({ dbPool: options.dbPool }));

  const taxRateRouter = createTaxRateRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/tax-rates`, taxRateRouter);

  const billingRouter = createBillingRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/billing`, billingRouter);

  const inventoryRouter = createInventoryRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/inventory`, inventoryRouter);

  const expenseRouter = createExpenseRouter();
  app.use(`${config.API_PREFIX}/expenses`, expenseRouter);

  const reportsRouter = createReportsRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/reports`, reportsRouter);

  const kotRouter = createKotRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/kot`, kotRouter);

  const tableRouter = createTableRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/tables`, tableRouter);

  const parcelRouter = createParcelRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/parcel-orders`, parcelRouter);

  const printerRouter = createPrinterRouter({
    dbPool: options.dbPool,
    agentTokenRateLimiter: options.agentTokenRateLimiter
  });
  app.use(`${config.API_PREFIX}/printers`, printerRouter);

  const auditRouter = createAuditRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/audit-logs`, auditRouter);

  const backupRouter = createBackupRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/backups`, backupRouter);

  const customerRouter = createCustomerRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/customers`, customerRouter);

  const loyaltyRouter = createLoyaltyRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/loyalty`, loyaltyRouter);

  const groupCheckinRouter = createGroupCheckinRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/group-checkins`, groupCheckinRouter);

  const digitalMenuRouter = createDigitalMenuRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/digital-menu`, digitalMenuRouter);

  const qrOrderingRouter = createQrOrderingRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/qr-ordering`, qrOrderingRouter);

  const customerPortalRouter = createCustomerPortalRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/customer-portal`, customerPortalRouter);

  const customerPortalAdminRouter = createCustomerPortalAdminRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/admin/customer-portal`, customerPortalAdminRouter);

  const whatsappAutomationRouter = createWhatsappAutomationRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/whatsapp-automation`, whatsappAutomationRouter);

  const realtimeRouter = createRealtimeRouter({ dbPool: options.dbPool });
  app.use(`${config.API_PREFIX}/realtime`, realtimeRouter);

  // 1. Static dashboard UI (standalone operational dashboard)
  const dashboardPublicDir = path.join(__dirname, '../../frontend/public/dashboard');
  const dashboardDir = path.join(__dirname, '../../frontend/dashboard');
  const dashboardDistDir = path.join(__dirname, '../../frontend/dist/dashboard');

  app.get(['/dashboard', '/dashboard/'], (req, res, next) => {
    const candidates = [
      path.join(dashboardPublicDir, 'index.html'),
      path.join(dashboardDir, 'index.html'),
      path.join(dashboardDistDir, 'index.html')
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return res.sendFile(candidate);
      }
    }
    next();
  });

  if (fs.existsSync(dashboardPublicDir)) {
    app.use('/dashboard', express.static(dashboardPublicDir));
  } else if (fs.existsSync(dashboardDir)) {
    app.use('/dashboard', express.static(dashboardDir));
  }
  app.use('/dashboard', express.static(dashboardDistDir));

  // 1.8 PWA Service Worker & Manifest Static Handlers
  const publicDir = path.join(__dirname, '../../frontend/public');
  app.get('/sw.js', (req, res, next) => {
    const swPath = fs.existsSync(path.join(distDir, 'sw.js'))
      ? path.join(distDir, 'sw.js')
      : path.join(publicDir, 'sw.js');
    if (fs.existsSync(swPath)) {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.sendFile(swPath);
    }
    next();
  });

  app.get(['/manifest.webmanifest', '/manifest.json'], (req, res, next) => {
    const manifestPath = fs.existsSync(path.join(distDir, 'manifest.webmanifest'))
      ? path.join(distDir, 'manifest.webmanifest')
      : path.join(publicDir, 'manifest.webmanifest');
    if (fs.existsSync(manifestPath)) {
      res.setHeader('Content-Type', 'application/manifest+json');
      return res.sendFile(manifestPath);
    }
    next();
  });

  // 2. React POS & Admin Application (built distribution)
  const distDir = path.join(__dirname, '../../frontend/dist');
  const distAssetsDir = path.join(distDir, 'assets');
  const staticAssetGzipCache = new Map();
  app.get('/assets/:file', (req, res, next) => {
    const file = String(req.params.file || '');
    if (!/\.(js|css)$/i.test(file) || file.includes('..') || file.includes('/') || file.includes('\\')) {
      return next();
    }
    const absPath = path.join(distAssetsDir, file);
    if (!absPath.startsWith(distAssetsDir) || !fs.existsSync(absPath)) {
      return next();
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8');
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) {
      return res.sendFile(absPath);
    }
    let gz = staticAssetGzipCache.get(file);
    if (!gz) {
      try {
        gz = zlib.gzipSync(fs.readFileSync(absPath), { level: zlib.constants.Z_BEST_SPEED });
        if (staticAssetGzipCache.size < 120) {
          staticAssetGzipCache.set(file, gz);
        }
      } catch {
        return res.sendFile(absPath);
      }
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(gz.length));
    return res.end(gz);
  });

  app.use(express.static(distDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
  app.use(express.static(publicDir));

  // SPA fallback for frontend client routes (non-API)
  app.get([
    '/',
    '/pos',
    '/admin',
    '/admin/dashboard',
    '/invoices',
    '/reports',
    '/login',
    '/checkout',
    '/waiter/tables',
    '/cashier/tables',
    '/cashier/stock',
    '/cashier/expenses',
    '/tables',
    '/register',
    '/register/:token',
    '/check-in',
    '/check-in/:token',
    '/menu',
    '/menu/:token',
    '/loyalty',
    '/loyalty/:token'
  ], (req, res, next) => {
    const indexPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    next();
  });

  // 6. 404 handler for unknown routes
  app.use(notFoundHandler);

  // 7. Centralized error handler
  app.use(errorHandler);

  return app;
}

const defaultApp = createApp();

module.exports = defaultApp;
module.exports.createApp = createApp;
module.exports.app = defaultApp;


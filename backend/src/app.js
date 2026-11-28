import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { createThemeDemo } from './audit-events.js';
import { ApiError } from './errors.js';
import { requestTracing, trace } from './observability.js';
import { createShopifyWebhook } from './webhooks.js';
import { createInput, gid, listInput, pageInput, stockInput, updateInput, validate } from './validation.js';

export function createApp({ config, products, activities, productCreations, audit, dashboardPath, isConnected = async () => false, log = console }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestTracing(log));
  const productId = req => validate(gid('Product'), req.params.id);
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest(config.APP_API_KEY);

  app.get('/health', (req, res) => res.json({ ok: true }));
  if (dashboardPath) app.use('/audit', express.static(dashboardPath));
  // Register before express.json so signature verification sees the exact bytes.
  const rawWebhook = express.raw({ type: 'application/json', limit: '2mb', inflate: false });
  app.post('/api/webhooks/products-update', rawWebhook, createShopifyWebhook({ config, activities, productsOnly: true }));
  app.post('/api/webhooks/shopify', rawWebhook, createShopifyWebhook({ config, activities, isConnected }));

  app.use('/api', (req, res, next) => {
    const match = req.get('Authorization')?.match(/^Bearer (\S+)$/i);
    if (!match || !timingSafeEqual(digest(match[1]), expected)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'A valid API key is required');
    }
    next();
  }, express.json({ limit: '128kb' }));

  app.post('/api/activities/theme-deployment-demo', createThemeDemo({ config, activities, isConnected }));
  if (audit) {
    app.get('/api/stores', async (req, res) => res.json(await audit.stores()));
    app.post('/api/stores/connect', async (req, res) => res.json(await audit.connect(req.body)));
    app.get('/api/activities', async (req, res) => res.json(await audit.list(req.query)));
    app.get('/api/activities/summary', async (req, res) => res.json(await audit.summary(req.query)));
    app.get('/api/activities/:id', async (req, res) => res.json(await audit.detail(req.params.id)));
  }

  app.get('/api/products', async (req, res) => res.json(await products.list(validate(listInput, req.query))));
  app.get('/api/products/:id/inventory', async (req, res) =>
    res.json(await products.inventory(productId(req), validate(stockInput, req.query))));
  app.get('/api/products/:id', async (req, res) =>
    res.json(await products.get(productId(req), validate(pageInput, req.query).after)));
  app.get('/api/locations', async (req, res) => res.json(await products.locations(validate(pageInput, req.query).after)));
  app.post('/api/products', async (req, res) => {
    const payload = validate(createInput, req.body);
    const key = req.get('Idempotency-Key');
    if (key !== undefined) {
      const result = await productCreations(key, payload);
      if (result.location) res.location(result.location);
      if (result.retryAfter) res.set('Retry-After', String(result.retryAfter));
      if (result.replayed) res.set('Idempotency-Replayed', 'true');
      return res.status(result.status).json(result.body);
    }
    const result = await products.create(payload);
    res.location('/api/products/' + encodeURIComponent(result.product.id)).status(201).json(result);
  });
  app.put('/api/products/:id', async (req, res) =>
    res.json(await products.update(productId(req), validate(updateInput, req.body))));

  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError) {
      trace('api_error', { code: err.code, status: err.status });
      return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const parserErrors = {
      'entity.parse.failed': [400, 'INVALID_JSON'],
      'entity.too.large': [413, 'BODY_TOO_LARGE'],
      'encoding.unsupported': [415, 'UNSUPPORTED_ENCODING'],
    };
    if (Object.hasOwn(parserErrors, err.type)) {
      const [status, code] = parserErrors[err.type];
      return res.status(status).json({ error: { code, message: 'Unable to read request body' } });
    }
    log.error({ event: 'request_failed', method: req.method, type: err.name });
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Request could not be completed' } });
  });
  return app;
}

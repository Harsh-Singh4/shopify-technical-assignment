import { createHmac, timingSafeEqual } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { ApiError } from './errors.js';
import { shopifyActivity, shopifyAuditTopics } from './audit-events.js';
import { trace } from './observability.js';

export async function createActivityStore(collection) {
  // The unique index handles duplicates even when deliveries arrive together.
  await collection.createIndexes([
    { key: { shopDomain: 1, topic: 1, sourceEventId: 1 }, unique: true },
    { key: { receivedAt: -1, _id: -1 } },
    { key: { shopDomain: 1, receivedAt: -1, _id: -1 } },
    { key: { shopDomain: 1, resourceType: 1, resourceId: 1, source: 1, eventTimestamp: -1, _id: -1 } },
  ]);
  return {
    async record(activity) {
      try {
        await collection.insertOne(activity, { writeConcern: { w: 'majority', j: true } });
        return true;
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) return false;
        throw error;
      }
    },
  };
}

export function createShopifyWebhook({ config, activities, productsOnly = false, isConnected }) {
  return async function shopifyWebhook(req, res) {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'CONTENT_TYPE', 'Expected application/json');
    // Shopify signs the original bytes, so verify the signature before parsing JSON.
    const expected = createHmac('sha256', config.SHOPIFY_CLIENT_SECRET).update(req.body).digest();
    const header = req.get('X-Shopify-Hmac-Sha256') ?? '';
    if (!/^[A-Za-z0-9+/]{43}=$/.test(header) || !timingSafeEqual(expected, Buffer.from(header, 'base64'))) {
      throw new ApiError(401, 'WEBHOOK_SIGNATURE', 'Invalid webhook signature');
    }
    const shopDomain = req.get('X-Shopify-Shop-Domain')?.toLowerCase();
    const topic = req.get('X-Shopify-Topic');
    const deliveryId = req.get('X-Shopify-Webhook-Id');
    // The event ID can be shared by multiple deliveries of the same change.
    const sourceEventId = req.get('X-Shopify-Event-Id') || deliveryId;
    const registered = shopDomain && (productsOnly ? shopDomain === config.SHOPIFY_SHOP : await isConnected(shopDomain));
    if (!registered) {
      throw new ApiError(403, 'WEBHOOK_STORE', 'Store is not registered');
    }
    if (!shopifyAuditTopics.has(topic) || (productsOnly && topic !== 'products/update') ||
      !sourceEventId || sourceEventId.length > 128) {
      throw new ApiError(400, 'WEBHOOK_HEADERS', 'Invalid topic or event ID');
    }

    let decoded;
    try { decoded = JSON.parse(req.body.toString('utf8')); }
    catch { throw new ApiError(400, 'WEBHOOK_JSON', 'Webhook body is not valid JSON'); }
    const activity = shopifyActivity({
      shopDomain, topic, sourceEventId, deliveryId,
      triggeredAt: req.get('X-Shopify-Triggered-At'), receivedAt: new Date(),
    }, decoded);
    const inserted = await activities.record(activity);
    trace('webhook_processed', { shopDomain, topic, sourceEventId, duplicate: !inserted });
    res.status(200).json({ received: true, duplicate: !inserted });
  };
}


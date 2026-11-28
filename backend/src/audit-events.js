import { z } from 'zod';
import { ApiError } from './errors.js';
import { gid, validate } from './validation.js';

const resource = z.object({
  title: z.string().min(1).max(255),
  updated_at: z.string().optional(),
});
const product = resource.extend({
  admin_graphql_api_id: gid('Product'),
  status: z.string().max(40).optional(),
  variants: z.array(z.unknown()).optional(),
});
const collection = resource.extend({
  admin_graphql_api_id: gid('Collection'),
  handle: z.string().max(255).optional(),
});

export const shopifyAuditTopics = new Map([
  ['products/update', { subscription: 'PRODUCTS_UPDATE', resourceType: 'product', action: 'updated', schema: product }],
  ['collections/create', { subscription: 'COLLECTIONS_CREATE', resourceType: 'collection', action: 'created', schema: collection }],
  ['collections/update', { subscription: 'COLLECTIONS_UPDATE', resourceType: 'collection', action: 'updated', schema: collection }],
]);

const variantPrice = z.object({
  admin_graphql_api_id: gid('ProductVariant'),
  price: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/),
});

export function shopifyActivity({ topic, sourceEventId, deliveryId, shopDomain, triggeredAt, receivedAt }, decoded) {
  const { schema, resourceType, action } = shopifyAuditTopics.get(topic);
  const payload = validate(schema, decoded);
  // Keep Shopify's event time separate from when this server received it.
  const occurred = [triggeredAt, payload.updated_at]
    .filter(Boolean).map(value => new Date(value)).find(date => Number.isFinite(date.getTime()));
  const after = { title: payload.title };
  if (payload.status) after.status = payload.status;
  if (payload.handle !== undefined) after.handle = payload.handle;
  if (payload.variants?.length) {
    after.variantPrices = payload.variants.slice(0, 25).flatMap(value => {
      const result = variantPrice.safeParse(value);
      return result.success ? [{ id: result.data.admin_graphql_api_id, price: result.data.price }] : [];
    });
  }
  const label = resourceType === 'product' ? 'Product' : 'Collection';

  return {
    shopDomain, topic, sourceEventId, deliveryId: deliveryId ?? null,
    resourceType, resourceId: payload.admin_graphql_api_id, resourceName: payload.title,
    action, description: label + ' ' + action + ': ' + payload.title,
    actorType: 'unknown', actorName: null, source: 'shopify_webhook',
    eventTimestamp: occurred ?? null, receivedAt, before: null, after,
  };
}

const themeDemo = z.object({
  eventId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  theme: z.string().trim().min(1).max(100),
  commit: z.string().regex(/^[a-fA-F0-9]{7,40}$/),
  branch: z.string().trim().min(1).max(120),
}).strict();

export function createThemeDemo({ config, activities, isConnected }) {
  return async function recordThemeDemo(req, res) {
    const { eventId, theme, commit, branch } = validate(themeDemo, req.body);
    const shopDomain = config.SHOPIFY_SHOP;
    if (!(await isConnected(shopDomain))) throw new ApiError(403, 'AUDIT_STORE', 'Store is not registered for audit logging');
    const now = new Date();
    const inserted = await activities.record({
      shopDomain, topic: 'theme/deployment_demo', sourceEventId: eventId, deliveryId: null,
      resourceType: 'theme', resourceId: null, resourceName: theme,
      action: 'deployed', description: 'Simulated theme deployment: ' + theme,
      actorType: 'system', actorName: 'Demo CI pipeline', source: 'simulated_ci',
      eventTimestamp: now, receivedAt: now, before: null, after: { commit, branch },
    });
    res.status(inserted ? 201 : 200).json({ received: true, simulated: true, duplicate: !inserted });
  };
}

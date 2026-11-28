import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { ApiError } from './errors.js';
import { shopDomain } from './config.js';
import { validate } from './validation.js';

const timestamp = z.string().datetime({ offset: true });
const objectId = z.string().regex(/^[a-f0-9]{24}$/i);
const auditQuery = z.object({
  store: shopDomain.optional(),
  category: z.enum(['product', 'collection', 'theme']).optional(),
  action: z.enum(['created', 'updated', 'deployed']).optional(),
  actor: z.enum(['unknown', 'system']).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  cursor: z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/).optional(),
}).strict().refine(value => !value.from || !value.to || new Date(value.from) <= new Date(value.to),
  { path: ['to'], message: 'The end must be on or after the start' });

function cursorFilter(cursor) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ApiError(400, 'AUDIT_CURSOR', 'Invalid activity cursor');
  }
  const [date, id] = validate(z.tuple([timestamp, objectId]), parsed);
  const receivedAt = new Date(date);
  return { $or: [
    { receivedAt: { $lt: receivedAt } },
    { receivedAt, _id: { $lt: new ObjectId(id) } },
  ] };
}

function activityView(row) {
  const { _id, ...data } = row;
  return { id: _id.toHexString(), ...data };
}

function difference(before, after) {
  const changes = [];
  for (const field of ['title', 'status', 'handle']) {
    if (Object.hasOwn(before, field) && Object.hasOwn(after, field) && before[field] !== after[field]) {
      changes.push({ field, before: before[field], after: after[field] });
    }
  }
  const oldPrices = new Map((before.variantPrices ?? []).map(variant => [variant.id, variant.price]));
  for (const { id, price } of after.variantPrices ?? []) {
    if (oldPrices.has(id) && oldPrices.get(id) !== price) {
      changes.push({ field: 'Variant ' + id.split('/').at(-1) + ' price', before: oldPrices.get(id), after: price });
    }
  }
  return changes;
}

export function createAuditService({ activities, stores, appClientId, connectStore }) {
  const appStores = { appClientId };
  const sort = { receivedAt: -1, _id: -1 };

  async function activityFilter(parameters) {
    const { store, category, action, actor, q, from, to } = parameters;
    const domains = await stores.distinct('_id', { ...appStores, ...(store && { _id: store }) });
    // Every query is scoped to stores verified for this configured app.
    const filter = { shopDomain: { $in: domains } };
    if (category) filter.resourceType = category;
    if (action) filter.action = action;
    if (actor) filter.actorType = actor;
    if (q) {
      const search = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ resourceName: search }, { resourceId: search }, { description: search }];
    }
    if (from || to) {
      const bounds = { ...(from && { $gte: new Date(from) }), ...(to && { $lte: new Date(to) }) };
      filter.$and = [{ $or: [{ eventTimestamp: bounds }, { eventTimestamp: null, receivedAt: bounds }] }];
    }
    return filter;
  }

  return {
    async stores() {
      const rows = await stores.find(appStores).sort({ name: 1, _id: 1 }).toArray();
      return { stores: rows.map(row => ({
        domain: row._id, name: row.name, status: row.installationStatus, connectedAt: row.connectedAt,
      })) };
    },
    async connect(payload) {
      const { shopDomain: domain } = validate(z.object({ shopDomain }).strict(), payload);
      const row = await connectStore(domain);
      return { domain: row._id, name: row.name, status: row.installationStatus, connectedAt: row.connectedAt };
    },
    async list(raw) {
      const query = validate(auditQuery, raw);
      const filter = await activityFilter(query);
      const selector = query.cursor ? { $and: [filter, cursorFilter(query.cursor)] } : filter;
      const rows = await activities.find(selector).sort(sort).limit(query.limit + 1).toArray();
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      const nextCursor = rows.length > query.limit
        ? Buffer.from(JSON.stringify([last.receivedAt.toISOString(), last._id.toHexString()])).toString('base64url')
        : null;
      return { activities: page.map(activityView), nextCursor };
    },
    async summary(raw) {
      const filter = await activityFilter(validate(auditQuery, raw));
      const [total, unknownActors, deployments, connectedStores] = await Promise.all([
        activities.countDocuments(filter),
        activities.countDocuments({ $and: [filter, { actorType: 'unknown' }] }),
        activities.countDocuments({ $and: [filter, { source: 'simulated_ci' }] }),
        stores.countDocuments({ ...appStores, installationStatus: 'connected' }),
      ]);
      return { total, unknownActors, deployments, connectedStores };
    },
    async detail(id) {
      const _id = new ObjectId(validate(objectId, id));
      const scope = await activityFilter({});
      const row = await activities.findOne({ ...scope, _id });
      if (!row) throw new ApiError(404, 'ACTIVITY_NOT_FOUND', 'Activity not found');
      const data = activityView(row);
      if (row.before && row.after) {
        return { ...data, comparison: { basis: 'event_payload', changes: difference(row.before, row.after) } };
      }
      if (row.resourceId && row.source === 'shopify_webhook' && row.action === 'updated' && row.eventTimestamp && row.after) {
        const earlier = await activities.find({
          shopDomain: row.shopDomain, resourceType: row.resourceType, resourceId: row.resourceId,
          source: row.source, eventTimestamp: { $type: 'date', $lt: row.eventTimestamp }, after: { $type: 'object' },
        }).sort({ eventTimestamp: -1, _id: -1 }).limit(2).toArray();
        const [prior, alternative] = earlier;
        if (prior && prior.eventTimestamp.getTime() !== alternative?.eventTimestamp.getTime()) {
          return { ...data, comparison: {
            basis: 'previous_observation', previousEventAt: prior.eventTimestamp, changes: difference(prior.after, row.after),
          } };
        }
      }
      return { ...data, comparison: { basis: 'unavailable', changes: [] } };
    },
  };
}

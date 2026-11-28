import { createHash, randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { ApiError } from './errors.js';

const durable = { writeConcern: { w: 'majority', j: true } };
const abandonedAfterMs = 30 * 60 * 1000;
const hash = value => createHash('sha256').update(value).digest('hex');

function canonicalJson(value) {
  return JSON.stringify(value, (_key, part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
    return Object.fromEntries(Object.keys(part).sort().map(key => [key, part[key]]));
  });
}

function created(body) {
  return { status: 201, body, location: '/api/products/' + encodeURIComponent(body.product.id) };
}

function pending(operationId, replayed) {
  return {
    status: 202, retryAfter: 5, replayed,
    body: { status: 'pending', operationId, message: 'Retry with the same Idempotency-Key and request body.' },
  };
}

export function createProductCreations({ collection, shopDomain, products, log = console }) {
  async function finish(record, response) {
    const updated = await collection.findOneAndUpdate(
      { _id: record._id, status: { $ne: 'finished' } },
      { $set: { status: 'finished', response, finishedAt: new Date() } },
      { ...durable, returnDocument: 'after' },
    );
    if (updated) return updated.response;
    return (await collection.findOne({ _id: record._id })).response;
  }

  async function replay(record) {
    if (record.status === 'finished') return { ...record.response, replayed: true };
    const stillRunning = record.status === 'processing' &&
      Date.now() - record.startedAt.getTime() < abandonedAfterMs;
    if (stillRunning) return pending(record.operationId, true);

    let product;
    try {
      product = await products.findCreation(record);
    } catch (error) {
      log.error({ event: 'product_creation_lookup_failed', operationId: record.operationId, code: error.code });
      return pending(record.operationId, true);
    }
    // A negative lookup does not prove that Shopify rejected the earlier write.
    if (!product) return pending(record.operationId, true);

    const hasStock = record.request.variants?.some(variant => variant.stock);
    const response = hasStock
      ? { status: 409, body: { error: {
          code: 'CREATION_INVENTORY_REVIEW',
          message: 'The product exists. Read its current stock and use PUT for any remaining inventory changes.',
          details: { operationId: record.operationId, productId: product.id },
        } } }
      : created({ product, completed: [{ operation: 'product_and_variants_created' }] });
    return { ...(await finish(record, response)), replayed: true };
  }

  return async function createOnce(key, request) {
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
      throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Use an Idempotency-Key of 8–128 letters, digits, dots, underscores, colons or hyphens');
    }

    const operationId = randomUUID();
    const slug = request.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '');
    const record = {
      _id: hash(JSON.stringify([shopDomain, 'product_create', key])),
      shopDomain, request, fingerprint: hash(canonicalJson(request)),
      operationId, handle: (slug || 'product') + '-' + operationId,
      status: 'processing', startedAt: new Date(),
    };
    try {
      await collection.insertOne(record, durable);
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const existing = await collection.findOne({ _id: record._id });
      if (existing.fingerprint !== record.fingerprint) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request');
      }
      return replay(existing);
    }

    let response;
    try {
      response = created(await products.create(request, record));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code === 'SHOPIFY_OUTCOME_UNKNOWN') {
        await collection.updateOne({ _id: record._id, status: 'processing' }, { $set: { status: 'uncertain' } }, durable);
        log.error({ event: 'product_creation_outcome_unknown', operationId, code: error.code });
        return pending(operationId, false);
      }
      response = { status: error.status, body: {
        error: { code: error.code, message: error.message, details: error.details },
      } };
    }
    return finish(record, response);
  };
}

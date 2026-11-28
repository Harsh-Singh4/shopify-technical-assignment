import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';
import { createAuditService } from '../src/audit-service.js';
import { ApiError } from '../src/errors.js';
import { createProductCreations } from '../src/product-creations.js';
import { createProductService } from '../src/products.js';
import { createShopifyClient } from '../src/shopify.js';
import { registerConfiguredStore } from '../src/store-registry.js';
import { createActivityStore } from '../src/webhooks.js';
import * as gql from '../src/graphql.js';

const config = {
  SHOPIFY_SHOP: 'assignment-test.myshopify.com',
  SHOPIFY_CLIENT_ID: 'fixture-client',
  SHOPIFY_CLIENT_SECRET: 'fixture-webhook-secret',
  APP_API_KEY: 'fixture-api-key-for-local-tests',
};
const productId = 'gid://shopify/Product/10';
const variantId = 'gid://shopify/ProductVariant/20';
const locationId = 'gid://shopify/Location/30';
const inventoryItemId = 'gid://shopify/InventoryItem/40';
const variant = {
  id: variantId, price: '30.00', selectedOptions: [{ name: 'Size', value: 'Small' }],
  inventoryItem: { id: inventoryItemId, tracked: true },
};
const product = { id: productId, title: 'Demo product', variants: { nodes: [variant] } };

async function withServer(t, products, activities = { record: async () => true }, productCreations, isConnected, audit) {
  const server = createApp({ config, products, activities, productCreations, isConnected, audit, log: { error() {} } }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return (path, options = {}) => fetch('http://127.0.0.1:' + server.address().port + path, {
    ...options,
    headers: { Authorization: 'Bearer ' + config.APP_API_KEY, ...options.headers },
  });
}
const body = (method, payload) => ({
  method, body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' },
});

test('keyed creates claim once, replay durable outcomes and reconcile uncertain writes without retrying them', async t => {
  const mongo = new MongoClient(process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 4000 });
  const db = mongo.db('assignment_test_' + randomUUID().replaceAll('-', ''));
  await mongo.connect();
  t.after(async () => { try { await db.dropDatabase(); } finally { await mongo.close(); } });
  const collection = db.collection('product_creations');
  const shopDomain = config.SHOPIFY_SHOP;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const written = new Map();
  let writes = 0;
  let discoverable = false;
  const products = {
    async create(request, operation) {
      writes++;
      written.set(operation.handle, { ...product, title: request.title });
      if (request.title === 'Concurrent') {
        started.resolve();
        await release.promise;
        return { product, completed: [] };
      }
      if (request.title === 'Known partial') {
        throw new ApiError(422, 'PARTIAL_WRITE', 'Stock failed', { productId });
      }
      throw new ApiError(502, 'SHOPIFY_OUTCOME_UNKNOWN', 'Response lost');
    },
    async findCreation({ handle }) { return discoverable ? written.get(handle) : null; },
  };
  const handler = () => createProductCreations({ collection, shopDomain, products, log: { error() {} } });
  const call = await withServer(t, products, undefined, handler());
  const request = (client, key, payload) => {
    const options = body('POST', payload);
    options.headers['Idempotency-Key'] = key;
    return client('/api/products', options);
  };
  assert.equal((await request(call, 'invalid', { title: 'Invalid key' })).status, 400);
  const firstTask = request(call, 'concurrent-key', { title: 'Concurrent', vendor: 'Demo' });
  await started.promise;
  try {
    const duplicate = await request(call, 'concurrent-key', { vendor: 'Demo', title: 'Concurrent' });
    assert.equal(duplicate.status, 202);
    assert.equal(duplicate.headers.get('retry-after'), '5');
    assert.equal(duplicate.headers.get('idempotency-replayed'), 'true');
    const mismatch = await request(call, 'concurrent-key', { title: 'Changed' });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(writes, 1);
  } finally { release.resolve(); }
  const first = await firstTask;
  assert.equal(first.status, 201);
  const firstBody = await first.json();

  // A freshly constructed handler sees the same MongoDB state.
  const restarted = await withServer(t, products, undefined, handler());
  const replay = await request(restarted, 'concurrent-key', { title: 'Concurrent', vendor: 'Demo' });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('location'), first.headers.get('location'));
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(await replay.json(), firstBody);
  assert.equal(writes, 1);

  const partial = await request(call, 'partial-write', { title: 'Known partial' });
  const partialReplay = await request(restarted, 'partial-write', { title: 'Known partial' });
  assert.equal(partial.status, 422);
  assert.equal(partialReplay.status, 422);
  assert.deepEqual(await partial.json(), await partialReplay.json());
  assert.equal(writes, 2);

  const lost = { title: 'Lost response' };
  assert.equal((await request(call, 'unknown-create', lost)).status, 202);
  assert.equal((await request(restarted, 'unknown-create', lost)).status, 202);
  discoverable = true;
  const recovered = await request(restarted, 'unknown-create', lost);
  assert.equal(recovered.status, 201);
  assert.equal((await recovered.json()).product.id, productId);
  assert.equal(writes, 3);

  const stock = { title: 'Unknown stock', variants: [{ price: '10.00', stock: { locationId, quantity: 8 } }] };
  assert.equal((await request(call, 'unknown-stock', stock)).status, 202);
  await collection.updateOne({ 'request.title': 'Unknown stock' }, {
    $set: { status: 'processing', startedAt: new Date(Date.now() - 31 * 60 * 1000) },
  });
  const review = await request(restarted, 'unknown-stock', stock);
  assert.equal(review.status, 409);
  assert.equal((await review.json()).error.code, 'CREATION_INVENTORY_REVIEW');
  assert.equal((await request(restarted, 'unknown-stock', stock)).status, 409);
  assert.equal(writes, 4);
});
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('GET uses authenticated Shopify GraphQL, cursor pagination and status filter', async t => {
  let calls = 0;
  const result = { nodes: [product], pageInfo: { hasNextPage: true, endCursor: 'p2' } };
  const graphql = createShopifyClient(config, { fetcher: async (url, request) => {
    calls++;
    if (calls === 1) {
      assert.equal(new URL(url).pathname, '/admin/oauth/access_token');
      assert.equal(request.body.get('grant_type'), 'client_credentials');
      return json({ access_token: 'fixture-token', expires_in: 86400 });
    }
    assert.equal(new URL(url).pathname, '/admin/api/2026-10/graphql.json');
    assert.equal(request.headers['X-Shopify-Access-Token'], 'fixture-token');
    const sent = JSON.parse(request.body);
    assert.equal(sent.query, gql.listProducts);
    assert.deepEqual(sent.variables, { first: 2, after: 'p1', filter: 'status:active' });
    return json({ data: { products: result } });
  }});
  const call = await withServer(t, createProductService(graphql));
  const response = await call('/api/products?limit=2&after=p1&status=ACTIVE');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  assert.equal((await call('/api/products?limit=999')).status, 400);
  assert.equal((await call('/api/products', { headers: { Authorization: 'Bearer invalid' } })).status, 401);
  assert.equal(calls, 2);
});

test('POST creates a product and activates stock, reporting partial failure when stock fails', async t => {
  let failStock = false;
  const service = createProductService(async (document, variables) => {
    if (document === gql.locationContext) return { location: { id: locationId, isActive: true } };
    if (document === gql.createProduct) {
      assert.deepEqual(variables.input.productOptions, [{ name: 'Size', values: [{ name: 'Small' }] }]);
      assert.equal(variables.input.variants[0].inventoryItem.tracked, true);
      return { productSet: { product, userErrors: [] } };
    }
    if (document === gql.inventoryContext) return { inventoryItem: { tracked: true, inventoryLevel: null } };
    assert.equal(document, gql.activateInventory);
    assert.equal(variables.quantity, 8);
    assert.ok(variables.key);
    return { inventoryActivate: { userErrors: failStock ? [{ message: 'Location rejected stock' }] : [] } };
  });
  const call = await withServer(t, service);
  const payload = { title: 'Demo product', variants: [{ price: '30.00', options: { Size: 'Small' }, stock: { locationId, quantity: 8 } }] };
  const created = await call('/api/products', body('POST', payload));
  assert.equal(created.status, 201);
  assert.equal((await created.json()).completed.length, 2);

  failStock = true;
  const partial = await call('/api/products', body('POST', payload));
  assert.equal(partial.status, 422);
  const { error } = await partial.json();
  assert.equal(error.code, 'PARTIAL_WRITE');
  assert.equal(error.details.productId, productId);
  assert.deepEqual(error.details.completed, [{ operation: 'product_and_variants_created' }]);
  assert.equal(error.details.failure.code, 'SHOPIFY_USER_ERRORS');
});

test('PUT validates ownership and stock before writing and sends a compare-and-set guard', async t => {
  const calls = [];
  const service = createProductService(async (document, variables) => {
    calls.push(document);
    if (document === gql.productDetails) return { product };
    if (document === gql.variantContext) return { nodes: [{ ...variant, product: { id: productId } }] };
    if (document === gql.locationContext) return { location: { id: locationId, isActive: true } };
    if (document === gql.inventoryContext) return { inventoryItem: {
      tracked: true, inventoryLevel: { quantities: [{ name: 'available', quantity: 4 }] },
    }};
    if (document === gql.updateProduct) return { productUpdate: { userErrors: [] } };
    if (document === gql.updateVariants) {
      assert.equal(variables.variants[0].price, '33.00');
      return { productVariantsBulkUpdate: { userErrors: [] } };
    }
    assert.equal(document, gql.setInventory);
    assert.deepEqual(variables.input.quantities[0], {
      inventoryItemId, locationId, quantity: 6, changeFromQuantity: 4,
    });
    assert.ok(variables.key);
    return { inventorySetQuantities: { userErrors: [] } };
  });
  const call = await withServer(t, service);
  const route = '/api/products/' + encodeURIComponent(productId);
  const update = { status: 'ACTIVE', variants: [{ id: variantId, price: '33.00' }], inventory: [
    { variantId, locationId, quantity: 6, expectedQuantity: 3 },
  ] };
  const conflict = await call(route, body('PUT', update));
  assert.equal(conflict.status, 409);
  assert.ok(!calls.includes(gql.updateProduct));
  update.inventory[0].expectedQuantity = 4;
  const success = await call(route, body('PUT', update));
  assert.equal(success.status, 200);
  assert.equal((await success.json()).completed.length, 3);
});

test('GraphQL throttling retries while an ambiguous non-idempotent write does not', async () => {
  let reads = 0;
  let writes = 0;
  let auth = 0;
  const graphql = createShopifyClient(config, { wait: async () => {}, fetcher: async (url, request) => {
    if (url.endsWith('/access_token')) {
      auth++;
      return json({ access_token: 'fixture-token', expires_in: 86400 });
    }
    if (JSON.parse(request.body).query === 'mutation write') {
      writes++;
      throw new Error('network disconnected');
    }
    if (++reads === 1) return json({ errors: [{ extensions: { code: 'THROTTLED' } }] });
    return json({ data: { ok: true } });
  }});
  assert.deepEqual(await graphql('query read', {}, { retrySafe: true }), { ok: true });
  await assert.rejects(graphql('mutation write', {}, { write: true }), { code: 'SHOPIFY_OUTCOME_UNKNOWN' });
  assert.deepEqual({ reads, writes, auth }, { reads: 2, writes: 1, auth: 1 });
});

test('an inventory retry reuses its original Shopify idempotency key', async () => {
  const attempts = [];
  const graphql = createShopifyClient(config, { wait: async () => {}, fetcher: async (url, request) => {
    if (url.endsWith('/access_token')) return json({ access_token: 'fixture-token', expires_in: 86400 });
    attempts.push(JSON.parse(request.body));
    if (attempts.length === 1) throw new Error('response dropped');
    return json({ data: { inventorySetQuantities: { userErrors: [] } } });
  }});
  const variables = { key: 'fixed-idempotency-fixture' };
  await graphql(gql.setInventory, variables, { retrySafe: true, write: true });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
});

test('real MongoDB accepts one durable signed webhook under concurrent duplicate delivery', async t => {
  const mongo = new MongoClient(process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 4000 });
  const db = mongo.db('assignment_test_' + randomUUID().replaceAll('-', ''));
  await mongo.connect();
  t.after(async () => { try { await db.dropDatabase(); } finally { await mongo.close(); } });
  const collection = db.collection('activities');
  const call = await withServer(t, {}, await createActivityStore(collection));
  const payload = { admin_graphql_api_id: productId, title: '  Demo product  ', status: 'active', email: 'not-retained@example.test' };
  const sent = body('POST', payload);
  const signature = createHmac('sha256', config.SHOPIFY_CLIENT_SECRET).update(sent.body).digest('base64');
  Object.assign(sent.headers, {
    'X-Shopify-Shop-Domain': config.SHOPIFY_SHOP,
    'X-Shopify-Topic': 'products/update',
    'X-Shopify-Event-Id': 'fixture-event',
  });
  const path = '/api/webhooks/products-update';
  assert.equal((await call(path, sent)).status, 401);
  sent.headers['X-Shopify-Hmac-Sha256'] = signature;
  const replies = await Promise.all([call(path, sent), call(path, { ...sent, headers: {
    ...sent.headers, 'X-Shopify-Webhook-Id': 'different-delivery',
  } })]);
  assert.deepEqual(replies.map(response => response.status), [200, 200]);
  assert.deepEqual((await Promise.all(replies.map(response => response.json()))).map(item => item.duplicate).sort(), [false, true]);
  assert.equal(await collection.countDocuments(), 1);
  const saved = await collection.findOne();
  assert.equal(saved.actorType, 'unknown');
  assert.equal(saved.before, null);
  assert.equal(saved.after.title, payload.title);
  assert.ok(!JSON.stringify(saved).includes(payload.email));
});

test('the audit endpoint classifies registered Shopify sources and separates simulated deployments', async t => {
  const mongo = new MongoClient(process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 4000 });
  const db = mongo.db('assignment_test_' + randomUUID().replaceAll('-', ''));
  await mongo.connect();
  t.after(async () => { try { await db.dropDatabase(); } finally { await mongo.close(); } });
  const collection = db.collection('activities');
  let connected = false;
  const call = await withServer(t, {}, await createActivityStore(collection), undefined,
    async domain => connected && domain === config.SHOPIFY_SHOP);
  const webhookPath = '/api/webhooks/shopify';
  const triggeredAt = '2026-11-27T16:30:00.000Z';
  const send = (topic, id, path = webhookPath) => {
    const options = body('POST', { admin_graphql_api_id: id, title: 'Fixture', handle: 'fixture' });
    Object.assign(options.headers, {
      'X-Shopify-Hmac-Sha256': createHmac('sha256', config.SHOPIFY_CLIENT_SECRET).update(options.body).digest('base64'),
      'X-Shopify-Shop-Domain': config.SHOPIFY_SHOP,
      'X-Shopify-Topic': topic,
      'X-Shopify-Event-Id': 'same-action-id',
      'X-Shopify-Triggered-At': triggeredAt,
    });
    return call(path, options);
  };
  const collectionId = 'gid://shopify/Collection/50';
  assert.equal((await send('collections/create', collectionId)).status, 403);
  connected = true;
  assert.equal((await send('collections/create', collectionId)).status, 200);
  assert.equal((await send('collections/update', collectionId)).status, 200);
  assert.equal((await send('collections/update', productId)).status, 400);
  assert.equal((await send('collections/delete', collectionId)).status, 400);
  assert.equal((await send('collections/create', collectionId, '/api/webhooks/products-update')).status, 400);
  assert.equal((await send('products/update', productId, '/api/webhooks/products-update')).status, 200);
  assert.equal((await (await send('products/update', productId)).json()).duplicate, true);

  const themePath = '/api/activities/theme-deployment-demo';
  const deployment = body('POST', { eventId: 'test-deploy-1', theme: 'Dawn', branch: 'main', commit: 'abc1234' });
  assert.equal((await call(themePath, { ...deployment, headers: { ...deployment.headers, Authorization: 'Bearer invalid' } })).status, 401);
  assert.equal((await call(themePath, deployment)).status, 201);
  assert.equal((await (await call(themePath, deployment)).json()).duplicate, true);

  assert.equal(await collection.countDocuments(), 4);
  const created = await collection.findOne({ topic: 'collections/create' });
  assert.equal(created.action, 'created');
  assert.equal(created.resourceType, 'collection');
  assert.equal(created.actorType, 'unknown');
  assert.equal(created.before, null);
  assert.equal(created.eventTimestamp.toISOString(), triggeredAt);
  const simulated = await collection.findOne({ source: 'simulated_ci' });
  assert.equal(simulated.action, 'deployed');
  assert.deepEqual(simulated.after, { commit: 'abc1234', branch: 'main' });
});

test('dashboard APIs scope tenants, filter and paginate logs, and compare delayed observations', async t => {
  const mongo = new MongoClient(process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 4000 });
  const db = mongo.db('assignment_test_' + randomUUID().replaceAll('-', ''));
  await mongo.connect();
  t.after(async () => { try { await db.dropDatabase(); } finally { await mongo.close(); } });
  const activities = db.collection('activities'), stores = db.collection('stores');
  const secondStore = 'audit-second.myshopify.com', foreignStore = 'audit-foreign.myshopify.com';
  await stores.insertMany([
    { _id: config.SHOPIFY_SHOP, appClientId: 'app-a', name: 'First', installationStatus: 'connected' },
    { _id: secondStore, appClientId: 'app-a', name: 'Second', installationStatus: 'connected' },
    { _id: foreignStore, appClientId: 'app-b', name: 'Foreign', installationStatus: 'connected' },
  ]);
  const seed = await activities.insertMany([
    { shopDomain: secondStore, resourceType: 'theme', resourceName: 'Dawn', action: 'deployed',
      source: 'simulated_ci', actorType: 'system', receivedAt: new Date('2026-11-27T15:03:00Z') },
    { shopDomain: config.SHOPIFY_SHOP, resourceType: 'collection', resourceId: 'gid://shopify/Collection/42',
      resourceName: 'Demo [new]', action: 'updated', source: 'shopify_webhook', actorType: 'unknown',
      eventTimestamp: new Date('2026-11-27T14:00:00Z'), receivedAt: new Date('2026-11-27T15:02:00Z'),
      before: null, after: { title: 'Demo [new]', handle: 'demo' } },
    { shopDomain: config.SHOPIFY_SHOP, resourceType: 'collection', resourceId: 'gid://shopify/Collection/42',
      resourceName: 'Demo old', action: 'created', source: 'shopify_webhook', actorType: 'unknown',
      eventTimestamp: new Date('2026-11-27T13:00:00Z'), receivedAt: new Date('2026-11-27T15:04:00Z'),
      before: null, after: { title: 'Demo old', handle: 'demo' } },
    { shopDomain: foreignStore, resourceType: 'collection', resourceName: 'Foreign',
      receivedAt: new Date('2026-11-27T15:05:00Z') },
  ]);
  const audit = createAuditService({ activities, stores, appClientId: 'app-a' });
  const call = await withServer(t, {}, undefined, undefined, undefined, audit);
  const response = await call('/api/activities?limit=1');
  assert.match(response.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
  const first = await response.json();
  assert.equal(first.activities[0].resourceName, 'Demo old');
  const second = await (await call('/api/activities?limit=1&cursor=' + first.nextCursor)).json();
  assert.equal(second.activities[0].resourceName, 'Dawn');
  assert.equal((await call('/api/activities?cursor=bad')).status, 400);
  const filtered = await (await call('/api/activities?' + new URLSearchParams({
    store: config.SHOPIFY_SHOP, category: 'collection', action: 'updated', actor: 'unknown', q: '[',
    from: '2026-11-27T19:00:00+05:30', to: '2026-11-27T20:00:00+05:30',
  }))).json();
  assert.deepEqual(filtered.activities.map(row => row.resourceName), ['Demo [new]']);
  assert.deepEqual(await (await call('/api/activities/summary')).json(),
    { total: 3, unknownActors: 2, deployments: 1, connectedStores: 2 });
  const detail = await (await call('/api/activities/' + seed.insertedIds[1])).json();
  assert.equal(detail.comparison.basis, 'previous_observation');
  assert.deepEqual(detail.comparison.changes, [{ field: 'title', before: 'Demo old', after: 'Demo [new]' }]);
  assert.equal((await call('/api/activities/' + seed.insertedIds[3])).status, 404);
  assert.equal((await call('/api/activities/' + new ObjectId(), { headers: { Authorization: 'Bearer invalid' } })).status, 401);
  assert.deepEqual((await (await call('/api/stores')).json()).stores.map(store => store.name), ['First', 'Second']);
  const verifiedForeign = async () => ({ shop: { id: 'gid://shopify/Shop/99', name: 'Foreign', myshopifyDomain: foreignStore } });
  await assert.rejects(registerConfiguredStore(stores, verifiedForeign, foreignStore, 'app-a'), { code: 'AUDIT_STORE_CONFLICT' });
});

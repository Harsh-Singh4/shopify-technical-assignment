import { MongoClient } from 'mongodb';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createAuditService } from './audit-service.js';
import { readConfig } from './config.js';
import { ApiError } from './errors.js';
import { createProductCreations } from './product-creations.js';
import { createProductService } from './products.js';
import { createShopifyClient } from './shopify.js';
import { registerConfiguredStore } from './store-registry.js';
import { createActivityStore } from './webhooks.js';

async function start() {
  const config = readConfig();
  const mongo = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    await mongo.connect();
    const database = mongo.db(config.MONGODB_DATABASE);
    const activityRows = database.collection('activities');
    const stores = database.collection('stores');
    const activities = await createActivityStore(activityRows);
    const graphql = createShopifyClient(config);
    const products = createProductService(graphql);
    const productCreations = createProductCreations({
      collection: database.collection('product_creations'), shopDomain: config.SHOPIFY_SHOP, products,
    });
    const appClientId = config.SHOPIFY_CLIENT_ID;
    const isConnected = async shopDomain => Boolean(await stores.findOne(
      { _id: shopDomain, appClientId, installationStatus: 'connected' }, { projection: { _id: 1 } },
    ));
    const audit = createAuditService({
      activities: activityRows, stores, appClientId,
      connectStore(domain) {
        if (domain !== config.SHOPIFY_SHOP) throw new ApiError(403, 'AUDIT_STORE', 'Only the locally configured store can be connected here');
        return registerConfiguredStore(stores, graphql, domain, appClientId);
      },
    });
    const dashboardPath = fileURLToPath(new URL('../../dashboard/dist/', import.meta.url));
    const server = createApp({ config, products, activities, productCreations, isConnected, audit, dashboardPath })
      .listen(config.PORT, '127.0.0.1');
    server.once('listening', () => console.log('Shopify assignment API listening on http://127.0.0.1:' + config.PORT));
    server.once('error', async error => {
      console.error('Could not start HTTP server:', error.code ?? error.name);
      await mongo.close();
      process.exitCode = 1;
    });
    const stop = () => server.close(() => void mongo.close());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    await mongo.close();
    throw error;
  }
}

start().catch(error => {
  if (error.name === 'ZodError') {
    console.error('Invalid configuration:', error.issues.map(issue => issue.path.join('.')).join(', '));
  } else {
    console.error('Could not start backend:', error.name);
  }
  process.exitCode = 1;
});

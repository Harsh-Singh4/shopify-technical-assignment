import { MongoClient } from 'mongodb';
import { readConfig } from '../src/config.js';
import { createShopifyClient } from '../src/shopify.js';
import { registerConfiguredStore } from '../src/store-registry.js';
import { createActivityStore } from '../src/webhooks.js';

async function connect() {
  const config = readConfig();
  const mongo = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    await mongo.connect();
    const database = mongo.db(config.MONGODB_DATABASE);
    await createActivityStore(database.collection('activities'));
    const store = await registerConfiguredStore(
      database.collection('stores'), createShopifyClient(config), config.SHOPIFY_SHOP, config.SHOPIFY_CLIENT_ID,
    );
    console.log(JSON.stringify({
      shopDomain: store._id, name: store.name, installationStatus: store.installationStatus,
      connectedAt: store.connectedAt, lastVerifiedAt: store.lastVerifiedAt,
    }, null, 2));
  } finally {
    await mongo.close();
  }
}

connect().catch(error => {
  const detail = error.name === 'ZodError'
    ? error.issues.map(issue => issue.path.join('.')).join(', ')
    : error.code ?? error.name;
  console.error('Could not verify and register the audit store:', detail);
  process.exitCode = 1;
});

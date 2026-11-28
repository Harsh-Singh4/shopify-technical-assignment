import { readConfig } from '../src/config.js';
import { shopifyAuditTopics } from '../src/audit-events.js';
import { createShopifyClient, mutationResult } from '../src/shopify.js';
import { listWebhooks, subscribeWebhook } from '../src/graphql.js';

async function register() {
  const base = new URL(process.env.WEBHOOK_BASE_URL);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('WEBHOOK_BASE_URL must be the origin of your public HTTPS tunnel');
  }
  const audit = process.argv.includes('--audit');
  const uri = new URL(audit ? '/api/webhooks/shopify' : '/api/webhooks/products-update', base).href;
  const topics = audit ? [...shopifyAuditTopics.values()].map(event => event.subscription) : ['PRODUCTS_UPDATE'];
  const graphql = createShopifyClient(readConfig());
  const registered = new Set();
  let after;
  do {
    const { webhookSubscriptions } = await graphql(listWebhooks, { after, topics }, { retrySafe: true });
    for (const subscription of webhookSubscriptions.nodes) {
      if (subscription.uri === uri) registered.add(subscription.topic);
    }
    after = webhookSubscriptions.pageInfo.hasNextPage ? webhookSubscriptions.pageInfo.endCursor : undefined;
  } while (after);
  for (const topic of topics) {
    if (registered.has(topic)) {
      console.log(topic + ' already registered');
      continue;
    }
    const data = await graphql(subscribeWebhook, { topic, subscription: { uri, format: 'JSON' } }, { write: true });
    mutationResult(data, 'webhookSubscriptionCreate');
    console.log(topic + ' registered');
  }
}

register().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

import { z } from 'zod';
import { MongoServerError } from 'mongodb';
import { shopDomain } from './config.js';
import { ApiError } from './errors.js';

const verifiedShop = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Shop\/[0-9]+$/),
  name: z.string().trim().min(1),
  myshopifyDomain: shopDomain,
});

export async function registerConfiguredStore(collection, graphql, expectedDomain, appClientId) {
  const result = await graphql(`query AuditStoreIdentity {
    shop { id name myshopifyDomain }
  }`, {}, { retrySafe: true });
  const shop = verifiedShop.safeParse(result.shop);
  if (!shop.success || shop.data.myshopifyDomain !== expectedDomain) {
    throw new ApiError(502, 'SHOP_IDENTITY_MISMATCH', 'Shopify did not verify the configured store identity');
  }

  const now = new Date();
  try {
    return await collection.findOneAndUpdate(
      { _id: shop.data.myshopifyDomain, appClientId: { $in: [appClientId, null] } },
      {
        $set: {
          shopifyId: shop.data.id,
          appClientId,
          name: shop.data.name,
          installationStatus: 'connected',
          credentialSource: 'environment',
          lastVerifiedAt: now,
        },
        $setOnInsert: { connectedAt: now },
      },
      { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority', j: true } },
    );
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    throw new ApiError(409, 'AUDIT_STORE_CONFLICT', 'The store already belongs to another audit app');
  }
}

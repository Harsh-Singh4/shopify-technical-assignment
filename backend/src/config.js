import { z } from 'zod';

export const shopDomain = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/);
export const apiVersion = '2026-10';

export function readConfig(env = process.env) {
  return z.object({
    SHOPIFY_SHOP: shopDomain,
    SHOPIFY_CLIENT_ID: z.string().min(1),
    SHOPIFY_CLIENT_SECRET: z.string().min(1),
    APP_API_KEY: z.string().min(24),
    MONGODB_URI: z.string().min(1),
    MONGODB_DATABASE: z.string().min(1).default('shopify_assignment'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  }).parse(env);
}

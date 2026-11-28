import { z } from 'zod';
import { ApiError } from './errors.js';

const shortText = z.string().trim().min(1).max(255);
const money = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/);
const quantity = z.number().int().min(0).max(1_000_000_000);
export const gid = kind => z.string().regex(new RegExp('^gid://shopify/' + kind + '/[0-9]+$'));
export const cursor = z.string().min(1).max(2048);
const locationId = gid('Location');
const variantId = gid('ProductVariant');
const stock = z.object({ locationId, quantity }).strict();
const status = z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED']);

const fields = {
  title: shortText,
  descriptionHtml: z.string().max(30000).optional(),
  vendor: z.string().trim().max(255).optional(),
  productType: z.string().trim().max(255).optional(),
  tags: z.array(shortText).max(100).optional(),
  status: status.optional(),
};
const priceFields = {
  price: money,
  compareAtPrice: money.nullable().optional(),
  sku: z.string().trim().max(255).optional(),
};
const createVariant = z.object({
  ...priceFields,
  options: z.record(shortText, shortText).optional(),
  stock: stock.optional(),
}).strict();

export const createInput = z.object({
  ...fields,
  variants: z.array(createVariant).min(1).max(20).optional(),
}).strict().superRefine(({ variants }, ctx) => {
  if (!variants) return;
  const names = Object.keys(variants[0].options ?? {}).sort();
  const seen = new Set();
  if (names.length > 3 || (!names.length && variants.length > 1)) {
    ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Use one to three options when creating multiple variants' });
  }
  for (const [index, variant] of variants.entries()) {
    const options = variant.options ?? {};
    const key = JSON.stringify(names.map(name => options[name]?.toLowerCase()));
    const wrongNames = JSON.stringify(Object.keys(options).sort()) !== JSON.stringify(names);
    if (wrongNames || seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['variants', index, 'options'], message: 'Use the same option names and distinct combinations' });
    }
    seen.add(key);
  }
});

const variantUpdate = z.object({ id: variantId, ...priceFields }).partial().required({ id: true }).strict()
  .refine(value => Object.keys(value).length > 1, 'Provide at least one variant field');

export const updateInput = z.object({
  ...fields,
  variants: z.array(variantUpdate).min(1).max(20).optional(),
  inventory: z.array(stock.extend({
    variantId,
    expectedQuantity: z.number().int().min(-1_000_000_000).max(1_000_000_000).nullable(),
  })).min(1).max(20).optional(),
}).partial().strict().superRefine((value, ctx) => {
  const variants = (value.variants ?? []).map(entry => entry.id);
  const levels = (value.inventory ?? []).map(entry => entry.variantId + ':' + entry.locationId);
  if (!Object.keys(value).length || new Set(variants).size !== variants.length || new Set(levels).size !== levels.length) {
    ctx.addIssue({ code: 'custom', message: 'Provide changes and specify each variant or inventory level only once' });
  }
});
export const listInput = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(10),
  after: cursor.optional(),
  status: status.optional(),
}).strict();
export const pageInput = z.object({ after: cursor.optional() }).strict();
export const stockInput = z.object({ variantId, locationId }).strict();

export function validate(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError(400, 'VALIDATION', 'Invalid request',
    result.error.issues.map(({ path, message }) => ({ path, message })));
  return result.data;
}

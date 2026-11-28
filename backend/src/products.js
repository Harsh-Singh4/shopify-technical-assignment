import { randomUUID } from 'node:crypto';
import { ApiError } from './errors.js';
import { mutationResult } from './shopify.js';
import * as gql from './graphql.js';

export function createProductService(graphql) {
  const query = (document, variables) => graphql(document, variables, { retrySafe: true });
  const mutate = async (document, key, variables, retrySafe = false) =>
    mutationResult(await graphql(document, variables, { retrySafe, write: true }), key);

  async function location(id) {
    if (!(await query(gql.locationContext, { id })).location?.isActive) {
      throw new ApiError(422, 'INVALID_LOCATION', 'Choose an active Shopify location');
    }
  }

  async function variantsForProduct(productId, ids) {
    if (!ids.length) return new Map();
    const { nodes } = await query(gql.variantContext, { ids });
    if (nodes.some(node => node?.product?.id !== productId)) {
      throw new ApiError(422, 'INVALID_VARIANT', 'Each variant must belong to the specified product');
    }
    return new Map(nodes.map(node => [node.id, node]));
  }

  async function stockAt(item, locationId) {
    const { inventoryItem } = await query(gql.inventoryContext, { item, location: locationId });
    if (!inventoryItem?.tracked) throw new ApiError(422, 'UNTRACKED_INVENTORY', 'Enable tracking on this inventory item first');
    const level = inventoryItem.inventoryLevel;
    if (!level) return null;
    const available = level.quantities.find(entry => entry.name === 'available');
    if (!available) throw new ApiError(502, 'INVENTORY_UNAVAILABLE', 'Shopify did not return available inventory');
    return available.quantity;
  }

  async function writeStock(item, stock, current) {
    if (current === stock.quantity) return;
    // Retries of this mutation within the GraphQL client reuse the same key.
    const key = randomUUID();
    if (current === null) {
      await mutate(gql.activateInventory, 'inventoryActivate',
        { item, location: stock.locationId, quantity: stock.quantity, key }, true);
      return;
    }
    await mutate(gql.setInventory, 'inventorySetQuantities', {
      key,
      input: {
        name: 'available',
        reason: 'correction',
        quantities: [{
          inventoryItemId: item,
          locationId: stock.locationId,
          quantity: stock.quantity,
          changeFromQuantity: current,
        }],
      },
    }, true);
  }

  async function reportPartial(productId, completed, work) {
    try {
      return await work();
    } catch (error) {
      if (!completed.length || !(error instanceof ApiError)) throw error;
      throw new ApiError(error.status, 'PARTIAL_WRITE', 'Some changes succeeded before a later operation failed', {
        productId,
        completed,
        failure: { code: error.code, message: error.message, details: error.details },
      }, error);
    }
  }

  return {
    async list({ limit, after, status }) {
      const filter = 'status:' + (status?.toLowerCase() ?? 'active,draft,archived,unlisted');
      return (await query(gql.listProducts, { first: limit, after, filter })).products;
    },

    async get(id, after) {
      const { product } = await query(gql.productDetails, { id, after });
      if (!product) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      return product;
    },

    async locations(after) {
      return (await query(gql.locations, { after })).locations;
    },

    async inventory(productId, { variantId, locationId }) {
      const variants = await variantsForProduct(productId, [variantId]);
      const item = variants.get(variantId).inventoryItem.id;
      return { variantId, locationId, inventoryItemId: item, quantity: await stockAt(item, locationId) };
    },

    async findCreation({ handle, operationId }) {
      const { productByIdentifier: product } = await query(gql.findProductCreation, { identifier: { handle } });
      if (product?.creationMarker?.value !== operationId) return null;
      const { creationMarker, ...publicProduct } = product;
      return publicProduct;
    },

    async create({ variants, status = 'DRAFT', ...fields }, operation) {
      const stockRequests = variants?.filter(variant => variant.stock) ?? [];
      for (const id of new Set(stockRequests.map(variant => variant.stock.locationId))) await location(id);

      const optionValues = variant => variant.options && Object.keys(variant.options).length
        ? variant.options : { Title: 'Default Title' };
      const input = { ...fields, status };
      if (operation) {
        input.handle = operation.handle;
        input.metafields = [{
          namespace: 'assignment', key: 'creation_id', type: 'single_line_text_field', value: operation.operationId,
        }];
      }
      if (variants) {
        const names = Object.keys(optionValues(variants[0]));
        if (operation) names.sort();
        input.productOptions = names.map(name => ({
          name,
          values: [...new Set(variants.map(variant => optionValues(variant)[name]))].map(value => ({ name: value })),
        }));
        input.variants = variants.map(({ price, compareAtPrice, sku, stock, ...variant }) => ({
          price,
          compareAtPrice,
          optionValues: names.map(name => ({ optionName: name, name: optionValues(variant)[name] })),
          inventoryItem: sku !== undefined || stock ? { sku, tracked: stock ? true : undefined } : undefined,
        }));
      }

      const { product } = await mutate(gql.createProduct, 'productSet', { input });
      const completed = [{ operation: 'product_and_variants_created' }];
      return reportPartial(product.id, completed, async () => {
        for (const request of stockRequests) {
          const options = optionValues(request);
          const variant = product.variants.nodes.find(candidate =>
            candidate.selectedOptions.length === Object.keys(options).length &&
            candidate.selectedOptions.every(({ name, value }) => options[name] === value));
          if (!variant) throw new ApiError(502, 'VARIANT_NOT_RETURNED', 'Shopify did not return the configured variant');
          const item = variant.inventoryItem.id;
          const current = await stockAt(item, request.stock.locationId);
          // During creation, preserve stock written by any concurrent actor.
          if (current !== null && current !== 0 && current !== request.stock.quantity) {
            throw new ApiError(409, 'INVENTORY_CONFLICT', 'Initial stock changed. Read it before updating.');
          }
          await writeStock(item, request.stock, current);
          completed.push({ operation: 'inventory_set', variantId: variant.id, ...request.stock });
        }
        return { product, completed };
      });
    },

    async update(id, { variants = [], inventory = [], ...fields }) {
      await this.get(id);
      const ids = [...new Set([...variants.map(variant => variant.id), ...inventory.map(stock => stock.variantId)])];
      const known = await variantsForProduct(id, ids);
      for (const locationId of new Set(inventory.map(stock => stock.locationId))) await location(locationId);
      for (const stock of inventory) {
        const current = await stockAt(known.get(stock.variantId).inventoryItem.id, stock.locationId);
        if (current !== stock.expectedQuantity) {
          throw new ApiError(409, 'INVENTORY_CONFLICT', 'Inventory changed. Refresh it before retrying.',
            { variantId: stock.variantId, locationId: stock.locationId, currentQuantity: current });
        }
      }

      const completed = [];
      return reportPartial(id, completed, async () => {
        if (Object.keys(fields).length) {
          await mutate(gql.updateProduct, 'productUpdate', { input: { id, ...fields } });
          completed.push({ operation: 'product_updated' });
        }
        if (variants.length) {
          const inputs = variants.map(({ sku, ...variant }) => ({ ...variant, inventoryItem: sku === undefined ? undefined : { sku } }));
          await mutate(gql.updateVariants, 'productVariantsBulkUpdate', { id, variants: inputs });
          completed.push({ operation: 'variants_updated', ids: variants.map(variant => variant.id) });
        }
        for (const { expectedQuantity, ...stock } of inventory) {
          await writeStock(known.get(stock.variantId).inventoryItem.id, stock, expectedQuantity);
          completed.push({ operation: 'inventory_set', ...stock });
        }
        return { product: await this.get(id), completed };
      });
    },
  };
}

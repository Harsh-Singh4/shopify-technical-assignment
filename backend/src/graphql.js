const pageInfo = 'pageInfo { hasNextPage endCursor }';
const variant = 'id title sku price compareAtPrice selectedOptions { name value } inventoryItem { id tracked }';
const product = 'id title handle description status vendor productType tags updatedAt';
const productWithVariants = product + ' variants(first: 20) { nodes { ' + variant + ' } ' + pageInfo + ' }';
const errors = 'userErrors { field message }';
const inventoryErrors = 'userErrors { field message code }';

export const listProducts = `query ListProducts($first: Int!, $after: String, $filter: String!) {
  products(first: $first, after: $after, query: $filter) {
    nodes { ${productWithVariants} } ${pageInfo}
  }
}`;
export const productDetails = `query ProductDetails($id: ID!, $after: String) {
  product(id: $id) { ${product} variants(first: 20, after: $after) { nodes { ${variant} } ${pageInfo} } }
}`;
export const createProduct = `mutation CreateProduct($input: ProductSetInput!) {
  productSet(input: $input, synchronous: true) { product { ${productWithVariants} } ${errors} }
}`;
export const findProductCreation = `query FindProductCreation($identifier: ProductIdentifierInput!) {
  productByIdentifier(identifier: $identifier) {
    ${productWithVariants}
    creationMarker: metafield(namespace: "assignment", key: "creation_id") { value }
  }
}`;
export const updateProduct = `mutation UpdateProduct($input: ProductUpdateInput!) {
  productUpdate(product: $input) { product { ${product} } ${errors} }
}`;
export const updateVariants = `mutation UpdateVariants($id: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $id, variants: $variants, allowPartialUpdates: false) {
    productVariants { ${variant} } ${errors}
  }
}`;
export const variantContext = `query VariantContext($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on ProductVariant { ${variant} product { id } }
  }
}`;
export const locationContext = `query LocationContext($id: ID!) { location(id: $id) { id isActive } }`;
export const locations = `query Locations($after: String) {
  locations(first: 30, after: $after) { nodes { id name isActive } ${pageInfo} }
}`;
export const inventoryContext = `query InventoryContext($item: ID!, $location: ID!) {
  inventoryItem(id: $item) {
    tracked
    inventoryLevel(locationId: $location) { quantities(names: ["available"]) { name quantity } }
  }
}`;
export const activateInventory = `mutation ActivateInventory($item: ID!, $location: ID!, $quantity: Int!, $key: String!) {
  inventoryActivate(inventoryItemId: $item, locationId: $location, available: $quantity) @idempotent(key: $key) {
    inventoryLevel { id } ${errors}
  }
}`;
export const setInventory = `mutation SetInventory($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { createdAt } ${inventoryErrors}
  }
}`;
export const listWebhooks = `query ListWebhooks($after: String, $topics: [WebhookSubscriptionTopic!]! = [PRODUCTS_UPDATE]) {
  webhookSubscriptions(first: 50, after: $after, topics: $topics) { nodes { id uri topic } ${pageInfo} }
}`;
export const subscribeWebhook = `mutation SubscribeWebhook($subscription: WebhookSubscriptionInput!, $topic: WebhookSubscriptionTopic! = PRODUCTS_UPDATE) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $subscription) {
    webhookSubscription { id uri topic } ${errors}
  }
}`;

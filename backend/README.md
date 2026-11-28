# Part 2 — Shopify product API

The Express service uses Shopify Admin GraphQL `2026-10` for the development store and MongoDB for durable webhook events. It listens on loopback by default.

## Run locally

1. Use Node.js 22.12+ and a running MongoDB instance.
2. Run `npm ci` in this directory and copy `.env.example` to `.env`.
3. Set `SHOPIFY_SHOP` to the development store's full `.myshopify.com` domain. Set `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` from the installed app in the Shopify Dev Dashboard. The store and app must be in the same organization for client credentials.
4. Set `APP_API_KEY` to a random value with at least 24 characters. Set `MONGODB_URI` to `mongodb://127.0.0.1:27017` for local MongoDB and `MONGODB_DATABASE` to `shopify_assignment`. Set `PORT` only if you need a port other than 5000.
5. Install the app with `write_products`, `write_inventory`, and `read_locations`. The write scopes include the corresponding read scopes. Configure app webhook API version `2026-10`.
6. Run `npm start`. Send `Authorization: Bearer <APP_API_KEY>` with product and location API calls.

Store credentials in the ignored `.env` file or a deployment secret store. The backend caches and refreshes the expiring Shopify token in memory. [Shopify client credentials reference](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant)

## API

| Method and path | Behavior |
| --- | --- |
| GET /health | Confirms the HTTP server is listening. |
| GET /api/products | Return products with `limit` (1–20), optional `status` (ACTIVE, DRAFT, ARCHIVED, UNLISTED) and `after` cursor. Use the same status when paging. |
| GET /api/products/:id | Return a product and a page of variants. Pass `after` for the next variant page. |
| GET /api/locations | List inventory locations with forward pagination. |
| GET /api/products/:id/inventory | Read available stock for `variantId` and `locationId`. A null quantity means the tracked item has no active inventory level at that location. |
| POST /api/products | Create a product, optional variants, and optional starting stock. Defaults to DRAFT. |
| PUT /api/products/:id | Update supplied product fields, variant prices or SKUs, and available stock. |
| POST /api/webhooks/products-update | Verify and record a Shopify product update. A duplicate returns HTTP 200 with `duplicate: true`. |

URL-encode the full product GID in `:id`. Prices are decimal strings. For creation, omit variants to use Shopify's default variant. A single variant can omit options. Multiple variants use the same one to three named options with unique combinations. Each new variant can include `stock: { locationId, quantity }`.

For stock updates, read the current quantity first and send it as `expectedQuantity` alongside `variantId`, `locationId`, and the desired `quantity`. Use null only when the inventory endpoint reports no active level. Updating status to ACTIVE does not publish to a sales channel.

An inventory conflict returns HTTP 409. If a later write fails after an earlier one succeeded, the error includes `PARTIAL_WRITE`, the product ID and completed operations. Recover through GET and a targeted PUT against the existing product. If a write response is lost, reconcile with Shopify before replaying it.

### Idempotent product creation

Send an optional `Idempotency-Key` header with `POST /api/products`. Generate a new UUID for each intended product and reuse it with the same payload after a timeout. Keys accept 8–128 characters from letters, digits, dots, underscores, colons and hyphens.

| Response | Meaning |
| --- | --- |
| Original status and body, with `Idempotency-Replayed: true` | The operation already has a durable outcome. This includes successful creates and known partial failures. |
| `202` with `Retry-After: 5` | The first request is still processing or Shopify's outcome is uncertain. Repeat the same POST and key. |
| `409 IDEMPOTENCY_KEY_REUSED` | The key belongs to a different validated payload. |
| `409 CREATION_INVENTORY_REVIEW` | Shopify has the product, but the original stock operations could not be confirmed. Read current stock and use a targeted PUT. |

On an uncertain retry the backend looks up a generated Shopify handle and checks a creation metafield. A verified product without requested starting stock can return a reconstructed `201`. A missing match stays pending and a replay never sends another Shopify create. Keyed operations use a generated handle suffix. Unkeyed requests use Shopify's normal handle generation. MongoDB retains request and outcome records without automatic expiry for this assignment.

In Postman, run **Create or replay draft (keyed)** twice. The request generates a key once and keeps it in the collection variable `createKey`. The second response should have the same product ID and the replay header. Clear the variable when you intend to create another product.

## Webhook setup and tests

Expose localhost port 5000 through a temporary HTTPS tunnel for the authorized dev store. Set `WEBHOOK_BASE_URL` to the tunnel origin and run `npm run register`. The script reuses the exact subscription when it already exists. Change a test product in Shopify Admin and confirm the activity appears in the `activities` MongoDB collection. Remove stale subscriptions when the tunnel changes.

Run `npm test` with MongoDB running. The automated suite runs HTTP requests against Express, simulates Shopify GraphQL, and tests signed concurrent webhook delivery against an isolated MongoDB database. It deletes only its randomly named test database on completion. You can set `TEST_MONGODB_URI` to a dedicated test server.

Import `postman_collection.json` for live testing. Set `apiKey` locally in Postman, run **List locations**, and set `locationId` to an active test location. Do not export the key. The create request captures the new product and variant IDs. Run **Read current stock** before the update. Tests and live checks are distinguished in the [system design and verification report](../docs/system-design.md).

See Shopify's [product configuration](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/productSet), [inventory quantities](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventorySetQuantities), and [webhook verification](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries) references.

## Part 3 audit event sources

Run `npm run audit:connect` to verify the configured Shopify development store in the local registry. With `WEBHOOK_BASE_URL` set to an HTTPS origin forwarding `POST /api/webhooks/shopify`, run `npm run audit:register`. It registers `products/update`, `collections/create`, and `collections/update` at that endpoint and skips subscriptions that already match the topic and URL. The app's existing `write_products` scope includes the read access these subscriptions require. Prefer exposing only the webhook path through the demo tunnel.

The receiver checks the raw Shopify signature and the registered store. It records the event time and receipt time separately, stores an allowlisted summary of the payload, and leaves the actor and previous values unknown when the source does not provide them. The earlier product-only endpoint remains available. Both endpoints use the same MongoDB deduplication key.

Run **Simulate Dawn theme deployment** in the Postman collection to record a sample CI event in the development store's audit timeline. This authenticated request only writes a simulated audit activity. It uses a distinct source and does not deploy a Shopify theme. Replaying the same event ID returns a duplicate result.

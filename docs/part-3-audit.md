# Part 3 — Master Logs

## Run the dashboard

Use Node.js 22.12+, MongoDB, and an authorized Shopify development store. Configure the app using the [backend setup](../backend/README.md).

```powershell
cd dashboard
npm ci
npm run build
cd ../backend
npm ci
npm run audit:connect
npm start
```

Open [Master Logs](http://127.0.0.1:5000/audit/). Enter the local `APP_API_KEY` as the operator key. The key remains in browser memory until reload or sign-out. It is never included in the dashboard build. If you set a custom `PORT`, use that port instead of 5000.

To receive fresh Shopify deliveries, provision a public HTTPS callback that forwards only `POST /api/webhooks/shopify`, set `WEBHOOK_BASE_URL`, and run `npm run audit:register` from `backend`. The audit receiver shares the installed app's secret and uses the existing product read permission granted by `write_products`. For one local process, the unified receiver handles registered stores belonging to that same Shopify app. Only one actual store was connected for the demo.

## API and event sources

All audit reads and registration use the backend bearer key. The webhook route authenticates Shopify with the HMAC on the original bytes.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/stores` | Return the verified store registry for this audit app. |
| `POST /api/stores/connect` | Reverify the environment-configured store. Send `{"shopDomain":"<store>.myshopify.com"}`. |
| `GET /api/activities` | List events in receipt order. Accepts `store`, `category`, `action`, `actor`, `from`, `to`, `q`, `limit`, and `cursor`. The time bounds use ISO timestamps with an offset. |
| `GET /api/activities/summary` | Return counts for the active filters and the app's connected store count. |
| `GET /api/activities/:id` | Return the event and any trustworthy field comparison. |
| `POST /api/webhooks/shopify` | Accept signed `products/update`, `collections/create`, and `collections/update` deliveries. |
| `POST /api/activities/theme-deployment-demo` | Record a simulated CI event using an operator bearer key. |

Use the returned `nextCursor` with the same filters to get the next page. The dashboard displays IST. The database keeps UTC timestamps and sorts by when the event was received. If an event's occurrence time is unavailable, the dashboard labels its timestamp as receipt time.

The simulator accepts a body such as the following. The same event ID can be replayed without adding a second row. [Postman examples](../backend/postman_collection.json)

```json
{
  "eventId": "demo-dawn-001",
  "theme": "Dawn",
  "branch": "main",
  "commit": "abc1234"
}
```

An abbreviated collection webhook body is shown below. The real receiver also requires Shopify's signed headers and the registered shop.

```json
{
  "admin_graphql_api_id": "gid://shopify/Collection/42",
  "title": "Featured Snowboards",
  "handle": "featured-snowboards",
  "updated_at": "2026-11-27T19:30:00Z"
}
```

## Demo and checks

The [animated live demo](../demos/part-3/master-logs-demo.gif) uses four actual Chrome captures. It shows the activity stream, a title edit on the Shopify test draft, the resulting Shopify webhook in the dashboard, and the observed before/after title. The full sequence was verified in Chrome. The temporary subscription was removed afterward.

From `backend`, run `npm test` against local MongoDB. The suite verifies signatures, duplicate records, topic-specific payload validation, tenant isolation, filters, cursor pagination, and a prior observation that arrived out of order. The live store produced product and collection events. A two-store fixture verifies the dashboard can list multiple in-scope stores while excluding a store owned by a different app.

## Coverage boundaries

- Ordinary product and collection webhooks can omit human actors and exact previous values. Unknowns are visible in the dashboard. The comparison labels its earlier snapshot as an observation. It does not infer causation or completeness.
- The demo captures up to 25 valid variant prices when supplied in a product payload. Only values observed for the same variant in each comparable event are used.
- Theme deployment is simulated. A production rollout would ingest authenticated CI events with target theme, commit, branch, environment, and verified initiator metadata. Native Shopify activity would remain a separate source.
- The MVP has one local operator credential per app. Production needs named operators, per-store roles, credential rotation, uninstall handling, and a retention policy. See the [system design and verification report](system-design.md).

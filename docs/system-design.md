# Shopify assignment system design and interview walkthrough

## Part 1 — Theme

```mermaid
flowchart LR
    Editor["Merchant selects content in Dawn"] --> Settings["Section settings and page blocks"]
    Settings --> Liquid["Liquid resolves Shopify records"]
    Metafields --> Liquid
    Liquid --> Cards["Shared card snippet"]
    Cards --> Layout["Responsive CSS and per-instance slider"]
```

Theme Editor settings flow into a reusable Liquid section. It resolves merchant-selected records and hands them to the shared card snippet. Shopify renders the content server-side, so titles, prices and links are available before JavaScript runs. Local CSS supplies responsive widths and native scrolling. Each slider instance owns its listeners, which are disconnected when Shopify removes the section.

The four card types share layout code. Each keeps its own data requirements. Metafields hold merchant-maintained attributes, and the default Dawn product template demonstrates the Highlight dynamic source. See [Part 1 verification](part-1-theme.md).

## Part 2 — Backend

```mermaid
flowchart LR
    Operator --> Express
    Express --> Validation
    Validation --> ProductService["Product service"]
    ProductService --> Client["Shopify GraphQL client"]
    Client --> Shopify["Shopify Admin API"]
    Shopify --> Signature["Raw-body HMAC verification"]
    Signature --> Mongo["MongoDB activities"]
```

| Decision | Reason and trade-off | Verification |
| --- | --- | --- |
| Split the HTTP edge, product orchestration, and GraphQL client | Request validation, product semantics, and integration behavior change independently. This adds a few modules and makes error scenarios testable without a live store. | Express route tests injected Shopify responses. |
| Use a fixed API version and expiring client-credentials token | An explicit contract makes upgrades reviewable. A single in-flight token refresh avoids duplicate refresh calls within one process. Credentials belong in runtime configuration. | Local tests verified the endpoint, grant, header, and token reuse. |
| Use forward cursors and bounded nested pages | A bounded query controls Shopify cost and response size. Consumers must retain the cursor and original filter for the next page. | Verified the exact cursor and filter sent by the product list route. |
| Use synchronous productSet for creation and a stock workflow per level | Product and variant configuration can be sent together. Inventory has its own item, location and concurrency rules. The service defaults new products to DRAFT. | A simulated inventory rejection after creation returned the existing product ID and completed phase. |
| Validate ownership and stock before changing data | A variant from another product or an inactive location should fail early. There is still a race after validation, so Shopify receives a compare-and-set guard for active levels. | An incorrect expected quantity returned 409 before any write. A successful path sent the guard. |
| Retry bounded reads and identified writes | The client retries throttling and safe transient failures. Inventory retries reuse the same key. Ambiguous non-idempotent writes require reconciliation. | Simulated throttling was retried. A lost non-idempotent response produced one attempt. |
| Claim keyed creates atomically and save the response | MongoDB's unique primary key is derived from the shop, operation, and caller key. The normalized request fingerprint rejects reuse with different input. The stored HTTP outcome survives process restarts and prevents duplicate Shopify writes. | Real MongoDB tests covered simultaneous requests, payload mismatch, known partial failures, and replay through a fresh server instance. |
| Reconcile ambiguous creates through Shopify | A generated handle locates the product and an operation metafield proves the match. A missing product stays pending. If stock may have been written, return the product ID for a targeted inventory review. | A live Shopify test discarded the response after creation. The first API call returned 202, then replay returned the original product ID with only one Shopify create. |
| Persist webhook events before acknowledging | A unique index scoped to shop, topic and event ID prevents races across deliveries. The persisted normalized event can feed Part 3. Database problems surface as HTTP failures so Shopify can retry. | Two concurrent signed deliveries against local MongoDB created one event. An unsigned request returned 401. |
| Minimize stored event data | A product update webhook can include more fields than the MVP needs. Keep selected resource fields, timing, and source. Unknown actors and unavailable prior values are explicit. | Test confirmed that an extra email field was absent from storage. |

### Recovery walkthrough

A POST creates a draft and its variant. The inventory operation then fails. The HTTP response contains the product GID, the completed creation phase, and the rejected inventory operation. Fetch the existing product and available stock, address the rejection, then send the required inventory change via PUT. An unkeyed create with an uncertain response requires manual reconciliation. A keyed replay checks for the tagged operation in Shopify before returning a recovered outcome.

### Live dev-store evidence

The backend's client credentials fetched active products directly from the authorized dev store. A separate live route smoke test used Shopify CLI authentication with the same service and GraphQL documents. It read two consecutive pages, created one test draft with two variants and eight units of stock, then updated the variant price to 32.00 and confirmed stock rose to eleven. The draft is tagged `assignment-api-smoke-test`.

The running backend then updated that draft using its own credentials. Shopify delivered a real `products/update` webhook over a temporary Cloudflare tunnel limited to the webhook route. MongoDB contained the event with the correct shop, resource, and updated title. Actor attribution was unknown. The temporary subscription and tunnel were removed after verification. Seven local tests cover product requests, early stock conflict, partial writes, retries, request idempotency, HMAC, and concurrent webhook duplicates.

For keyed creation, the live test left one draft tagged `assignment-idempotency-smoke-test`. Shopify committed the create and the test dropped its response. The API returned 202, then reconstructed 201 for the same product and replayed that stored result. The same key with a different title returned 409.

### Troubleshooting record

| Symptom | Diagnosis and resolution | Retest |
| --- | --- | --- |
| Local Dawn preview required a storefront password | The noninteractive Shopify CLI could not prompt. We uploaded the four custom files to the unpublished Dawn draft and used its editor preview. | All four listing types, desktop arrows, mobile-width scrolling, and metafield values were verified in Chrome. |
| A valid product could exist without its requested stock | A Shopify inventory write is a separate remote operation. We preserve the product ID and successful steps when a later operation fails. | Local test confirmed the partial response and recovery context. |
| Retried webhook deliveries could race | A read-before-insert duplicate check would be racy. MongoDB's unique index makes duplicate detection atomic. | Real local MongoDB stored one record from two concurrent signed requests. |
| Inventory mutations return different error shapes | In version 2026-10, inventory activation returns generic user errors. Quantity setting returns a typed error code. The GraphQL documents request only the fields supported by each operation. | Compared both payload types with Shopify's versioned schema. |
| The public tunnel URL was unreachable from the local test client | The loopback receiver rejected unsigned requests and Cloudflare reported a connected tunnel. We verified the path that mattered by having Shopify deliver an actual signed event rather than relying on the local outbound probe. | The webhook reached the Express receiver and was persisted in MongoDB. |
| Shopify committed a create before the client saw the response | The fault was injected after the successful upstream reply. MongoDB kept the operation pending, and Shopify's handle and marker verified which product it created. | The same key recovered the original product, and only one upstream create ran. |

## Interview questions

**How does a local API caller authenticate, and how does the service authenticate to Shopify?** The caller sends a backend bearer key. The backend uses app client credentials to obtain a store-scoped Shopify access token and refreshes that token before expiry. Shopify webhooks use the signatures from Shopify instead of the backend bearer key.

**Why use cursor pagination?** Shopify supplies an opaque marker for the next page. The service can cap work per request while the catalog changes. Use the same filter for subsequent requests and expect a live catalog to change between pages.

**How do you handle throttling?** Respect Shopify's throttling response and use bounded backoff. Keep read queries small. An ambiguous write is reconciled before replay. Inventory mutations carry an idempotency key for internal retry attempts.

**Why an inventory item and a location?** A variant resolves to an inventory item. Available stock is specific to the item-location pair. A compare-and-set guard prevents an update based on stale stock from silently overwriting another change.

**What happens when the product write succeeds but inventory fails?** Return the existing product GID and the completed steps. The caller reads the current state and retries only the necessary stock update. A distributed rollback could overwrite someone else's changes.

**What if the create response is lost?** With an idempotency key, the first request already holds a durable claim. A replay can verify the Shopify product by its generated handle and operation marker. A lookup without a verified match leaves the operation pending. If starting stock was requested and its outcome is uncertain, the caller reviews current stock by location before writing again.

**Can the idempotency records expire?** The MVP retains them. Automatic expiry could let an old retry create another product. A production service would define a documented retry window and explicit handling for expired keys, then apply retention and restricted access to the stored data.

**How do you distinguish two webhook attempts from two separate activities?** Each delivery has its own delivery ID. Use the Shopify event ID scoped by shop and topic to recognize repeated deliveries of the same activity. The MongoDB constraint decides under concurrency.

## Part 3 — Master Logs

### Step 18 — MongoDB data model

The audit prototype reuses the Express backend and MongoDB from Part 2. It stores verified shops separately from their activity records.

| Collection | Fields and relationships |
| --- | --- |
| `stores` | `_id` is the verified `.myshopify.com` domain. `shopifyId` holds Shopify's Shop GID. Each row includes the display name, installation status, credential source, first connection time, and most recent verification time. |
| `activities` | One row per normalized event. `shopDomain` links to a store. The record also holds the topic, source event ID, delivery ID if provided, resource ID and name, action, actor, source, before/after values where available, and UTC timestamps for event and receipt. |

From `backend`, run `npm run audit:connect` with the existing app credentials in the environment. The command fetches the shop identity from Shopify's Admin GraphQL API and compares it with the configured domain before creating or refreshing a registry entry. It keeps the first connection timestamp across repeated runs. MongoDB stores the credential source label. The app secret stays in the environment.

The unique activity index on `(shopDomain, topic, sourceEventId)` handles concurrent webhook duplicates. Two additional indexes support newest-first activity queries across all stores or within one store, using receipt time and MongoDB's document ID as a tie-breaker. Receipt order remains stable when older events arrive late. The dashboard can display Shopify's event time separately.

Step 18 was verified against the actual development store by running registration twice and confirming one record with its original connection timestamp. The existing Part 2 product event remains available. The unified receiver accepts verified stores for the configured Shopify app. One store was connected live. Automated fixtures covered multiple stores and cross-app isolation. Production onboarding would associate installations with separate credential references and retain the stable Shopify ID if a shop domain changed.

### Step 19 — Event sources

| Source | Implemented behavior and evidence |
| --- | --- |
| Shopify `products/update` | A real title update on the tagged test draft reached the unified audit endpoint and was stored. |
| Shopify `collections/create` and `collections/update` | Creating and renaming one unpublished test collection produced two distinct signed deliveries. Both were stored under the same collection ID with different actions. |
| Simulated CI deployment | A bearer-authenticated local request stored a Dawn deployment sample with a branch and commit. The event is labeled `simulated_ci` and does not change a theme. |

All Shopify topics share raw-body verification, registered-store validation, and the MongoDB deduplication index. We reuse the original event identity even if a product delivery reaches the legacy URL and the unified audit URL. The topic is part of the key because one Shopify action can emit different topics. We recorded the three real events with an unknown actor and left their previous field values unavailable.

The registration script was run twice against the temporary HTTPS endpoint. Shopify had three subscriptions after both runs. Each live delivery returned 200, and the temporary subscriptions were removed afterward. The automated suite verified duplicate handling across both product routes, topic-specific resource IDs, and authorization of the simulated source.

### Steps 20–25 — Dashboard, comparison, and live verification

```mermaid
flowchart LR
    Shopify[Shopify development store] -->|Signed HTTPS webhooks| Ingress[Express audit receiver]
    Demo[Authenticated deployment simulator] --> Events[Normalize and classify]
    Registry[(Verified store registry)] --> Ingress
    Ingress --> Events
    Events -->|Unique shop, topic and event ID| Activity[(MongoDB activities)]
    Activity --> Queries[App-scoped audit API]
    Registry --> Queries
    Queries --> Dashboard[React Master Logs]
```

| Decision | Why and how we verified it |
| --- | --- |
| Keep event time and receipt time | Receipt time supports stable pagination and helps diagnose delivery delays. Shopify time shows when the source observed the change. The dashboard converts both to IST. |
| Compute before and after at read time | We compare the current observation with the latest strictly earlier observation of the same resource. A late webhook can improve the baseline without rewriting the audit trail. We skip ambiguous baselines with tied timestamps and never substitute another store's data. An out-of-order MongoDB test verified the lookup. |
| Label comparison quality | A webhook may be generated after another change and already contain the newer value. During live collection testing, the creation and update notifications carried the same title. Keeping the observed values and showing no confirmed diff avoids inventing the older title. |
| Scope every query to the authenticated app | The operator key grants access to this app's registered stores. Registry connection rejects a takeover of a domain already owned by another app. Tests covered list and detail access with a foreign-store fixture. |
| Trace requests and webhook delivery separately | Express issues a fresh request ID. Logs correlate it to the verified Shopify event ID, the topic and the duplicate result. The request ID belongs to an HTTP attempt. The event ID identifies the business change across attempts. |

For the [live demo](../demos/part-3/master-logs-demo.gif), we saved a title change on an unpublished test draft in Shopify Admin. The real product update reached the receiver, returned HTTP 200, and appeared in the React timeline. We opened the event in Chrome and checked the before/after title and the `previous_observation` label. The three live Shopify topics and separate simulated deployment remain stored for review. The temporary webhook subscription and tunnel were closed after the demonstration.

### Production architecture

```mermaid
flowchart LR
    Installations[Shopify installations and signed CI events] --> Edge[Verify source and tenant]
    Edge --> Inbox[(Durable inbox)]
    Inbox --> Queue[Queue partitioned by shop and resource]
    Queue --> Worker[Idempotent normalizer and enricher]
    Worker --> Journal[(Append-only audit journal)]
    Worker --> Snapshot[(Optional versioned snapshots)]
    Worker -->|Retry limit reached| DLQ[Dead-letter queue]
    Journal --> API[Tenant-scoped queries with named operator roles]
    Snapshot --> API
    API --> UI[Audit dashboard]
```

In production, acknowledge after durable acceptance, then enrich asynchronously. Partition by Shopify shop and resource where order matters. Treat the source sequence or revision as authoritative when supplied, and version any materialized snapshot. Bound retries and send exhausted work to a dead-letter queue with an operator replay process. Keep webhook payload retention short, retain normalized fields according to the business audit policy, and restrict exports and replay to authorized operators.

### Interview walkthrough

1. **Onboarding and disconnect.** Register shops individually, retain a secret reference per installation, restrict authorized shop access, and disable ingestion when the app is removed or credentials are revoked.
2. **Verification and processing.** Verify the signed raw body, validate the store and topic, acknowledge after durable acceptance, and deduplicate with a tenant-scoped event key. Queue processing in production when enrichment becomes expensive.
3. **Late or out-of-order events.** Store occurrence and receipt times separately. Keep the audit stream append-only. Use a trusted resource revision or timestamp to protect any materialized snapshot. Mark uncertain diffs as unavailable.
4. **Actor attribution.** A resource webhook often omits the human actor. Use explicit unknown values and enrich only when a permitted, reliable source provides attribution.
5. **Theme deployments.** Use a clearly labeled signed CI event for commit and deployment data. Theme editor changes, Admin or API asset changes, and CI deployment are separate event sources with different coverage.
6. **Scale.** Partition work by shop and resource where ordering matters. Use a queue with bounded retries and a dead-letter path, compound indexes for filtered timelines, and cursor pagination for larger histories.
7. **Retention and access.** Collect the minimum useful fields, apply tenant authorization to all queries and exports, and define a retention period and deletion policy with the business. Store timestamps in UTC and display them in IST.

The production diagram shows the intended scale-up. The earlier diagram and live demo show the implemented MVP. See the [dashboard setup and evidence](part-3-audit.md) to reproduce the walkthrough.

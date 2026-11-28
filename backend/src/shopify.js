import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError } from './errors.js';
import { apiVersion } from './config.js';
import { trace } from './observability.js';

export function createShopifyClient(config, { fetcher = fetch, wait = sleep } = {}) {
  const origin = 'https://' + config.SHOPIFY_SHOP;
  let token;
  let tokenRequest;

  async function accessToken() {
    if (token?.expiresAt > Date.now()) return token.value;
    tokenRequest ??= (async () => {
      try {
        const response = await fetcher(origin + '/admin/oauth/access_token', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: config.SHOPIFY_CLIENT_ID,
            client_secret: config.SHOPIFY_CLIENT_SECRET,
          }),
        });
        if (!response.ok) throw new Error('Token endpoint rejected the request');
        const result = await response.json();
        if (!result.access_token || !Number.isFinite(result.expires_in)) throw new Error('Invalid token response');
        token = { value: result.access_token, expiresAt: Date.now() + (result.expires_in - 60) * 1000 };
        return token.value;
      } catch (cause) {
        throw new ApiError(502, 'SHOPIFY_AUTH', 'Could not authenticate with Shopify', undefined, cause);
      } finally {
        tokenRequest = undefined;
      }
    })();
    return tokenRequest;
  }

  return async function graphql(query, variables = {}, { retrySafe = false, write = false } = {}) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const usedToken = await accessToken();
      let response;
      let result;
      try {
        response = await fetcher(origin + '/admin/api/' + apiVersion + '/graphql.json', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': usedToken },
          body: JSON.stringify({ query, variables }),
        });
        if (response.ok) result = await response.json();
      } catch (cause) {
        if (retrySafe && attempt < 2) {
          trace('shopify_retry', { cause: 'network', attempt: attempt + 1 });
          await wait(200 * 2 ** attempt);
          continue;
        }
        throw new ApiError(502, write ? 'SHOPIFY_OUTCOME_UNKNOWN' : 'SHOPIFY_UNAVAILABLE',
          write ? 'Shopify response was lost. Check the resource before retrying.' : 'Shopify did not respond', undefined, cause);
      }

      if (response.status === 401 && !refreshed) {
        if (token?.value === usedToken) token = undefined;
        refreshed = true;
        continue;
      }
      const codes = result?.errors?.map(error => error.extensions?.code) ?? [];
      const throttled = response.status === 429 ||
        (codes.length > 0 && codes.every(code => code === 'THROTTLED') && !result.data);
      if ((throttled || (retrySafe && response.status >= 500)) && attempt < 2) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const delay = Number.isFinite(seconds) ? seconds * 1000 : 250 * 2 ** attempt;
        if (delay > 3000) throw new ApiError(503, 'SHOPIFY_THROTTLED', 'Shopify is throttling requests');
        trace('shopify_retry', { cause: throttled ? 'throttled' : 'upstream_error', attempt: attempt + 1 });
        await wait(Math.max(100, delay));
        continue;
      }
      if (throttled) throw new ApiError(503, 'SHOPIFY_THROTTLED', 'Shopify is throttling requests');
      if (!response.ok || !result?.data || codes.length) {
        const unknown = write && (response.status === 408 || response.status >= 500 ||
          Boolean(result?.data) || codes.includes('INTERNAL_SERVER_ERROR'));
        throw new ApiError(502, unknown ? 'SHOPIFY_OUTCOME_UNKNOWN' : 'SHOPIFY_GRAPHQL',
          unknown ? 'Shopify could not confirm the write. Check the resource before retrying.' : 'Shopify rejected the GraphQL operation');
      }
      return result.data;
    }
  };
}

export function mutationResult(data, key) {
  const result = data[key];
  if (!result) throw new ApiError(502, 'SHOPIFY_OUTCOME_UNKNOWN', 'Shopify did not return the write result');
  if (result.userErrors.length) {
    const conflict = result.userErrors.some(error =>
      ['CHANGE_FROM_QUANTITY_STALE', 'COMPARE_QUANTITY_STALE'].includes(error.code) ||
      (key === 'inventoryActivate' && /already (active|activated|stocked)/i.test(error.message)));
    throw new ApiError(conflict ? 409 : 422, conflict ? 'INVENTORY_CONFLICT' : 'SHOPIFY_USER_ERRORS',
      conflict ? 'Inventory changed. Refresh it before retrying.' : 'Shopify rejected the requested change',
      result.userErrors.map(({ field, message, code }) => ({ field, message, code })));
  }
  return result;
}

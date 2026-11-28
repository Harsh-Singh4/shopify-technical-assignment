import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const context = new AsyncLocalStorage();

export function requestTracing(log) {
  return (req, res, next) => {
    const requestId = randomUUID();
    const start = performance.now();
    res.set('X-Request-Id', requestId);
    res.on('finish', () => log.info?.({
      event: 'http_request', requestId, method: req.method, route: req.route?.path ?? 'unmatched',
      status: res.statusCode, durationMs: Math.round(performance.now() - start),
    }));
    context.run({ requestId, log }, next);
  };
}

export function trace(event, details) {
  const current = context.getStore();
  current?.log.info?.({ event, requestId: current.requestId, ...details });
}

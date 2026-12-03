import express from 'express';
import multer from 'multer';

import { port } from './config.mjs';
import { initLayerStore } from './layers.mjs';
import { buildLayersSnapshot } from './jobs.mjs';
import { runBootstrap, bootstrapState } from './bootstrap.mjs';
import { SaasClient } from './saasClient.mjs';
import { registerRoutes } from './routes.mjs';
import { parseScopedApiPath } from './scope.mjs';
import { skillMarkdown } from './skillDoc.mjs';
import { logInfo, logWarn } from './jsonLog.mjs';
import { layerGraphPushIntervalSec } from './config.mjs';

function traceMiddleware(req, res, next) {
  const traceparent = String(req.get('traceparent') || '').trim();
  let traceId = String(req.get('x-trace-id') || '').trim();
  if (!traceId && traceparent) {
    const parts = traceparent.split('-');
    if (parts.length >= 3) traceId = parts[1];
  }
  req.traceId = traceId;
  if (traceId) res.setHeader('x-trace-id', traceId);
  next();
}

function scopedPathMiddleware(req, res, next) {
  const url = String(req.url || '');
  const q = url.indexOf('?');
  const pathname = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q) : '';
  const rewritten = parseScopedApiPath(pathname);
  if (rewritten !== pathname) req.url = `${rewritten}${query}`;
  next();
}

function authMiddleware(req, res, next) {
  const expected = String(process.env.ACCESS_TOKEN || 'dev-local-token');
  const bearer = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const provided = String(
    req.query.access_token || req.get('x-access-token') || bearer || (req.body && req.body.access_token) || '',
  ).trim();
  if (!provided) return res.status(401).json({ detail: 'access_token required' });
  if (provided !== expected) return res.status(403).json({ detail: 'invalid access_token' });
  next();
}

const app = express();
app.disable('x-powered-by');
app.use(traceMiddleware);
app.use(scopedPathMiddleware);
app.use(express.json({ limit: '20mb' }));
app.use(express.text({ type: ['text/yaml', 'application/x-yaml', 'text/plain'], limit: '2mb' }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

app.use('/api', (req, res, next) => {
  // config upload is multipart; auth token may ride in query/header only
  authMiddleware(req, res, next);
});

app.locals.skillMarkdown = skillMarkdown();
registerRoutes(app, { upload });

app.use((err, req, res, next) => {
  logWarn('unhandled_route_error', { path: req.path, detail: String(err?.message || err).slice(0, 500) });
  res.status(500).json({ detail: String(err?.message || err).slice(0, 1000) });
});

let layerGraphInitialTimer = null;
let layerGraphPushTimer = null;

function stopLayerGraphPusher() {
  if (layerGraphInitialTimer) {
    clearTimeout(layerGraphInitialTimer);
    layerGraphInitialTimer = null;
  }
  if (layerGraphPushTimer) {
    clearInterval(layerGraphPushTimer);
    layerGraphPushTimer = null;
  }
}

function startLayerGraphPusher() {
  if (['1', 'true', 'yes', 'on'].includes(String(process.env.QWEN_SKIP_LAYER_GRAPH_PUSH || '').toLowerCase())) {
    return;
  }
  const client = new SaasClient(process.env);
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const snap = await buildLayersSnapshot();
      await client.layerGraphPush(snap);
    } catch {
      /* soft fail */
    }
  };
  layerGraphInitialTimer = setTimeout(() => {
    void tick();
    layerGraphPushTimer = setInterval(() => void tick(), layerGraphPushIntervalSec() * 1000);
  }, 10000);
}

initLayerStore();

const server = app.listen(port(), '0.0.0.0', () => {
  logInfo('server_listening', { port: port() });
  startLayerGraphPusher();
  if (process.env.TaskApiEndPoint || process.env.TASK_API_ENDPOINT) {
    void runBootstrap();
  } else {
    bootstrapState.phase = 'local';
    bootstrapState.ready = true;
    logInfo('bootstrap_local_mode', {});
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    logInfo('server_shutdown', { signal: sig });
    stopLayerGraphPusher();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

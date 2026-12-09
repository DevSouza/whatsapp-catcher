import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createAdminRouter } from './admin/routes.js';
import { createGraphRouter } from './graph/routes.js';
import { errors, GraphError } from './graph/errors.js';
import { HttpError, parseBody, readBody, Reply, sendJson } from './http.js';
import { createMessaging } from './messaging.js';
import { attachPersistence } from './persistence.js';
import { isVersionSupported, normalizeApiVersion, Store } from './store.js';
import { createDispatcher, sign, verifyCallback } from './webhooks.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const UI_HTML = readFileSync(new URL('./ui/index.html', import.meta.url));

/**
 * Creates a WhatsApp Cloud API simulator.
 *
 * @param {object} [options]
 * @param {string[]} [options.tokens]        Accepted access tokens (default ["dev-token"])
 * @param {string} [options.appId]
 * @param {string} [options.appSecret]       Used to sign webhooks (X-Hub-Signature-256)
 * @param {string} [options.webhookUrl]      App-level webhook callback URL
 * @param {string} [options.verifyToken]     Verify token for the hub.challenge handshake
 * @param {string} [options.wabaId]
 * @param {string} [options.phoneNumberId]
 * @param {string} [options.displayPhoneNumber]
 * @param {string} [options.verifiedName]
 * @param {object} [options.settings]        Overrides for DEFAULT_SETTINGS
 * @param {boolean} [options.log]            Log requests to stdout
 * @param {string} [options.dataFile]        Persist the state to this JSON file (loaded on start)
 */
export function createWaCatch(options = {}) {
  const store = new Store(options);
  const persistence = options.dataFile ? attachPersistence(store, options.dataFile) : null;
  if (persistence?.info.loaded) {
    // parameters given explicitly (env / docker compose) win over the saved state
    for (const w of store.applyPinned()) {
      persistence.info.warnings.push(w);
      console.warn(`[wacatch] ${w}`);
    }
    persistence.flush();
  }
  const dispatcher = createDispatcher(store);
  const messaging = createMessaging(store, dispatcher);
  const graph = createGraphRouter({ store, messaging });
  const admin = createAdminRouter({ store, dispatcher, messaging, persistence, version: pkg.version });

  /** Splits "/v22.0/123/messages" into { apiVersion: "v22.0", path: "/123/messages" }. */
  function resolveGraphPath(url, res) {
    const m = /^\/(v\d+(?:\.\d+)?)(?=\/|$)/.exec(url.pathname);
    const apiVersion = m ? normalizeApiVersion(m[1]) : store.settings.api_version;
    res.setHeader('facebook-api-version', apiVersion);
    if (!isVersionSupported(store.settings, apiVersion)) {
      throw errors.unsupportedVersion(apiVersion, store.settings.supported_api_versions);
    }
    return { apiVersion, path: (m ? url.pathname.slice(m[0].length) : url.pathname) || '/' };
  }

  async function route(router, kind, req, res, url) {
    let path;
    let apiVersion = null;
    if (kind === 'graph') ({ apiVersion, path } = resolveGraphPath(url, res));
    else path = url.pathname.slice('/_admin'.length) || '/';
    const match = router.match(req.method, path);
    if (!match || match.methodNotAllowed) {
      if (kind === 'graph') throw errors.unknownPath(req.method, url.pathname);
      throw new HttpError(match ? 405 : 404, `Route not found: ${req.method} ${url.pathname}. See GET /_admin`);
    }

    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try {
        body = parseBody(raw, req.headers['content-type'] ?? '');
      } catch {
        if (kind === 'graph') throw errors.invalidParam('Request body is not valid JSON.');
        throw new HttpError(400, 'Request body is not valid JSON');
      }
      if (body === null || typeof body !== 'object') body = { value: body };
    }

    const ctx = { req, res, url, apiVersion, params: match.params, query: Object.fromEntries(url.searchParams), body };
    const result = await match.handler(ctx);
    if (res.headersSent || res.writableEnded) return;
    if (result instanceof Reply) sendJson(res, result.status, result.body);
    else sendJson(res, 200, result ?? {});
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (options.log) {
      res.on('finish', () => console.log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started}ms)`));
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': UI_HTML.length });
        res.end(UI_HTML);
        return;
      }
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === '/_admin' || url.pathname.startsWith('/_admin/')) {
        await route(admin, 'admin', req, res, url);
      } else {
        await route(graph, 'graph', req, res, url);
      }
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof GraphError) sendJson(res, err.status, err.toJSON());
      else if (err instanceof HttpError) sendJson(res, err.status, { error: err.message, ...(err.extra ?? {}) });
      else {
        console.error('[wacatch] unexpected error:', err);
        sendJson(res, 500, { error: 'Internal error', message: err?.message });
      }
    }
  });

  return {
    server,
    store,
    messaging,
    dispatcher,
    persistence,
    listen(port = 4004, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      store.clearTimers();
      persistence?.close();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export { sign, verifyCallback };
export { DEFAULT_SETTINGS, DEFAULT_IDS } from './store.js';

import { createRouter } from '../http.js';
import { iso } from '../ids.js';
import { isHttpUrl, verifyCallback } from '../webhooks.js';
import { errors } from './errors.js';

export function extractToken(req, url, body) {
  const header = req.headers.authorization;
  if (header) {
    const m = /^(Bearer|OAuth)\s+(.+)$/i.exec(header.trim());
    if (m) return m[2].trim();
  }
  return url.searchParams.get('access_token') || (typeof body?.access_token === 'string' ? body.access_token : null);
}

export function authenticate(store, token) {
  if (!token) throw errors.missingToken();
  const rec = store.tokens.get(token);
  if (rec) {
    if (rec.expires_at && Date.now() > Date.parse(rec.expires_at)) throw errors.expiredToken(rec.expires_at);
    rec.last_used_at = iso();
    return { kind: 'user', token: rec };
  }
  if (token === `${store.app.id}|${store.app.secret}`) return { kind: 'app' };
  if (store.settings.accept_any_token) return { kind: 'any' };
  throw errors.invalidToken();
}

function pickFields(obj, fields) {
  if (!fields) return obj;
  const out = {};
  for (const key of String(fields).split(',').map((s) => s.trim()).filter(Boolean)) {
    if (key in obj) out[key] = obj[key];
  }
  out.id = obj.id;
  return out;
}

export function createGraphRouter({ store, messaging }) {
  const r = createRouter();
  const auth = (ctx) => authenticate(store, extractToken(ctx.req, ctx.url, ctx.body));

  const phoneView = (phone) => ({
    verified_name: phone.verified_name,
    code_verification_status: 'VERIFIED',
    display_phone_number: phone.display_phone_number,
    quality_rating: 'GREEN',
    platform_type: 'CLOUD_API',
    throughput: { level: 'STANDARD' },
    webhook_configuration: {
      application: store.app.webhook.url ?? undefined,
      whatsapp_business_account: store.wabas.get(phone.waba_id)?.webhook_override?.url ?? undefined,
      phone_number: phone.webhook_override?.url ?? undefined,
    },
    id: phone.id,
  });
  const DEFAULT_PHONE_FIELDS = 'verified_name,code_verification_status,display_phone_number,quality_rating,platform_type,throughput';

  async function verifyOrThrow(url, verifyToken) {
    if (!isHttpUrl(url)) throw errors.invalidParam(`Invalid callback URL: ${url}`);
    const v = await verifyCallback(url, verifyToken, { timeoutMs: store.settings.webhook_timeout_ms, localhostAlias: store.settings.localhost_alias });
    if (!v.ok) throw errors.verificationFailed(v);
    return v;
  }

  const wabaOr404 = (id, method) => {
    const waba = store.wabas.get(id);
    if (!waba) throw errors.objectNotFound(method, id);
    return waba;
  };

  // ---- auth ----------------------------------------------------------------

  r.get('/debug_token', (ctx) => {
    auth(ctx);
    const input = ctx.query.input_token;
    if (!input) throw errors.requiredParam('input_token');
    const rec = store.tokens.get(input);
    const expired = rec?.expires_at && Date.now() > Date.parse(rec.expires_at);
    const wabaIds = [...store.wabas.keys()];
    const scopes = ['whatsapp_business_management', 'whatsapp_business_messaging'];
    if (!rec || expired) {
      return {
        data: {
          app_id: store.app.id,
          is_valid: false,
          error: expired
            ? { code: 190, subcode: 463, message: 'Session has expired.' }
            : { code: 190, message: 'Invalid OAuth access token.' },
          scopes: [],
        },
      };
    }
    return {
      data: {
        app_id: store.app.id,
        type: 'SYSTEM_USER',
        application: store.app.name,
        data_access_expires_at: 0,
        expires_at: rec.expires_at ? Math.floor(Date.parse(rec.expires_at) / 1000) : 0,
        is_valid: true,
        issued_at: Math.floor(Date.parse(rec.created_at) / 1000),
        scopes,
        granular_scopes: scopes.map((scope) => ({ scope, target_ids: wabaIds })),
      },
    };
  });

  // ---- nodes ---------------------------------------------------------------

  r.get('/:id', (ctx) => {
    auth(ctx);
    const { id } = ctx.params;
    const phone = store.phoneNumbers.get(id);
    if (phone) return pickFields(phoneView(phone), ctx.query.fields ?? DEFAULT_PHONE_FIELDS);
    const waba = store.wabas.get(id);
    if (waba) {
      return pickFields(
        { id: waba.id, name: waba.name, currency: 'USD', timezone_id: '1', message_template_namespace: `wacatch_${waba.id}` },
        ctx.query.fields,
      );
    }
    if (id === store.app.id) return pickFields({ id: store.app.id, name: store.app.name, link: 'http://localhost' }, ctx.query.fields);
    throw errors.objectNotFound('get', id);
  });

  /** POST /{phone_number_id} { webhook_configuration: { override_callback_uri, verify_token } } */
  r.post('/:id', async (ctx) => {
    auth(ctx);
    const phone = store.phoneNumbers.get(ctx.params.id);
    if (!phone) throw errors.objectNotFound('post', ctx.params.id);
    const cfg = ctx.body.webhook_configuration;
    if (cfg === undefined) throw errors.invalidParam('Only webhook_configuration can be updated on a phone number.');
    if (!cfg?.override_callback_uri) {
      phone.webhook_override = null;
    } else {
      await verifyOrThrow(cfg.override_callback_uri, cfg.verify_token);
      phone.webhook_override = { url: cfg.override_callback_uri, verify_token: cfg.verify_token ?? null, verified_at: iso() };
    }
    store.emit('config');
    return { success: true };
  });

  // ---- messages ------------------------------------------------------------

  r.post('/:id/messages', (ctx) => {
    auth(ctx);
    return messaging.send(ctx.params.id, ctx.body, { apiVersion: ctx.apiVersion });
  });

  r.get('/:id/phone_numbers', (ctx) => {
    auth(ctx);
    const waba = wabaOr404(ctx.params.id, 'get');
    const data = [...store.phoneNumbers.values()]
      .filter((p) => p.waba_id === waba.id)
      .map((p) => pickFields(phoneView(p), ctx.query.fields ?? DEFAULT_PHONE_FIELDS));
    return { data, paging: { cursors: { before: 'QVFI', after: 'QVFI' } } };
  });

  // ---- WABA <-> app subscription (with optional callback override) ---------

  r.get('/:id/subscribed_apps', (ctx) => {
    auth(ctx);
    const waba = wabaOr404(ctx.params.id, 'get');
    if (!waba.subscribed) return { data: [] };
    const item = { whatsapp_business_api_data: { id: store.app.id, link: 'http://localhost', name: store.app.name } };
    if (waba.webhook_override?.url) item.override_callback_uri = waba.webhook_override.url;
    return { data: [item] };
  });

  r.post('/:id/subscribed_apps', async (ctx) => {
    auth(ctx);
    const waba = wabaOr404(ctx.params.id, 'post');
    const { override_callback_uri: uri, verify_token } = ctx.body;
    if (uri) {
      await verifyOrThrow(uri, verify_token);
      waba.webhook_override = { url: uri, verify_token: verify_token ?? null, verified_at: iso() };
    } else {
      waba.webhook_override = null;
    }
    waba.subscribed = true;
    store.emit('config');
    return { success: true };
  });

  r.delete('/:id/subscribed_apps', (ctx) => {
    auth(ctx);
    const waba = wabaOr404(ctx.params.id, 'delete');
    waba.subscribed = false;
    waba.webhook_override = null;
    store.emit('config');
    return { success: true };
  });

  // ---- App-level webhook (/{app_id}/subscriptions) --------------------------

  const appOr404 = (id, method) => {
    if (id !== store.app.id) throw errors.objectNotFound(method, id);
  };

  r.get('/:id/subscriptions', (ctx) => {
    auth(ctx);
    appOr404(ctx.params.id, 'get');
    const wh = store.app.webhook;
    if (!wh.url) return { data: [] };
    return {
      data: [
        {
          object: 'whatsapp_business_account',
          callback_url: wh.url,
          active: true,
          fields: wh.fields.map((name) => ({ name, version: wh.api_version ?? store.settings.api_version })),
        },
      ],
    };
  });

  r.post('/:id/subscriptions', async (ctx) => {
    auth(ctx);
    appOr404(ctx.params.id, 'post');
    const { object, callback_url, verify_token, fields } = ctx.body;
    if (!object) throw errors.requiredParam('object');
    if (!callback_url) throw errors.requiredParam('callback_url');
    await verifyOrThrow(callback_url, verify_token);
    store.app.webhook = {
      url: callback_url,
      verify_token: verify_token ?? null,
      fields: Array.isArray(fields) ? fields : String(fields ?? 'messages').split(',').map((s) => s.trim()).filter(Boolean),
      // Like Meta, webhooks follow the version used when subscribing.
      api_version: ctx.apiVersion,
      verified_at: iso(),
    };
    store.emit('config');
    return { success: true };
  });

  r.delete('/:id/subscriptions', (ctx) => {
    auth(ctx);
    appOr404(ctx.params.id, 'delete');
    store.app.webhook = { ...store.app.webhook, url: null, verified_at: null };
    store.emit('config');
    return { success: true };
  });

  return r;
}

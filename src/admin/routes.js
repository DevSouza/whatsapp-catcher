import { createRouter, HttpError, reply } from '../http.js';
import { iso } from '../ids.js';
import { DEFAULT_SETTINGS, STATUS_ORDER } from '../store.js';
import { isHttpUrl, verificationHints, verifyCallback } from '../webhooks.js';
import { defaultFailure } from '../messaging.js';

const ENDPOINTS = [
  ['GET', '/_admin', 'Este índice: IDs, token padrão e lista de endpoints'],
  ['GET', '/_admin/health', 'Healthcheck'],
  ['GET', '/_admin/config', 'Configuração completa (app, settings, webhook, WABAs, números, tokens)'],
  ['PATCH', '/_admin/config', 'Altera settings (auto_statuses, status_delay_ms, accept_any_token, ...)'],
  ['GET', '/_admin/webhook', 'Webhooks configurados (app / WABA / número) e qual é o efetivo'],
  ['PUT', '/_admin/webhook', 'Define o webhook {url, verify_token?, app_secret?, skip_verification?, phone_number_id?, waba_id?}'],
  ['DELETE', '/_admin/webhook', 'Remove o webhook (?phone_number_id= / ?waba_id= para overrides)'],
  ['POST', '/_admin/webhook/verify', 'Executa o handshake hub.challenge contra o webhook {url?, verify_token?}'],
  ['GET', '/_admin/tokens', 'Lista access tokens'],
  ['POST', '/_admin/tokens', 'Cria token {token?, label?, expires_in? (segundos)}'],
  ['DELETE', '/_admin/tokens/:token', 'Revoga token'],
  ['GET', '/_admin/phone-numbers', 'Lista números de negócio'],
  ['POST', '/_admin/phone-numbers', 'Cria número {id?, display_phone_number?, verified_name?, waba_id?}'],
  ['PATCH', '/_admin/phone-numbers/:id', 'Edita número {id?, display_phone_number?, verified_name?, waba_id?} (trocar o id migra o histórico)'],
  ['DELETE', '/_admin/phone-numbers/:id', 'Remove número'],
  ['GET', '/_admin/messages', 'Lista mensagens (?direction=&wa_id=&phone_number_id=&type=&status=&limit=)'],
  ['GET', '/_admin/messages/last', 'Última mensagem que bate com os filtros'],
  ['GET', '/_admin/messages/wait', 'Long-poll: aguarda mensagem (?direction=outbound&wa_id=&timeout=10000&since=)'],
  ['GET', '/_admin/messages/:id', 'Detalhe da mensagem'],
  ['POST', '/_admin/messages/:id/status', 'Força status de mensagem enviada {status: sent|delivered|read|failed, error?}'],
  ['DELETE', '/_admin/messages', 'Apaga mensagens e entregas de webhook'],
  ['GET', '/_admin/conversations', 'Conversas agrupadas por número/cliente'],
  ['POST', '/_admin/inbound', 'Simula mensagem do cliente {from, name?, text | image | location | button_reply | list_reply | reaction | message, reply_to?}'],
  ['GET', '/_admin/deliveries', 'Log de entregas de webhook (?status=&kind=&message_id=&limit=)'],
  ['GET', '/_admin/deliveries/:id', 'Detalhe de uma entrega (payload + tentativas)'],
  ['POST', '/_admin/deliveries/:id/retry', 'Reenvia a entrega para o webhook atual'],
  ['DELETE', '/_admin/deliveries', 'Limpa o log de entregas'],
  ['GET', '/_admin/events', 'Stream SSE (message, message.updated, delivery, delivery.updated, config, reset)'],
  ['POST', '/_admin/reset', 'Limpa mensagens/entregas ({all: true} restaura também a configuração)'],
];

function filterFrom(query) {
  const { direction, phone_number_id, wa_id, type, status } = query;
  return { direction, phone_number_id, wa_id, type, status };
}

function parseSince(value) {
  if (value === undefined || value === '') return Date.now();
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    return n < 1e12 ? n * 1000 : n; // accepts seconds or ms
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new HttpError(400, 'since must be a unix timestamp (s or ms) or an ISO date');
  return t;
}

/** Webhook delivery + what the webhook answered (status code and response body of the last attempt). */
const deliverySummary = (d) => {
  if (!d) return d;
  const last = d.attempts.at(-1) ?? null;
  const statusPayload = d.kind === 'status' ? d.payload?.entry?.[0]?.changes?.[0]?.value?.statuses?.[0] : null;
  return {
    id: d.id,
    kind: d.kind,
    event: statusPayload ? `status:${statusPayload.status}` : 'message',
    message_id: d.message_id,
    status: d.status,
    url: d.url,
    source: d.source,
    reason: d.reason,
    attempts: d.attempts.length,
    response: last && {
      status_code: last.status_code,
      body: last.response_body ?? null,
      error: last.error ?? null,
      duration_ms: last.duration_ms,
      at: last.at,
    },
    last_attempt: last,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
};

export function createAdminRouter({ store, dispatcher, messaging, persistence = null, version }) {
  const r = createRouter();
  const verifyOpts = () => ({ timeoutMs: store.settings.webhook_timeout_ms, localhostAlias: store.settings.localhost_alias });

  /** Adds `webhook` (the latest delivery about the message, with the webhook's response) to messages. */
  function withWebhook(messages) {
    const latest = new Map();
    for (const d of store.deliveries) if (d.message_id) latest.set(d.message_id, d);
    const view = (m) => ({ ...m, webhook: deliverySummary(latest.get(m.id)) ?? null });
    return Array.isArray(messages) ? messages.map(view) : view(messages);
  }
  const baseUrl = (ctx) => `http://${ctx.req.headers.host ?? 'localhost'}`;

  r.get('/', (ctx) => {
    const phone = store.defaultPhoneNumber;
    const base = baseUrl(ctx);
    const token = store.tokens.keys().next().value ?? null;
    return {
      name: 'whatsapp-catcher',
      version,
      ui: `${base}/`,
      graph_api_base_url: `${base}/${store.settings.api_version}`,
      api_versions: {
        default: store.settings.api_version,
        supported: store.settings.supported_api_versions ?? 'any',
        base_urls: (store.settings.supported_api_versions ?? [store.settings.api_version]).map((v) => `${base}/${v}`),
      },
      defaults: {
        access_token: token,
        app_id: store.app.id,
        app_secret: store.app.secret,
        waba_id: phone?.waba_id ?? null,
        phone_number_id: phone?.id ?? null,
        display_phone_number: phone?.display_phone_number ?? null,
        verify_token: store.app.webhook.verify_token,
        webhook_url: store.app.webhook.url,
      },
      example: phone && {
        send_text: `curl -X POST ${base}/${store.settings.api_version}/${phone.id}/messages -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"messaging_product":"whatsapp","to":"5511999999999","type":"text","text":{"body":"Olá!"}}'`,
        simulate_inbound: `curl -X POST ${base}/_admin/inbound -H "Content-Type: application/json" -d '{"from":"5511999999999","name":"Maria","text":"Oi!"}'`,
      },
      endpoints: ENDPOINTS.map(([method, path, description]) => ({ method, path, description })),
    };
  });

  r.get('/health', () => ({
    ok: true,
    uptime_s: Math.round((Date.now() - store.startedAt) / 1000),
    messages: store.messages.length,
    persistence: persistence ? { file: persistence.info.file, last_saved_at: persistence.info.last_saved_at, last_error: persistence.info.last_error } : null,
  }));

  // ---- config ----------------------------------------------------------------

  const configView = () => ({
    app: { id: store.app.id, name: store.app.name, secret: store.app.secret },
    settings: store.settings,
    default_settings: DEFAULT_SETTINGS,
    webhook: webhookView(),
    wabas: [...store.wabas.values()],
    phone_numbers: [...store.phoneNumbers.values()],
    tokens: [...store.tokens.values()],
    persistence: persistence?.info ?? null,
    /** fields fixed by env vars / docker compose (re-applied on every start) -> env var name */
    pinned: store.pinned,
  });

  r.get('/config', configView);
  r.patch('/config', (ctx) => {
    store.updateSettings(ctx.body.settings ?? ctx.body);
    return configView();
  });

  // ---- webhook ---------------------------------------------------------------

  function webhookView() {
    return {
      app: store.app.webhook,
      app_secret: store.app.secret,
      wabas: [...store.wabas.values()].map((w) => ({ id: w.id, subscribed: w.subscribed, webhook_override: w.webhook_override })),
      phone_numbers: [...store.phoneNumbers.values()].map((p) => ({
        id: p.id,
        webhook_override: p.webhook_override,
        effective: dispatcher.resolve(p.id),
      })),
    };
  }

  /** Picks where the webhook config lives: phone number override, WABA override or app level. */
  function webhookTarget(source) {
    if (source.phone_number_id) {
      const phone = store.phoneNumbers.get(String(source.phone_number_id));
      if (!phone) throw new HttpError(404, `Phone number ${source.phone_number_id} not found`);
      return { level: 'phone_number', get: () => phone.webhook_override, set: (v) => (phone.webhook_override = v) };
    }
    if (source.waba_id) {
      const waba = store.wabas.get(String(source.waba_id));
      if (!waba) throw new HttpError(404, `WABA ${source.waba_id} not found`);
      return { level: 'waba', get: () => waba.webhook_override, set: (v) => (waba.webhook_override = v) };
    }
    return {
      level: 'app',
      get: () => store.app.webhook,
      set: (v) => (store.app.webhook = { ...store.app.webhook, ...(v ?? { url: null, verified_at: null }) }),
    };
  }

  r.get('/webhook', webhookView);

  const putWebhook = async (ctx) => {
    const body = ctx.body;
    if (body.app_secret !== undefined) store.app.secret = String(body.app_secret);
    const target = webhookTarget(body);

    if (body.url === undefined) {
      // Only secret / verify token update.
      if (body.verify_token !== undefined && target.level === 'app') store.app.webhook.verify_token = String(body.verify_token);
      store.emit('config');
      return { level: target.level, webhook: target.get(), verification: null };
    }
    if (body.url === null || body.url === '') {
      target.set(null);
      store.emit('config');
      return { level: target.level, webhook: target.get(), verification: null };
    }
    if (!isHttpUrl(body.url)) throw new HttpError(400, `Invalid URL: ${body.url}`);

    const verifyToken = body.verify_token ?? target.get()?.verify_token ?? store.app.webhook.verify_token;
    let verification = null;
    if (!body.skip_verification) {
      verification = await verifyCallback(body.url, verifyToken, verifyOpts());
      if (!verification.ok) {
        const hints = verificationHints(verification, { verifyToken, localhostAlias: store.settings.localhost_alias });
        const via = verification.redirected ? ` (via ${new URL(verification.effective_url).host})` : '';
        throw new HttpError(400, `Webhook verification failed${via}: ${verification.error}`, {
          verification,
          hints,
          hint: hints.join('\n'),
        });
      }
    }
    target.set({ url: body.url, verify_token: verifyToken, verified_at: verification ? iso() : null });
    store.emit('config');
    return { level: target.level, webhook: target.get(), verification };
  };
  r.put('/webhook', putWebhook);
  r.post('/webhook', putWebhook);

  r.delete('/webhook', (ctx) => {
    const target = webhookTarget({ ...ctx.query, ...ctx.body });
    target.set(null);
    store.emit('config');
    return { level: target.level, webhook: target.get() };
  });

  r.post('/webhook/verify', async (ctx) => {
    let { url, verify_token } = ctx.body;
    if (!url) {
      const phoneId = ctx.body.phone_number_id ?? store.defaultPhoneNumber?.id;
      const effective = dispatcher.resolve(phoneId);
      if (!effective.url) throw new HttpError(400, effective.reason);
      url = effective.url;
      const phone = store.phoneNumbers.get(String(phoneId));
      const cfg =
        effective.source === 'phone_number' ? phone.webhook_override : effective.source === 'waba' ? store.wabas.get(phone.waba_id).webhook_override : store.app.webhook;
      verify_token ??= cfg?.verify_token;
    }
    if (!isHttpUrl(url)) throw new HttpError(400, `Invalid URL: ${url}`);
    const verifyToken = verify_token ?? store.app.webhook.verify_token;
    const result = await verifyCallback(url, verifyToken, verifyOpts());
    if (!result.ok) result.hints = verificationHints(result, { verifyToken, localhostAlias: store.settings.localhost_alias });
    return result;
  });

  // ---- tokens -----------------------------------------------------------------

  r.get('/tokens', () => [...store.tokens.values()]);
  r.post('/tokens', (ctx) => reply(201, store.addToken(ctx.body)));
  r.delete('/tokens/:token', (ctx) => {
    if (!store.tokens.delete(ctx.params.token)) throw new HttpError(404, 'Token not found');
    store.emit('config');
    return { deleted: true };
  });

  // ---- phone numbers -------------------------------------------------------------

  r.get('/phone-numbers', () => [...store.phoneNumbers.values()]);
  r.post('/phone-numbers', (ctx) => reply(201, store.addPhoneNumber(ctx.body)));
  r.patch('/phone-numbers/:id', (ctx) => store.updatePhoneNumber(ctx.params.id, ctx.body));
  r.put('/phone-numbers/:id', (ctx) => store.updatePhoneNumber(ctx.params.id, ctx.body));
  r.delete('/phone-numbers/:id', (ctx) => {
    if (!store.phoneNumbers.delete(ctx.params.id)) throw new HttpError(404, 'Phone number not found');
    store.emit('config');
    return { deleted: true };
  });

  // ---- messages -------------------------------------------------------------------

  r.get('/messages', (ctx) => {
    const list = store.findMessages(filterFrom(ctx.query));
    const limit = Number(ctx.query.limit ?? 0);
    return withWebhook(limit > 0 ? list.slice(-limit) : list);
  });

  r.get('/messages/last', (ctx) => {
    const msg = store.findMessages(filterFrom(ctx.query)).at(-1);
    if (!msg) throw new HttpError(404, 'No message matches the filters');
    return withWebhook(msg);
  });

  r.get('/messages/wait', async (ctx) => {
    const timeout = Math.min(Number(ctx.query.timeout ?? 10000), 120000);
    const ac = new AbortController();
    ctx.res.on('close', () => ac.abort());
    const msg = await store.waitForMessage(filterFrom(ctx.query), { since: parseSince(ctx.query.since), timeout, signal: ac.signal });
    if (!msg) return reply(408, { error: `No matching message within ${timeout}ms` });
    return withWebhook(msg);
  });

  r.get('/messages/:id', (ctx) => {
    const msg = store.messageIndex.get(ctx.params.id);
    if (!msg) throw new HttpError(404, 'Message not found');
    return { ...withWebhook(msg), deliveries: store.deliveries.filter((d) => d.message_id === msg.id).map(deliverySummary) };
  });

  r.post('/messages/:id/status', async (ctx) => {
    const msg = store.messageIndex.get(ctx.params.id);
    if (!msg) throw new HttpError(404, 'Message not found');
    if (msg.direction !== 'outbound') throw new HttpError(400, 'Only outbound messages have delivery statuses');
    const { status, error } = ctx.body;
    if (!(status in STATUS_ORDER) || status === 'accepted') throw new HttpError(400, 'status must be sent, delivered, read or failed');
    const result = await messaging.setStatus(msg.id, status, { force: true, error: status === 'failed' ? { ...defaultFailure(), ...(error ?? {}) } : undefined });
    return { message: result.message, webhook: deliverySummary(result.delivery) };
  });

  r.delete('/messages', () => {
    store.resetData();
    store.emit('reset');
    return { deleted: true };
  });

  r.get('/conversations', () => {
    const map = new Map();
    for (const m of store.messages) {
      const key = `${m.phone_number_id}:${m.wa_id}`;
      const conv = map.get(key) ?? { phone_number_id: m.phone_number_id, wa_id: m.wa_id, profile_name: null, count: 0, unread: 0 };
      conv.count += 1;
      if (m.direction === 'inbound') {
        conv.profile_name = m.profile_name;
        if (m.status !== 'read') conv.unread += 1;
      }
      conv.last_message = m;
      conv.updated_at = m.created_at;
      map.set(key, conv);
    }
    return [...map.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  });

  r.post('/inbound', async (ctx) => {
    const { message, delivery } = await messaging.receive(ctx.body);
    return reply(201, { message, webhook: deliverySummary(delivery) });
  });

  // ---- deliveries ---------------------------------------------------------------------

  r.get('/deliveries', (ctx) => {
    const { status, kind, message_id } = ctx.query;
    let list = store.deliveries.filter(
      (d) => (!status || d.status === status) && (!kind || d.kind === kind) && (!message_id || d.message_id === message_id),
    );
    list = list.slice().reverse();
    const limit = Number(ctx.query.limit ?? 100);
    return limit > 0 ? list.slice(0, limit) : list;
  });

  r.get('/deliveries/:id', (ctx) => {
    const d = store.deliveryIndex.get(ctx.params.id);
    if (!d) throw new HttpError(404, 'Delivery not found');
    return d;
  });

  r.post('/deliveries/:id/retry', async (ctx) => {
    const d = store.deliveryIndex.get(ctx.params.id);
    if (!d) throw new HttpError(404, 'Delivery not found');
    return dispatcher.redeliver(d);
  });

  r.delete('/deliveries', () => {
    store.deliveries = [];
    store.deliveryIndex = new Map();
    store.emit('reset');
    return { deleted: true };
  });

  // ---- live events --------------------------------------------------------------------

  r.get('/events', (ctx) => {
    const { req, res } = ctx;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    const names = ['message', 'message.updated', 'delivery', 'delivery.updated', 'config', 'reset', 'phone.renamed'];
    const handlers = names.map((name) => {
      const fn = (data) => {
        const payload = name === 'config' || name === 'reset' ? {} : name === 'phone.renamed' ? data : name.startsWith('delivery') ? deliverySummary(data) : data;
        res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      store.on(name, fn);
      return [name, fn];
    });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      for (const [name, fn] of handlers) store.off(name, fn);
    });
  });

  r.post('/reset', (ctx) => {
    if (ctx.body.all || ctx.query.all === 'true') store.resetAll();
    else store.resetData();
    store.emit('reset');
    store.emit('config');
    return { reset: true, all: Boolean(ctx.body.all || ctx.query.all === 'true') };
  });

  return r;
}


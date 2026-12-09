import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { createWaCatch } from '../src/server.js';

const SECRET = 'test-secret';
const VERIFY = 'my-verify-token';
const PHONE = '300000000000001';
const WABA = '200000000000001';

/** Minimal app that implements the WhatsApp webhook contract. */
function createReceiver() {
  const received = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET') {
      const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY;
      res.writeHead(ok ? 200 : 403);
      res.end(ok ? url.searchParams.get('hub.challenge') : 'forbidden');
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const expected = 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');
      const item = { path: url.pathname, body: JSON.parse(raw), signatureValid: req.headers['x-hub-signature-256'] === expected };
      received.push(item);
      waiters.splice(0).forEach((w) => w());
      res.writeHead(url.pathname === '/fail' ? 500 : 200);
      res.end('ok');
    });
  });
  return {
    server,
    received,
    async waitFor(predicate, timeout = 3000) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const found = received.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error('timeout waiting for webhook');
        await new Promise((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
    },
  };
}

const value = (item) => item.body.entry[0].changes[0].value;

let wa, rx, base, hook;

async function call(method, path, { body, token = 'dev-token', headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const sendText = (to = '+55 11 99999-0000', text = 'Olá', extra = {}) =>
  call('POST', `/v21.0/${PHONE}/messages`, {
    body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: text }, ...extra },
  });

before(async () => {
  rx = createReceiver();
  await new Promise((r) => rx.server.listen(0, '127.0.0.1', r));
  hook = `http://127.0.0.1:${rx.server.address().port}`;
  wa = createWaCatch({ appSecret: SECRET, verifyToken: VERIFY, settings: { status_delay_ms: 5, webhook_retries: 0 } });
  const addr = await wa.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await wa.close();
  await new Promise((r) => rx.server.close(r));
});

beforeEach(async () => {
  await call('POST', '/_admin/reset', { body: { all: true } });
  await call('PATCH', '/_admin/config', { body: { status_delay_ms: 5, webhook_retries: 0 } });
  await call('PUT', '/_admin/webhook', { body: { url: `${hook}/webhook`, verify_token: VERIFY } });
  rx.received.length = 0;
});

describe('autenticação', () => {
  test('sem token -> 400 code 104', async () => {
    const r = await sendText();
    const res = await call('POST', `/v21.0/${PHONE}/messages`, { token: null, body: {} });
    assert.equal(r.status, 200);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 104);
    assert.ok(res.body.error.fbtrace_id);
  });

  test('token inválido -> 401 code 190', async () => {
    const res = await call('GET', `/v21.0/${PHONE}`, { token: 'nope' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 190);
    assert.equal(res.body.error.type, 'OAuthException');
  });

  test('token via query string e token criado pela admin API', async () => {
    const created = await call('POST', '/_admin/tokens', { body: { label: 'ci' } });
    assert.equal(created.status, 201);
    assert.match(created.body.token, /^EAA/);
    const res = await call('GET', `/v21.0/${PHONE}?access_token=${created.body.token}`, { token: null });
    assert.equal(res.status, 200);
    assert.equal(res.body.id, PHONE);
    assert.equal(res.body.quality_rating, 'GREEN');
  });

  test('token expirado -> 190 / subcode 463', async () => {
    await call('POST', '/_admin/tokens', { body: { token: 'short', expires_in: 0.001 } });
    await new Promise((r) => setTimeout(r, 20));
    const res = await call('GET', `/v21.0/${PHONE}`, { token: 'short' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.error_subcode, 463);
  });

  test('accept_any_token', async () => {
    await call('PATCH', '/_admin/config', { body: { accept_any_token: true } });
    const res = await call('GET', `/v21.0/${PHONE}`, { token: 'whatever' });
    assert.equal(res.status, 200);
  });

  test('debug_token', async () => {
    const ok = await call('GET', '/v21.0/debug_token?input_token=dev-token');
    assert.equal(ok.body.data.is_valid, true);
    const bad = await call('GET', '/v21.0/debug_token?input_token=xyz');
    assert.equal(bad.body.data.is_valid, false);
  });
});

describe('webhook', () => {
  test('handshake falha com verify token errado', async () => {
    const res = await call('PUT', '/_admin/webhook', { body: { url: `${hook}/webhook`, verify_token: 'wrong' } });
    assert.equal(res.status, 400);
    assert.equal(res.body.verification.status_code, 403);
  });

  test('falha de handshake traz dicas: 403 -> verify token', async () => {
    const res = await call('PUT', '/_admin/webhook', { body: { url: `${hook}/webhook`, verify_token: 'errado' } });
    assert.equal(res.status, 400);
    assert.ok(res.body.hints.some((h) => h.includes('verify token "errado"')));
    const verify = await call('POST', '/_admin/webhook/verify', { body: { url: `${hook}/webhook`, verify_token: 'errado' } });
    assert.equal(verify.body.ok, false);
    assert.ok(verify.body.hints.length >= 2);
  });

  test('localhost_alias redireciona webhooks para localhost (Docker -> host)', async () => {
    const port = new URL(hook).port;
    await call('PATCH', '/_admin/config', { body: { localhost_alias: '127.0.0.1' } });
    const res = await call('PUT', '/_admin/webhook', { body: { url: `http://localhost:${port}/webhook`, verify_token: VERIFY } });
    assert.equal(res.status, 200);
    assert.equal(res.body.webhook.url, `http://localhost:${port}/webhook`);
    assert.equal(res.body.verification.effective_url.startsWith(`http://127.0.0.1:${port}/webhook`), true);
    const inbound = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    assert.equal(inbound.body.webhook.status, 'success');
    assert.equal(inbound.body.webhook.last_attempt.effective_url, `http://127.0.0.1:${port}/webhook`);
    const bad = await call('PATCH', '/_admin/config', { body: { localhost_alias: 'não é host' } });
    assert.equal(bad.status, 400);
  });

  test('handshake falha com endpoint fora do ar, mas skip_verification permite salvar', async () => {
    const down = await call('PUT', '/_admin/webhook', { body: { url: 'http://127.0.0.1:1/x' } });
    assert.equal(down.status, 400);
    const skipped = await call('PUT', '/_admin/webhook', { body: { url: 'http://127.0.0.1:1/x', skip_verification: true } });
    assert.equal(skipped.status, 200);
    assert.equal(skipped.body.webhook.url, 'http://127.0.0.1:1/x');
  });

  test('POST /{app_id}/subscriptions configura webhook via Graph API', async () => {
    const res = await call('POST', '/v21.0/100000000000001/subscriptions', {
      body: { object: 'whatsapp_business_account', callback_url: `${hook}/graph`, verify_token: VERIFY, fields: 'messages' },
    });
    assert.deepEqual(res.body, { success: true });
    const list = await call('GET', '/v21.0/100000000000001/subscriptions');
    assert.equal(list.body.data[0].callback_url, `${hook}/graph`);
  });

  test('override por WABA (subscribed_apps) tem precedência sobre o app', async () => {
    const res = await call('POST', `/v21.0/${WABA}/subscribed_apps`, {
      body: { override_callback_uri: `${hook}/waba`, verify_token: VERIFY },
    });
    assert.deepEqual(res.body, { success: true });
    await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    const item = await rx.waitFor((i) => i.path === '/waba');
    assert.equal(value(item).messages[0].text.body, 'oi');
  });

  test('override por número de telefone', async () => {
    const res = await call('POST', `/v21.0/${PHONE}`, {
      body: { webhook_configuration: { override_callback_uri: `${hook}/phone`, verify_token: VERIFY } },
    });
    assert.deepEqual(res.body, { success: true });
    await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    await rx.waitFor((i) => i.path === '/phone');
  });

  test('WABA sem subscribed_apps não recebe webhooks', async () => {
    await call('DELETE', `/v21.0/${WABA}/subscribed_apps`);
    const res = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    assert.equal(res.body.webhook.status, 'skipped');
    assert.match(res.body.webhook.reason, /not subscribed/);
  });

  test('falha de entrega é registrada e pode ser reenviada', async () => {
    await call('PUT', '/_admin/webhook', { body: { url: `${hook}/fail`, skip_verification: true } });
    const res = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    assert.equal(res.body.webhook.status, 'failed');
    assert.equal(res.body.webhook.last_attempt.status_code, 500);
    await call('PUT', '/_admin/webhook', { body: { url: `${hook}/webhook`, skip_verification: true } });
    const retry = await call('POST', `/_admin/deliveries/${res.body.webhook.id}/retry`);
    assert.equal(retry.body.status, 'success');
    assert.equal(retry.body.attempts.length, 2);
  });
});

describe('envio de mensagens', () => {
  test('texto: resposta no formato da Cloud API + webhooks sent/delivered assinados', async () => {
    const res = await sendText('+55 11 99999-0000', 'Olá!', { biz_opaque_callback_data: 'pedido-42' });
    assert.equal(res.status, 200);
    assert.equal(res.body.messaging_product, 'whatsapp');
    assert.deepEqual(res.body.contacts, [{ input: '+55 11 99999-0000', wa_id: '5511999990000' }]);
    const id = res.body.messages[0].id;
    assert.match(id, /^wamid\./);

    const delivered = await rx.waitFor((i) => value(i).statuses?.[0].status === 'delivered');
    // webhooks podem chegar fora de ordem (como na Meta): aguarde cada um
    const sent = await rx.waitFor((i) => value(i).statuses?.[0].status === 'sent');
    assert.ok(sent.signatureValid && delivered.signatureValid);
    const st = value(delivered).statuses[0];
    assert.equal(st.id, id);
    assert.equal(st.recipient_id, '5511999990000');
    assert.equal(st.biz_opaque_callback_data, 'pedido-42');
    assert.equal(value(delivered).metadata.phone_number_id, PHONE);
    assert.equal(delivered.body.entry[0].id, WABA);

    const stored = await call('GET', `/_admin/messages/${id}`);
    assert.equal(stored.body.status, 'delivered');
    assert.equal(stored.body.content.body, 'Olá!');
  });

  test('validação: text.body ausente', async () => {
    const res = await call('POST', `/v21.0/${PHONE}/messages`, { body: { messaging_product: 'whatsapp', to: '551199', type: 'text', text: {} } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 100);
    assert.match(res.body.error.message, /text\['body'\]/);
  });

  test('validação: messaging_product ausente e phone_number_id inexistente', async () => {
    const a = await call('POST', `/v21.0/${PHONE}/messages`, { body: { to: '551199', text: { body: 'x' } } });
    assert.match(a.body.error.message, /messaging_product/);
    const b = await call('POST', '/v21.0/999/messages', { body: { messaging_product: 'whatsapp', to: '551199', text: { body: 'x' } } });
    assert.equal(b.body.error.error_subcode, 33);
  });

  test('template retorna message_status accepted; interactive valida botões', async () => {
    const t = await call('POST', `/v21.0/${PHONE}/messages`, {
      body: { messaging_product: 'whatsapp', to: '5511999990000', type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } },
    });
    assert.equal(t.body.messages[0].message_status, 'accepted');
    const bad = await call('POST', `/v21.0/${PHONE}/messages`, {
      body: {
        messaging_product: 'whatsapp', to: '5511999990000', type: 'interactive',
        interactive: { type: 'button', body: { text: 'Escolha' }, action: { buttons: [] } },
      },
    });
    assert.equal(bad.status, 400);
  });

  test('allowed_recipients (sandbox) -> 131030', async () => {
    await call('PATCH', '/_admin/config', { body: { allowed_recipients: ['5511911112222'] } });
    const res = await sendText('5511999990000');
    assert.equal(res.body.error.code, 131030);
    const ok = await sendText('+55 11 91111-2222');
    assert.equal(ok.status, 200);
  });

  test('janela de 24h -> status failed 131047; depois que o cliente escreve, envia normalmente', async () => {
    await call('PATCH', '/_admin/config', { body: { enforce_24h_window: true } });
    const res = await sendText('5511977776666');
    assert.equal(res.status, 200);
    const failed = await rx.waitFor((i) => value(i).statuses?.[0].status === 'failed');
    assert.equal(value(failed).statuses[0].errors[0].code, 131047);

    await call('POST', '/_admin/inbound', { body: { from: '5511977776666', text: 'oi' } });
    const ok = await sendText('5511977776666');
    await rx.waitFor((i) => value(i).statuses?.[0].id === ok.body.messages[0].id && value(i).statuses[0].status === 'delivered');
  });

  test('status manual via admin (read / failed)', async () => {
    await call('PATCH', '/_admin/config', { body: { auto_statuses: [] } });
    const res = await sendText();
    const id = res.body.messages[0].id;
    const read = await call('POST', `/_admin/messages/${id}/status`, { body: { status: 'read' } });
    assert.equal(read.body.message.status, 'read');
    assert.equal(read.body.webhook.status, 'success');
    const failed = await call('POST', `/_admin/messages/${id}/status`, { body: { status: 'failed', error: { code: 131049 } } });
    assert.equal(failed.body.message.status, 'failed');
    const hookItem = await rx.waitFor((i) => value(i).statuses?.[0].status === 'failed');
    assert.equal(value(hookItem).statuses[0].errors[0].code, 131049);
  });

  test('messages/wait aguarda a mensagem que a aplicação vai enviar', async () => {
    const since = Date.now();
    const waiting = call('GET', `/_admin/messages/wait?direction=outbound&wa_id=5511955554444&since=${since}&timeout=3000`);
    setTimeout(() => sendText('5511955554444', 'resposta do bot'), 50);
    const res = await waiting;
    assert.equal(res.status, 200);
    assert.equal(res.body.content.body, 'resposta do bot');
    const timeout = await call('GET', '/_admin/messages/wait?wa_id=1&timeout=50');
    assert.equal(timeout.status, 408);
  });
});

describe('recebimento de mensagens', () => {
  test('texto do cliente gera webhook com contacts + messages', async () => {
    const res = await call('POST', '/_admin/inbound', { body: { from: '+55 11 98888-7777', name: 'Maria', text: 'Oi!' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.webhook.status, 'success');
    const item = await rx.waitFor((i) => value(i).messages);
    assert.ok(item.signatureValid);
    const v = value(item);
    assert.deepEqual(v.contacts, [{ profile: { name: 'Maria' }, wa_id: '5511988887777' }]);
    assert.equal(v.messages[0].from, '5511988887777');
    assert.equal(v.messages[0].type, 'text');
    assert.equal(v.messages[0].text.body, 'Oi!');
    assert.equal(v.metadata.display_phone_number, '15550000001');
  });

  test('retorno do webhook aparece no /inbound e nas mensagens', async () => {
    const r = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    assert.deepEqual(
      { status_code: r.body.webhook.response.status_code, body: r.body.webhook.response.body },
      { status_code: 200, body: 'ok' },
    );
    assert.equal(r.body.webhook.event, 'message');

    const list = await call('GET', '/_admin/messages?wa_id=5511988887777');
    assert.equal(list.body[0].webhook.response.body, 'ok');
    const detail = await call('GET', `/_admin/messages/${r.body.message.id}`);
    assert.equal(detail.body.webhook.response.status_code, 200);

    await call('PUT', '/_admin/webhook', { body: { url: `${hook}/fail`, skip_verification: true } });
    const failed = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'de novo' } });
    assert.equal(failed.body.webhook.status, 'failed');
    assert.equal(failed.body.webhook.response.status_code, 500);
  });

  test('button_reply com contexto, imagem e mensagem bruta', async () => {
    const sent = await sendText('5511988887777', 'Escolha');
    const ctxId = sent.body.messages[0].id;
    const r1 = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', button_reply: { id: 'sim', title: 'Sim' }, reply_to: ctxId } });
    assert.deepEqual(r1.body.message.payload.interactive, { type: 'button_reply', button_reply: { id: 'sim', title: 'Sim' } });
    assert.equal(r1.body.message.payload.context.id, ctxId);

    const r2 = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', image: { caption: 'foto' } } });
    assert.equal(r2.body.message.payload.image.mime_type, 'image/jpeg');
    assert.ok(r2.body.message.payload.image.id);

    const r3 = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', message: { type: 'location', location: { latitude: -23.5, longitude: -46.6 } } } });
    assert.equal(r3.body.message.type, 'location');
  });

  test('marcar como lida via Graph API', async () => {
    const r = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    const res = await call('POST', `/v21.0/${PHONE}/messages`, {
      body: { messaging_product: 'whatsapp', status: 'read', message_id: r.body.message.id, typing_indicator: { type: 'text' } },
    });
    assert.deepEqual(res.body, { success: true });
    const stored = await call('GET', `/_admin/messages/${r.body.message.id}`);
    assert.equal(stored.body.status, 'read');
    const bad = await call('POST', `/v21.0/${PHONE}/messages`, { body: { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.x' } });
    assert.equal(bad.status, 400);
  });

  test('conversas agrupadas e limpeza', async () => {
    await call('POST', '/_admin/inbound', { body: { from: '5511900000001', name: 'A', text: 'oi' } });
    await sendText('5511900000002');
    const convs = await call('GET', '/_admin/conversations');
    assert.equal(convs.body.length, 2);
    await call('DELETE', '/_admin/messages');
    const empty = await call('GET', '/_admin/messages');
    assert.deepEqual(empty.body, []);
  });
});

describe('versões da Graph API', () => {
  const textBody = { messaging_product: 'whatsapp', to: '5511999990000', type: 'text', text: { body: 'v' } };
  const post = (prefix) =>
    fetch(`${base}${prefix}/${PHONE}/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' },
      body: JSON.stringify(textBody),
    });

  test('v22.0 e v21.0 respondem e devolvem o header facebook-api-version', async () => {
    for (const v of ['v22.0', 'v21.0']) {
      const res = await post(`/${v}`);
      assert.equal(res.status, 200, v);
      assert.equal(res.headers.get('facebook-api-version'), v);
      const { messages } = await res.json();
      const stored = await call('GET', `/_admin/messages/${messages[0].id}`);
      assert.equal(stored.body.api_version, v);
    }
  });

  test('sem versão no path usa a versão padrão (v22.0); "v22" é normalizado', async () => {
    const res = await post('');
    assert.equal(res.headers.get('facebook-api-version'), 'v22.0');
    const short = await post('/v22');
    assert.equal(short.status, 200);
    assert.equal(short.headers.get('facebook-api-version'), 'v22.0');
  });

  test('versão não suportada -> erro 100 no formato Graph, também antes da autenticação', async () => {
    const res = await post('/v99.0');
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('facebook-api-version'), 'v99.0');
    const body = await res.json();
    assert.equal(body.error.code, 100);
    assert.match(body.error.message, /v99\.0.*v21\.0, v22\.0/);
  });

  test('supported_api_versions configurável (lista ou null = qualquer)', async () => {
    const restrict = await call('PATCH', '/_admin/config', { body: { supported_api_versions: ['v22.0'] } });
    assert.equal(restrict.status, 200);
    assert.equal((await post('/v21.0')).status, 400);
    assert.equal((await post('/v22.0')).status, 200);

    const inconsistent = await call('PATCH', '/_admin/config', { body: { api_version: 'v21.0' } });
    assert.equal(inconsistent.status, 400);

    await call('PATCH', '/_admin/config', { body: { supported_api_versions: null } });
    assert.equal((await post('/v99.0')).status, 200);
  });

  test('webhook assinado via v22.0 registra a versão em /subscriptions', async () => {
    await call('POST', '/v22.0/100000000000001/subscriptions', {
      body: { object: 'whatsapp_business_account', callback_url: `${hook}/webhook`, verify_token: VERIFY, fields: 'messages' },
    });
    const list = await call('GET', '/v21.0/100000000000001/subscriptions');
    assert.deepEqual(list.body.data[0].fields, [{ name: 'messages', version: 'v22.0' }]);
  });

  test('índice da admin lista as versões', async () => {
    const idx = await call('GET', '/_admin');
    assert.equal(idx.body.api_versions.default, 'v22.0');
    assert.deepEqual(idx.body.api_versions.supported, ['v21.0', 'v22.0']);
  });
});

describe('admin', () => {
  test('índice, UI, rota desconhecida e JSON inválido', async () => {
    const idx = await call('GET', '/_admin');
    assert.equal(idx.body.defaults.phone_number_id, PHONE);
    assert.ok(idx.body.endpoints.length > 10);
    const ui = await fetch(base + '/');
    assert.match(await ui.text(), /whatsapp-catcher/);
    const nf = await call('GET', '/_admin/nope');
    assert.equal(nf.status, 404);
    const res = await fetch(`${base}/v21.0/${PHONE}/messages`, { method: 'POST', headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 400);
  });

  test('editar phone_number_id migra o histórico e a Graph passa a responder no novo id', async () => {
    const inbound = await call('POST', '/_admin/inbound', { body: { from: '5511988887777', text: 'oi' } });
    const res = await call('PATCH', `/_admin/phone-numbers/${PHONE}`, {
      body: { id: '123456789012345', display_phone_number: '+55 11 4000-0000', verified_name: 'Minha Empresa' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.id, '123456789012345');
    assert.equal(res.body.previous_id, PHONE);

    // id antigo deixa de existir, novo responde
    const old = await call('GET', `/v22.0/${PHONE}`);
    assert.equal(old.body.error.error_subcode, 33);
    const info = await call('GET', '/v22.0/123456789012345');
    assert.equal(info.body.verified_name, 'Minha Empresa');
    assert.equal(info.body.display_phone_number, '+55 11 4000-0000');

    // histórico migrado e a janela de 24h continua valendo
    const msg = await call('GET', `/_admin/messages/${inbound.body.message.id}`);
    assert.equal(msg.body.phone_number_id, '123456789012345');
    const read = await call('POST', '/v22.0/123456789012345/messages', {
      body: { messaging_product: 'whatsapp', status: 'read', message_id: inbound.body.message.id },
    });
    assert.deepEqual(read.body, { success: true });

    // webhooks usam o novo id e o novo número
    const sent = await call('POST', '/v22.0/123456789012345/messages', {
      body: { messaging_product: 'whatsapp', to: '5511988887777', type: 'text', text: { body: 'x' } },
    });
    const hookItem = await rx.waitFor((i) => value(i).statuses?.[0].id === sent.body.messages[0].id);
    assert.deepEqual(value(hookItem).metadata, { display_phone_number: '551140000000', phone_number_id: '123456789012345' });

    // continua sendo o número padrão
    const idx = await call('GET', '/_admin');
    assert.equal(idx.body.defaults.phone_number_id, '123456789012345');
  });

  test('editar phone_number_id: validações', async () => {
    assert.equal((await call('PATCH', `/_admin/phone-numbers/${PHONE}`, { body: { id: 'abc' } })).status, 400);
    assert.equal((await call('PATCH', `/_admin/phone-numbers/${PHONE}`, { body: { id: WABA } })).status, 409);
    assert.equal((await call('PATCH', `/_admin/phone-numbers/${PHONE}`, { body: { nome: 'x' } })).status, 400);
    assert.equal((await call('PATCH', '/_admin/phone-numbers/999', { body: { id: '1' } })).status, 404);
  });

  test('settings inválidas são rejeitadas', async () => {
    const res = await call('PATCH', '/_admin/config', { body: { nope: 1 } });
    assert.equal(res.status, 400);
    const res2 = await call('PATCH', '/_admin/config', { body: { auto_statuses: ['x'] } });
    assert.equal(res2.status, 400);
  });

  test('versão da API é opcional e form-urlencoded é aceito', async () => {
    const res = await fetch(`${base}/${PHONE}/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer dev-token', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ messaging_product: 'whatsapp', to: '5511999990000', type: 'text', text: JSON.stringify({ body: 'form' }) }),
    });
    assert.equal(res.status, 200);
  });
});

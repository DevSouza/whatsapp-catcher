import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWaCatch } from '../src/server.js';

async function start(dataFile) {
  const wa = createWaCatch({ dataFile, settings: { status_delay_ms: 5 } });
  const { port } = await wa.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body, token = 'dev-token') => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { wa, call };
}

test('estado sobrevive a um restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wacatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'state.json');

  // 1ª execução: altera config, número, token, webhook e troca mensagens
  let { wa, call } = await start(file);
  assert.ok(existsSync(file), 'arquivo criado já no start');
  await call('PATCH', '/_admin/config', { auto_statuses: ['sent', 'delivered', 'read'], enforce_24h_window: true });
  await call('PATCH', '/_admin/phone-numbers/300000000000001', { id: '777000000000001', verified_name: 'Persistida' });
  await call('POST', '/_admin/tokens', { token: 'meu-token' });
  await call('PUT', '/_admin/webhook', { url: 'http://127.0.0.1:1/x', skip_verification: true, verify_token: 'vt' });
  const inbound = await call('POST', '/_admin/inbound', { from: '5511988887777', name: 'Maria', text: 'oi' });
  const sent = await call('POST', '/v22.0/777000000000001/messages', {
    messaging_product: 'whatsapp', to: '5511988887777', type: 'text', text: { body: 'resposta' },
  });
  assert.equal(sent.status, 200);
  const before = (await call('GET', '/_admin/deliveries')).body;
  assert.ok(before.some((d) => d.status === 'retrying'), 'há entregas retentando no momento do restart');
  await wa.close(); // flush síncrono

  // 2ª execução: tudo de volta
  ({ wa, call } = await start(file));
  t.after(() => wa.close());
  const cfg = await call('GET', '/_admin/config');
  assert.deepEqual(cfg.body.settings.auto_statuses, ['sent', 'delivered', 'read']);
  assert.equal(cfg.body.settings.enforce_24h_window, true);
  assert.equal(cfg.body.phone_numbers[0].id, '777000000000001');
  assert.equal(cfg.body.phone_numbers[0].verified_name, 'Persistida');
  assert.equal(cfg.body.webhook.app.url, 'http://127.0.0.1:1/x');
  assert.equal(cfg.body.webhook.app.verify_token, 'vt');
  assert.equal(cfg.body.persistence.loaded, true);

  // token criado continua valendo
  assert.equal((await call('GET', '/v22.0/777000000000001', undefined, 'meu-token')).status, 200);

  // mensagens e conversa restauradas
  const msgs = await call('GET', '/_admin/messages');
  assert.equal(msgs.body.length, 2);
  assert.equal(msgs.body[0].id, inbound.body.message.id);
  assert.equal((await call('GET', '/_admin/conversations')).body[0].profile_name, 'Maria');

  // janela de 24h restaurada: envio livre continua permitido (não falha com 131047)
  const again = await call('POST', '/v22.0/777000000000001/messages', {
    messaging_product: 'whatsapp', to: '5511988887777', type: 'text', text: { body: 'depois do restart' },
  });
  await new Promise((r) => setTimeout(r, 60));
  const m = await call('GET', `/_admin/messages/${again.body.messages[0].id}`);
  assert.notEqual(m.body.status, 'failed');

  // entregas que ficaram pendentes no restart viram failed com motivo
  for (const old of before.filter((d) => d.status === 'retrying')) {
    const d = await call('GET', `/_admin/deliveries/${old.id}`);
    assert.equal(d.body.status, 'failed');
    assert.match(d.body.reason, /restart/);
  }

  // reset all volta aos padrões e também é persistido
  await call('POST', '/_admin/reset', { all: true });
  await wa.persistence.flush();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.phone_numbers[0].id, '300000000000001');
  assert.equal(saved.messages.length, 0);
});

test('arquivo corrompido é movido e o simulador sobe limpo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wacatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  writeFileSync(file, '{ isto não é json');
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => (console.warn = warn));

  const { wa, call } = await start(file);
  t.after(() => wa.close());
  const cfg = await call('GET', '/_admin/config');
  assert.equal(cfg.body.phone_numbers[0].id, '300000000000001');
  assert.match(cfg.body.persistence.load_error ?? '', /corrupt/);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('state.json.corrupt-')));
  assert.doesNotThrow(() => JSON.parse(readFileSync(file, 'utf8')));
});

test('parâmetros do env/compose são reaplicados por cima do estado salvo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wacatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const open = async (options) => {
    const wa = createWaCatch({ dataFile: file, ...options });
    const { port } = await wa.listen(0, '127.0.0.1');
    const get = async (path, token) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      return { status: res.status, body: await res.json() };
    };
    return { wa, get, port };
  };

  // 1ª execução sem env: o usuário configura tudo pela UI / Admin API
  let { wa, port } = await open({});
  const admin = (method, path, body) => fetch(`http://127.0.0.1:${port}/_admin${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  await admin('PUT', '/webhook', { url: 'http://127.0.0.1:1/ui', verify_token: 'vt-ui', skip_verification: true });
  await admin('PATCH', '/phone-numbers/300000000000001', { id: '111000000000001', verified_name: 'Pela UI' });
  await admin('POST', '/tokens', { token: 'token-da-api' });
  await admin('POST', '/inbound', { from: '5511900000000', text: 'oi' });
  await wa.close();

  // 2ª execução com "docker compose": env vence o que estava salvo
  let get;
  ({ wa, get } = await open({
    webhookUrl: 'http://127.0.0.1:1/compose',
    verifyToken: 'vt-compose',
    tokens: ['token-compose'],
    phoneNumberId: '222000000000002',
    displayPhoneNumber: '+55 11 4000-0000',
    wabaId: '999000000000009',
    settings: { auto_statuses: ['sent'] },
  }));
  let cfg = (await get('/_admin/config')).body;
  assert.equal(cfg.webhook.app.url, 'http://127.0.0.1:1/compose');
  assert.equal(cfg.webhook.app.verify_token, 'vt-compose');
  assert.equal(cfg.phone_numbers.length, 1);
  assert.equal(cfg.phone_numbers[0].id, '222000000000002');
  assert.equal(cfg.phone_numbers[0].display_phone_number, '+55 11 4000-0000');
  assert.equal(cfg.phone_numbers[0].verified_name, 'Pela UI', 'campo sem env continua vindo do estado salvo');
  assert.equal(cfg.phone_numbers[0].waba_id, '999000000000009');
  assert.deepEqual(cfg.wabas.map((w) => w.id), ['999000000000009'], 'WABA antiga sem números é removida');
  assert.deepEqual(cfg.settings.auto_statuses, ['sent']);
  assert.equal(cfg.pinned['webhook.url'], 'WACATCH_WEBHOOK_URL');
  assert.equal(cfg.pinned['phone.id'], 'WACATCH_PHONE_NUMBER_ID');
  assert.equal(cfg.pinned['phone.verified_name'], undefined);
  assert.equal(cfg.pinned['settings.auto_statuses'], 'WACATCH_AUTO_STATUSES');

  // tokens: o do env substitui o dev-token padrão; o criado pela API continua
  assert.equal((await get('/v22.0/222000000000002', 'token-compose')).status, 200);
  assert.equal((await get('/v22.0/222000000000002', 'token-da-api')).status, 200);
  assert.equal((await get('/v22.0/222000000000002', 'dev-token')).status, 401);

  // histórico migrado para o número do compose
  const msgs = (await get('/_admin/messages')).body;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].phone_number_id, '222000000000002');
  await wa.close();

  // 3ª execução sem env: mantém o último estado (o que o compose aplicou)
  ({ wa, get } = await open({}));
  t.after(() => wa.close());
  cfg = (await get('/_admin/config')).body;
  assert.equal(cfg.webhook.app.url, 'http://127.0.0.1:1/compose');
  assert.equal(cfg.phone_numbers[0].id, '222000000000002');
  assert.deepEqual(cfg.pinned, {});
});

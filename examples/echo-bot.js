// Bot de exemplo: recebe webhooks do whatsapp-catcher e responde com eco.
//
//   1. npm start                       (simulador na porta 4004)
//   2. node examples/echo-bot.js       (bot na porta 3000, registra o webhook sozinho)
//   3. abra http://localhost:4004 e escreva como cliente
//
// Para usar com a Meta de verdade, troque apenas GRAPH_URL, TOKEN, PHONE_NUMBER_ID e APP_SECRET.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const GRAPH_URL = process.env.GRAPH_URL ?? 'http://localhost:4004/v22.0';
const TOKEN = process.env.WHATSAPP_TOKEN ?? 'dev-token';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN ?? 'dev-verify-token';
const APP_SECRET = process.env.APP_SECRET ?? 'dev-app-secret';
const PORT = Number(process.env.PORT ?? 3000);
// URL pela qual o simulador alcança este bot (em Docker: http://echo-bot:3000/webhook)
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? `http://localhost:${PORT}/webhook`;

function validSignature(raw, header = '') {
  const expected = Buffer.from(`sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

async function graph(path, body) {
  const res = await fetch(`${GRAPH_URL}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // Handshake de verificação
  if (req.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY_TOKEN;
    res.writeHead(ok ? 200 : 403).end(ok ? url.searchParams.get('hub.challenge') : 'forbidden');
    return;
  }

  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', async () => {
    if (!validSignature(raw, req.headers['x-hub-signature-256'])) {
      res.writeHead(401).end('bad signature');
      return;
    }
    const payload = JSON.parse(raw);
    const values = (payload.entry ?? []).flatMap((e) => (e.changes ?? []).map((c) => c.value));
    // responda rápido (o corpo aparece no whatsapp-catcher como "retorno do webhook"); processe depois
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        received: true,
        messages: values.flatMap((v) => v.messages ?? []).map((m) => m.id),
        statuses: values.flatMap((v) => v.statuses ?? []).map((st) => st.status),
        action: values.some((v) => v.messages?.length) ? 'reply_with_echo' : 'ignored',
      }),
    );

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const { metadata, messages = [], statuses = [] } = change.value;
        for (const s of statuses) console.log(`status ${s.status} -> ${s.id}`);
        for (const msg of messages) {
          console.log(`mensagem de ${msg.from}:`, msg.text?.body ?? msg.type);
          await graph(`/${metadata.phone_number_id}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: msg.id });
          await graph(`/${metadata.phone_number_id}/messages`, {
            messaging_product: 'whatsapp',
            to: msg.from,
            context: { message_id: msg.id },
            type: 'text',
            text: { body: msg.type === 'text' ? `Eco: ${msg.text.body}` : `Recebi um(a) ${msg.type}` },
          });
        }
      }
    }
  });
});

server.listen(PORT, async () => {
  console.log(`echo-bot ouvindo na porta ${PORT} (webhook: ${WEBHOOK_URL})`);
  // Registra o webhook no simulador (endpoint exclusivo do whatsapp-catcher).
  // Por padrão só quando ainda não há webhook, para não roubar o de outra app (REGISTER_WEBHOOK=always força).
  const admin = GRAPH_URL.replace(/\/v\d+(\.\d+)?$/, '/_admin/webhook');
  if (process.env.REGISTER_WEBHOOK !== 'always') {
    const current = await fetch(admin).then((res) => res.json()).catch(() => null);
    if (current?.app?.url && current.app.url !== WEBHOOK_URL) {
      console.log(`webhook já configurado (${current.app.url}); não registrado. Use REGISTER_WEBHOOK=always para forçar.`);
      return;
    }
  }
  const r = await fetch(admin, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: WEBHOOK_URL, verify_token: VERIFY_TOKEN }),
  }).catch(() => null);
  console.log(r?.ok ? 'webhook registrado no whatsapp-catcher' : 'não foi possível registrar o webhook (o simulador está rodando?)');
});

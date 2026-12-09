#!/usr/bin/env node
import { createWaCatch } from './server.js';

const HELP = `wacatch - simulador local da WhatsApp Cloud API

Uso: wacatch [--port 4004] [--host 0.0.0.0] [--webhook URL] [--data state.json] [--log]

Variáveis de ambiente:
  PORT / HOST                       Porta e host (padrão 4004 / 0.0.0.0)
  WACATCH_TOKENS                    Tokens aceitos, separados por vírgula (padrão: dev-token)
  WACATCH_ACCEPT_ANY_TOKEN=true     Aceita qualquer token não vazio
  WACATCH_APP_ID / WACATCH_APP_SECRET
  WACATCH_WEBHOOK_URL               Webhook do app (não é verificado no boot)
  WACATCH_VERIFY_TOKEN              Verify token do handshake (padrão: dev-verify-token)
  WACATCH_WABA_ID / WACATCH_PHONE_NUMBER_ID / WACATCH_DISPLAY_PHONE_NUMBER / WACATCH_VERIFIED_NAME
  WACATCH_LOCALHOST_ALIAS           Redireciona webhooks para localhost a este host (ex: host.docker.internal)
  WACATCH_API_VERSION               Versão padrão da Graph API (padrão v22.0)
  WACATCH_API_VERSIONS              Versões aceitas no path, separadas por vírgula (padrão v21.0,v22.0; * = qualquer)
  WACATCH_AUTO_STATUSES             Ex: sent,delivered,read (padrão sent,delivered; none = nenhum)
  WACATCH_STATUS_DELAY_MS           Intervalo entre statuses (padrão 300)
  WACATCH_ENFORCE_24H_WINDOW=true   Falha (131047) mensagens fora da janela de 24h
  WACATCH_ALLOWED_RECIPIENTS        Lista de destinatários permitidos (modo sandbox, erro 131030)
  WACATCH_WEBHOOK_RETRIES           Tentativas extras de entrega (padrão 2)
  WACATCH_WEBHOOK_RETRY_DELAY_MS    Intervalo entre tentativas (padrão 2000)
  WACATCH_WEBHOOK_TIMEOUT_MS        Timeout de cada entrega (padrão 10000)
  WACATCH_MAX_MESSAGES              Mensagens/entregas guardadas (padrão 1000)
  WACATCH_DATA_FILE                 Persiste o estado neste arquivo JSON (ex: ./data/state.json)

Variáveis definidas (não vazias) são reaplicadas a cada start, por cima do estado salvo.
Deixe uma variável vazia para gerenciar aquele campo pela UI / Admin API.
  WACATCH_LOG=true                  Loga cada requisição
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '-p' || arg === '--port') out.port = next();
    else if (arg === '--host') out.host = next();
    else if (arg === '--webhook') out.webhook = next();
    else if (arg === '--log') out.log = true;
    else if (arg === '--data') out.data = next();
    else {
      console.error(`Argumento desconhecido: ${arg}\n`);
      out.help = true;
    }
  }
  return out;
}

const env = process.env;
const bool = (v) => (v === undefined ? undefined : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
const list = (v) => (v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean));
// empty = not set (docker compose passes ${VAR:-} as an empty string)
const str = (v) => (v === undefined || v.trim() === '' ? undefined : v.trim());

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(HELP);
  process.exit(0);
}

const port = Number(args.port ?? env.PORT ?? 4004);
const host = args.host ?? env.HOST ?? '0.0.0.0';

let app;
try {
  app = createWaCatch({
    tokens: list(str(env.WACATCH_TOKENS)),
    appId: str(env.WACATCH_APP_ID),
    appSecret: str(env.WACATCH_APP_SECRET),
    webhookUrl: args.webhook ?? str(env.WACATCH_WEBHOOK_URL),
    verifyToken: str(env.WACATCH_VERIFY_TOKEN),
    wabaId: str(env.WACATCH_WABA_ID),
    phoneNumberId: str(env.WACATCH_PHONE_NUMBER_ID),
    displayPhoneNumber: str(env.WACATCH_DISPLAY_PHONE_NUMBER),
    verifiedName: str(env.WACATCH_VERIFIED_NAME),
    log: args.log ?? bool(str(env.WACATCH_LOG)) ?? false,
    dataFile: args.data ?? (env.WACATCH_DATA_FILE || undefined),
    settings: {
      accept_any_token: bool(str(env.WACATCH_ACCEPT_ANY_TOKEN)),
      api_version: str(env.WACATCH_API_VERSION),
      localhost_alias: str(env.WACATCH_LOCALHOST_ALIAS),
      supported_api_versions: str(env.WACATCH_API_VERSIONS) === '*' ? null : list(str(env.WACATCH_API_VERSIONS)),
      auto_statuses: str(env.WACATCH_AUTO_STATUSES) === 'none' ? [] : list(str(env.WACATCH_AUTO_STATUSES)),
      status_delay_ms: num(env.WACATCH_STATUS_DELAY_MS),
      enforce_24h_window: bool(str(env.WACATCH_ENFORCE_24H_WINDOW)),
      allowed_recipients: list(str(env.WACATCH_ALLOWED_RECIPIENTS)),
      webhook_retries: num(env.WACATCH_WEBHOOK_RETRIES),
      webhook_retry_delay_ms: num(env.WACATCH_WEBHOOK_RETRY_DELAY_MS),
      webhook_timeout_ms: num(env.WACATCH_WEBHOOK_TIMEOUT_MS),
      max_messages: num(env.WACATCH_MAX_MESSAGES),
    },
  });
} catch (err) {
  console.error(`Configuração inválida: ${err.message}`);
  process.exit(1);
}

try {
  await app.listen(port, host);
} catch (err) {
  console.error(`Não foi possível iniciar na porta ${port}: ${err.message}`);
  process.exit(1);
}

const { store } = app;
const phone = store.defaultPhoneNumber;
const base = `http://localhost:${port}`;
console.log(`
  whatsapp-catcher rodando

  UI ............... ${base}/
  Graph API ........ ${base}/${store.settings.api_version}  (versões: ${store.settings.supported_api_versions?.join(', ') ?? 'qualquer'})
  Admin API ........ ${base}/_admin

  Access token ..... ${[...store.tokens.keys()].join(', ')}
  Phone number id .. ${phone.id} (${phone.display_phone_number})
  WABA id .......... ${phone.waba_id}
  App id / secret .. ${store.app.id} / ${store.app.secret}
  Verify token ..... ${store.app.webhook.verify_token}
  Estado ........... ${
    app.persistence
      ? `${app.persistence.info.file} (${app.persistence.info.loaded ? `carregado: ${store.messages.length} mensagens` : 'novo'})`
      : 'só em memória (use --data ou WACATCH_DATA_FILE para persistir)'
  }
  Webhook .......... ${store.app.webhook.url ?? '(não configurado — PUT /_admin/webhook)'}${
    store.settings.localhost_alias ? `\n  localhost ........ redirecionado para ${store.settings.localhost_alias}` : ''
  }
`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

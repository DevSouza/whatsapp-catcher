# whatsapp-catcher

Simulador local da **WhatsApp Cloud API** no espírito do mailcatcher: aponte sua aplicação para ele em vez de `graph.facebook.com`, veja tudo numa UI web e controle tudo por uma API HTTP de administração (ótimo para testes E2E).

- **Zero dependências**: só Node.js ≥ 20, sobe em milissegundos.
- **Contrato compatível**: mesmos endpoints, payloads, webhooks, assinatura e formato de erro da Meta.
- **Dev friendly**: credenciais fixas, API admin autodocumentada, UI ao vivo (SSE), log de cada entrega de webhook e long-poll para testes.

Escopo atual: **autenticação, configuração de webhook, envio e recebimento de mensagens.**

> Projeto independente, sem afiliação com a Meta ou o WhatsApp. É uma ferramenta de desenvolvimento e testes: não envia mensagens reais e não deve ser exposta como serviço de produção. "WhatsApp" é marca de seus respectivos donos.

## Começando

```bash
npm start            # ou: node src/index.js --port 4004
# ou com Docker:
docker compose up -d                     # só o simulador
docker compose --profile example up -d   # simulador + echo-bot de exemplo
```

Ou direto pela imagem publicada no Docker Hub (troque `usuario` pelo namespace onde ela foi publicada):

```bash
docker run -d --name whatsapp-catcher -p 4004:4004 usuario/whatsapp-catcher

# com estado persistido e parâmetros próprios
docker run -d --name whatsapp-catcher -p 4004:4004 \
  -v wacatch-data:/data -e WACATCH_DATA_FILE=/data/state.json \
  -e WACATCH_WEBHOOK_URL=http://host.docker.internal:3000/webhook \
  -e WACATCH_LOCALHOST_ALIAS=host.docker.internal --add-host host.docker.internal:host-gateway \
  usuario/whatsapp-catcher
```

A imagem é multi-arquitetura (`linux/amd64`, `linux/arm64`), roda como usuário sem privilégios e tem healthcheck. Tags: `latest` e `X.Y.Z`/`X.Y`/`X` (versões), `edge` (branch `main`).

| O quê | Valor padrão |
|---|---|
| UI | http://localhost:4004 |
| Graph API base URL | `http://localhost:4004/v22.0` (também `v21.0`; veja [Versões](#versões-da-graph-api)) |
| Admin API | `http://localhost:4004/_admin` |
| Access token | `dev-token` |
| Phone number id | `300000000000001` (`+1 555-000-0001`) |
| WABA id | `200000000000001` |
| App id / App secret | `100000000000001` / `dev-app-secret` |
| Verify token | `dev-verify-token` |

O phone number id e os dados do número podem ser alterados em tempo de execução, pela aba **Configuração** da UI ou com `PATCH /_admin/phone-numbers/300000000000001 {"id":"123456789012345"}`. As mensagens, as entregas e a janela de 24h migram para o novo id. Com a [persistência](#persistência) ligada (padrão no compose), a alteração sobrevive a restarts.

Na sua aplicação, basta trocar a base URL (ex.: `WHATSAPP_API_URL=http://localhost:4004/v22.0`) e as credenciais acima.

Exemplo completo: [`examples/echo-bot.js`](examples/echo-bot.js), um bot que valida a assinatura, marca como lida e responde.

```bash
npm start & node examples/echo-bot.js   # depois abra http://localhost:4004 e escreva como cliente
```

## Versões da Graph API

O simulador responde em **`v21.0` e `v22.0`**, e a padrão é `v22.0`:

- `/v22.0/...` e `/v21.0/...` funcionam do mesmo jeito; `v22` é normalizado para `v22.0`.
- Requisição **sem versão** no path usa a versão padrão (`api_version`).
- Toda resposta da Graph traz o header `facebook-api-version`, como a Meta.
- Versão fora da lista → `400` com erro `100` (`Unsupported API version v99.0 ...`).
- A versão usada fica registrada em cada mensagem enviada (`api_version` em `GET /_admin/messages/:id` e na UI).
- O webhook assinado via `POST /{app_id}/subscriptions` guarda a versão da chamada, e ela aparece em `GET /{app_id}/subscriptions`.

```bash
# aceitar só a v22.0
curl -X PATCH localhost:4004/_admin/config -H 'Content-Type: application/json' -d '{"supported_api_versions":["v22.0"]}'
# aceitar qualquer vXX.X
curl -X PATCH localhost:4004/_admin/config -H 'Content-Type: application/json' -d '{"supported_api_versions":null}'
# ou no boot: WACATCH_API_VERSIONS=v21.0,v22.0,v23.0 WACATCH_API_VERSION=v23.0
```

## Autenticação

- Token em `Authorization: Bearer <token>`, `?access_token=` ou no body (igual à Graph).
- Sem token → `400` code `104`. Token inválido → `401` code `190`. Token expirado → `401` code `190` subcode `463`.
- O token de app `app_id|app_secret` também é aceito.
- `GET /v22.0/debug_token?input_token=...` funciona.

```bash
# cria um token que expira em 60s (para testar o tratamento de refresh/erro da sua app)
curl -X POST localhost:4004/_admin/tokens -H 'Content-Type: application/json' -d '{"label":"ci","expires_in":60}'
# aceitar qualquer token
curl -X PATCH localhost:4004/_admin/config -H 'Content-Type: application/json' -d '{"accept_any_token":true}'
```

## Webhook

Toda configuração faz o **handshake de verificação** da Meta: `GET <url>?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...`, e o seu endpoint deve devolver o `hub.challenge` com HTTP 200. Todo webhook sai como `POST` com `X-Hub-Signature-256: sha256=HMAC(app_secret, body)`.

A precedência é a mesma da Meta: **override do número → override da WABA → callback do app**.

Pela admin API (o mais simples):

```bash
curl -X PUT localhost:4004/_admin/webhook -H 'Content-Type: application/json' \
  -d '{"url":"http://localhost:3000/webhook","verify_token":"dev-verify-token"}'
# opções: "skip_verification": true | "app_secret": "..." | "phone_number_id"/"waba_id" para override
```

Ou pelos mesmos endpoints da Graph que você usaria em produção:

```bash
# nível app
POST /v22.0/{app_id}/subscriptions        {object, callback_url, verify_token, fields}
# por WABA (também liga/desliga o envio de webhooks da WABA)
POST|GET|DELETE /v22.0/{waba_id}/subscribed_apps   {override_callback_uri?, verify_token?}
# por número
POST /v22.0/{phone_number_id}             {webhook_configuration: {override_callback_uri, verify_token}}
```

Cada entrega (com payload, tentativas, status code e corpo da resposta) aparece na aba **Webhooks** da UI e em `GET /_admin/deliveries`. Falhas são retentadas automaticamente (`webhook_retries`) e podem ser reenviadas com `POST /_admin/deliveries/:id/retry`.

> **Rodando em Docker e sua app no host?** Dentro do container, `localhost` é o próprio container. O `docker-compose.yml` já define `localhost_alias = host.docker.internal`, então você pode cadastrar `http://localhost:8080/...` normalmente: o simulador entrega em `host.docker.internal:8080`, e o log de entregas mostra o destino real. Fora do compose, use `-e WACATCH_LOCALHOST_ALIAS=host.docker.internal` ou a URL com `host.docker.internal`.
>
> Se a verificação falhar, a resposta traz `hints` com a causa provável: verify token recusado (401/403), caminho errado (404), corpo diferente do `hub.challenge` ou `localhost` dentro do container.

## Envio de mensagens (sua app → cliente)

```bash
curl -X POST localhost:4004/v22.0/300000000000001/messages \
  -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' \
  -d '{"messaging_product":"whatsapp","to":"5511999999999","type":"text","text":{"body":"Olá!"}}'
```

```json
{ "messaging_product": "whatsapp",
  "contacts": [{ "input": "5511999999999", "wa_id": "5511999999999" }],
  "messages": [{ "id": "wamid.HBgM..." }] }
```

- Tipos: `text`, `image`, `audio`, `video`, `document`, `sticker` (com `id` ou `link`), `location`, `contacts`, `interactive` (button, list, cta_url, flow…), `template`, `reaction`. Os campos obrigatórios são validados com erro `100` no formato da Meta.
- Depois de aceita, o simulador envia os **webhooks de status** `sent` → `delivered` (configurável: `auto_statuses`, `status_delay_ms`), com `conversation`, `pricing` e `biz_opaque_callback_data`.
- Qualquer status pode ser forçado: `POST /_admin/messages/{wamid}/status {"status":"read"}` ou `{"status":"failed","error":{"code":131049}}`.
- Marcar mensagem recebida como lida: `POST /{phone_number_id}/messages {"messaging_product":"whatsapp","status":"read","message_id":"wamid..."}`.
- Regras simuladas (desligadas por padrão):
  - `enforce_24h_window: true`: mensagem que não é template fora da janela de 24h → status `failed` com erro `131047`.
  - `allowed_recipients: ["5511..."]`: modo sandbox, outros números → erro `131030`.

## Recebimento de mensagens (cliente → sua app)

```bash
curl -X POST localhost:4004/_admin/inbound -H 'Content-Type: application/json' \
  -d '{"from":"5511999999999","name":"Maria","text":"Oi!"}'
```

A resposta traz a mensagem criada e o resultado da entrega, incluindo o **retorno do seu webhook**:

```jsonc
"webhook": {
  "status": "success",                // success | failed | retrying | skipped
  "event": "message",                 // ou status:sent, status:delivered...
  "url": "http://localhost:3000/webhook",
  "attempts": 1,
  "response": { "status_code": 200, "body": "{\"received\":true}", "error": null, "duration_ms": 7 }
}
```

O mesmo campo `webhook` (a entrega mais recente ligada à mensagem) vem em `GET /_admin/messages`, `/messages/last` e `/messages/:id`; este último também lista todas as entregas em `deliveries`. Na UI, cada mensagem mostra uma linha `↩ webhook 200 · <corpo da resposta>` (ou o erro). Clicar na mensagem abre o retorno completo. Em `/messages/wait`, a mensagem volta assim que é criada, então o `webhook` ainda pode estar `pending`.

Atalhos:

```jsonc
{"from":"55...","text":"oi"}
{"from":"55...","button_reply":{"id":"sim","title":"Sim"},"reply_to":"wamid.da.sua.msg"}
{"from":"55...","list_reply":{"id":"op1","title":"Opção 1"}}
{"from":"55...","image":{"caption":"foto"}}                    // id/mime_type/sha256 são gerados
{"from":"55...","location":{"latitude":-23.55,"longitude":-46.63}}
{"from":"55...","reaction":{"message_id":"wamid...","emoji":"👍"}}
{"from":"55...","message":{ /* objeto `messages[]` cru do webhook */ }}
```

Opcionais: `phone_number_id` (qual número de negócio recebe), `name` (perfil do cliente).

## Usando em testes automatizados

```bash
# 1. seu teste dispara algo que deve enviar um WhatsApp
# 2. aguarde a mensagem (long-poll; `since` evita condição de corrida)
curl "localhost:4004/_admin/messages/wait?direction=outbound&wa_id=5511999999999&since=1733750000000&timeout=5000"
# 3. limpe entre os testes
curl -X POST localhost:4004/_admin/reset
```

Outras consultas úteis: `GET /_admin/messages?wa_id=...&direction=...&type=...`, `GET /_admin/messages/last?...`, `GET /_admin/conversations`.

Também dá para embutir nos testes em Node, sem processo separado:

```js
import { createWaCatch } from 'whatsapp-catcher';
const wa = createWaCatch({ settings: { status_delay_ms: 0 } });
await wa.listen(0);          // porta aleatória: wa.server.address().port
// ...
await wa.close();
```

## Admin API

`GET /_admin` devolve a lista completa de endpoints, as credenciais ativas e exemplos de curl prontos.

| Método | Caminho | Descrição |
|---|---|---|
| GET / PATCH | `/_admin/config` | Settings, app, WABAs, números, tokens |
| GET / PUT / DELETE | `/_admin/webhook` | Webhook (app, WABA ou número) |
| POST | `/_admin/webhook/verify` | Testa o handshake |
| GET / POST / DELETE | `/_admin/tokens[/:token]` | Access tokens |
| GET / POST / PATCH / DELETE | `/_admin/phone-numbers[/:id]` | Números de negócio (`PATCH` edita `id`, `display_phone_number`, `verified_name`, `waba_id`) |
| GET / DELETE | `/_admin/messages` | Mensagens (filtros: direction, wa_id, phone_number_id, type, status, limit) |
| GET | `/_admin/messages/last`, `/_admin/messages/wait`, `/_admin/messages/:id` | Consultas |
| POST | `/_admin/messages/:id/status` | Força status + webhook |
| POST | `/_admin/inbound` | Simula mensagem do cliente |
| GET | `/_admin/conversations` | Conversas agrupadas por cliente |
| GET / DELETE | `/_admin/deliveries`, `POST /_admin/deliveries/:id/retry` | Log de webhooks |
| GET | `/_admin/events` | SSE: `message`, `message.updated`, `delivery`, `delivery.updated`, `config`, `reset` |
| POST | `/_admin/reset` | Limpa os dados (`{"all":true}` também restaura a config) |

### Settings (`PATCH /_admin/config`)

| Chave | Padrão | |
|---|---|---|
| `accept_any_token` | `false` | Qualquer token é válido |
| `auto_statuses` | `["sent","delivered"]` | Statuses automáticos (adicione `"read"` para simular leitura) |
| `status_delay_ms` | `300` | Intervalo entre os statuses |
| `enforce_24h_window` | `false` | Erro 131047 fora da janela |
| `allowed_recipients` | `null` | Lista sandbox (erro 131030) |
| `webhook_retries` / `webhook_retry_delay_ms` / `webhook_timeout_ms` | `2` / `2000` / `10000` | Entrega |
| `max_messages` | `1000` | Tamanho do buffer em memória |
| `localhost_alias` | `null` (`host.docker.internal` no compose) | Webhooks para localhost/127.0.0.1/::1 vão para este host |
| `api_version` | `v22.0` | Versão padrão (path sem versão e exemplos); precisa estar em `supported_api_versions` |
| `supported_api_versions` | `["v21.0","v22.0"]` | Versões aceitas no path; `null` = qualquer |

## Persistência

Por padrão o estado fica só em memória, para manter o simulador leve. Para persistir em disco, use `--data ./data/state.json` ou `WACATCH_DATA_FILE`. No `docker-compose.yml` isso já vem ligado, num volume nomeado `wacatch-data`. Para rodar sem compose: `docker run -v wacatch-data:/data -e WACATCH_DATA_FILE=/data/state.json ...`.

- **O que é salvo:** settings, app secret, webhooks e overrides, tokens, WABAs, números (incluindo id editado), mensagens, log de entregas, janela de 24h e conversas.
- **Como é salvo:** a cada mudança, com gravações agrupadas (~200 ms) e escrita atômica (arquivo temporário + rename). Há também uma gravação final ao encerrar (SIGINT/SIGTERM).
- **Precedência:** parâmetros definidos por variável de ambiente (ou pelo docker compose) **são reaplicados a cada start, por cima do estado salvo**. Campos sem variável (ou com variável vazia) vêm do estado salvo, ou seja, do que você configurou pela UI / Admin API. Trocar `WACATCH_PHONE_NUMBER_ID` migra mensagens e conversas para o novo id. Para zerar tudo: `docker compose down -v`.
- **O que não sobrevive:** statuses automáticos e retentativas que estavam agendados. Entregas interrompidas ficam `failed`, com o motivo, e podem ser reenviadas.
- **Arquivo corrompido:** é renomeado para `state.json.corrupt-<timestamp>`, e o simulador sobe com o estado limpo (aviso em `GET /_admin/config` → `persistence.load_error`).
- **Onde ver:** `GET /_admin/health` e a aba Configuração mostram o arquivo e o último salvamento.

## Variáveis de ambiente

`PORT`, `HOST`, `WACATCH_TOKENS` (separados por vírgula), `WACATCH_ACCEPT_ANY_TOKEN`, `WACATCH_APP_ID`, `WACATCH_APP_SECRET`, `WACATCH_WEBHOOK_URL`, `WACATCH_VERIFY_TOKEN`, `WACATCH_WABA_ID`, `WACATCH_PHONE_NUMBER_ID`, `WACATCH_DISPLAY_PHONE_NUMBER`, `WACATCH_VERIFIED_NAME`, `WACATCH_LOCALHOST_ALIAS`, `WACATCH_API_VERSION`, `WACATCH_API_VERSIONS` (`*` = qualquer), `WACATCH_AUTO_STATUSES`, `WACATCH_STATUS_DELAY_MS`, `WACATCH_ENFORCE_24H_WINDOW`, `WACATCH_ALLOWED_RECIPIENTS`, `WACATCH_WEBHOOK_RETRIES`, `WACATCH_WEBHOOK_RETRY_DELAY_MS`, `WACATCH_WEBHOOK_TIMEOUT_MS`, `WACATCH_MAX_MESSAGES`, `WACATCH_DATA_FILE`, `WACATCH_LOG`. Veja `node src/index.js --help`.

Variável definida e não vazia = campo **fixado**: é reaplicado a cada start (mesmo com estado salvo) e aparece na aba Configuração com uma tag laranja com o nome da variável (`GET /_admin/config` → `pinned`). Edições pela UI nesses campos valem até o próximo restart. Variável vazia = campo gerenciado pela UI / Admin API.

### Docker Compose

O [`docker-compose.yml`](docker-compose.yml) sobe o simulador na porta 4004 (`WACATCH_PORT` muda a porta). Os parâmetros principais (webhook, verify token, app secret, tokens e número de negócio) ficam agrupados no topo do serviço. O jeito mais simples de configurá-los é um arquivo `.env` ao lado do compose, que ele lê automaticamente:

```bash
cp .env.example .env     # edite os valores
docker compose up -d     # recria o container e aplica os parâmetros
```

```ini
WACATCH_WEBHOOK_URL=http://localhost:8080/webhook   # localhost vai para o host (WACATCH_LOCALHOST_ALIAS)
WACATCH_VERIFY_TOKEN=meu-verify-token
WACATCH_APP_SECRET=meu-app-secret
WACATCH_TOKENS=meu-token,outro-token
WACATCH_PHONE_NUMBER_ID=123456789012345
WACATCH_DISPLAY_PHONE_NUMBER=+55 11 4000-0000
WACATCH_VERIFIED_NAME=Minha Empresa
WACATCH_WABA_ID=200000000000001
```

O `.env` está no `.gitignore`; versione só o `.env.example`. Mudou um valor? `docker compose up -d` de novo e pronto: o estado salvo no volume é mantido, só os parâmetros mudam. O webhook definido assim não passa pelo handshake no boot; use "Testar handshake" na UI ou `POST /_admin/webhook/verify`.

O profile `example` também sobe o `echo-bot`. Ele só se registra como webhook quando ainda não há um configurado (`REGISTER_WEBHOOK=always` força).

- **Sua app fora do Docker:** `WACATCH_WEBHOOK_URL=http://host.docker.internal:3000/webhook docker compose up -d`. No Linux isso também funciona, graças ao `extra_hosts`.
- **Sua app no mesmo compose:** inclua o serviço e use os nomes dos serviços:

```yaml
services:
  whatsapp-catcher:
    environment:
      WACATCH_WEBHOOK_URL: http://app:3000/webhook
  app:
    environment:
      WHATSAPP_API_URL: http://whatsapp-catcher:4004/v22.0
      WHATSAPP_TOKEN: dev-token
      WHATSAPP_PHONE_NUMBER_ID: "300000000000001"
```

## Desenvolvimento

```bash
npm run dev   # node --watch
npm test      # node:test, ponta a ponta (simulador real + receptor de webhook real)
```

Estrutura: `src/graph` (Graph API fake), `src/admin` (API de administração), `src/messaging.js` (envio/recebimento/status), `src/webhooks.js` (entrega, assinatura, handshake), `src/store.js` (estado em memória), `src/persistence.js` (gravação em disco), `src/ui/index.html` (UI).

## Próximos passos (fora do escopo atual)

Upload/download de mídia (`/{phone}/media`, `/{media_id}`), templates (`/{waba}/message_templates`), rate limits/throughput.

## Publicação (mantenedores)

- **CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)): testes em Node 20, 22 e 24, mais build e smoke test da imagem, em todo push e pull request.
- **Docker Hub** ([`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml)): build multi-arch e push. Push na `main` publica `edge`; uma tag `v1.2.3` publica `1.2.3`, `1.2`, `1` e `latest`.
  - Configure em *Settings → Secrets and variables → Actions*: os secrets `DOCKERHUB_USERNAME` e `DOCKERHUB_TOKEN` (um access token do Docker Hub). A variável `DOCKERHUB_REPOSITORY` é opcional (padrão: `<DOCKERHUB_USERNAME>/whatsapp-catcher`).
  - Para lançar uma versão: atualize `version` no `package.json`, depois `git tag v0.1.0 && git push --tags`.

## Licença

[MIT](LICENSE)

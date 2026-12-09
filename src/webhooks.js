import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { iso, randomString, shortId } from './ids.js';

export function sign(secret, body) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** True when running inside a Docker container (where "localhost" is the container itself). */
export const IN_CONTAINER = existsSync('/.dockerenv');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

export const isLoopbackUrl = (url) => {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Rewrites localhost/127.0.0.1/::1 to `alias` (e.g. host.docker.internal) so a container can reach the host. */
export function effectiveUrl(url, alias) {
  if (!alias || !isLoopbackUrl(url)) return url;
  const u = new URL(url);
  u.hostname = alias;
  return u.toString();
}

function describeFetchError(err) {
  if (err?.name === 'TimeoutError') return 'Timeout waiting for response';
  const cause = err?.cause;
  // AggregateError (IPv6 + IPv4 attempts) keeps the real errors in .errors: report all of them
  const inner = cause?.errors?.filter((e) => e?.code);
  if (inner?.length) return `${inner[0].code}: ${inner.map((e) => e.message).join('; ')}`;
  if (cause?.code) return `${cause.code}: ${cause.message ?? ''}`.trim();
  if (cause?.message) return `${err.message}: ${cause.message}`;
  return err?.message ?? String(err);
}

/** Human hints (pt-BR) explaining why a verification handshake failed. */
export function verificationHints(v, { verifyToken, localhostAlias } = {}) {
  const hints = [];
  const connError = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|Timeout|EAI_AGAIN/.test(v.error ?? '');
  if (connError && isLoopbackUrl(v.url) && IN_CONTAINER && !localhostAlias) {
    hints.push(
      'O whatsapp-catcher está rodando dentro de um container, onde "localhost" é o próprio container. ' +
        'Use http://host.docker.internal:<porta>/... ou defina localhost_alias = "host.docker.internal" (env WACATCH_LOCALHOST_ALIAS) para redirecionar localhost automaticamente.',
    );
  } else if (connError) {
    hints.push(`Não foi possível conectar em ${v.effective_url ?? v.url}. Confira se a aplicação está rodando, a porta e o host.`);
  }
  if (v.status_code === 401 || v.status_code === 403) {
    hints.push(
      `O endpoint respondeu ${v.status_code}: provavelmente recusou o verify token "${verifyToken ?? ''}". ` +
        'Configure aqui (campo verify_token) o mesmo verify token que a sua aplicação espera.',
    );
  }
  if (v.status_code === 404 || v.status_code === 405) {
    hints.push(`O endpoint respondeu ${v.status_code}: confira o caminho da URL e se ele aceita GET (o handshake é um GET).`);
  }
  if (v.status_code >= 200 && v.status_code < 300 && v.error) {
    hints.push(`O endpoint respondeu ${v.status_code}, mas o corpo não é o hub.challenge (${v.challenge}). Devolva apenas o valor de hub.challenge, como texto puro.`);
  }
  hints.push('O endpoint precisa responder GET ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=... devolvendo o hub.challenge com HTTP 200. Use "skip_verification": true para pular.');
  return hints;
}

/**
 * Performs Meta's verification handshake:
 * GET <url>?hub.mode=subscribe&hub.verify_token=...&hub.challenge=... must answer 200 with the challenge as body.
 */
export async function verifyCallback(url, verifyToken, { timeoutMs = 10000, localhostAlias = null } = {}) {
  const challenge = randomString(10, '0123456789');
  const u = new URL(effectiveUrl(url, localhostAlias));
  const redirected = u.host !== new URL(url).host;
  u.searchParams.set('hub.mode', 'subscribe');
  u.searchParams.set('hub.challenge', challenge);
  u.searchParams.set('hub.verify_token', verifyToken ?? '');
  const started = Date.now();
  try {
    const res = await fetch(u, {
      headers: { 'user-agent': 'facebookplatform/1.0 (+http://developers.facebook.com)' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    const ok = res.ok && body.trim() === challenge;
    return {
      ok,
      url,
      effective_url: u.toString(),
      redirected,
      challenge,
      status_code: res.status,
      body: body.slice(0, 1000),
      duration_ms: Date.now() - started,
      error: ok ? null : res.ok ? 'Response body did not match hub.challenge' : `Endpoint answered HTTP ${res.status}`,
    };
  } catch (err) {
    return { ok: false, url, effective_url: u.toString(), redirected, challenge, status_code: null, body: null, duration_ms: Date.now() - started, error: describeFetchError(err) };
  }
}

export function createDispatcher(store) {
  /** Webhook resolution order (same as Meta): phone number override -> WABA override -> app callback. */
  function resolve(phoneNumberId) {
    const phone = store.phoneNumbers.get(String(phoneNumberId));
    const waba = phone ? store.wabas.get(phone.waba_id) : null;
    if (waba && !waba.subscribed) return { url: null, source: null, reason: `WABA ${waba.id} is not subscribed to the app (POST /{waba_id}/subscribed_apps)` };
    if (phone?.webhook_override?.url) return { url: phone.webhook_override.url, source: 'phone_number' };
    if (waba?.webhook_override?.url) return { url: waba.webhook_override.url, source: 'waba' };
    if (store.app.webhook.url) return { url: store.app.webhook.url, source: 'app' };
    return { url: null, source: null, reason: 'No webhook configured (PUT /_admin/webhook)' };
  }

  async function attempt(d) {
    const body = JSON.stringify(d.payload);
    const rec = { n: d.attempts.length + 1, at: iso() };
    const started = Date.now();
    try {
      const target = effectiveUrl(d.url, store.settings.localhost_alias);
      if (target !== d.url) rec.effective_url = target;
      const res = await fetch(target, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': sign(store.app.secret, body),
          'user-agent': 'facebookexternalua',
        },
        signal: AbortSignal.timeout(store.settings.webhook_timeout_ms),
      });
      rec.status_code = res.status;
      rec.response_body = (await res.text()).slice(0, 2000);
      rec.ok = res.ok;
    } catch (err) {
      rec.ok = false;
      rec.status_code = null;
      rec.error = describeFetchError(err);
    }
    rec.duration_ms = Date.now() - started;
    d.attempts.push(rec);
    d.updated_at = iso();

    if (rec.ok) {
      d.status = 'success';
    } else if (d.attempts.length <= store.settings.webhook_retries && !d.manual) {
      d.status = 'retrying';
      store.schedule(() => attempt(d), store.settings.webhook_retry_delay_ms * d.attempts.length);
    } else {
      d.status = 'failed';
    }
    d.manual = false;
    store.touchDelivery(d);
    return d;
  }

  async function dispatch({ phone_number_id, kind, message_id, payload }) {
    const target = resolve(phone_number_id);
    const d = {
      id: shortId('dlv'),
      kind,
      message_id,
      phone_number_id,
      url: target.url,
      source: target.source,
      status: 'pending',
      reason: target.reason ?? null,
      attempts: [],
      payload,
      created_at: iso(),
      updated_at: iso(),
    };
    store.addDelivery(d);
    if (!d.url) {
      d.status = 'skipped';
      store.touchDelivery(d);
      return d;
    }
    return attempt(d);
  }

  /** Manually re-sends a delivery to the currently configured webhook. */
  async function redeliver(d) {
    const target = resolve(d.phone_number_id);
    d.url = target.url;
    d.source = target.source;
    d.reason = target.reason ?? null;
    if (!d.url) {
      d.status = 'skipped';
      store.touchDelivery(d);
      return d;
    }
    d.manual = true;
    return attempt(d);
  }

  return { resolve, dispatch, redeliver };
}

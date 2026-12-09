import { EventEmitter } from 'node:events';
import { accessToken, digits, iso, numericId, randomString } from './ids.js';
import { HttpError } from './http.js';

export const SNAPSHOT_SCHEMA = 1;

export const STATUS_ORDER = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };
export const AUTO_STATUS_VALUES = ['sent', 'delivered', 'read'];

export const DEFAULT_IDS = Object.freeze({
  app: '100000000000001',
  waba: '200000000000001',
  phoneNumber: '300000000000001',
});

export const DEFAULT_SETTINGS = Object.freeze({
  /** Accept any non-empty bearer token. */
  accept_any_token: false,
  /** Statuses emitted automatically (in order) after an outbound message is accepted. */
  auto_statuses: ['sent', 'delivered'],
  /** Delay between each automatic status. */
  status_delay_ms: 300,
  /** Fail non-template messages (131047) when the customer did not write in the last 24h. */
  enforce_24h_window: false,
  /** Sandbox mode: when an array, only these numbers can receive messages (error 131030). */
  allowed_recipients: null,
  webhook_retries: 2,
  webhook_retry_delay_ms: 2000,
  webhook_timeout_ms: 10000,
  /** Ring buffer size for messages and webhook deliveries. */
  max_messages: 1000,
  /** When set (e.g. "host.docker.internal"), webhook URLs pointing to localhost/127.0.0.1/::1 are sent to this host. */
  localhost_alias: null,
  /** Default Graph API version: used when the request path has no version and in examples. */
  api_version: 'v22.0',
  /** Versions accepted in the path (/v22.0/...). null = accept any vXX.X. */
  supported_api_versions: ['v21.0', 'v22.0'],
});

/** [pinned key, option name, env var] for the fields that can be fixed through env / docker compose. */
const PINNABLE = [
  ['tokens', 'tokens', 'WACATCH_TOKENS'],
  ['app.id', 'appId', 'WACATCH_APP_ID'],
  ['app.secret', 'appSecret', 'WACATCH_APP_SECRET'],
  ['webhook.url', 'webhookUrl', 'WACATCH_WEBHOOK_URL'],
  ['webhook.verify_token', 'verifyToken', 'WACATCH_VERIFY_TOKEN'],
  ['phone.waba_id', 'wabaId', 'WACATCH_WABA_ID'],
  ['phone.id', 'phoneNumberId', 'WACATCH_PHONE_NUMBER_ID'],
  ['phone.display_phone_number', 'displayPhoneNumber', 'WACATCH_DISPLAY_PHONE_NUMBER'],
  ['phone.verified_name', 'verifiedName', 'WACATCH_VERIFIED_NAME'],
];

const SETTING_ENV = {
  accept_any_token: 'WACATCH_ACCEPT_ANY_TOKEN',
  auto_statuses: 'WACATCH_AUTO_STATUSES',
  status_delay_ms: 'WACATCH_STATUS_DELAY_MS',
  enforce_24h_window: 'WACATCH_ENFORCE_24H_WINDOW',
  allowed_recipients: 'WACATCH_ALLOWED_RECIPIENTS',
  webhook_retries: 'WACATCH_WEBHOOK_RETRIES',
  webhook_retry_delay_ms: 'WACATCH_WEBHOOK_RETRY_DELAY_MS',
  webhook_timeout_ms: 'WACATCH_WEBHOOK_TIMEOUT_MS',
  max_messages: 'WACATCH_MAX_MESSAGES',
  localhost_alias: 'WACATCH_LOCALHOST_ALIAS',
  api_version: 'WACATCH_API_VERSION',
  supported_api_versions: 'WACATCH_API_VERSIONS',
};

/** "v22" | "22.0" | "v22.0" -> "v22.0"; returns null when it is not a version. */
export function normalizeApiVersion(value) {
  const m = /^v?(\d+)(?:\.(\d+))?$/.exec(String(value ?? '').trim());
  return m ? `v${Number(m[1])}.${Number(m[2] ?? 0)}` : null;
}

export const isVersionSupported = (settings, version) =>
  !Array.isArray(settings.supported_api_versions) || settings.supported_api_versions.includes(version);

function assertConsistent(settings) {
  if (!isVersionSupported(settings, settings.api_version)) {
    throw new HttpError(
      400,
      `api_version ${settings.api_version} must be one of supported_api_versions (${settings.supported_api_versions.join(', ')})`,
    );
  }
}

function validateSetting(key, value) {
  const def = DEFAULT_SETTINGS[key];
  switch (key) {
    case 'auto_statuses':
      if (!Array.isArray(value) || value.some((v) => !AUTO_STATUS_VALUES.includes(v))) {
        throw new HttpError(400, `auto_statuses must be an array with values from ${AUTO_STATUS_VALUES.join(', ')}`);
      }
      return [...value];
    case 'allowed_recipients':
      if (value === null) return null;
      if (!Array.isArray(value)) throw new HttpError(400, 'allowed_recipients must be null or an array of phone numbers');
      return value.map(digits).filter(Boolean);
    case 'localhost_alias':
      if (value === null || value === '') return null;
      if (typeof value !== 'string' || !/^[A-Za-z0-9.-]+$/.test(value)) throw new HttpError(400, 'localhost_alias must be null or a hostname');
      return value;
    case 'api_version': {
      const v = normalizeApiVersion(value);
      if (!v) throw new HttpError(400, 'api_version must look like v22.0');
      return v;
    }
    case 'supported_api_versions': {
      if (value === null || value === '*') return null;
      const list = Array.isArray(value) ? value : String(value).split(',');
      const out = list.map((v) => normalizeApiVersion(v));
      if (out.length === 0 || out.some((v) => !v)) {
        throw new HttpError(400, 'supported_api_versions must be null ("*") or a non-empty array like ["v21.0", "v22.0"]');
      }
      return [...new Set(out)];
    }
    default:
      if (typeof def === 'boolean') {
        if (typeof value !== 'boolean') throw new HttpError(400, `${key} must be a boolean`);
        return value;
      }
      if (typeof def === 'number') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${key} must be a non-negative number`);
        return n;
      }
      return value;
  }
}

export function matchesFilter(m, f = {}) {
  return (
    (!f.direction || m.direction === f.direction) &&
    (!f.phone_number_id || m.phone_number_id === String(f.phone_number_id)) &&
    (!f.wa_id || m.wa_id === digits(f.wa_id)) &&
    (!f.type || m.type === f.type) &&
    (!f.status || m.status === f.status)
  );
}

export class Store extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.setMaxListeners(0);
    this.opts = opts;
    this.timers = new Set();
    this.startedAt = Date.now();
    this.resetAll();
  }

  resetAll() {
    const o = this.opts;
    this.settings = { ...structuredClone({ ...DEFAULT_SETTINGS }) };
    for (const [k, v] of Object.entries(o.settings ?? {})) {
      if (v !== undefined && k in DEFAULT_SETTINGS) this.settings[k] = validateSetting(k, v);
    }
    assertConsistent(this.settings);
    this.app = {
      id: String(o.appId ?? DEFAULT_IDS.app),
      name: 'WhatsApp Catcher',
      secret: o.appSecret ?? 'dev-app-secret',
      webhook: {
        url: o.webhookUrl || null,
        verify_token: o.verifyToken ?? 'dev-verify-token',
        fields: ['messages'],
        verified_at: null,
      },
    };
    this.tokens = new Map();
    for (const token of o.tokens?.length ? o.tokens : ['dev-token']) this.addToken({ token, label: 'default' });
    this.wabas = new Map();
    this.phoneNumbers = new Map();
    const waba = this.addWaba({ id: o.wabaId ?? DEFAULT_IDS.waba });
    this.addPhoneNumber({
      id: o.phoneNumberId ?? DEFAULT_IDS.phoneNumber,
      waba_id: waba.id,
      display_phone_number: o.displayPhoneNumber ?? '+1 555-000-0001',
      verified_name: o.verifiedName ?? 'WhatsApp Catcher',
    });
    this.resetData();
  }

  // ---- persistence ----------------------------------------------------------

  /** Serializable copy of the whole state (see src/persistence.js). */
  snapshot() {
    return {
      schema: SNAPSHOT_SCHEMA,
      saved_at: iso(),
      settings: this.settings,
      app: this.app,
      tokens: [...this.tokens.values()],
      wabas: [...this.wabas.values()],
      phone_numbers: [...this.phoneNumbers.values()],
      messages: this.messages,
      deliveries: this.deliveries.map(({ manual, ...d }) => d),
      last_inbound: [...this.lastInbound],
      conversations: [...this.conversations],
    };
  }

  /** Restores a snapshot on top of the defaults. Returns a list of warnings. */
  loadSnapshot(s) {
    if (!s || typeof s !== 'object') throw new Error('invalid state file');
    if (s.schema !== SNAPSHOT_SCHEMA) throw new Error(`unsupported state schema ${s.schema}`);
    const warnings = [];

    const settings = { ...this.settings };
    for (const [k, v] of Object.entries(s.settings ?? {})) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      try {
        settings[k] = validateSetting(k, v);
      } catch (err) {
        warnings.push(`setting ${k} ignored: ${err.message}`);
      }
    }
    try {
      assertConsistent(settings);
      this.settings = settings;
    } catch (err) {
      warnings.push(`settings ignored: ${err.message}`);
    }

    if (s.app) this.app = { ...this.app, ...s.app, webhook: { ...this.app.webhook, ...(s.app.webhook ?? {}) } };
    if (Array.isArray(s.tokens) && s.tokens.length) this.tokens = new Map(s.tokens.map((t) => [t.token, t]));
    if (Array.isArray(s.wabas) && s.wabas.length) this.wabas = new Map(s.wabas.map((w) => [w.id, w]));
    if (Array.isArray(s.phone_numbers) && s.phone_numbers.length) this.phoneNumbers = new Map(s.phone_numbers.map((p) => [p.id, p]));

    this.clearTimers();
    this.messages = Array.isArray(s.messages) ? s.messages : [];
    this.messageIndex = new Map(this.messages.map((m) => [m.id, m]));
    this.deliveries = Array.isArray(s.deliveries) ? s.deliveries : [];
    this.deliveryIndex = new Map(this.deliveries.map((d) => [d.id, d]));
    // Timers (automatic statuses, retries) do not survive a restart.
    for (const d of this.deliveries) {
      if (d.status === 'pending' || d.status === 'retrying') {
        d.status = 'failed';
        d.reason = 'Interrupted by a restart of whatsapp-catcher (POST /_admin/deliveries/:id/retry to resend)';
      }
    }
    this.lastInbound = new Map(Array.isArray(s.last_inbound) ? s.last_inbound : []);
    this.conversations = new Map(Array.isArray(s.conversations) ? s.conversations : []);
    return warnings;
  }

  resetData() {
    this.clearTimers();
    this.messages = [];
    this.messageIndex = new Map();
    this.deliveries = [];
    this.deliveryIndex = new Map();
    this.lastInbound = new Map();
    this.conversations = new Map();
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, 'Body must be an object');
    const next = { ...this.settings };
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_SETTINGS)) {
        throw new HttpError(400, `Unknown setting "${k}". Known: ${Object.keys(DEFAULT_SETTINGS).join(', ')}`);
      }
      next[k] = validateSetting(k, v);
    }
    assertConsistent(next);
    this.settings = next;
    this.emit('config');
    return this.settings;
  }

  // ---- timers -------------------------------------------------------------

  schedule(fn, ms) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      Promise.resolve()
        .then(fn)
        .catch((err) => console.error('[wacatch] scheduled task failed:', err));
    }, ms);
    this.timers.add(t);
    return t;
  }

  clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // ---- tokens -------------------------------------------------------------

  addToken({ token, label, expires_in } = {}) {
    const value = token ? String(token) : accessToken();
    if (this.tokens.has(value)) throw new HttpError(409, 'Token already exists');
    const rec = {
      token: value,
      label: label ?? null,
      created_at: iso(),
      expires_at: expires_in ? new Date(Date.now() + Number(expires_in) * 1000).toISOString() : null,
      last_used_at: null,
    };
    this.tokens.set(value, rec);
    this.emit('config');
    return rec;
  }

  // ---- accounts -----------------------------------------------------------

  addWaba({ id, name } = {}) {
    const waba = {
      id: String(id ?? numericId()),
      name: name ?? 'WhatsApp Catcher WABA',
      subscribed: true,
      webhook_override: null,
    };
    this.wabas.set(waba.id, waba);
    return waba;
  }

  addPhoneNumber({ id, waba_id, display_phone_number, verified_name } = {}) {
    const wabaId = String(waba_id ?? this.wabas.keys().next().value);
    if (!this.wabas.has(wabaId)) this.addWaba({ id: wabaId });
    const phoneId = String(id ?? numericId());
    if (this.phoneNumbers.has(phoneId)) throw new HttpError(409, `Phone number id ${phoneId} already exists`);
    const phone = {
      id: phoneId,
      waba_id: wabaId,
      display_phone_number: display_phone_number ?? `+1 555-${randomString(3, '0123456789')}-${randomString(4, '0123456789')}`,
      verified_name: verified_name ?? 'WhatsApp Catcher',
      webhook_override: null,
    };
    this.phoneNumbers.set(phone.id, phone);
    this.emit('config');
    return phone;
  }

  /**
   * Edits a business phone number. Changing `id` moves its history (messages, deliveries,
   * 24h window, conversations) to the new id and keeps its position (the first one is the default).
   */
  updatePhoneNumber(currentId, patch = {}) {
    const phone = this.phoneNumbers.get(String(currentId));
    if (!phone) throw new HttpError(404, `Phone number ${currentId} not found`);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, 'Body must be an object');
    const allowed = ['id', 'display_phone_number', 'verified_name', 'waba_id'];
    const unknown = Object.keys(patch).filter((k) => !allowed.includes(k));
    if (unknown.length) throw new HttpError(400, `Unknown field(s): ${unknown.join(', ')}. Editable: ${allowed.join(', ')}`);

    const newId = patch.id === undefined ? phone.id : String(patch.id).trim();
    if (!/^\d{1,20}$/.test(newId)) throw new HttpError(400, 'id must be numeric (like a Graph API object id)');
    if (newId !== phone.id && (this.phoneNumbers.has(newId) || this.wabas.has(newId) || newId === this.app.id)) {
      throw new HttpError(409, `Id ${newId} is already in use`);
    }
    for (const key of ['display_phone_number', 'verified_name']) {
      if (patch[key] !== undefined && (typeof patch[key] !== 'string' || !patch[key].trim())) {
        throw new HttpError(400, `${key} must be a non-empty string`);
      }
    }
    if (patch.display_phone_number !== undefined && !digits(patch.display_phone_number)) {
      throw new HttpError(400, 'display_phone_number must contain digits');
    }
    if (patch.waba_id !== undefined) {
      const wabaId = String(patch.waba_id);
      if (!this.wabas.has(wabaId)) this.addWaba({ id: wabaId });
      phone.waba_id = wabaId;
    }
    if (patch.display_phone_number !== undefined) phone.display_phone_number = patch.display_phone_number.trim();
    if (patch.verified_name !== undefined) phone.verified_name = patch.verified_name.trim();

    const oldId = phone.id;
    if (newId !== oldId) {
      phone.id = newId;
      // rebuild the Map to keep the order (first = default number)
      this.phoneNumbers = new Map([...this.phoneNumbers].map(([k, v]) => (k === oldId ? [newId, v] : [k, v])));
      for (const m of this.messages) if (m.phone_number_id === oldId) m.phone_number_id = newId;
      for (const d of this.deliveries) if (d.phone_number_id === oldId) d.phone_number_id = newId;
      for (const map of [this.lastInbound, this.conversations]) {
        for (const [k, v] of [...map]) {
          if (k.startsWith(`${oldId}:`)) {
            map.delete(k);
            map.set(`${newId}:${k.slice(oldId.length + 1)}`, v);
          }
        }
      }
    }
    this.emit('config');
    if (newId !== oldId) this.emit('phone.renamed', { from: oldId, to: newId });
    return { ...phone, previous_id: newId !== oldId ? oldId : undefined };
  }

  /**
   * Fields set explicitly through options (env vars / docker compose), with the env var that sets each.
   * They are re-applied on every start, on top of the persisted state.
   */
  get pinned() {
    const o = this.opts;
    const out = {};
    const has = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
    for (const [key, opt, env] of PINNABLE) if (has(o[opt])) out[key] = env;
    for (const [k, v] of Object.entries(o.settings ?? {})) {
      if (v !== undefined && k in DEFAULT_SETTINGS) out[`settings.${k}`] = SETTING_ENV[k] ?? null;
    }
    return out;
  }

  /**
   * Applies the explicit options over the current (possibly restored) state, so the docker compose
   * parameters win over what was saved. Returns a list of warnings (e.g. id conflicts).
   */
  applyPinned() {
    const o = this.opts;
    const pinned = this.pinned;
    const warnings = [];

    const settings = { ...this.settings };
    for (const [k, v] of Object.entries(o.settings ?? {})) {
      if (v !== undefined && k in DEFAULT_SETTINGS) settings[k] = validateSetting(k, v);
    }
    assertConsistent(settings);
    this.settings = settings;

    if (pinned['app.id']) this.app.id = String(o.appId);
    if (pinned['app.secret']) this.app.secret = o.appSecret;
    const wh = this.app.webhook;
    if (pinned['webhook.url'] && wh.url !== o.webhookUrl) {
      wh.url = o.webhookUrl;
      wh.verified_at = null;
    }
    if (pinned['webhook.verify_token'] && wh.verify_token !== o.verifyToken) {
      wh.verify_token = o.verifyToken;
      wh.verified_at = null;
    }
    if (pinned.tokens) {
      // env tokens replace the previous env/default ones; tokens created through the API are kept
      for (const [k, t] of [...this.tokens]) if (t.label === 'default' && !o.tokens.includes(k)) this.tokens.delete(k);
      for (const token of o.tokens) if (!this.tokens.has(token)) this.addToken({ token, label: 'default' });
    }

    const phone = this.defaultPhoneNumber;
    if (phone) {
      const patch = {};
      if (pinned['phone.id'] && phone.id !== String(o.phoneNumberId)) patch.id = String(o.phoneNumberId);
      if (pinned['phone.waba_id'] && phone.waba_id !== String(o.wabaId)) patch.waba_id = String(o.wabaId);
      if (pinned['phone.display_phone_number'] && phone.display_phone_number !== o.displayPhoneNumber) {
        patch.display_phone_number = o.displayPhoneNumber;
      }
      if (pinned['phone.verified_name'] && phone.verified_name !== o.verifiedName) patch.verified_name = o.verifiedName;
      if (Object.keys(patch).length) {
        const oldWaba = phone.waba_id;
        try {
          this.updatePhoneNumber(phone.id, patch);
        } catch (err) {
          warnings.push(`phone number from env not applied: ${err.message}`);
        }
        // drops the previous WABA when no number uses it anymore
        if (patch.waba_id && ![...this.phoneNumbers.values()].some((p) => p.waba_id === oldWaba)) this.wabas.delete(oldWaba);
      }
    }
    this.emit('config');
    return warnings;
  }

  get defaultPhoneNumber() {
    return this.phoneNumbers.values().next().value ?? null;
  }

  conversationFor(phoneId, waId, originType) {
    const key = `${phoneId}:${waId}`;
    const now = Math.floor(Date.now() / 1000);
    let conv = this.conversations.get(key);
    if (!conv || Number(conv.expiration_timestamp) < now) {
      conv = { id: randomString(32, '0123456789abcdef'), expiration_timestamp: String(now + 24 * 3600), origin: { type: originType } };
      this.conversations.set(key, conv);
    }
    return conv;
  }

  // ---- messages & deliveries ---------------------------------------------

  #trim(list, index) {
    while (list.length > this.settings.max_messages) index.delete(list.shift().id);
  }

  addMessage(msg) {
    this.messages.push(msg);
    this.messageIndex.set(msg.id, msg);
    this.#trim(this.messages, this.messageIndex);
    this.emit('message', msg);
    return msg;
  }

  touchMessage(msg) {
    this.emit('message.updated', msg);
  }

  addDelivery(d) {
    this.deliveries.push(d);
    this.deliveryIndex.set(d.id, d);
    this.#trim(this.deliveries, this.deliveryIndex);
    this.emit('delivery', d);
    return d;
  }

  touchDelivery(d) {
    this.emit('delivery.updated', d);
  }

  findMessages(filter) {
    return this.messages.filter((m) => matchesFilter(m, filter));
  }

  /** Resolves with the first message matching `filter` created at/after `since` (ms), or null on timeout. */
  waitForMessage(filter, { since, timeout, signal }) {
    const existing = this.messages.find((m) => Date.parse(m.created_at) >= since && matchesFilter(m, filter));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.off('message', onMessage);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onMessage = (m) => matchesFilter(m, filter) && done(m);
      const onAbort = () => done(null);
      const timer = setTimeout(() => done(null), timeout);
      timer.unref?.();
      this.on('message', onMessage);
      signal?.addEventListener('abort', onAbort);
    });
  }
}

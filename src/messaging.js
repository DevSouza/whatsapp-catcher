import { digits, iso, nowTs, numericId, randomString, wamid } from './ids.js';
import { errors } from './graph/errors.js';
import { HttpError } from './http.js';
import { STATUS_ORDER } from './store.js';

export const OUTBOUND_TYPES = ['text', 'image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts', 'interactive', 'template', 'reaction'];
export const INBOUND_TYPES = ['text', 'image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts', 'interactive', 'button', 'reaction', 'order', 'system', 'unsupported'];
const MEDIA_TYPES = ['image', 'audio', 'video', 'document', 'sticker'];
const INTERACTIVE_TYPES = ['button', 'list', 'cta_url', 'product', 'product_list', 'flow', 'location_request_message', 'address_message', 'call_permission_request'];
const DEFAULT_MIME = { image: 'image/jpeg', audio: 'audio/ogg; codecs=opus', video: 'video/mp4', document: 'application/pdf', sticker: 'image/webp' };
const DAY_MS = 24 * 3600 * 1000;

/** Wraps a `value` into the standard webhook envelope. */
export function envelope(phone, value) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: phone.waba_id,
        changes: [
          {
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: digits(phone.display_phone_number), phone_number_id: phone.id },
              ...value,
            },
            field: 'messages',
          },
        ],
      },
    ],
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => v !== '' && v !== null && Number.isFinite(Number(v));

/** Validates an outbound message body. Returns the message type or throws a GraphError. */
export function validateOutbound(body) {
  if (!isObj(body)) throw errors.invalidParam('Request body must be a JSON object.');
  if (body.messaging_product === undefined) throw errors.requiredParam('messaging_product');
  if (body.messaging_product !== 'whatsapp') throw errors.invalidParam('messaging_product must be "whatsapp".');
  if (body.recipient_type !== undefined && !['individual', 'group'].includes(body.recipient_type)) {
    throw errors.invalidParam('recipient_type must be "individual".');
  }
  if (body.to === undefined || body.to === '') throw errors.requiredParam('to');

  const type = body.type ?? 'text';
  if (!OUTBOUND_TYPES.includes(type)) {
    throw errors.invalidParam(`Unsupported message type "${type}". Supported: ${OUTBOUND_TYPES.join(', ')}.`);
  }
  const c = body[type];
  if (c === undefined || c === null || typeof c !== 'object') throw errors.requiredParam(type);

  switch (type) {
    case 'text':
      if (typeof c.body !== 'string' || c.body.length === 0) throw errors.requiredParam("text['body']");
      if (c.body.length > 4096) throw errors.invalidParam('text.body must have at most 4096 characters.');
      break;
    case 'location':
      if (!isNum(c.latitude)) throw errors.requiredParam("location['latitude']");
      if (!isNum(c.longitude)) throw errors.requiredParam("location['longitude']");
      break;
    case 'contacts':
      if (!Array.isArray(c) || c.length === 0) throw errors.invalidParam('contacts must be a non-empty array.');
      c.forEach((contact, i) => {
        if (!contact?.name?.formatted_name) throw errors.requiredParam(`contacts[${i}]['name']['formatted_name']`);
      });
      break;
    case 'template':
      if (!c.name) throw errors.requiredParam("template['name']");
      if (!c.language?.code) throw errors.requiredParam("template['language']['code']");
      break;
    case 'reaction':
      if (!c.message_id) throw errors.requiredParam("reaction['message_id']");
      if (typeof c.emoji !== 'string') throw errors.requiredParam("reaction['emoji']");
      break;
    case 'interactive':
      if (!INTERACTIVE_TYPES.includes(c.type)) {
        throw errors.invalidParam(`interactive.type must be one of ${INTERACTIVE_TYPES.join(', ')}.`);
      }
      if (c.type !== 'location_request_message' && !isObj(c.action)) throw errors.requiredParam("interactive['action']");
      if (c.type === 'button') {
        const buttons = c.action.buttons;
        if (!Array.isArray(buttons) || buttons.length < 1 || buttons.length > 3) {
          throw errors.invalidParam('interactive.action.buttons must have between 1 and 3 buttons.');
        }
        buttons.forEach((b, i) => {
          if (!b?.reply?.id || !b?.reply?.title) throw errors.requiredParam(`interactive['action']['buttons'][${i}]['reply']['id'/'title']`);
          if (String(b.reply.title).length > 20) throw errors.invalidParam(`Button title "${b.reply.title}" exceeds 20 characters.`);
        });
      }
      if (c.type === 'list') {
        if (!c.action.button) throw errors.requiredParam("interactive['action']['button']");
        if (!Array.isArray(c.action.sections) || c.action.sections.length === 0) {
          throw errors.requiredParam("interactive['action']['sections']");
        }
      }
      if ((c.type === 'button' || c.type === 'list') && !c.body?.text) throw errors.requiredParam("interactive['body']['text']");
      break;
    default:
      if (MEDIA_TYPES.includes(type)) {
        if (!c.id && !c.link) throw errors.invalidParam(`${type} must have either "id" or "link".`);
        if (c.id && c.link) throw errors.invalidParam(`${type} must have either "id" or "link", not both.`);
      }
  }
  return type;
}

const reengagementError = () => ({
  code: 131047,
  title: 'Re-engagement message',
  message: 'Re-engagement message',
  error_data: {
    details: 'Message failed to send because more than 24 hours have passed since the customer last replied to this number.',
  },
  href: 'https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/',
});

export const defaultFailure = () => ({
  code: 131026,
  title: 'Message undeliverable',
  message: 'Message undeliverable',
  error_data: { details: 'Message Undeliverable.' },
});

export function createMessaging(store, dispatcher) {
  const windowKey = (phoneId, waId) => `${phoneId}:${waId}`;
  const windowOpen = (phoneId, waId) => {
    const last = store.lastInbound.get(windowKey(phoneId, waId));
    return Boolean(last) && Date.now() - last < DAY_MS;
  };

  async function send(phoneId, body, { apiVersion } = {}) {
    const phone = store.phoneNumbers.get(String(phoneId));
    if (!phone) throw errors.objectNotFound('post', phoneId);
    if (isObj(body) && body.status === 'read') return markRead(phone, body);

    const type = validateOutbound(body);
    const waId = digits(body.to);
    if (!waId) throw errors.invalidParam(`Invalid "to" phone number: ${body.to}`);
    const allowed = store.settings.allowed_recipients;
    if (Array.isArray(allowed) && !allowed.includes(waId)) throw errors.notInAllowedList();

    const msg = {
      id: wamid(),
      direction: 'outbound',
      api_version: apiVersion ?? store.settings.api_version,
      phone_number_id: phone.id,
      waba_id: phone.waba_id,
      wa_id: waId,
      to: String(body.to),
      type,
      content: body[type],
      context: body.context ?? null,
      biz_opaque_callback_data: body.biz_opaque_callback_data ?? null,
      payload: body,
      status: 'accepted',
      statuses: [{ status: 'accepted', at: iso() }],
      created_at: iso(),
      timestamp: nowTs(),
    };
    store.addMessage(msg);

    const delay = store.settings.status_delay_ms;
    if (store.settings.enforce_24h_window && type !== 'template' && !windowOpen(phone.id, waId)) {
      store.schedule(() => setStatus(msg.id, 'failed', { error: reengagementError() }), delay);
    } else {
      store.settings.auto_statuses.forEach((status, i) => {
        store.schedule(() => setStatus(msg.id, status), delay * (i + 1));
      });
    }

    const out = {
      messaging_product: 'whatsapp',
      contacts: [{ input: String(body.to), wa_id: waId }],
      messages: [{ id: msg.id }],
    };
    if (type === 'template') out.messages[0].message_status = 'accepted';
    return out;
  }

  /** POST /{phone}/messages with { status: "read", message_id } */
  function markRead(phone, body) {
    if (body.messaging_product !== 'whatsapp') throw errors.requiredParam('messaging_product');
    if (!body.message_id) throw errors.requiredParam('message_id');
    const target = store.messageIndex.get(body.message_id);
    if (!target || target.direction !== 'inbound' || target.phone_number_id !== phone.id) {
      throw errors.invalidParam(`Message ${body.message_id} was not received by phone number ${phone.id}.`);
    }
    const limit = Date.parse(target.created_at);
    // Like WhatsApp, marking a message as read also marks earlier messages in the thread.
    for (const m of store.messages) {
      if (m.direction === 'inbound' && m.phone_number_id === phone.id && m.wa_id === target.wa_id && m.status !== 'read' && Date.parse(m.created_at) <= limit) {
        m.status = 'read';
        m.read_at = iso();
        if (m === target && body.typing_indicator) m.typing_indicator = body.typing_indicator;
        store.touchMessage(m);
      }
    }
    return { success: true };
  }

  /** Changes an outbound message status and sends the status webhook. */
  async function setStatus(id, status, { error, force = false } = {}) {
    const msg = store.messageIndex.get(id);
    if (!msg || msg.direction !== 'outbound') return null;
    if (!force && msg.status !== 'accepted' && (msg.status === 'failed' || STATUS_ORDER[status] <= STATUS_ORDER[msg.status])) {
      return { message: msg, delivery: null, skipped: true };
    }
    const ts = nowTs();
    msg.status = status;
    msg.statuses.push({ status, at: iso(), ...(error ? { error } : {}) });
    store.touchMessage(msg);

    const phone = store.phoneNumbers.get(msg.phone_number_id);
    if (!phone) return { message: msg, delivery: null };

    const s = { id: msg.id, status, timestamp: ts, recipient_id: msg.wa_id };
    if (status === 'sent' || status === 'delivered') {
      const isTemplate = msg.type === 'template';
      s.conversation = store.conversationFor(phone.id, msg.wa_id, isTemplate ? 'utility' : 'service');
      s.pricing = isTemplate
        ? { billable: true, pricing_model: 'PMP', category: 'utility', type: 'regular' }
        : { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service' };
    }
    if (status === 'failed') s.errors = [error ?? defaultFailure()];
    if (msg.biz_opaque_callback_data) s.biz_opaque_callback_data = msg.biz_opaque_callback_data;

    const delivery = await dispatcher.dispatch({
      phone_number_id: phone.id,
      kind: 'status',
      message_id: msg.id,
      payload: envelope(phone, { statuses: [s] }),
    });
    return { message: msg, delivery };
  }

  function buildInbound(input, from, phone) {
    const base = { from, id: input.id ?? wamid(), timestamp: nowTs() };
    let msg;
    if (isObj(input.message)) {
      msg = { ...base, ...input.message };
    } else if (typeof input.text === 'string') {
      msg = { ...base, type: 'text', text: { body: input.text } };
    } else if (input.button_reply) {
      msg = { ...base, type: 'interactive', interactive: { type: 'button_reply', button_reply: input.button_reply } };
    } else if (input.list_reply) {
      msg = { ...base, type: 'interactive', interactive: { type: 'list_reply', list_reply: input.list_reply } };
    } else {
      const type = input.type ?? INBOUND_TYPES.find((t) => input[t] !== undefined);
      if (!type) {
        throw new HttpError(400, 'Provide "text", a typed payload (e.g. "image": {...}, "location": {...}) or a raw "message" object');
      }
      const content = input[type] ?? {};
      msg = { ...base, type, [type]: Array.isArray(content) ? [...content] : isObj(content) ? { ...content } : content };
      if (MEDIA_TYPES.includes(type)) {
        msg[type] = { mime_type: DEFAULT_MIME[type], sha256: `${randomString(43)}=`, id: numericId(16), ...msg[type] };
      }
    }
    if (!msg.type) throw new HttpError(400, 'Inbound message needs a "type"');
    const replyTo = input.context?.message_id ?? input.context?.id ?? input.reply_to;
    if (replyTo && !msg.context) msg.context = { from: digits(phone.display_phone_number), id: replyTo };
    return msg;
  }

  /** Simulates a customer sending a message to the business number. */
  async function receive(input = {}) {
    if (!isObj(input)) throw new HttpError(400, 'Body must be an object');
    const phone = input.phone_number_id ? store.phoneNumbers.get(String(input.phone_number_id)) : store.defaultPhoneNumber;
    if (!phone) throw new HttpError(404, `Phone number ${input.phone_number_id} not found`);
    const from = digits(input.from ?? input.wa_id);
    if (!from) throw new HttpError(400, '"from" (customer phone number) is required');

    const message = buildInbound(input, from, phone);
    const profileName = input.name ?? input.profile_name ?? 'Test User';
    const record = {
      id: message.id,
      direction: 'inbound',
      phone_number_id: phone.id,
      waba_id: phone.waba_id,
      wa_id: from,
      profile_name: profileName,
      type: message.type,
      content: message[message.type],
      context: message.context ?? null,
      payload: message,
      status: 'received',
      statuses: [],
      created_at: iso(),
      timestamp: message.timestamp,
    };
    store.lastInbound.set(windowKey(phone.id, from), Date.now());
    store.addMessage(record);

    const delivery = await dispatcher.dispatch({
      phone_number_id: phone.id,
      kind: 'message',
      message_id: record.id,
      payload: envelope(phone, {
        contacts: [{ profile: { name: profileName }, wa_id: from }],
        messages: [message],
      }),
    });
    return { message: record, delivery };
  }

  return { send, setStatus, receive, windowOpen };
}

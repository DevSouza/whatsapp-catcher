import { randomBytes } from 'node:crypto';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const DIGITS = '0123456789';

export function randomString(length, alphabet = ALNUM) {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/** WhatsApp message id, e.g. wamid.HBgM... (alphanumeric only, safe in URLs). */
export const wamid = () => `wamid.HBgM${randomString(48)}`;

/** Graph-style numeric id (no leading zero). */
export const numericId = (length = 15) => randomString(1, '123456789') + randomString(length - 1, DIGITS);

export const fbtraceId = () => randomString(11);

/** Meta-looking access token. */
export const accessToken = () => `EAA${randomString(80)}`;

export const shortId = (prefix) => `${prefix}_${randomString(12)}`;

/** Keeps only digits: "+55 (11) 99999-0000" -> "5511999990000". */
export const digits = (value) => String(value ?? '').replace(/\D/g, '');

/** Unix timestamp in seconds, as a string (WhatsApp format). */
export const nowTs = () => String(Math.floor(Date.now() / 1000));

export const iso = () => new Date().toISOString();

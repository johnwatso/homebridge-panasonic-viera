import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * Viera TVs from 2018 on wrap remote-control commands in AES-128-CBC with an
 * HMAC-SHA-256 signature. Pairing and normal sessions use the same envelope
 * with differently derived keys.
 */
export interface KeySet {
  key: Buffer;
  iv: Buffer;
  hmacKey: Buffer;
}

const HEADER_LENGTH = 16;
const SIGNATURE_LENGTH = 32;

const PAIRING_HMAC_MASK = Buffer.from(
  '15c95ac2b08aa7eb4e228f811e34d04fa54ba7dcac9879fa8acda3fc244f3854',
  'hex',
);

/** Keys for a paired session, from the base64 key the TV issued at pairing. */
export function sessionKeys(encKey: string): KeySet {
  const iv = decodeBlock(encKey, 'encryption key');
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 4) {
    key[i] = iv[i + 2];
    key[i + 1] = iv[i + 3];
    key[i + 2] = iv[i];
    key[i + 3] = iv[i + 1];
  }
  return { key, iv, hmacKey: Buffer.concat([iv, iv]) };
}

/** Keys for the PIN exchange, from the base64 challenge the TV sends with the PIN. */
export function pairingKeys(challenge: string): KeySet {
  const iv = decodeBlock(challenge, 'pairing challenge');
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 4) {
    for (let j = 0; j < 4; j++) {
      key[i + j] = ~iv[i + 3 - j] & 0xff;
    }
  }
  const hmacKey = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    // Bytes are taken in swapped pairs: 2,3,0,1, 6,7,4,5, ...
    hmacKey[i] = PAIRING_HMAC_MASK[i] ^ iv[(i ^ 2) & 0x0f];
  }
  return { key, iv, hmacKey };
}

export function encrypt(text: string, keys: KeySet): string {
  const data = Buffer.from(text, 'utf8');
  const header = Buffer.concat([randomBytes(12), Buffer.alloc(4)]);
  header.writeUInt32BE(data.length, 12);
  const cipher = createCipheriv('aes-128-cbc', keys.key, keys.iv);
  const body = Buffer.concat([cipher.update(header), cipher.update(data), cipher.final()]);
  const signature = createHmac('sha256', keys.hmacKey).update(body).digest();
  return Buffer.concat([body, signature]).toString('base64');
}

/**
 * The TV doesn't send a usable length in the header, so the text runs from the
 * end of the header to the first NUL byte (or to the padding).
 */
export function decrypt(payload: string, keys: KeySet): string {
  const raw = Buffer.from(payload, 'base64');
  const body = raw.subarray(0, raw.length - SIGNATURE_LENGTH);
  if (body.length < HEADER_LENGTH || body.length % 16 !== 0) {
    throw new Error('The TV sent an encrypted reply of an unexpected length');
  }
  const decipher = createDecipheriv('aes-128-cbc', keys.key, keys.iv).setAutoPadding(false);
  const text = Buffer.concat([decipher.update(body), decipher.final()]).subarray(HEADER_LENGTH);
  const end = text.indexOf(0);
  return stripPadding(end === -1 ? text : text.subarray(0, end)).toString('utf8');
}

function stripPadding(data: Buffer): Buffer {
  const count = data.at(-1) ?? 0;
  const padded = count >= 1 && count <= 16 && count <= data.length
    && data.subarray(data.length - count).every(byte => byte === count);
  return padded ? data.subarray(0, data.length - count) : data;
}

function decodeBlock(value: string, what: string): Buffer {
  const block = Buffer.from(value, 'base64');
  if (block.length !== 16) {
    throw new Error(`The ${what} should decode to 16 bytes, but has ${block.length}`);
  }
  return block;
}

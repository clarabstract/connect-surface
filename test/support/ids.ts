// IDs in the framework's wire form (26 Crockford base32 characters, the
// first 0 to 7) and the UUIDs handlers see, for tests to make and compare.
import { randomUUID } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const WIRE = /^[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}$/;

export function isWireId(value: unknown): value is string {
  return typeof value === 'string' && WIRE.test(value);
}

/** The UUID a wire-form ID stands for, lower case. */
export function decodeId(value: string): string {
  if (!isWireId(value)) throw new Error(`${value} is not a wire-form ID`);
  let n = 0n;
  for (const c of value.toLowerCase()) n = (n << 5n) | BigInt(ALPHABET.indexOf(c));
  const hex = n.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A UUID's wire form. */
export function encodeId(uuid: string): string {
  let n = BigInt(`0x${uuid.replaceAll('-', '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/** A new random ID in wire form, as a token or a client carries it. */
export function newWireId(): string {
  return encodeId(randomUUID());
}

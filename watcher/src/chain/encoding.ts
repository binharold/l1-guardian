import type { Address } from '../types.js';

const FELT_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
const HEX_RE = /^0x[0-9a-fA-F]{1,64}$/;

export const ZERO_ADDRESS: Address = `0x${'0'.repeat(64)}`;

/** Parses a felt given as hex string, decimal string or bigint. Throws on anything else. */
export function toFelt(value: string | bigint | number): bigint {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`not a safe integer: ${value}`);
    n = BigInt(value);
  } else if (HEX_RE.test(value)) {
    n = BigInt(value);
  } else if (/^\d+$/.test(value)) {
    n = BigInt(value);
  } else {
    throw new Error(`not a felt: ${JSON.stringify(value).slice(0, 80)}`);
  }
  if (n < 0n || n >= FELT_PRIME) throw new Error('felt out of range');
  return n;
}

/** Normalizes an address to `0x` + 64 lowercase hex digits, so string comparison is safe. */
export function normalizeAddress(value: string | bigint): Address {
  return `0x${toFelt(value).toString(16).padStart(64, '0')}`;
}

export function isAddress(value: string): boolean {
  try {
    normalizeAddress(value);
    return HEX_RE.test(value);
  } catch {
    return false;
  }
}

export function isZeroAddress(address: Address): boolean {
  return toFelt(address) === 0n;
}

/** `0x1234…abcd`, for display only. */
export function shortAddress(address: Address): string {
  const hex = toFelt(address).toString(16).padStart(64, '0');
  return `0x${hex.slice(0, 4)}…${hex.slice(-4)}`;
}

export function u256FromParts(low: string, high: string): bigint {
  const lo = toFelt(low);
  const hi = toFelt(high);
  if (lo >= 2n ** 128n || hi >= 2n ** 128n) throw new Error('u256 limb out of range');
  return (hi << 128n) + lo;
}

/** For u64 timestamps and delays. Throws instead of silently losing precision. */
export function toSafeNumber(value: string | bigint): number {
  const n = typeof value === 'bigint' ? value : toFelt(value);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('value exceeds safe integer range');
  return Number(n);
}

/** Decodes a Cairo short string (felt252 holding up to 31 ASCII bytes). */
export function decodeShortString(felt: string | bigint): string {
  let n = toFelt(felt);
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Decodes a Cairo `ByteArray` from its serialized felts:
 * `[n_full_words, word_0 .. word_{n-1}, pending_word, pending_word_len]`.
 */
export function decodeByteArray(felts: readonly string[]): string {
  if (felts.length < 3) throw new Error('ByteArray too short');
  const fullWords = toSafeNumber(felts[0] as string);
  if (felts.length !== fullWords + 3) throw new Error('ByteArray length mismatch');
  const chunks: Buffer[] = [];
  for (let i = 0; i < fullWords; i += 1) {
    chunks.push(feltToBytes(felts[1 + i] as string, 31));
  }
  const pendingLen = toSafeNumber(felts[fullWords + 2] as string);
  if (pendingLen > 30) throw new Error('ByteArray pending word too long');
  chunks.push(feltToBytes(felts[fullWords + 1] as string, pendingLen));
  return Buffer.concat(chunks).toString('utf8');
}

function feltToBytes(felt: string, length: number): Buffer {
  const hex = toFelt(felt).toString(16).padStart(length * 2, '0');
  if (hex.length > length * 2) throw new Error('word longer than declared length');
  return Buffer.from(hex, 'hex');
}

export const MAX_TOKEN_DECIMALS = 77;

/** Formats a token amount with `decimals`, e.g. 1234500000000000000n, 18 → "1.2345". */
export function formatUnits(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
    throw new RangeError(`decimals must be an integer between 0 and ${MAX_TOKEN_DECIMALS}`);
  }
  if (decimals === 0) return groupThousands(amount.toString());
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = groupThousands((abs / base).toString());
  const fraction = (abs % base).toString().padStart(decimals, '0');
  // At most 6 fraction digits (truncated, never rounded up), without trailing zeros.
  const shown = fraction.slice(0, 6).replace(/0+$/, '');
  const sign = negative ? '-' : '';
  if (abs > 0n && whole === '0' && shown === '') return `${sign}<0.000001`;
  return `${sign}${whole}${shown ? `.${shown}` : ''}`;
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Vigilance: security alerts from teams the user opted in to.
 *
 * An alert is a JSON payload signed with the team's ed25519 key. The watcher only accepts alerts
 * whose signature verifies against the key the user configured *for the team named in the
 * payload*. Even a valid alert is untrusted text: it can raise a risk score and be shown to the
 * user, but it never triggers an action by itself and its links are stripped before display.
 */
import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAddress, normalizeAddress } from '../chain/encoding.js';
import type { AlertHit, AlertSeverity } from '../risk/engine.js';
import type { Address } from '../types.js';

export interface SecurityAlertPayload {
  version: 1;
  id: string;
  team: string;
  severity: AlertSeverity;
  title: string;
  description?: string;
  /** Flagged addresses: transfers *to* them are high risk. */
  addresses?: string[];
  /** Flagged tokens: transfers *of* them deserve attention. */
  tokens?: string[];
  /** Unix seconds. */
  issuedAt: number;
  expiresAt: number;
}

export interface SignedSecurityAlert {
  payload: SecurityAlertPayload;
  /** base64 ed25519 signature over `canonicalJson(payload)`. */
  signature: string;
}

export interface VerifiedAlert extends Omit<SecurityAlertPayload, 'addresses' | 'tokens'> {
  addresses: Address[];
  tokens: Address[];
}

export type TrustedTeams = ReadonlyMap<string, KeyObject>;

const SEVERITIES: readonly AlertSeverity[] = ['low', 'medium', 'high', 'critical'];
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** JSON with recursively sorted object keys and no whitespace: the bytes that get signed. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function signAlert(payload: SecurityAlertPayload, privateKey: KeyObject): SignedSecurityAlert {
  const signature = sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64');
  return { payload, signature };
}

/** Raw 32-byte ed25519 public key (base64 or hex) → KeyObject. */
export function publicKeyFromRaw(raw: string): KeyObject {
  let bytes: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    bytes = Buffer.from(raw, 'hex');
  } else if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(raw)) {
    bytes = Buffer.from(raw, 'base64');
  } else {
    throw new Error('an ed25519 public key must be 32 bytes in hex or base64');
  }
  if (bytes.length !== 32) throw new Error('an ed25519 public key is 32 bytes');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: bytes.toString('base64url') }, format: 'jwk' });
}

export function rawPublicKey(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('not an ed25519 key');
  return Buffer.from(jwk.x, 'base64url').toString('base64');
}

/** `"team-a=<base64 key>,team-b=<hex key>"` → trusted teams. Empty string → none. */
export function parseTrustedTeams(spec: string): Map<string, KeyObject> {
  const teams = new Map<string, KeyObject>();
  for (const entry of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf('=');
    const name = entry.slice(0, eq).trim();
    if (eq <= 0 || !NAME_RE.test(name)) throw new Error(`invalid team entry "${entry.slice(0, 20)}…"`);
    if (teams.has(name)) throw new Error(`duplicate security team "${name}"`);
    teams.set(name, publicKeyFromRaw(entry.slice(eq + 1).trim()));
  }
  return teams;
}

export type AlertVerdict = { ok: true; alert: VerifiedAlert } | { ok: false; reason: string };

/** Validates shape, team, signature and expiry of one untrusted alert. */
export function verifyAlert(candidate: unknown, teams: TrustedTeams, now: number): AlertVerdict {
  if (!isRecord(candidate) || !isRecord(candidate.payload) || typeof candidate.signature !== 'string') {
    return { ok: false, reason: 'malformed envelope' };
  }
  const p = candidate.payload;
  if (p.version !== 1) return { ok: false, reason: 'unsupported version' };
  if (typeof p.id !== 'string' || !ID_RE.test(p.id)) return { ok: false, reason: 'invalid id' };
  if (typeof p.team !== 'string' || !NAME_RE.test(p.team)) return { ok: false, reason: 'invalid team' };
  if (!SEVERITIES.includes(p.severity as AlertSeverity)) return { ok: false, reason: 'invalid severity' };
  if (typeof p.title !== 'string' || p.title.length === 0 || p.title.length > 140) {
    return { ok: false, reason: 'invalid title' };
  }
  if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > 1_000)) {
    return { ok: false, reason: 'invalid description' };
  }
  if (!isTimestamp(p.issuedAt) || !isTimestamp(p.expiresAt) || p.expiresAt <= p.issuedAt) {
    return { ok: false, reason: 'invalid validity window' };
  }
  const addresses = addressList(p.addresses);
  const tokens = addressList(p.tokens);
  if (addresses === null || tokens === null) return { ok: false, reason: 'invalid address list' };

  const key = teams.get(p.team);
  if (!key) return { ok: false, reason: 'team not trusted' };
  const signature = Buffer.from(candidate.signature, 'base64');
  if (signature.length !== 64) return { ok: false, reason: 'invalid signature' };
  if (!verify(null, Buffer.from(canonicalJson(p)), key, signature)) {
    return { ok: false, reason: 'invalid signature' };
  }
  if (now >= p.expiresAt) return { ok: false, reason: 'expired' };

  return {
    ok: true,
    alert: {
      version: 1,
      id: p.id,
      team: p.team,
      severity: p.severity as AlertSeverity,
      title: p.title,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      addresses,
      tokens,
      issuedAt: p.issuedAt as number,
      expiresAt: p.expiresAt as number,
    },
  };
}

/** Alerts (still valid at `now`) that concern a transfer of `token` to `to`. */
export function matchAlerts(
  alerts: readonly VerifiedAlert[],
  transfer: { token: Address; to: Address },
  now: number,
): AlertHit[] {
  const hits: AlertHit[] = [];
  for (const alert of alerts) {
    if (now >= alert.expiresAt) continue;
    const base = { team: alert.team, alertId: alert.id, severity: alert.severity };
    if (alert.addresses.includes(transfer.to)) hits.push({ ...base, field: 'recipient' });
    if (alert.tokens.includes(transfer.token)) hits.push({ ...base, field: 'token' });
  }
  // Most severe first, so explanations lead with the strongest evidence.
  return hits.sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity));
}

/** Where signed alerts come from. Its output is untrusted until `verifyAlert` accepts it. */
export interface AlertFeed {
  load(): Promise<unknown[]>;
}

/** MVP feed: a local JSON file holding an array of signed alerts. */
export class FileAlertFeed implements AlertFeed {
  constructor(private readonly path: string) {}

  async load(): Promise<unknown[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('alert feed must be a JSON array');
    return parsed;
  }
}

export class MemoryAlertFeed implements AlertFeed {
  readonly alerts: unknown[] = [];

  async load(): Promise<unknown[]> {
    return [...this.alerts];
  }
}

function addressList(value: unknown): Address[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) return null;
  const out: Address[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !isAddress(item)) return null;
    out.push(normalizeAddress(item));
  }
  return out;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

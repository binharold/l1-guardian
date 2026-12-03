import { hash } from 'starknet';
import type { EventMeta, VaultEvent, VaultEventKind } from '../types.js';
import { normalizeAddress, toFelt, toSafeNumber, u256FromParts } from './encoding.js';

/**
 * Raw event layouts emitted by `DelayedVault` (contracts/src/delayed_vault.cairo).
 * `keys[0]` is `sn_keccak(event name)`, followed by the `#[key]` fields; `data` holds the rest.
 * contracts/tests/test_events.cairo pins these layouts on the Cairo side.
 */
const LAYOUTS: Record<VaultEventKind, { keys: number; data: number }> = {
  TransferRequested: { keys: 2, data: 5 },
  TransferExecuted: { keys: 2, data: 4 },
  TransferCancelled: { keys: 2, data: 1 },
  DelayChangeProposed: { keys: 1, data: 2 },
  DelayChanged: { keys: 1, data: 2 },
  DelayChangeCancelled: { keys: 1, data: 1 },
  GuardianChangeProposed: { keys: 1, data: 2 },
  GuardianChanged: { keys: 1, data: 2 },
  GuardianChangeCancelled: { keys: 1, data: 1 },
  GuardianEscapeTriggered: { keys: 1, data: 2 },
  GuardianEscaped: { keys: 1, data: 2 },
  GuardianEscapeCancelled: { keys: 1, data: 1 },
  VaultFrozen: { keys: 1, data: 1 },
  UnfreezeProposed: { keys: 1, data: 1 },
  VaultUnfrozen: { keys: 1, data: 1 },
  UnfreezeCancelled: { keys: 1, data: 1 },
};

export const VAULT_EVENT_KINDS = Object.keys(LAYOUTS) as VaultEventKind[];

const KIND_BY_SELECTOR = new Map<bigint, VaultEventKind>(
  VAULT_EVENT_KINDS.map((kind) => [toFelt(hash.getSelectorFromName(kind)), kind]),
);

export function selectorOf(kind: VaultEventKind): string {
  return hash.getSelectorFromName(kind);
}

export interface RawEvent {
  keys: readonly string[];
  data: readonly string[];
  blockNumber: number;
  txHash: string;
  /** Position of the event inside its transaction. */
  eventIndex: number;
}

export class EventDecodeError extends Error {}

/**
 * Decodes one raw vault event. Returns `null` for events this watcher does not know (e.g. from
 * a newer contract version); throws `EventDecodeError` when a known event has the wrong shape.
 */
export function decodeVaultEvent(raw: RawEvent): VaultEvent | null {
  const selector = raw.keys[0];
  if (selector === undefined) return null;
  const kind = KIND_BY_SELECTOR.get(toFelt(selector));
  if (kind === undefined) return null;

  const layout = LAYOUTS[kind];
  if (raw.keys.length !== layout.keys || raw.data.length !== layout.data) {
    throw new EventDecodeError(
      `${kind}: expected ${layout.keys} keys / ${layout.data} data, got ${raw.keys.length} / ${raw.data.length}`,
    );
  }

  const meta: EventMeta = {
    blockNumber: raw.blockNumber,
    txHash: raw.txHash,
    key: `${raw.txHash}:${raw.eventIndex}`,
  };
  const k = (i: number) => raw.keys[i] as string;
  const d = (i: number) => raw.data[i] as string;

  switch (kind) {
    case 'TransferRequested':
      return {
        kind,
        id: toFelt(k(1)),
        token: normalizeAddress(d(0)),
        to: normalizeAddress(d(1)),
        amount: u256FromParts(d(2), d(3)),
        executableAt: toSafeNumber(d(4)),
        meta,
      };
    case 'TransferExecuted':
      return {
        kind,
        id: toFelt(k(1)),
        token: normalizeAddress(d(0)),
        to: normalizeAddress(d(1)),
        amount: u256FromParts(d(2), d(3)),
        meta,
      };
    case 'TransferCancelled':
      return { kind, id: toFelt(k(1)), by: normalizeAddress(d(0)), meta };
    case 'DelayChangeProposed':
      return { kind, newDelay: toSafeNumber(d(0)), readyAt: toSafeNumber(d(1)), meta };
    case 'DelayChanged':
      return { kind, oldDelay: toSafeNumber(d(0)), newDelay: toSafeNumber(d(1)), meta };
    case 'DelayChangeCancelled':
      return { kind, by: normalizeAddress(d(0)), meta };
    case 'GuardianChangeProposed':
      return { kind, newGuardian: normalizeAddress(d(0)), readyAt: toSafeNumber(d(1)), meta };
    case 'GuardianChanged':
      return { kind, oldGuardian: normalizeAddress(d(0)), newGuardian: normalizeAddress(d(1)), meta };
    case 'GuardianChangeCancelled':
      return { kind, by: normalizeAddress(d(0)), meta };
    case 'GuardianEscapeTriggered':
      return { kind, newGuardian: normalizeAddress(d(0)), readyAt: toSafeNumber(d(1)), meta };
    case 'GuardianEscaped':
      return { kind, oldGuardian: normalizeAddress(d(0)), newGuardian: normalizeAddress(d(1)), meta };
    case 'GuardianEscapeCancelled':
      return { kind, by: normalizeAddress(d(0)), meta };
    case 'VaultFrozen':
      return { kind, by: normalizeAddress(d(0)), meta };
    case 'UnfreezeProposed':
      return { kind, readyAt: toSafeNumber(d(0)), meta };
    case 'VaultUnfrozen':
      return { kind, by: normalizeAddress(d(0)), meta };
    case 'UnfreezeCancelled':
      return { kind, by: normalizeAddress(d(0)), meta };
  }
}

/** Serialized `TransferRequest` returned by `get_request`: 7 felts. */
export function decodeTransferRequest(id: bigint, felts: readonly string[]) {
  if (felts.length !== 7) throw new EventDecodeError(`get_request: expected 7 felts, got ${felts.length}`);
  const f = (i: number) => felts[i] as string;
  const statusIndex = toSafeNumber(f(6));
  const status = (['none', 'pending', 'executed', 'cancelled'] as const)[statusIndex];
  if (status === undefined) throw new EventDecodeError(`get_request: unknown status ${statusIndex}`);
  return {
    id,
    token: normalizeAddress(f(0)),
    to: normalizeAddress(f(1)),
    amount: u256FromParts(f(2), f(3)),
    requestedAt: toSafeNumber(f(4)),
    executableAt: toSafeNumber(f(5)),
    status,
  };
}

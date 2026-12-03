/**
 * Domain types shared by every layer. They describe the vault in chain-agnostic terms so the
 * Starknet adapter can later be swapped for a Starknet L1 adapter without touching the rest.
 */

/** A felt-sized address, normalized to `0x` + 64 lowercase hex digits. */
export type Address = string;

export type RequestStatus = 'none' | 'pending' | 'executed' | 'cancelled';

export interface TransferRequestState {
  id: bigint;
  token: Address;
  to: Address;
  amount: bigint;
  /** Unix seconds. */
  requestedAt: number;
  /** Unix seconds. */
  executableAt: number;
  status: RequestStatus;
}

export interface PendingChange<T> {
  value: T;
  /** Unix seconds. */
  readyAt: number;
}

export interface VaultSettings {
  owner: Address;
  /** Zero address when the vault has no guardian. */
  guardian: Address;
  /** Seconds. */
  delay: number;
  pendingDelay: PendingChange<number> | null;
  pendingGuardian: PendingChange<Address> | null;
  guardianEscape: PendingChange<Address> | null;
  /** True while the vault is emergency-frozen (new requests and executions paused). */
  frozen?: boolean;
  /** Ready timestamp of a pending unfreeze proposal, or null. */
  pendingUnfreeze?: number | null;
}

export interface TokenInfo {
  address: Address;
  /** Untrusted: read from the token contract, which anyone can deploy. */
  symbol: string;
  decimals: number;
}

/** Where an event came from. `key` is unique per event and used for de-duplication. */
export interface EventMeta {
  blockNumber: number;
  txHash: string;
  key: string;
}

export type VaultEvent =
  | {
      kind: 'TransferRequested';
      id: bigint;
      token: Address;
      to: Address;
      amount: bigint;
      executableAt: number;
      meta: EventMeta;
    }
  | { kind: 'TransferExecuted'; id: bigint; token: Address; to: Address; amount: bigint; meta: EventMeta }
  | { kind: 'TransferCancelled'; id: bigint; by: Address; meta: EventMeta }
  | { kind: 'DelayChangeProposed'; newDelay: number; readyAt: number; meta: EventMeta }
  | { kind: 'DelayChanged'; oldDelay: number; newDelay: number; meta: EventMeta }
  | { kind: 'DelayChangeCancelled'; by: Address; meta: EventMeta }
  | { kind: 'GuardianChangeProposed'; newGuardian: Address; readyAt: number; meta: EventMeta }
  | { kind: 'GuardianChanged'; oldGuardian: Address; newGuardian: Address; meta: EventMeta }
  | { kind: 'GuardianChangeCancelled'; by: Address; meta: EventMeta }
  | { kind: 'GuardianEscapeTriggered'; newGuardian: Address; readyAt: number; meta: EventMeta }
  | { kind: 'GuardianEscaped'; oldGuardian: Address; newGuardian: Address; meta: EventMeta }
  | { kind: 'GuardianEscapeCancelled'; by: Address; meta: EventMeta }
  | { kind: 'VaultFrozen'; by: Address; meta: EventMeta }
  | { kind: 'UnfreezeProposed'; readyAt: number; meta: EventMeta }
  | { kind: 'VaultUnfrozen'; by: Address; meta: EventMeta }
  | { kind: 'UnfreezeCancelled'; by: Address; meta: EventMeta };

export type VaultEventKind = VaultEvent['kind'];

/** A proposed change to the vault's protection, remembered as a risk signal. */
export type SettingsChangeKind = 'delay' | 'guardian' | 'escape';

export interface SettingsChangeRecord {
  kind: SettingsChangeKind;
  /** Unix seconds (block time of the proposal). */
  at: number;
}

export type Language = 'en' | 'tr';

import type {
  Address,
  TokenInfo,
  TransferRequestState,
  VaultEvent,
  VaultSettings,
} from '../types.js';

/**
 * Everything the watcher needs from a chain, and nothing more.
 *
 * Today this is implemented by `StarknetVaultAdapter` (a `DelayedVault` contract on Starknet).
 * When Starknet L1 publishes its interfaces, an L1 adapter implements the same contract, mapping
 * "pending outgoing transfers that wait for a user-chosen delay" onto L1's native Deliberation
 * mechanism, and the rest of the watcher stays unchanged.
 */
export interface ChainAdapter {
  /** Human-readable network name, e.g. `starknet-sepolia`. */
  readonly network: string;
  readonly vaultAddress: Address;

  /**
   * Returns vault events after `cursor` (or from the configured start block), oldest first, and
   * the cursor to persist once they have been handled. May return a partial range: callers loop
   * while `caughtUp` is false.
   */
  fetchEvents(cursor: Cursor | null): Promise<EventBatch>;

  getRequest(id: bigint): Promise<TransferRequestState>;
  getSettings(): Promise<VaultSettings>;
  getTokenBalance(token: Address, holder: Address): Promise<bigint>;
  getTokenInfo(token: Address): Promise<TokenInfo>;
  /** Unix seconds. */
  getBlockTimestamp(blockNumber: number): Promise<number>;

  /** Cancel-only guardian actions; `undefined` when no guardian key is configured. */
  readonly guardian: GuardianActions | undefined;

  /** Link to a transaction in a block explorer, if one is configured. */
  txUrl(txHash: string): string | undefined;
}

export interface Cursor {
  /** Last block whose events were fully handled. */
  lastBlock: number;
}

export interface EventBatch {
  events: VaultEvent[];
  cursor: Cursor;
  caughtUp: boolean;
}

/**
 * The only write access the watcher ever has. A guardian can stop things; it can never move
 * funds. Each method returns the submitted transaction hash.
 */
export interface GuardianActions {
  readonly address: Address;
  cancelTransfer(id: bigint): Promise<string>;
  cancelDelayChange(): Promise<string>;
  cancelGuardianChange(): Promise<string>;
  /** Emergency-freezes the vault in one transaction (pauses requests & executions). */
  freezeVault?(): Promise<string>;
  /** Cancels a pending unfreeze proposal while frozen. */
  cancelUnfreeze?(): Promise<string>;
  /** Waits for the transaction; `unknown` when its outcome could not be read or wait was aborted. */
  waitForConfirmation(txHash: string, signal?: AbortSignal): Promise<TxOutcome>;
}

export type TxOutcome = 'succeeded' | 'reverted' | 'unknown';

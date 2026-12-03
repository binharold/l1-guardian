import { setTimeout as sleep } from 'node:timers/promises';
import { Account, RpcProvider, num } from 'starknet';
import type { Address, TokenInfo, TransferRequestState, VaultEvent, VaultSettings } from '../types.js';
import type { ChainAdapter, Cursor, EventBatch, GuardianActions, TxOutcome } from './adapter.js';
import {
  decodeByteArray,
  decodeShortString,
  isZeroAddress,
  MAX_TOKEN_DECIMALS,
  normalizeAddress,
  toFelt,
  toSafeNumber,
  u256FromParts,
} from './encoding.js';
import { decodeTransferRequest, decodeVaultEvent, EventDecodeError } from './events.js';

const MAX_CACHE_ENTRIES = 1_000;

export interface StarknetAdapterOptions {
  rpcUrl: string;
  /** Optional backup RPC endpoints tried automatically when the active RPC fails. */
  rpcFallbackUrls?: readonly string[];
  vaultAddress: Address;
  network?: string;
  /** First block to scan when there is no cursor yet. Defaults to the current head (no backfill). */
  startBlock?: number;
  /** Events per `starknet_getEvents` page. */
  chunkSize?: number;
  /** Largest block range scanned per `fetchEvents` call. */
  maxBlockRange?: number;
  /** Cancel-only guardian account. Never the vault owner. */
  guardian?: { address: Address; privateKey: string };
  /** e.g. `https://sepolia.voyager.online/tx/{tx}` */
  txUrlTemplate?: string;
  /** Interval between receipt polls in `waitForConfirmation` (default 3000 ms). */
  confirmRetryIntervalMs?: number;
  /** Maximum receipt poll attempts in `waitForConfirmation` (default 60). */
  confirmMaxRetries?: number;
  /** Injected for tests. */
  provider?: RpcProvider;
  onDecodeError?: (error: Error) => void;
  onRpcFailover?: (fromIndex: number, toIndex: number, error: Error) => void;
}

/** `ChainAdapter` for a `DelayedVault` deployed on today's Starknet, via JSON-RPC polling. */
export class StarknetVaultAdapter implements ChainAdapter {
  readonly network: string;
  readonly vaultAddress: Address;
  readonly guardian: GuardianActions | undefined;
  private readonly providers: RpcProvider[];
  private activeProviderIndex = 0;
  private readonly startBlock: number | undefined;
  private readonly chunkSize: number;
  private readonly maxBlockRange: number;
  private readonly txUrlTemplate: string | undefined;
  private readonly onDecodeError: (error: Error) => void;
  private readonly onRpcFailover: (fromIndex: number, toIndex: number, error: Error) => void;
  private readonly tokenCache = new Map<Address, TokenInfo>();
  private readonly blockTimeCache = new Map<number, number>();

  constructor(options: StarknetAdapterOptions) {
    this.network = options.network ?? 'starknet';
    this.vaultAddress = normalizeAddress(options.vaultAddress);
    this.providers = options.provider
      ? [options.provider]
      : [options.rpcUrl, ...(options.rpcFallbackUrls ?? [])].map((nodeUrl) => new RpcProvider({ nodeUrl }));
    this.startBlock = options.startBlock;
    this.chunkSize = options.chunkSize ?? 100;
    this.maxBlockRange = options.maxBlockRange ?? 5_000;
    this.txUrlTemplate = options.txUrlTemplate;
    this.onDecodeError = options.onDecodeError ?? (() => {});
    this.onRpcFailover = options.onRpcFailover ?? (() => {});
    this.guardian = options.guardian
      ? new StarknetGuardian(
          () => this.currentProvider(),
          this.vaultAddress,
          options.guardian,
          {
            retryIntervalMs: options.confirmRetryIntervalMs ?? 3_000,
            maxRetries: options.confirmMaxRetries ?? 60,
          },
        )
      : undefined;
  }

  private currentProvider(): RpcProvider {
    return this.providers[this.activeProviderIndex]!;
  }

  /** Runs an RPC read against the active provider, failing over across configured backups on error. */
  private async withFailover<T>(fn: (provider: RpcProvider) => Promise<T>): Promise<T> {
    let lastError: unknown;
    const total = this.providers.length;
    const startIndex = this.activeProviderIndex;
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (startIndex + offset) % total;
      try {
        const result = await fn(this.providers[idx]!);
        if (idx !== this.activeProviderIndex) {
          this.activeProviderIndex = idx;
        }
        return result;
      } catch (error) {
        lastError = error;
        if (offset + 1 < total) {
          const nextIdx = (startIndex + offset + 1) % total;
          this.onRpcFailover(idx, nextIdx, error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
    throw lastError;
  }

  async fetchEvents(cursor: Cursor | null): Promise<EventBatch> {
    const head = await this.withFailover((p) => p.getBlockNumber());
    const from = cursor ? cursor.lastBlock + 1 : (this.startBlock ?? head);
    if (from > head) {
      return { events: [], cursor: { lastBlock: from - 1 }, caughtUp: true };
    }
    const to = Math.min(head, from + this.maxBlockRange - 1);

    const events: VaultEvent[] = [];
    // RPC 0.9 omits `event_index`; then count this vault's events per transaction instead.
    // A transaction never spans blocks, so the count is stable across overlapping fetches.
    const perTx = new Map<string, number>();
    let continuationToken: string | undefined;
    do {
      const page = await this.withFailover((p) =>
        p.getEvents({
          address: this.vaultAddress,
          from_block: { block_number: from },
          to_block: { block_number: to },
          chunk_size: this.chunkSize,
          ...(continuationToken ? { continuation_token: continuationToken } : {}),
        }),
      );
      for (const event of page.events) {
        const seen = perTx.get(event.transaction_hash) ?? 0;
        perTx.set(event.transaction_hash, seen + 1);
        const eventIndex = 'event_index' in event && typeof event.event_index === 'number' ? event.event_index : seen;
        try {
          const decoded = decodeVaultEvent({
            keys: event.keys,
            data: event.data,
            blockNumber: event.block_number ?? to,
            txHash: event.transaction_hash,
            eventIndex,
          });
          if (decoded) events.push(decoded);
        } catch (error) {
          if (!(error instanceof EventDecodeError)) throw error;
          this.onDecodeError(error);
        }
      }
      continuationToken = page.continuation_token;
    } while (continuationToken);

    return { events, cursor: { lastBlock: to }, caughtUp: to === head };
  }

  async getRequest(id: bigint): Promise<TransferRequestState> {
    const result = await this.call(this.vaultAddress, 'get_request', [num.toHex(id)]);
    return decodeTransferRequest(id, result);
  }

  async getSettings(): Promise<VaultSettings> {
    const [owner, guardian, delay, pendingDelay, pendingGuardian, escape] = await Promise.all([
      this.call(this.vaultAddress, 'get_owner'),
      this.call(this.vaultAddress, 'get_guardian'),
      this.call(this.vaultAddress, 'get_delay'),
      this.call(this.vaultAddress, 'get_pending_delay'),
      this.call(this.vaultAddress, 'get_pending_guardian'),
      this.call(this.vaultAddress, 'get_guardian_escape'),
    ]);
    // Freeze views are optional for backwards compatibility with earlier DelayedVault deployments.
    const [frozenRaw, pendingUnfreezeRaw] = await Promise.all([
      this.call(this.vaultAddress, 'is_frozen').catch(() => null),
      this.call(this.vaultAddress, 'get_pending_unfreeze').catch(() => null),
    ]);
    const pair = (felts: string[]) => {
      if (felts.length !== 2) throw new Error('expected 2 felts');
      return { value: felts[0] as string, readyAt: toSafeNumber(felts[1] as string) };
    };
    const pd = pair(pendingDelay);
    const pg = pair(pendingGuardian);
    const ge = pair(escape);
    const frozen = frozenRaw !== null && frozenRaw.length >= 1 ? toFelt(frozenRaw[0] as string) !== 0n : false;
    const unfreezeAt =
      pendingUnfreezeRaw !== null && pendingUnfreezeRaw.length >= 1 ? toSafeNumber(pendingUnfreezeRaw[0] as string) : 0;
    return {
      owner: normalizeAddress(first(owner)),
      guardian: normalizeAddress(first(guardian)),
      delay: toSafeNumber(first(delay)),
      pendingDelay: pd.readyAt === 0 ? null : { value: toSafeNumber(pd.value), readyAt: pd.readyAt },
      pendingGuardian:
        pg.readyAt === 0 ? null : { value: normalizeAddress(pg.value), readyAt: pg.readyAt },
      guardianEscape:
        ge.readyAt === 0 ? null : { value: normalizeAddress(ge.value), readyAt: ge.readyAt },
      frozen,
      pendingUnfreeze: unfreezeAt === 0 ? null : unfreezeAt,
    };
  }

  async getTokenBalance(token: Address, holder: Address): Promise<bigint> {
    let result: string[];
    try {
      result = await this.call(token, 'balance_of', [holder]);
    } catch {
      // Legacy Cairo 0 ERC-20 tokens expose camelCase `balanceOf` instead of `balance_of`.
      result = await this.call(token, 'balanceOf', [holder]);
    }
    if (result.length !== 2) throw new Error('balance_of: expected a u256');
    return u256FromParts(result[0] as string, result[1] as string);
  }

  async getTokenInfo(token: Address): Promise<TokenInfo> {
    const address = normalizeAddress(token);
    const cached = this.tokenCache.get(address);
    if (cached) return cached;

    try {
      const raw = await this.call(address, 'symbol');
      // Older tokens return a felt252 short string, newer ones a ByteArray.
      const symbol = raw.length === 1 ? decodeShortString(first(raw)) : decodeByteArray(raw);
      const decimals = toSafeNumber(first(await this.call(address, 'decimals')));
      if (decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
        throw new Error(`token decimals out of range: ${decimals}`);
      }
      const info = { address, symbol, decimals };
      setBounded(this.tokenCache, address, info, MAX_CACHE_ENTRIES);
      return info;
    } catch {
      // Unknown token interface or transient RPC error: fall back to base units without poisoning cache.
      return { address, symbol: 'UNKNOWN', decimals: 0 };
    }
  }

  async getBlockTimestamp(blockNumber: number): Promise<number> {
    const cached = this.blockTimeCache.get(blockNumber);
    if (cached !== undefined) return cached;
    const block = await this.withFailover((p) => p.getBlockWithTxHashes(blockNumber));
    const timestamp = block.timestamp;
    setBounded(this.blockTimeCache, blockNumber, timestamp, MAX_CACHE_ENTRIES);
    return timestamp;
  }

  txUrl(txHash: string): string | undefined {
    return this.txUrlTemplate?.replace('{tx}', txHash);
  }

  private async call(contractAddress: Address, entrypoint: string, calldata: string[] = []) {
    return this.withFailover((p) => p.callContract({ contractAddress, entrypoint, calldata }, 'latest'));
  }
}

interface GuardianConfirmOptions {
  retryIntervalMs: number;
  maxRetries: number;
}

class StarknetGuardian implements GuardianActions {
  readonly address: Address;
  private readonly privateKey: string;
  private cachedProvider: RpcProvider;
  private account: Account;
  private nextNonce: bigint | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly getProvider: () => RpcProvider,
    private readonly vaultAddress: Address,
    key: { address: Address; privateKey: string },
    private readonly confirmOptions: GuardianConfirmOptions,
  ) {
    this.address = normalizeAddress(key.address);
    if (isZeroAddress(this.address)) throw new Error('guardian address is zero');
    this.privateKey = key.privateKey;
    this.cachedProvider = getProvider();
    this.account = new Account({ provider: this.cachedProvider, address: this.address, signer: this.privateKey });
  }

  private activeAccount(): { provider: RpcProvider; account: Account } {
    const provider = this.getProvider();
    if (this.cachedProvider !== provider) {
      this.cachedProvider = provider;
      this.account = new Account({ provider, address: this.address, signer: this.privateKey });
    }
    return { provider, account: this.account };
  }

  cancelTransfer(id: bigint): Promise<string> {
    return this.enqueue(() => this.invoke('cancel', [num.toHex(id)]));
  }

  cancelDelayChange(): Promise<string> {
    return this.enqueue(() => this.invoke('cancel_delay_change', []));
  }

  cancelGuardianChange(): Promise<string> {
    return this.enqueue(() => this.invoke('cancel_guardian_change', []));
  }

  freezeVault(): Promise<string> {
    return this.enqueue(() => this.invoke('freeze', []));
  }

  cancelUnfreeze(): Promise<string> {
    return this.enqueue(() => this.invoke('cancel_unfreeze', []));
  }

  async waitForConfirmation(txHash: string, signal?: AbortSignal): Promise<TxOutcome> {
    for (let attempt = 0; attempt < this.confirmOptions.maxRetries; attempt += 1) {
      if (signal?.aborted) return 'unknown';
      try {
        const receipt = await this.getProvider().getTransactionReceipt(txHash);
        if (receipt.isSuccess()) return 'succeeded';
        if (receipt.isReverted()) return 'reverted';
      } catch {
        // Not indexed yet or transient RPC error; retry until maxRetries or abort.
      }
      if (attempt + 1 < this.confirmOptions.maxRetries) {
        try {
          await sleep(this.confirmOptions.retryIntervalMs, undefined, signal ? { signal } : undefined);
        } catch {
          return 'unknown';
        }
      }
    }
    return 'unknown';
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async fetchRpcNonce(provider: RpcProvider): Promise<bigint> {
    try {
      return toFelt(await provider.getNonceForAddress(this.address, 'pre_confirmed'));
    } catch {
      return toFelt(await provider.getNonceForAddress(this.address, 'latest'));
    }
  }

  private async invoke(entrypoint: string, calldata: string[]): Promise<string> {
    // The guardian account can only call stop/freeze vault entry points; the target is fixed.
    const { provider, account } = this.activeAccount();
    const call = { contractAddress: this.vaultAddress, entrypoint, calldata };
    const rpcNonce = await this.fetchRpcNonce(provider);
    const nonce = this.nextNonce !== null && this.nextNonce > rpcNonce ? this.nextNonce : rpcNonce;
    try {
      const { transaction_hash } = await account.execute(call, { nonce: num.toHex(nonce) });
      this.nextNonce = nonce + 1n;
      return transaction_hash;
    } catch (error) {
      // If our optimistic nonce drifted from the sequencer, resync once and retry.
      if (this.nextNonce !== null && /nonce/i.test(error instanceof Error ? error.message : String(error))) {
        this.nextNonce = null;
        const fresh = await this.fetchRpcNonce(provider);
        const { transaction_hash } = await account.execute(call, { nonce: num.toHex(fresh) });
        this.nextNonce = fresh + 1n;
        return transaction_hash;
      }
      throw error;
    }
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function first(values: string[]): string {
  const value = values[0];
  if (value === undefined) throw new Error('empty call result');
  return value;
}

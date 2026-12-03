import { Account, RpcProvider, num } from 'starknet';
import type { Address, TokenInfo, TransferRequestState, VaultEvent, VaultSettings } from '../types.js';
import type { ChainAdapter, Cursor, EventBatch, GuardianActions, TxOutcome } from './adapter.js';
import {
  decodeByteArray,
  decodeShortString,
  isZeroAddress,
  normalizeAddress,
  toSafeNumber,
  u256FromParts,
} from './encoding.js';
import { decodeTransferRequest, decodeVaultEvent, EventDecodeError } from './events.js';

export interface StarknetAdapterOptions {
  rpcUrl: string;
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
  /** Injected for tests. */
  provider?: RpcProvider;
  onDecodeError?: (error: Error) => void;
}

/** `ChainAdapter` for a `DelayedVault` deployed on today's Starknet, via JSON-RPC polling. */
export class StarknetVaultAdapter implements ChainAdapter {
  readonly network: string;
  readonly vaultAddress: Address;
  readonly guardian: GuardianActions | undefined;
  private readonly provider: RpcProvider;
  private readonly startBlock: number | undefined;
  private readonly chunkSize: number;
  private readonly maxBlockRange: number;
  private readonly txUrlTemplate: string | undefined;
  private readonly onDecodeError: (error: Error) => void;
  private readonly tokenCache = new Map<Address, TokenInfo>();
  private readonly blockTimeCache = new Map<number, number>();

  constructor(options: StarknetAdapterOptions) {
    this.network = options.network ?? 'starknet';
    this.vaultAddress = normalizeAddress(options.vaultAddress);
    this.provider = options.provider ?? new RpcProvider({ nodeUrl: options.rpcUrl });
    this.startBlock = options.startBlock;
    this.chunkSize = options.chunkSize ?? 100;
    this.maxBlockRange = options.maxBlockRange ?? 5_000;
    this.txUrlTemplate = options.txUrlTemplate;
    this.onDecodeError = options.onDecodeError ?? (() => {});
    this.guardian = options.guardian
      ? new StarknetGuardian(this.provider, this.vaultAddress, options.guardian)
      : undefined;
  }

  async fetchEvents(cursor: Cursor | null): Promise<EventBatch> {
    const head = await this.provider.getBlockNumber();
    const from = cursor ? cursor.lastBlock + 1 : (this.startBlock ?? head);
    if (from > head) {
      return { events: [], cursor: cursor ?? { lastBlock: head }, caughtUp: true };
    }
    const to = Math.min(head, from + this.maxBlockRange - 1);

    const events: VaultEvent[] = [];
    // RPC 0.9 omits `event_index`; then count this vault's events per transaction instead.
    // A transaction never spans blocks, so the count is stable across overlapping fetches.
    const perTx = new Map<string, number>();
    let continuationToken: string | undefined;
    do {
      const page = await this.provider.getEvents({
        address: this.vaultAddress,
        from_block: { block_number: from },
        to_block: { block_number: to },
        chunk_size: this.chunkSize,
        ...(continuationToken ? { continuation_token: continuationToken } : {}),
      });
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
    const pair = (felts: string[]) => {
      if (felts.length !== 2) throw new Error('expected 2 felts');
      return { value: felts[0] as string, readyAt: toSafeNumber(felts[1] as string) };
    };
    const pd = pair(pendingDelay);
    const pg = pair(pendingGuardian);
    const ge = pair(escape);
    return {
      owner: normalizeAddress(first(owner)),
      guardian: normalizeAddress(first(guardian)),
      delay: toSafeNumber(first(delay)),
      pendingDelay: pd.readyAt === 0 ? null : { value: toSafeNumber(pd.value), readyAt: pd.readyAt },
      pendingGuardian:
        pg.readyAt === 0 ? null : { value: normalizeAddress(pg.value), readyAt: pg.readyAt },
      guardianEscape:
        ge.readyAt === 0 ? null : { value: normalizeAddress(ge.value), readyAt: ge.readyAt },
    };
  }

  async getTokenBalance(token: Address, holder: Address): Promise<bigint> {
    const result = await this.call(token, 'balance_of', [holder]);
    if (result.length !== 2) throw new Error('balance_of: expected a u256');
    return u256FromParts(result[0] as string, result[1] as string);
  }

  async getTokenInfo(token: Address): Promise<TokenInfo> {
    const address = normalizeAddress(token);
    const cached = this.tokenCache.get(address);
    if (cached) return cached;

    let symbol = 'UNKNOWN';
    let decimals = 0;
    try {
      const raw = await this.call(address, 'symbol');
      // Older tokens return a felt252 short string, newer ones a ByteArray.
      symbol = raw.length === 1 ? decodeShortString(first(raw)) : decodeByteArray(raw);
      decimals = toSafeNumber(first(await this.call(address, 'decimals')));
    } catch {
      // Unknown token interface: amounts are then shown in base units.
    }
    const info = { address, symbol, decimals };
    this.tokenCache.set(address, info);
    return info;
  }

  async getBlockTimestamp(blockNumber: number): Promise<number> {
    const cached = this.blockTimeCache.get(blockNumber);
    if (cached !== undefined) return cached;
    const block = await this.provider.getBlockWithTxHashes(blockNumber);
    const timestamp = block.timestamp;
    this.blockTimeCache.set(blockNumber, timestamp);
    return timestamp;
  }

  txUrl(txHash: string): string | undefined {
    return this.txUrlTemplate?.replace('{tx}', txHash);
  }

  private async call(contractAddress: Address, entrypoint: string, calldata: string[] = []) {
    return this.provider.callContract({ contractAddress, entrypoint, calldata }, 'latest');
  }
}

class StarknetGuardian implements GuardianActions {
  readonly address: Address;
  private readonly account: Account;

  constructor(
    private readonly provider: RpcProvider,
    private readonly vaultAddress: Address,
    key: { address: Address; privateKey: string },
  ) {
    this.address = normalizeAddress(key.address);
    if (isZeroAddress(this.address)) throw new Error('guardian address is zero');
    this.account = new Account({ provider, address: this.address, signer: key.privateKey });
  }

  cancelTransfer(id: bigint): Promise<string> {
    return this.invoke('cancel', [num.toHex(id)]);
  }

  cancelDelayChange(): Promise<string> {
    return this.invoke('cancel_delay_change', []);
  }

  cancelGuardianChange(): Promise<string> {
    return this.invoke('cancel_guardian_change', []);
  }

  async waitForConfirmation(txHash: string): Promise<TxOutcome> {
    let receipt;
    try {
      receipt = await this.provider.waitForTransaction(txHash, { retryInterval: 3_000 });
    } catch {
      // waitForTransaction throws for reverted or rejected transactions: read the receipt instead.
      try {
        receipt = await this.provider.getTransactionReceipt(txHash);
      } catch {
        return 'unknown';
      }
    }
    if (receipt.isSuccess()) return 'succeeded';
    if (receipt.isReverted()) return 'reverted';
    return 'unknown';
  }

  private async invoke(entrypoint: string, calldata: string[]): Promise<string> {
    // The guardian account can only call these three vault entry points; the target is fixed.
    const { transaction_hash } = await this.account.execute({
      contractAddress: this.vaultAddress,
      entrypoint,
      calldata,
    });
    return transaction_hash;
  }
}

function first(values: string[]): string {
  const value = values[0];
  if (value === undefined) throw new Error('empty call result');
  return value;
}

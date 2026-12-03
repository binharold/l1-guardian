import type {
  Address,
  TokenInfo,
  TransferRequestState,
  VaultEvent,
  VaultSettings,
} from '../types.js';
import type { ChainAdapter, Cursor, EventBatch, GuardianActions, TxOutcome } from './adapter.js';
import { isZeroAddress, normalizeAddress, ZERO_ADDRESS } from './encoding.js';

const MIN_DELAY = 60;
const MAX_DELAY = 2_592_000;
const MIN_ESCAPE_PERIOD = 604_800;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewEvent = DistributiveOmit<VaultEvent, 'meta'>;

/**
 * In-memory model of `DelayedVault` with the same rules and revert reasons as the Cairo
 * contract. Used by tests and by `npm run demo`; every mutating call mines one block.
 */
export class FakeVault {
  owner: Address;
  guardian: Address;
  delay: number;
  now: number;
  readonly address: Address;
  readonly events: VaultEvent[] = [];
  readonly blockTimes = new Map<number, number>();
  readonly tokens = new Map<Address, TokenInfo>();
  private readonly balances = new Map<string, bigint>();
  private readonly requests = new Map<bigint, TransferRequestState>();
  private pendingDelay: { value: number; readyAt: number } | null = null;
  private pendingGuardian: { value: Address; readyAt: number } | null = null;
  private escape: { value: Address; readyAt: number } | null = null;
  private frozen = false;
  private pendingUnfreeze: number | null = null;
  private block = 1_000;
  private txCounter = 0;

  constructor(options: { address: string; owner: string; guardian: string; delay: number; now: number }) {
    if (options.delay < MIN_DELAY || options.delay > MAX_DELAY) throw new Error('Vault: delay out of range');
    this.address = normalizeAddress(options.address);
    this.owner = normalizeAddress(options.owner);
    this.guardian = normalizeAddress(options.guardian);
    this.delay = options.delay;
    this.now = options.now;
    this.blockTimes.set(this.block, this.now);
  }

  get headBlock(): number {
    return this.block;
  }

  addToken(address: string, symbol: string, decimals: number): Address {
    const token = normalizeAddress(address);
    this.tokens.set(token, { address: token, symbol, decimals });
    return token;
  }

  mint(token: Address, holder: Address, amount: bigint): void {
    const key = balanceKey(token, holder);
    this.balances.set(key, (this.balances.get(key) ?? 0n) + amount);
  }

  balanceOf(token: Address, holder: Address): bigint {
    return this.balances.get(balanceKey(normalizeAddress(token), normalizeAddress(holder))) ?? 0n;
  }

  advance(seconds: number): void {
    this.now += seconds;
  }

  // ------------------------------------------------------------------ transfers

  requestTransfer(caller: string, token: string, to: string, amount: bigint): bigint {
    this.assertOwner(caller);
    if (this.frozen) throw new Error('Vault: vault is frozen');
    if (isZeroAddress(normalizeAddress(token))) throw new Error('Vault: token is zero');
    if (isZeroAddress(normalizeAddress(to))) throw new Error('Vault: recipient is zero');
    if (amount === 0n) throw new Error('Vault: amount is zero');
    const id = BigInt(this.requests.size + 1);
    const request: TransferRequestState = {
      id,
      token: normalizeAddress(token),
      to: normalizeAddress(to),
      amount,
      requestedAt: this.now,
      executableAt: this.now + this.delay,
      status: 'pending',
    };
    this.requests.set(id, request);
    this.mine({
      kind: 'TransferRequested',
      id,
      token: request.token,
      to: request.to,
      amount,
      executableAt: request.executableAt,
    });
    return id;
  }

  execute(caller: string, id: bigint): void {
    this.assertOwner(caller);
    if (this.frozen) throw new Error('Vault: vault is frozen');
    const request = this.read(id);
    if (request.status !== 'pending') throw new Error('Vault: request not pending');
    if (this.now < request.executableAt) throw new Error('Vault: delay not elapsed');
    const from = balanceKey(request.token, this.address);
    const balance = this.balances.get(from) ?? 0n;
    if (balance < request.amount) throw new Error('ERC20: insufficient balance');
    request.status = 'executed';
    this.balances.set(from, balance - request.amount);
    this.mint(request.token, request.to, request.amount);
    this.mine({ kind: 'TransferExecuted', id, token: request.token, to: request.to, amount: request.amount });
  }

  cancel(caller: string, id: bigint): void {
    const by = this.assertOwnerOrGuardian(caller);
    const request = this.read(id);
    if (request.status !== 'pending') throw new Error('Vault: request not pending');
    request.status = 'cancelled';
    this.mine({ kind: 'TransferCancelled', id, by });
  }

  // ------------------------------------------------------------------- settings

  proposeDelay(caller: string, newDelay: number): void {
    this.assertOwner(caller);
    if (newDelay < MIN_DELAY || newDelay > MAX_DELAY) throw new Error('Vault: delay out of range');
    this.pendingDelay = { value: newDelay, readyAt: this.now + this.delay };
    this.mine({ kind: 'DelayChangeProposed', newDelay, readyAt: this.pendingDelay.readyAt });
  }

  cancelDelayChange(caller: string): void {
    const by = this.assertOwnerOrGuardian(caller);
    if (!this.pendingDelay) throw new Error('Vault: no pending change');
    this.pendingDelay = null;
    this.mine({ kind: 'DelayChangeCancelled', by });
  }

  proposeGuardian(caller: string, newGuardian: string): void {
    this.assertOwner(caller);
    this.pendingGuardian = { value: normalizeAddress(newGuardian), readyAt: this.now + this.delay };
    this.mine({
      kind: 'GuardianChangeProposed',
      newGuardian: this.pendingGuardian.value,
      readyAt: this.pendingGuardian.readyAt,
    });
  }

  cancelGuardianChange(caller: string): void {
    const by = this.assertOwnerOrGuardian(caller);
    if (!this.pendingGuardian) throw new Error('Vault: no pending change');
    this.pendingGuardian = null;
    this.mine({ kind: 'GuardianChangeCancelled', by });
  }

  triggerGuardianEscape(caller: string, newGuardian: string): void {
    this.assertOwner(caller);
    const period = Math.max(MIN_ESCAPE_PERIOD, this.delay);
    this.escape = { value: normalizeAddress(newGuardian), readyAt: this.now + period };
    this.mine({ kind: 'GuardianEscapeTriggered', newGuardian: this.escape.value, readyAt: this.escape.readyAt });
  }

  applyDelay(caller: string): void {
    this.assertOwner(caller);
    if (!this.pendingDelay) throw new Error('Vault: no pending change');
    if (this.now < this.pendingDelay.readyAt) throw new Error('Vault: change not ready');
    const oldDelay = this.delay;
    this.delay = this.pendingDelay.value;
    this.pendingDelay = null;
    this.mine({ kind: 'DelayChanged', oldDelay, newDelay: this.delay });
  }

  applyGuardian(caller: string): void {
    this.assertOwner(caller);
    if (!this.pendingGuardian) throw new Error('Vault: no pending change');
    if (this.now < this.pendingGuardian.readyAt) throw new Error('Vault: change not ready');
    const oldGuardian = this.guardian;
    this.guardian = this.pendingGuardian.value;
    this.pendingGuardian = null;
    this.escape = null;
    this.mine({ kind: 'GuardianChanged', oldGuardian, newGuardian: this.guardian });
  }

  escapeGuardian(caller: string): void {
    this.assertOwner(caller);
    if (!this.escape) throw new Error('Vault: no pending escape');
    if (this.now < this.escape.readyAt) throw new Error('Vault: escape not ready');
    const oldGuardian = this.guardian;
    this.guardian = this.escape.value;
    this.escape = null;
    this.pendingGuardian = null;
    if (this.frozen) {
      this.frozen = false;
      this.pendingUnfreeze = null;
      this.mine({ kind: 'VaultUnfrozen', by: this.owner });
    }
    this.mine({ kind: 'GuardianEscaped', oldGuardian, newGuardian: this.guardian });
  }

  cancelGuardianEscape(caller: string): void {
    this.assertOwner(caller);
    if (!this.escape) throw new Error('Vault: no pending escape');
    this.escape = null;
    this.mine({ kind: 'GuardianEscapeCancelled', by: this.owner });
  }

  freeze(caller: string): void {
    const by = this.assertOwnerOrGuardian(caller);
    if (this.frozen) throw new Error('Vault: already frozen');
    this.frozen = true;
    this.pendingUnfreeze = null;
    this.mine({ kind: 'VaultFrozen', by });
  }

  proposeUnfreeze(caller: string): void {
    this.assertOwner(caller);
    if (!this.frozen) throw new Error('Vault: not frozen');
    this.pendingUnfreeze = this.now + this.delay;
    this.mine({ kind: 'UnfreezeProposed', readyAt: this.pendingUnfreeze });
  }

  applyUnfreeze(caller: string): void {
    this.assertOwner(caller);
    if (!this.frozen) throw new Error('Vault: not frozen');
    if (this.pendingUnfreeze === null) throw new Error('Vault: no pending unfreeze');
    if (this.now < this.pendingUnfreeze) throw new Error('Vault: unfreeze not ready');
    this.frozen = false;
    this.pendingUnfreeze = null;
    this.mine({ kind: 'VaultUnfrozen', by: this.owner });
  }

  cancelUnfreeze(caller: string): void {
    const by = this.assertOwnerOrGuardian(caller);
    if (this.pendingUnfreeze === null) throw new Error('Vault: no pending unfreeze');
    this.pendingUnfreeze = null;
    this.mine({ kind: 'UnfreezeCancelled', by });
  }

  // ---------------------------------------------------------------------- views

  getRequest(id: bigint): TransferRequestState {
    return { ...this.read(id) };
  }

  settings(): VaultSettings {
    return {
      owner: this.owner,
      guardian: this.guardian,
      delay: this.delay,
      pendingDelay: this.pendingDelay ? { ...this.pendingDelay } : null,
      pendingGuardian: this.pendingGuardian ? { ...this.pendingGuardian } : null,
      guardianEscape: this.escape ? { ...this.escape } : null,
      frozen: this.frozen,
      pendingUnfreeze: this.pendingUnfreeze,
    };
  }

  // -------------------------------------------------------------------- helpers

  private read(id: bigint): TransferRequestState {
    const request = this.requests.get(id);
    if (!request) throw new Error('Vault: unknown request');
    return request;
  }

  private assertOwner(caller: string): void {
    if (normalizeAddress(caller) !== this.owner) throw new Error('Vault: caller is not owner');
  }

  private assertOwnerOrGuardian(caller: string): Address {
    const who = normalizeAddress(caller);
    const isGuardian = !isZeroAddress(this.guardian) && who === this.guardian;
    if (who !== this.owner && !isGuardian) throw new Error('Vault: not owner or guardian');
    return who;
  }

  private mine(event: NewEvent): void {
    this.block += 1;
    this.txCounter += 1;
    this.blockTimes.set(this.block, this.now);
    const txHash = `0x${this.txCounter.toString(16).padStart(64, 'f')}`;
    this.events.push({ ...event, meta: { blockNumber: this.block, txHash, key: `${txHash}:0` } } as VaultEvent);
  }
}

function balanceKey(token: Address, holder: Address): string {
  return `${token}/${holder}`;
}

/** `ChainAdapter` over a `FakeVault`. Records every guardian call for assertions. */
export class FakeChainAdapter implements ChainAdapter {
  readonly network = 'fake-chain';
  readonly vaultAddress: Address;
  readonly guardian: GuardianActions | undefined;
  readonly guardianCalls: Array<{ method: string; id?: bigint }> = [];
  /** When set, RPC-style reads fail, to exercise degraded paths. */
  failReads = false;
  /** When set, guardian transactions fail to submit (e.g. no gas). */
  failGuardianTx = false;
  /** What `waitForConfirmation` reports. */
  confirmationOutcome: TxOutcome = 'succeeded';

  /**
   * `guardianKey: false` means the watcher holds no key. `guardianAddress` is the account whose
   * key the watcher holds (default: the vault's guardian at construction time); if it is not the
   * vault's guardian, its calls revert exactly as they would on-chain.
   */
  constructor(
    readonly vault: FakeVault,
    options: { guardianKey?: boolean; guardianAddress?: string; startBlock?: number } = {},
  ) {
    this.vaultAddress = vault.address;
    this.startBlock = options.startBlock;
    const keyAddress = normalizeAddress(options.guardianAddress ?? vault.guardian);
    this.guardian = options.guardianKey === false ? undefined : this.makeGuardian(keyAddress);
  }

  private readonly startBlock: number | undefined;

  async fetchEvents(cursor: Cursor | null): Promise<EventBatch> {
    const head = this.vault.headBlock;
    const after = cursor ? cursor.lastBlock : (this.startBlock ?? head) - 1;
    const events = this.vault.events.filter((e) => e.meta.blockNumber > after);
    return { events, cursor: { lastBlock: head }, caughtUp: true };
  }

  async getRequest(id: bigint): Promise<TransferRequestState> {
    this.maybeFail();
    return this.vault.getRequest(id);
  }

  async getSettings(): Promise<VaultSettings> {
    this.maybeFail();
    return this.vault.settings();
  }

  async getTokenBalance(token: Address, holder: Address): Promise<bigint> {
    this.maybeFail();
    return this.vault.balanceOf(token, holder);
  }

  async getTokenInfo(token: Address): Promise<TokenInfo> {
    return this.vault.tokens.get(normalizeAddress(token)) ?? { address: token, symbol: 'UNKNOWN', decimals: 0 };
  }

  async getBlockTimestamp(blockNumber: number): Promise<number> {
    return this.vault.blockTimes.get(blockNumber) ?? this.vault.now;
  }

  txUrl(txHash: string): string | undefined {
    return `https://explorer.invalid/tx/${txHash}`;
  }

  private maybeFail(): void {
    if (this.failReads) throw new Error('RPC unavailable');
  }

  private maybeFailTx(): void {
    if (this.failGuardianTx) throw new Error('Account balance is smaller than the transaction max fee');
  }

  private makeGuardian(address: Address): GuardianActions {
    const adapter = this;
    const vault = this.vault;
    const lastTx = () => vault.events[vault.events.length - 1]?.meta.txHash ?? ZERO_ADDRESS;
    return {
      address,
      async cancelTransfer(id: bigint) {
        adapter.guardianCalls.push({ method: 'cancel', id });
        adapter.maybeFailTx();
        vault.cancel(address, id);
        return lastTx();
      },
      async cancelDelayChange() {
        adapter.guardianCalls.push({ method: 'cancel_delay_change' });
        adapter.maybeFailTx();
        vault.cancelDelayChange(address);
        return lastTx();
      },
      async cancelGuardianChange() {
        adapter.guardianCalls.push({ method: 'cancel_guardian_change' });
        adapter.maybeFailTx();
        vault.cancelGuardianChange(address);
        return lastTx();
      },
      async freezeVault() {
        adapter.guardianCalls.push({ method: 'freeze' });
        adapter.maybeFailTx();
        vault.freeze(address);
        return lastTx();
      },
      async cancelUnfreeze() {
        adapter.guardianCalls.push({ method: 'cancel_unfreeze' });
        adapter.maybeFailTx();
        vault.cancelUnfreeze(address);
        return lastTx();
      },
      async waitForConfirmation(): Promise<TxOutcome> {
        return adapter.confirmationOutcome;
      },
    };
  }
}

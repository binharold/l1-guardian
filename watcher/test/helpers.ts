/** Shared fixtures: an in-memory vault, a recording notifier and a fully wired service. */
import type { KeyObject } from 'node:crypto';
import { MemoryAlertFeed } from '../src/alerts/feed.js';
import { FakeChainAdapter, FakeVault } from '../src/chain/fake-adapter.js';
import { normalizeAddress } from '../src/chain/encoding.js';
import { TemplateExplainer, type Explainer } from '../src/explain/explainer.js';
import { silentLogger, type Logger } from '../src/log.js';
import { RecordingNotifier } from '../src/notify/notifier.js';
import { GuardianService, type ServiceOptions } from '../src/service.js';
import { MemoryStateStore } from '../src/state/store.js';
import type { Address, Language } from '../src/types.js';

export const OWNER = normalizeAddress('0x0a11ce00000000000000000000000000000000000000000000000000000001');
export const GUARDIAN = normalizeAddress('0x06a2d1a400000000000000000000000000000000000000000000000000002');
export const OTHER_GUARDIAN = normalizeAddress('0x0777');
export const VAULT_ADDRESS = normalizeAddress('0x0babe000000000000000000000000000000000000000000000000000000003');
export const STRK_ADDRESS = normalizeAddress('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');
export const EXCHANGE = normalizeAddress('0x0e8c4a6e000000000000000000000000000000000000000000000000000aa');
export const THIEF = normalizeAddress('0x0dead00000000000000000000000000000000000000000000000000000beef');
export const THIEF_2 = normalizeAddress('0x0dead00000000000000000000000000000000000000000000000000000cafe');

export const TZ = 'Europe/Istanbul';
export const DELAY = 3_600;
export const STRK = 10n ** 18n;
export const VAULT_BALANCE = 120_000n * STRK;

/** Unix seconds for a wall-clock time in Istanbul (UTC+3, no DST). */
export function istanbul(iso: string): number {
  return Math.floor(Date.parse(`${iso}:00+03:00`) / 1_000);
}

export const T0 = istanbul('2026-12-01T10:00');

export interface WorldOptions {
  autoCancel?: boolean;
  threshold?: number;
  guardianKey?: boolean;
  /** The account whose key the watcher holds (default: the vault guardian). */
  guardianAddress?: Address;
  vaultGuardian?: Address;
  explainer?: Explainer;
  language?: Language;
  teams?: Map<string, KeyObject>;
  /** Normal executed transfers made before the watcher starts. */
  history?: number;
  log?: Logger;
  store?: MemoryStateStore;
  notifier?: RecordingNotifier;
  startService?: boolean;
}

export interface World {
  vault: FakeVault;
  adapter: FakeChainAdapter;
  notifier: RecordingNotifier;
  store: MemoryStateStore;
  feed: MemoryAlertFeed;
  service: GuardianService;
  options: ServiceOptions;
  strk: Address;
}

export async function createWorld(opts: WorldOptions = {}): Promise<World> {
  const vault = new FakeVault({
    address: VAULT_ADDRESS,
    owner: OWNER,
    guardian: opts.vaultGuardian ?? GUARDIAN,
    delay: DELAY,
    now: T0,
  });
  const strk = vault.addToken(STRK_ADDRESS, 'STRK', 18);
  vault.mint(strk, vault.address, VAULT_BALANCE);
  const firstBlock = vault.headBlock;

  // Daytime history: the same exchange, ~500 STRK each, one per day.
  for (let i = 0; i < (opts.history ?? 3); i += 1) {
    const id = vault.requestTransfer(OWNER, strk, EXCHANGE, BigInt(450 + i * 50) * STRK);
    vault.advance(DELAY);
    vault.execute(OWNER, id);
    vault.advance(86_400 - DELAY);
  }

  const adapter = new FakeChainAdapter(vault, {
    startBlock: firstBlock,
    ...(opts.guardianKey === false ? { guardianKey: false } : {}),
    ...(opts.guardianAddress ? { guardianAddress: opts.guardianAddress } : {}),
  });
  const notifier = opts.notifier ?? new RecordingNotifier('1001');
  const store = opts.store ?? new MemoryStateStore();
  const feed = new MemoryAlertFeed();
  const options: ServiceOptions = {
    language: opts.language ?? 'en',
    timeZone: TZ,
    activeHours: { start: 7, end: 23 },
    autoCancel: { enabled: opts.autoCancel ?? false, threshold: opts.threshold ?? 75 },
    sncastNetwork: 'sepolia',
    announceStart: false,
  };
  const service = new GuardianService(
    {
      adapter,
      notifier,
      explainer: opts.explainer ?? new TemplateExplainer(),
      store,
      log: opts.log ?? silentLogger,
      alertFeed: feed,
      trustedTeams: opts.teams ?? new Map(),
      clock: () => vault.now,
    },
    options,
  );
  if (opts.startService !== false) {
    await service.start();
    await service.tick();
    await service.settle();
  }
  return { vault, adapter, notifier, store, feed, service, options, strk };
}

export async function tick(world: World): Promise<void> {
  await world.service.tick();
  await world.service.settle();
}

/** Moves the vault clock to a wall-clock time in Istanbul. */
export function warpTo(world: World, iso: string): void {
  const target = istanbul(iso);
  if (target < world.vault.now) throw new Error(`cannot go back in time to ${iso}`);
  world.vault.now = target;
}

export function buttonTexts(message: { buttons: { text: string }[][] }): string[] {
  return message.buttons.flat().map((b) => b.text);
}

/** Messages whose text contains `needle`. */
export function messagesWith(notifier: RecordingNotifier, needle: string) {
  return notifier.messages.filter((m) => m.message.html.includes(needle));
}

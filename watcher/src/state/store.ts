/**
 * Persistent watcher state: the chain cursor, the history the risk engine learns from and the
 * alerts sent so far. Stored as one JSON file, written atomically (temp file + rename) with
 * owner-only permissions. A corrupted or foreign file stops the watcher instead of being reset,
 * because silently starting over would forget which recipients are known.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Cursor } from '../chain/adapter.js';
import type { AlertView } from '../notify/messages.js';
import type { MessageRef } from '../notify/notifier.js';
import type { Address, SettingsChangeRecord } from '../types.js';

export const STATE_VERSION = 1;

export interface ExecutedTransferRecord {
  token: Address;
  to: Address;
  amount: string;
  /** Unix seconds (block timestamp of execution). */
  at: number;
}

/** JSON form of `RiskHistory`: bigints as decimal strings. */
export interface StoredHistory {
  knownRecipients: Address[];
  /** First execution timestamp per recipient (prevents instant trust within 24h). */
  recipientFirstSeenAt?: Record<Address, number>;
  /** Maximum executed amount per `${token}:${to}` key (decimal string). */
  recipientMaxAmounts?: Record<string, string>;
  /** Executed amounts per token, oldest first. */
  pastAmounts: Record<Address, string[]>;
  /** Recent executed transfers for rolling 24h cumulative outflow tracking. */
  recentExecutions?: ExecutedTransferRecord[];
  recentRequestTimes: number[];
  settingsChanges: SettingsChangeRecord[];
}

/** The inputs a transfer was scored with, kept while it is pending so it can be re-scored. */
export interface StoredRiskInput {
  requestedAt: number;
  vaultBalance: string | null;
  /** Other pending outgoing transfers of the same token at scoring time (decimal string). */
  pendingSameTokenAmount?: string;
  history: StoredHistory;
}

export interface AlertRecord {
  id: string;
  view: AlertView;
  message?: MessageRef;
  createdAt: number;
  reminderSent?: boolean;
  risk?: StoredRiskInput;
  /** Number of auto-cancel submission attempts made so far. */
  autoCancelAttempts?: number;
  /** Earliest unix timestamp for the next auto-cancel retry after a failure. */
  nextAutoCancelRetryAt?: number;
}

export interface WatcherState {
  version: number;
  vault: Address;
  cursor: Cursor | null;
  telegramOffset: number;
  /** Keys of handled events (bounded), so a re-fetched block is not handled twice. */
  processedEvents: string[];
  history: StoredHistory;
  alerts: Record<string, AlertRecord>;
  /** `team:id` of security alerts already forwarded → their expiry. */
  forwardedSecurityAlerts: Record<string, number>;
}

export function emptyHistory(): StoredHistory {
  return { knownRecipients: [], pastAmounts: {}, recentRequestTimes: [], settingsChanges: [] };
}

export function emptyState(vault: Address): WatcherState {
  return {
    version: STATE_VERSION,
    vault,
    cursor: null,
    telegramOffset: 0,
    processedEvents: [],
    history: emptyHistory(),
    alerts: {},
    forwardedSecurityAlerts: {},
  };
}

export interface StateStore {
  load(vault: Address): Promise<WatcherState>;
  save(state: WatcherState): Promise<void>;
}

export class StateError extends Error {}

export class JsonStateStore implements StateStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {}

  async load(vault: Address): Promise<WatcherState> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(vault);
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StateError(`state file ${this.path} is not valid JSON; fix or move it away`);
    }
    return validateState(parsed, vault, this.path);
  }

  /** Saves are serialized, so concurrent callers never interleave writes. */
  save(state: WatcherState): Promise<void> {
    const snapshot = JSON.stringify(state, null, 2);
    const next = this.queue.then(() => this.write(snapshot));
    this.queue = next.catch(() => {});
    return next;
  }

  private async write(snapshot: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, snapshot, { mode: 0o600 });
      if (process.platform !== 'win32') await chmod(tmp, 0o600);
      await rename(tmp, this.path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }
}

/** For tests and the demo. Round-trips through JSON so non-serializable values fail early. */
export class MemoryStateStore implements StateStore {
  saved: string | null = null;
  saves = 0;

  async load(vault: Address): Promise<WatcherState> {
    if (this.saved === null) return emptyState(vault);
    return validateState(JSON.parse(this.saved), vault, 'memory');
  }

  async save(state: WatcherState): Promise<void> {
    this.saved = JSON.stringify(state);
    this.saves += 1;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateState(value: unknown, vault: Address, where: string): WatcherState {
  if (!isPlainObject(value)) throw new StateError(`${where}: state is not an object`);
  const state = value as Partial<WatcherState>;
  if (state.version !== STATE_VERSION) throw new StateError(`${where}: unsupported state version ${String(state.version)}`);
  if (state.vault !== vault) {
    throw new StateError(`${where}: state belongs to vault ${String(state.vault)}, not ${vault}; use another DATA_DIR`);
  }
  const ok =
    (state.cursor === null ||
      (isPlainObject(state.cursor) &&
        Number.isSafeInteger(state.cursor.lastBlock) &&
        (state.cursor.lastBlock as number) >= 0)) &&
    Number.isSafeInteger(state.telegramOffset) &&
    (state.telegramOffset as number) >= 0 &&
    Array.isArray(state.processedEvents) &&
    isPlainObject(state.history) &&
    Array.isArray(state.history.knownRecipients) &&
    isPlainObject(state.history.pastAmounts) &&
    Array.isArray(state.history.recentRequestTimes) &&
    Array.isArray(state.history.settingsChanges) &&
    isPlainObject(state.alerts) &&
    isPlainObject(state.forwardedSecurityAlerts);
  if (!ok) throw new StateError(`${where}: state file is missing fields; fix or move it away`);
  return state as WatcherState;
}

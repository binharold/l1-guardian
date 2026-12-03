/**
 * Persistent watcher state: the chain cursor, the history the risk engine learns from and the
 * alerts sent so far. Stored as one JSON file, written atomically (temp file + rename) with
 * owner-only permissions. A corrupted or foreign file stops the watcher instead of being reset,
 * because silently starting over would forget which recipients are known.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Cursor } from '../chain/adapter.js';
import type { AlertView } from '../notify/messages.js';
import type { MessageRef } from '../notify/notifier.js';
import type { Address, SettingsChangeRecord } from '../types.js';

export const STATE_VERSION = 1;

/** JSON form of `RiskHistory`: bigints as decimal strings. */
export interface StoredHistory {
  knownRecipients: Address[];
  /** Executed amounts per token, oldest first. */
  pastAmounts: Record<Address, string[]>;
  recentRequestTimes: number[];
  settingsChanges: SettingsChangeRecord[];
}

/** The inputs a transfer was scored with, kept while it is pending so it can be re-scored. */
export interface StoredRiskInput {
  requestedAt: number;
  vaultBalance: string | null;
  history: StoredHistory;
}

export interface AlertRecord {
  id: string;
  view: AlertView;
  message?: MessageRef;
  createdAt: number;
  reminderSent?: boolean;
  risk?: StoredRiskInput;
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
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, snapshot, { mode: 0o600 });
    await rename(tmp, this.path);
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

function validateState(value: unknown, vault: Address, where: string): WatcherState {
  if (typeof value !== 'object' || value === null) throw new StateError(`${where}: state is not an object`);
  const state = value as Partial<WatcherState>;
  if (state.version !== STATE_VERSION) throw new StateError(`${where}: unsupported state version ${String(state.version)}`);
  if (state.vault !== vault) {
    throw new StateError(`${where}: state belongs to vault ${String(state.vault)}, not ${vault}; use another DATA_DIR`);
  }
  const ok =
    (state.cursor === null || (typeof state.cursor === 'object' && Number.isInteger(state.cursor?.lastBlock))) &&
    Number.isInteger(state.telegramOffset) &&
    Array.isArray(state.processedEvents) &&
    typeof state.history === 'object' &&
    state.history !== null &&
    Array.isArray(state.history.knownRecipients) &&
    typeof state.history.pastAmounts === 'object' &&
    Array.isArray(state.history.recentRequestTimes) &&
    Array.isArray(state.history.settingsChanges) &&
    typeof state.alerts === 'object' &&
    state.alerts !== null &&
    typeof state.forwardedSecurityAlerts === 'object' &&
    state.forwardedSecurityAlerts !== null;
  if (!ok) throw new StateError(`${where}: state file is missing fields; fix or move it away`);
  return state as WatcherState;
}

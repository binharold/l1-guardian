/**
 * What the watcher remembers about past activity, and how it becomes risk-engine input.
 * Only *executed* transfers teach the watcher a recipient: pressing "It was me" never does.
 */
import type { RiskHistory } from '../risk/engine.js';
import type { Address, SettingsChangeKind } from '../types.js';
import type { StoredHistory } from './store.js';

const MAX_AMOUNTS_PER_TOKEN = 100;
const MAX_REQUEST_TIMES = 200;
const MAX_SETTINGS_CHANGES = 50;
const MAX_PROCESSED_EVENTS = 5_000;

export function toRiskHistory(stored: StoredHistory, token: Address): RiskHistory {
  return {
    knownRecipients: new Set(stored.knownRecipients),
    pastAmounts: (stored.pastAmounts[token] ?? []).map((amount) => BigInt(amount)),
    recentRequestTimes: [...stored.recentRequestTimes],
    settingsChanges: [...stored.settingsChanges],
  };
}

export function cloneHistory(stored: StoredHistory): StoredHistory {
  return JSON.parse(JSON.stringify(stored)) as StoredHistory;
}

export function recordRequest(history: StoredHistory, at: number): void {
  history.recentRequestTimes.push(at);
  trimFront(history.recentRequestTimes, MAX_REQUEST_TIMES);
}

export function recordExecution(history: StoredHistory, token: Address, to: Address, amount: bigint): void {
  if (!history.knownRecipients.includes(to)) history.knownRecipients.push(to);
  const amounts = (history.pastAmounts[token] ??= []);
  amounts.push(amount.toString());
  trimFront(amounts, MAX_AMOUNTS_PER_TOKEN);
}

export function recordSettingsChange(history: StoredHistory, kind: SettingsChangeKind, at: number): void {
  history.settingsChanges.push({ kind, at });
  trimFront(history.settingsChanges, MAX_SETTINGS_CHANGES);
}

export function markProcessed(processed: string[], key: string): void {
  processed.push(key);
  trimFront(processed, MAX_PROCESSED_EVENTS);
}

function trimFront<T>(list: T[], max: number): void {
  if (list.length > max) list.splice(0, list.length - max);
}

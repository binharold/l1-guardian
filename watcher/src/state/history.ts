/**
 * What the watcher remembers about past activity, and how it becomes risk-engine input.
 * Only *executed* transfers teach the watcher a recipient: pressing "It was me" never does.
 */
import type { RiskHistory } from '../risk/engine.js';
import type { Address, SettingsChangeKind } from '../types.js';
import type { StoredHistory } from './store.js';

const MAX_AMOUNTS_PER_TOKEN = 100;
const MAX_RECENT_EXECUTIONS = 200;
const MAX_REQUEST_TIMES = 200;
const MAX_SETTINGS_CHANGES = 50;
const MAX_PROCESSED_EVENTS = 5_000;
const DEFAULT_OUTFLOW_WINDOW_SECONDS = 24 * 3_600;

export function toRiskHistory(
  stored: StoredHistory,
  token: Address,
  now?: number,
  outflowWindowSeconds = DEFAULT_OUTFLOW_WINDOW_SECONDS,
): RiskHistory {
  const recipientMaxAmounts = new Map<Address, bigint>();
  const prefix = `${token}:`;
  for (const [key, amount] of Object.entries(stored.recipientMaxAmounts ?? {})) {
    if (key.startsWith(prefix)) {
      recipientMaxAmounts.set(key.slice(prefix.length), BigInt(amount));
    }
  }
  let recentExecutedSameTokenAmount = 0n;
  if (now !== undefined && stored.recentExecutions) {
    const since = now - outflowWindowSeconds;
    for (const exec of stored.recentExecutions) {
      if (exec.token === token && exec.at > since && exec.at <= now) {
        recentExecutedSameTokenAmount += BigInt(exec.amount);
      }
    }
  }
  const recipientFirstSeenAt = new Map<Address, number>();
  for (const [addr, firstAt] of Object.entries(stored.recipientFirstSeenAt ?? {})) {
    recipientFirstSeenAt.set(addr, firstAt);
  }
  return {
    knownRecipients: new Set(stored.knownRecipients),
    recipientFirstSeenAt,
    recipientMaxAmounts,
    pastAmounts: (stored.pastAmounts[token] ?? []).map((amount) => BigInt(amount)),
    recentExecutedSameTokenAmount,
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

export function recordExecution(
  history: StoredHistory,
  token: Address,
  to: Address,
  amount: bigint,
  at?: number,
): void {
  if (!history.knownRecipients.includes(to)) history.knownRecipients.push(to);
  const amounts = (history.pastAmounts[token] ??= []);
  amounts.push(amount.toString());
  trimFront(amounts, MAX_AMOUNTS_PER_TOKEN);

  const maxMap = (history.recipientMaxAmounts ??= {});
  const key = `${token}:${to}`;
  const prev = maxMap[key] !== undefined ? BigInt(maxMap[key]) : 0n;
  if (amount > prev) maxMap[key] = amount.toString();

  if (at !== undefined) {
    const firstSeen = (history.recipientFirstSeenAt ??= {});
    if (firstSeen[to] === undefined || at < firstSeen[to]) firstSeen[to] = at;
    const execs = (history.recentExecutions ??= []);
    execs.push({ token, to, amount: amount.toString(), at });
    trimFront(execs, MAX_RECENT_EXECUTIONS);
  }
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

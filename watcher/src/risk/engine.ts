/**
 * Risk engine: pure functions only. Same input, same output; no I/O, no clock, no randomness,
 * and no language model anywhere near it. Every point added to a score comes with a typed
 * reason, so each decision can be explained (and audited) after the fact.
 */
import type { Address, SettingsChangeKind, SettingsChangeRecord } from '../types.js';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type AlertSeverity = 'low' | 'medium' | 'high' | 'critical';

export type RiskReason =
  | { code: 'NEW_RECIPIENT'; points: number }
  | { code: 'AMOUNT_SPIKE'; points: number; ratio: number; median: bigint }
  | { code: 'BALANCE_SHARE'; points: number; percent: number; cumulative?: boolean }
  | { code: 'UNUSUAL_HOUR'; points: number; hour: number; timeZone: string }
  | { code: 'VELOCITY'; points: number; count: number; windowMinutes: number }
  | { code: 'FLAGGED_RECIPIENT'; points: number; team: string; alertId: string; severity: AlertSeverity }
  | { code: 'FLAGGED_TOKEN'; points: number; team: string; alertId: string; severity: AlertSeverity }
  | { code: 'RECENT_SETTINGS_CHANGE'; points: number; change: SettingsChangeKind; hoursAgo: number };

export type RiskCode = RiskReason['code'];

export interface RiskAssessment {
  /** 0..100 */
  score: number;
  level: RiskLevel;
  /** Highest contribution first. Empty means nothing looked unusual. */
  reasons: RiskReason[];
}

export interface TransferFacts {
  id: bigint;
  token: Address;
  to: Address;
  amount: bigint;
  /** Unix seconds. */
  requestedAt: number;
}

export interface RiskHistory {
  /** Recipients of previously *executed* transfers. */
  knownRecipients: ReadonlySet<Address>;
  /** Executed amounts of the same token, oldest first. */
  pastAmounts: readonly bigint[];
  /** Timestamps of earlier transfer requests (not including this one). */
  recentRequestTimes: readonly number[];
  settingsChanges: readonly SettingsChangeRecord[];
}

/** A security-team alert that matched this transfer. */
export interface AlertHit {
  team: string;
  alertId: string;
  severity: AlertSeverity;
  field: 'recipient' | 'token';
}

/** Local hours considered normal activity: `start <= hour < end`; may wrap past midnight. */
export interface ActiveHours {
  start: number;
  end: number;
}

export interface RiskInput {
  transfer: TransferFacts;
  /** Vault balance of the token before this transfer; `null` when it could not be read. */
  vaultBalance: bigint | null;
  /** Total amount of other currently pending outgoing transfers of the same token (guards against split drains). */
  pendingSameTokenAmount?: bigint;
  history: RiskHistory;
  alertHits: readonly AlertHit[];
  timeZone: string;
  activeHours: ActiveHours;
}

export interface RiskConfig {
  points: {
    newRecipient: number;
    amountSpike: number;
    amountSpikeExtreme: number;
    balanceShareLarge: number;
    balanceShareNearlyAll: number;
    unusualHour: number;
    velocity: number;
    flaggedRecipient: number;
    flaggedToken: number;
    settingsChange: Record<SettingsChangeKind, number>;
  };
  /** Amount spike: needs this many past transfers before it says anything. */
  amountSpikeMinSamples: number;
  amountSpikeRatio: number;
  amountSpikeExtremeRatio: number;
  /** Shares of the vault balance, in percent. */
  balanceShareLargePercent: number;
  balanceShareNearlyAllPercent: number;
  velocityWindowSeconds: number;
  velocityCount: number;
  settingsLookbackSeconds: number;
}

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  points: {
    newRecipient: 25,
    amountSpike: 20,
    amountSpikeExtreme: 30,
    balanceShareLarge: 15,
    balanceShareNearlyAll: 30,
    unusualHour: 10,
    velocity: 15,
    flaggedRecipient: 60,
    flaggedToken: 20,
    settingsChange: { delay: 25, guardian: 30, escape: 35 },
  },
  amountSpikeMinSamples: 3,
  amountSpikeRatio: 3,
  amountSpikeExtremeRatio: 10,
  balanceShareLargePercent: 50,
  balanceShareNearlyAllPercent: 90,
  velocityWindowSeconds: 3_600,
  velocityCount: 3,
  settingsLookbackSeconds: 72 * 3_600,
};

export function assessTransfer(input: RiskInput, config: RiskConfig = DEFAULT_RISK_CONFIG): RiskAssessment {
  const reasons = [
    newRecipientSignal(input, config),
    amountSpikeSignal(input, config),
    balanceShareSignal(input, config),
    unusualHourSignal(input, config),
    velocitySignal(input, config),
    ...flaggedSignals(input, config),
    settingsChangeSignal(input, config),
  ].filter((reason): reason is RiskReason => reason !== null);

  reasons.sort((a, b) => b.points - a.points);
  const score = Math.min(100, reasons.reduce((sum, reason) => sum + reason.points, 0));
  return { score, level: levelForScore(score), reasons };
}

export function levelForScore(score: number): RiskLevel {
  if (score >= 75) return 'critical';
  if (score >= 50) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

export function newRecipientSignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  if (input.history.knownRecipients.has(input.transfer.to)) return null;
  return { code: 'NEW_RECIPIENT', points: config.points.newRecipient };
}

export function amountSpikeSignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  const samples = input.history.pastAmounts;
  if (samples.length < config.amountSpikeMinSamples) return null;
  const median = medianOf(samples);
  if (median === 0n) return null;
  // Ratio with two decimals, computed in integers.
  const ratio = Number((input.transfer.amount * 100n) / median) / 100;
  if (ratio >= config.amountSpikeExtremeRatio) {
    return { code: 'AMOUNT_SPIKE', points: config.points.amountSpikeExtreme, ratio, median };
  }
  if (ratio >= config.amountSpikeRatio) {
    return { code: 'AMOUNT_SPIKE', points: config.points.amountSpike, ratio, median };
  }
  return null;
}

export function balanceShareSignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  const balance = input.vaultBalance;
  if (balance === null || balance === 0n) return null;
  const singlePercent = Number((input.transfer.amount * 10_000n) / balance) / 100;
  const singlePoints = balanceSharePoints(singlePercent, config);

  const pending = input.pendingSameTokenAmount ?? 0n;
  if (pending > 0n) {
    const cumulativePercent = Number(((input.transfer.amount + pending) * 10_000n) / balance) / 100;
    const cumulativePoints = balanceSharePoints(cumulativePercent, config);
    if (cumulativePoints > singlePoints) {
      return { code: 'BALANCE_SHARE', points: cumulativePoints, percent: cumulativePercent, cumulative: true };
    }
  }
  if (singlePoints > 0) {
    return { code: 'BALANCE_SHARE', points: singlePoints, percent: singlePercent };
  }
  return null;
}

function balanceSharePoints(percent: number, config: RiskConfig): number {
  if (percent >= config.balanceShareNearlyAllPercent) return config.points.balanceShareNearlyAll;
  if (percent >= config.balanceShareLargePercent) return config.points.balanceShareLarge;
  return 0;
}

export function unusualHourSignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  const hour = localHour(input.transfer.requestedAt, input.timeZone);
  if (isActiveHour(hour, input.activeHours)) return null;
  return { code: 'UNUSUAL_HOUR', points: config.points.unusualHour, hour, timeZone: input.timeZone };
}

export function velocitySignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  const since = input.transfer.requestedAt - config.velocityWindowSeconds;
  const earlier = input.history.recentRequestTimes.filter(
    (t) => t > since && t <= input.transfer.requestedAt,
  ).length;
  const count = earlier + 1;
  if (count < config.velocityCount) return null;
  return {
    code: 'VELOCITY',
    points: config.points.velocity,
    count,
    windowMinutes: Math.round(config.velocityWindowSeconds / 60),
  };
}

export function flaggedSignals(input: RiskInput, config: RiskConfig): RiskReason[] {
  // One reason per field: the first matching alert is enough to explain it.
  const reasons: RiskReason[] = [];
  const recipientHit = input.alertHits.find((hit) => hit.field === 'recipient');
  if (recipientHit) {
    reasons.push({
      code: 'FLAGGED_RECIPIENT',
      points: config.points.flaggedRecipient,
      team: recipientHit.team,
      alertId: recipientHit.alertId,
      severity: recipientHit.severity,
    });
  }
  const tokenHit = input.alertHits.find((hit) => hit.field === 'token');
  if (tokenHit) {
    reasons.push({
      code: 'FLAGGED_TOKEN',
      points: config.points.flaggedToken,
      team: tokenHit.team,
      alertId: tokenHit.alertId,
      severity: tokenHit.severity,
    });
  }
  return reasons;
}

export function settingsChangeSignal(input: RiskInput, config: RiskConfig): RiskReason | null {
  const now = input.transfer.requestedAt;
  const recent = input.history.settingsChanges.filter(
    (change) => change.at <= now && now - change.at <= config.settingsLookbackSeconds,
  );
  if (recent.length === 0) return null;
  // The most alarming recent change explains the signal; they do not stack.
  const worst = recent.reduce((a, b) =>
    config.points.settingsChange[b.kind] > config.points.settingsChange[a.kind] ? b : a,
  );
  return {
    code: 'RECENT_SETTINGS_CHANGE',
    points: config.points.settingsChange[worst.kind],
    change: worst.kind,
    hoursAgo: Math.floor((now - worst.at) / 3_600),
  };
}

export function medianOf(values: readonly bigint[]): bigint {
  if (values.length === 0) throw new Error('median of empty list');
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as bigint;
  return ((sorted[mid - 1] as bigint) + (sorted[mid] as bigint)) / 2n;
}

/** Hour of day (0..23) of a unix timestamp in an IANA time zone. */
export function localHour(unixSeconds: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date(unixSeconds * 1_000));
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  if (!Number.isInteger(hour)) throw new Error(`cannot compute local hour in ${timeZone}`);
  return hour % 24;
}

export function isActiveHour(hour: number, active: ActiveHours): boolean {
  if (active.start === active.end) return true;
  if (active.start < active.end) return hour >= active.start && hour < active.end;
  return hour >= active.start || hour < active.end;
}

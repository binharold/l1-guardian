import type { RiskAssessment } from '../risk/engine.js';

export interface AutoCancelPolicy {
  /** Off unless the user explicitly opted in (`AUTO_CANCEL=true`). */
  enabled: boolean;
  /** Cancel when `score >= threshold`. */
  threshold: number;
}

export type AutoCancelDecision =
  | { cancel: true; why: 'score-at-or-above-threshold'; score: number; threshold: number }
  | {
      cancel: false;
      why: 'disabled' | 'no-guardian-key' | 'below-threshold' | 'dust-spam-guard';
      score: number;
      threshold: number;
    };

export interface DustGuardContext {
  amount: bigint;
  vaultBalance: bigint | null;
  /** Transfers below this share of vault balance (basis points, default 10 = 0.10%) skip auto-cancel unless flagged. */
  minShareBps?: number;
}

const DEFAULT_MIN_AUTO_CANCEL_SHARE_BPS = 10;

/**
 * The only place that decides an automatic cancellation. Its inputs are the rule engine's
 * assessment and the user's policy. Language-model output is deliberately not an input.
 */
export function decideAutoCancel(
  assessment: RiskAssessment,
  policy: AutoCancelPolicy,
  guardianAvailable: boolean,
  dust?: DustGuardContext,
): AutoCancelDecision {
  const base = { score: assessment.score, threshold: policy.threshold };
  if (!policy.enabled) return { cancel: false, why: 'disabled', ...base };
  if (!guardianAvailable) return { cancel: false, why: 'no-guardian-key', ...base };
  if (assessment.score < policy.threshold) {
    return { cancel: false, why: 'below-threshold', ...base };
  }
  // Protect the guardian account's gas STRK from 1-wei griefing floods.
  if (dust && dust.vaultBalance !== null && dust.vaultBalance > 0n) {
    const minBps = BigInt(dust.minShareBps ?? DEFAULT_MIN_AUTO_CANCEL_SHARE_BPS);
    const hasHighSignal = assessment.reasons.some(
      (r) => r.code === 'FLAGGED_RECIPIENT' || r.code === 'FLAGGED_TOKEN' || r.code === 'RECENT_SETTINGS_CHANGE',
    );
    if (!hasHighSignal && dust.amount * 10_000n < dust.vaultBalance * minBps) {
      return { cancel: false, why: 'dust-spam-guard', ...base };
    }
  }
  return { cancel: true, why: 'score-at-or-above-threshold', ...base };
}

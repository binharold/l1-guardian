import type { RiskAssessment } from '../risk/engine.js';

export interface AutoCancelPolicy {
  /** Off unless the user explicitly opted in (`AUTO_CANCEL=true`). */
  enabled: boolean;
  /** Cancel when `score >= threshold`. */
  threshold: number;
}

export type AutoCancelDecision =
  | { cancel: true; why: 'score-at-or-above-threshold'; score: number; threshold: number }
  | { cancel: false; why: 'disabled' | 'no-guardian-key' | 'below-threshold'; score: number; threshold: number };

/**
 * The only place that decides an automatic cancellation. Its inputs are the rule engine's
 * assessment and the user's policy. Language-model output is deliberately not an input.
 */
export function decideAutoCancel(
  assessment: RiskAssessment,
  policy: AutoCancelPolicy,
  guardianAvailable: boolean,
): AutoCancelDecision {
  const base = { score: assessment.score, threshold: policy.threshold };
  if (!policy.enabled) return { cancel: false, why: 'disabled', ...base };
  if (!guardianAvailable) return { cancel: false, why: 'no-guardian-key', ...base };
  if (assessment.score >= policy.threshold) {
    return { cancel: true, why: 'score-at-or-above-threshold', ...base };
  }
  return { cancel: false, why: 'below-threshold', ...base };
}

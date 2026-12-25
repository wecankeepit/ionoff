/**
 * Expected number of peer grades for a prompt: the synthesis gate fires once
 * this many grades have arrived. Pure, so it can be tested without Firebase.
 */

export interface ExpectedGradesInput {
  /** Number of AI responses to the prompt. */
  responseCount: number;
  /** sendConfig.txt: full round-robin grading (levels 2-4). */
  txtEnabled: boolean;
  /** sendConfig.selfGradeEnabled: system setting at send time. */
  selfGradeEnabled: boolean;
  /** sendConfig.instantJudging: a level 0 send. */
  instantJudging: boolean;
  /** Written by the backend before any grade at level 0: the judges used. */
  instantJudgePanel?: string[] | null;
  /** Written by the backend when the switch was off and the turn ran as level 1. */
  instantJudgingFallback?: boolean;
}

/**
 * Returns 0 when the count is not known yet. Callers treat 0 as "keep
 * waiting", never as "ready".
 *
 * Level 0: panel size × responses, and 0 (wait) until the backend has written
 * `instantJudgePanel` to the user message. If the backend ran the turn as level
 * 1 instead (`instantJudgingFallback`), the normal formula applies.
 */
export function computeExpectedGrades(input: ExpectedGradesInput): number {
  const N = input.responseCount;
  if (N === 0) return 0;

  if (input.instantJudging && !input.instantJudgingFallback) {
    const panel = input.instantJudgePanel;
    if (!Array.isArray(panel) || panel.length === 0) return 0;
    return panel.length * N;
  }

  if (input.txtEnabled) {
    // TxT mode: Each model grades all others (+ self if enabled)
    // Without self-grading: N × (N-1) grades
    // With self-grading: N × N grades
    return input.selfGradeEnabled ? N * N : N * (N - 1);
  }

  // Progressive mode: Calculate expected grades using triangle formula
  // Base formula without self-grading: 2N, 2N+2, or 2N+4
  // With self-grading: add N (one self-grade per grader) → 3N, 3N+2, or 3N+4
  const baseMultiplier = input.selfGradeEnabled ? 3 : 2;
  const remainder = N % 3;
  if (remainder === 0) return baseMultiplier * N;
  if (remainder === 1) return baseMultiplier * N + 4;
  return baseMultiplier * N + 2;
}

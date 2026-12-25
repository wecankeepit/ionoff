/**
 * Level 0 (instant judging) grade fields. Pure, so it is testable without Firebase.
 */

import type { RawGrade } from './localGradeProcessor';

/**
 * Level 0 (instant judging) fields for candidate `i` of a grading message.
 * Returns an empty object unless the message is from a decision-model judge,
 * so grades from levels 1-4 are untouched.
 */
export function extractDecisionFields(
  rawGradingData: any,
  i: number
): Partial<RawGrade> {
  if (rawGradingData?.judgeType !== 'decision') return {};

  const fields: Partial<RawGrade> = { judgeType: 'decision' };

  const score = rawGradingData.candidateDecisionScores?.[i];
  if (typeof score === 'number' && Number.isFinite(score)) {
    fields.decisionScore = score;
  }
  const probabilities = rawGradingData.candidateDecisionProbabilities?.[i];
  if (probabilities && typeof probabilities === 'object') {
    fields.decisionProbabilities = probabilities;
  }
  const confidence = rawGradingData.candidateDecisionConfidences?.[i];
  if (typeof confidence === 'number' || confidence === null) {
    fields.decisionConfidence = confidence;
  }
  return fields;
}

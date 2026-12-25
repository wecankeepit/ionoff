import { extractDecisionFields } from './decisionGrades';

describe('extractDecisionFields', () => {
  const raw = {
    judgeType: 'decision',
    candidateDecisionScores: [3.4, 2.1],
    candidateDecisionProbabilities: [
      { '0': 0, '1': 0.05, '2': 0.1, '3': 0.6, '4': 0.25 },
      { '0': 0.1, '1': 0.5, '2': 0.3, '3': 0.1, '4': 0 },
    ],
    candidateDecisionConfidences: [0.8, null],
  };

  it('maps per-candidate decision fields by index', () => {
    expect(extractDecisionFields(raw, 0)).toEqual({
      judgeType: 'decision',
      decisionScore: 3.4,
      decisionProbabilities: raw.candidateDecisionProbabilities[0],
      decisionConfidence: 0.8,
    });
    expect(extractDecisionFields(raw, 1)).toMatchObject({
      judgeType: 'decision',
      decisionScore: 2.1,
      decisionConfidence: null,
    });
  });
  it('leaves a missing field out rather than writing undefined', () => {
    const fields = extractDecisionFields({ judgeType: 'decision', candidateDecisionScores: [1] }, 0);
    expect(fields).toEqual({ judgeType: 'decision', decisionScore: 1 });
    expect('decisionProbabilities' in fields).toBe(false);
    expect('decisionConfidence' in fields).toBe(false);
  });
  it('returns nothing for peer grading messages, with or without stray fields', () => {
    expect(extractDecisionFields({ extractedGrades: {} }, 0)).toEqual({});
    expect(extractDecisionFields({ candidateDecisionScores: [3] }, 0)).toEqual({});
    expect(extractDecisionFields({ judgeType: 'peer', candidateDecisionScores: [3] }, 0)).toEqual({});
    expect(extractDecisionFields(undefined, 0)).toEqual({});
  });
  it('ignores a non-finite score', () => {
    expect(extractDecisionFields({ judgeType: 'decision', candidateDecisionScores: [NaN] }, 0)).toEqual({
      judgeType: 'decision',
    });
  });
});

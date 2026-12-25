import { computeExpectedGrades, ExpectedGradesInput } from './expectedGrades';

const base: ExpectedGradesInput = {
  responseCount: 3,
  txtEnabled: false,
  selfGradeEnabled: false,
  instantJudging: false,
};
const expected = (over: Partial<ExpectedGradesInput>) => computeExpectedGrades({ ...base, ...over });

describe('expected grades, levels 1-4 (unchanged)', () => {
  it('progressive (level 1) uses the triangle formula', () => {
    expect(expected({ responseCount: 3 })).toBe(6); // 2N
    expect(expected({ responseCount: 4 })).toBe(12); // 2N + 4
    expect(expected({ responseCount: 5 })).toBe(12); // 2N + 2
  });
  it('progressive with self-grading adds N', () => {
    expect(expected({ responseCount: 3, selfGradeEnabled: true })).toBe(9);
  });
  it('txt (levels 2-4) is N x (N-1), or N x N with self-grading', () => {
    expect(expected({ responseCount: 4, txtEnabled: true })).toBe(12);
    expect(expected({ responseCount: 4, txtEnabled: true, selfGradeEnabled: true })).toBe(16);
  });
  it('no responses means 0', () => {
    expect(expected({ responseCount: 0 })).toBe(0);
    expect(expected({ responseCount: 0, instantJudging: true, instantJudgePanel: ['a', 'b', 'c'] })).toBe(0);
  });
  it('level 0 fields on the message do not affect a non-level-0 turn', () => {
    expect(expected({ responseCount: 3, instantJudging: false, instantJudgePanel: ['a', 'b', 'c'] })).toBe(6);
  });
});

describe('expected grades, level 0', () => {
  const panel3 = ['google/gemini-decision-2', 'baseten/bison-1', 'typesafe/jev-1.16'];
  const panel5 = [...panel3, 'liquid/d1.3-ultra', 'nace-ai/drex-max-v2'];

  it('is panel size x responses for a 3-judge panel', () => {
    expect(expected({ instantJudging: true, responseCount: 3, instantJudgePanel: panel3 })).toBe(9);
    expect(expected({ instantJudging: true, responseCount: 2, instantJudgePanel: panel3 })).toBe(6);
  });
  it('is panel size x responses for a 5-judge panel', () => {
    expect(expected({ instantJudging: true, responseCount: 4, instantJudgePanel: panel5 })).toBe(20);
    expect(expected({ instantJudging: true, responseCount: 10, instantJudgePanel: panel5 })).toBe(50);
  });
  it('uses the panel actually written, not the size the AI count implies', () => {
    // 3 AIs would imply 3 judges, but the backend wrote 5
    expect(expected({ instantJudging: true, responseCount: 3, instantJudgePanel: panel5 })).toBe(15);
  });
  it('waits (0) while the backend has not written the panel yet', () => {
    expect(expected({ instantJudging: true, responseCount: 3 })).toBe(0);
    expect(expected({ instantJudging: true, responseCount: 3, instantJudgePanel: undefined })).toBe(0);
    expect(expected({ instantJudging: true, responseCount: 3, instantJudgePanel: null })).toBe(0);
  });
  it('waits (0) on an empty panel rather than declaring it complete', () => {
    expect(expected({ instantJudging: true, responseCount: 3, instantJudgePanel: [] })).toBe(0);
  });
  it('uses the level 1 formula when the backend fell back', () => {
    expect(
      expected({ instantJudging: true, responseCount: 3, instantJudgingFallback: true })
    ).toBe(6);
    // even if a panel were present
    expect(
      expected({
        instantJudging: true,
        responseCount: 4,
        instantJudgingFallback: true,
        instantJudgePanel: panel3,
      })
    ).toBe(12);
  });
});

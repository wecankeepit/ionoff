/**
 * Frontend copy of the Balinski–Laraki regression vectors. The canonical
 * list, plus the byte-identity check between the two copies of
 * majorityJudgment.ts, is in scripts/test-majority-judgment.js.
 */
import {
  compareMajorityJudgment,
  countsFromGrades,
  emptyCounts,
  formatMajorityGrade,
  majorityGauge,
  majorityGrade,
  majorityValue,
  normalizeGrade,
} from './majorityJudgment';
import {
  compareMajorityJudgments,
  compareMajorityJudgmentsWithDecisionTieBreak,
  meanDecisionScore,
} from './majorityJudgmentService';
// gradeDescriptionsService initialises Firebase on import, so its one-line
// wrapper resolveTestRetestGrades is exercised only via the core it calls.

const C = (s: string) => countsFromGrades(s.split(''));
const cmp = (x: string, y: string) => Math.sign(compareMajorityJudgment(C(x), C(y)));

describe('majority grade', () => {
  it('odd count takes the middle', () => expect(majorityGrade(C('ABC'))).toBe('B'));
  it('even count takes the LOWER middle, never a blend', () => {
    expect(majorityGrade(C('AC'))).toBe('C');
    expect(majorityGrade(C('AB'))).toBe('B');
    expect(majorityGrade(C('AABB'))).toBe('B');
    expect(majorityGrade(C('AAAB'))).toBe('A');
  });
  it('is the highest grade a strict majority gives or better', () => {
    expect(majorityGrade(C('AAABBF'))).toBe('B');
  });
  it('is null for no grades', () => expect(majorityGrade(emptyCounts())).toBeNull());
  it('normalises case, suffixes and legacy blends', () => {
    expect(normalizeGrade(' b+ ')).toBe('B');
    expect(normalizeGrade('A/C')).toBe('C');
    expect(normalizeGrade('N/A')).toBeNull();
  });
});

describe('stacking', () => {
  it('BB beats AC', () => {
    expect(cmp('BB', 'AC')).toBe(-1);
    expect(cmp('AC', 'BB')).toBe(1);
  });
  it('old K3 inversions are gone', () => {
    expect(cmp('CC', 'BD')).toBe(-1);
    expect(cmp('CC', 'BF')).toBe(-1);
  });
  it('majority value decides equal electorates', () => {
    expect(majorityValue(C('CAB'))).toEqual(['B', 'C', 'A']);
    expect(majorityValue(C('AABB'))).toEqual(['B', 'A', 'B', 'A']);
    expect(cmp('BBB', 'ABC')).toBe(-1);
    expect(cmp('AABB', 'ABBC')).toBe(-1);
    expect(cmp('ABC', 'CBA')).toBe(0);
  });
  it('majority gauge decides unequal electorates', () => {
    expect(majorityGauge(C('AABBBCF'))).toMatchObject({ grade: 'B', p: 2, q: 2, sign: '' });
    expect(cmp('ABB', 'BBBB')).toBe(-1);
    expect(cmp('BBBB', 'BBC')).toBe(-1);
    expect(cmp('AAB', 'ABBBB')).toBe(-1);
    expect(cmp('BBC', 'BBBBCCC')).toBe(-1);
    expect(cmp('ABC', 'AABBCC')).toBe(1); // gauges tie, continuation favours the larger electorate
    expect(cmp('B', 'BB')).toBe(1);
    expect(cmp('BB', 'BB')).toBe(0);
  });
  it('is antisymmetric', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const mk = () => { const k = 1 + Math.floor(rnd() * 8); let s = ''; for (let j = 0; j < k; j++) s += 'ABCDF'[Math.floor(rnd() * 5)]; return s; };
    for (let i = 0; i < 1000; i++) { const x = mk(), y = mk(); expect(cmp(x, y) === -cmp(y, x)).toBe(true); } // === so 0 equals -0
  });
});

describe('service wrappers', () => {
  const m = (s: string, lie?: string) => ({
    medianGrade: (lie ?? majorityGrade(C(s)) ?? 'C') as any,
    gradeCounts: C(s),
    judgmentsNumber: s.length,
    promptsNumber: 1,
  });
  it('compareMajorityJudgments ranks BB above AC', () => {
    expect(compareMajorityJudgments(m('BB'), m('AC'))).toBeLessThan(0);
  });
  it('ignores a stale blended medianGrade when counts exist', () => {
    expect(compareMajorityJudgments(m('BB', 'F'), m('AC', 'A/C'))).toBeLessThan(0);
  });
  it('a grader\'s repeated grades collapse to their majority grade', () => {
    expect(majorityGrade(countsFromGrades(['A', 'C']))).toBe('C');
    expect(majorityGrade(countsFromGrades(['D', 'B', 'A']))).toBe('B');
    expect(majorityGrade(countsFromGrades([]))).toBeNull();
  });
  it('formats gauge signs', () => {
    expect(formatMajorityGrade(C('AABBB'))).toBe('B+');
    expect(formatMajorityGrade(C('BBBCF'))).toBe('B-');
  });
});

describe('level 0 panels: 3 and 5 judges', () => {
  // One candidate's grades from a panel: one letter per judge.
  it('a 3-judge panel takes the middle grade', () => {
    expect(majorityGrade(C('ABB'))).toBe('B');
    expect(majorityGrade(C('AAC'))).toBe('A');
    expect(majorityGrade(C('ACF'))).toBe('C');
  });
  it('a 5-judge panel takes the middle grade', () => {
    expect(majorityGrade(C('AABBF'))).toBe('B');
    expect(majorityGrade(C('AAABF'))).toBe('A');
    expect(majorityGrade(C('ABCDF'))).toBe('C');
  });
  it('odd panels never need the lower-middle rule', () => {
    for (const panel of ['ABB', 'BBB', 'ACF', 'AABBF', 'BCCDD']) {
      expect(panel.length % 2).toBe(1);
      expect(majorityGrade(C(panel))).not.toBeNull();
    }
  });
  it('ranks 3-judge candidates by majority judgment', () => {
    expect(cmp('BBB', 'ABC')).toBe(-1); // same median, higher majority value
    expect(cmp('ABB', 'BBC')).toBe(-1);
    expect(cmp('ACC', 'BBC')).toBe(1);
  });
  it('ranks 5-judge candidates by majority judgment', () => {
    expect(cmp('AABBB', 'ABBBC')).toBe(-1);
    expect(cmp('BBBBF', 'BBCCC')).toBe(-1); // median B beats median C
    expect(cmp('AABCC', 'BBBBF')).toBe(-1); // same median: 2 above and 2 below beats 0 above and 1 below
  });
  it('panels cluster at B, so letter ties are common: identical panels tie', () => {
    expect(cmp('BBB', 'BBB')).toBe(0);
    expect(cmp('ABB', 'BBA')).toBe(0);
    expect(cmp('AABBB', 'BBBAA')).toBe(0);
  });
});

describe('level 0 tie-break by mean decision score', () => {
  const mjOf = (s: string) => ({
    medianGrade: (majorityGrade(C(s)) ?? 'C') as any,
    gradeCounts: C(s),
    judgmentsNumber: s.length,
    promptsNumber: 1,
  });
  const decision = (score?: number, judgeType: string = 'decision') => ({ judgeType, decisionScore: score });

  it('meanDecisionScore averages decision grades only', () => {
    expect(meanDecisionScore([decision(3.2), decision(3.8), decision(3.5)])).toBeCloseTo(3.5);
    expect(meanDecisionScore([decision(4), { judgeType: undefined, decisionScore: 0 }])).toBe(4);
  });
  it('meanDecisionScore ignores missing and non-finite scores', () => {
    expect(meanDecisionScore([decision(undefined), decision(NaN), decision(2)])).toBe(2);
  });
  it('meanDecisionScore is null when there is nothing to average', () => {
    expect(meanDecisionScore([])).toBeNull();
    expect(meanDecisionScore([decision(undefined)])).toBeNull();
    expect(meanDecisionScore([{ judgeType: undefined, decisionScore: 3 }])).toBeNull();
  });
  it('a score of 0 is a score, not "missing"', () => {
    expect(meanDecisionScore([decision(0), decision(0)])).toBe(0);
  });

  it('breaks a 3-judge tie: higher mean score ranks first', () => {
    const a = mjOf('BBB');
    const b = mjOf('BBB');
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, 3.4, 3.1)).toBeLessThan(0);
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, 3.1, 3.4)).toBeGreaterThan(0);
  });
  it('breaks a 5-judge tie by mean score', () => {
    const a = mjOf('ABBBC');
    const b = mjOf('BBBAC');
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, 2.9, 3.3)).toBeGreaterThan(0);
  });
  it('never overrides majority judgment, even with a much higher score', () => {
    expect(compareMajorityJudgmentsWithDecisionTieBreak(mjOf('BBB'), mjOf('ACC'), 0.1, 4.9)).toBeLessThan(0);
    expect(compareMajorityJudgmentsWithDecisionTieBreak(mjOf('ACC'), mjOf('BBB'), 4.9, 0.1)).toBeGreaterThan(0);
  });
  it('equal scores stay tied', () => {
    expect(compareMajorityJudgmentsWithDecisionTieBreak(mjOf('BBB'), mjOf('BBB'), 3, 3)).toBe(0);
  });
  it('falls back to the ordinary comparison when a score is missing', () => {
    const a = mjOf('BBB');
    const b = mjOf('BBB');
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, null, 3)).toBe(compareMajorityJudgments(a, b));
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, 3, null)).toBe(compareMajorityJudgments(a, b));
    expect(compareMajorityJudgmentsWithDecisionTieBreak(a, b, null, null)).toBe(compareMajorityJudgments(a, b));
  });
  it('sorts a panel of three candidates: letters first, scores inside ties', () => {
    const cands = [
      { id: 'x', mj: mjOf('BBB'), score: 3.0 },
      { id: 'y', mj: mjOf('AAB'), score: 2.0 }, // best letters despite the lowest score
      { id: 'z', mj: mjOf('BBB'), score: 3.6 },
    ];
    cands.sort((p, q) => compareMajorityJudgmentsWithDecisionTieBreak(p.mj, q.mj, p.score, q.score));
    expect(cands.map(c => c.id)).toEqual(['y', 'z', 'x']);
  });
});

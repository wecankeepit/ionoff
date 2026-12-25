/**
 * Grading algorithms — thin compatibility wrappers over ./majorityJudgment.
 *
 * Every function here delegates to the single Balinski–Laraki
 * implementation in majorityJudgment.ts. The signatures are kept so that
 * existing call sites in index.ts, majorityJudgmentUtils.ts,
 * gradeAggregationTriggers.ts and conversationSearch.ts do not change.
 *
 * What changed (2026-09-15): a median over an even number of grades used to
 * return a blend such as "A/C", and K3 ranked blends *above* the letter
 * they should have collapsed to (A/C above B). Majority judgment defines the
 * majority grade as the lower of the two middle grades, so medians are now
 * always single letters and candidates are stacked by the majority ranking.
 * The `gradeRankings` (K3) parameters below are accepted for compatibility
 * and ignored: the order A > B > C > D > F is intrinsic to the grade scale
 * and is not configurable.
 */

import {
  GradeCounts as CoreGradeCounts,
  compareMajorityJudgment,
  countsFromGrades,
  majorityGrade,
  normalizeGrade,
  totalCount,
} from "./majorityJudgment";

/**
 * Grade type. Medians produced by this module are always single letters;
 * the blend members remain only so that legacy stored values still
 * type-check while they are being migrated.
 */
export type Grade = "A" | "B" | "C" | "D" | "F" | "A/B" | "B/C" | "C/D" | "D/F";

export type GradeCounts = CoreGradeCounts;

/** Default when a caller asks for a median of nothing (legacy behaviour). */
const EMPTY_DEFAULT: Grade = "C";

/**
 * Build grade counts from grade strings. Legacy blends like "A/C" count as
 * their majority grade (the lower letter), "+"/"-" suffixes are stripped,
 * and anything that is not a grade is ignored.
 * @param {string[]} grades - Array of grade strings
 * @return {GradeCounts} Counts per letter
 */
export function buildGradeCounts(grades: string[]): GradeCounts {
  return countsFromGrades(grades);
}

/**
 * Majority grade of a list of grades (lower-middle for even counts).
 * @param {string[]} grades - Array of grade strings
 * @return {Grade} Majority grade, or "C" if there are no valid grades
 */
export function calculateMedianFromGrades(grades: string[]): Grade {
  return majorityGrade(countsFromGrades(grades)) ?? EMPTY_DEFAULT;
}

/**
 * Majority grade from counts. O(1). The `total` parameter is accepted for
 * compatibility; the counts themselves are authoritative.
 * @param {GradeCounts} counts - Grade counts
 * @param {number} _total - Ignored
 * @return {Grade} Majority grade, or "C" if there are no grades
 */
export function calculateMedianFromCounts(
  counts: GradeCounts,
  _total?: number
): Grade {
  return majorityGrade(counts) ?? EMPTY_DEFAULT;
}

/**
 * Convert grade to numeric value for display purposes only.
 * @param {string} grade - Grade string
 * @return {number} Numeric representation
 */
export function gradeToNumericDisplay(grade: string): number {
  const gradeMap: {[key: string]: number} = {
    "A": 5, "B": 4, "C": 3, "D": 2, "F": 1,
    "A/B": 4.5, "B/C": 3.5, "C/D": 2.5, "D/F": 1.5,
  };
  return gradeMap[grade] || 3;
}

/**
 * Majority-ranking tie-break between two candidates that share a majority
 * grade (majority value for equal electorates, majority gauge otherwise).
 * @param {GradeCounts} countsA - Grade counts for option A
 * @param {GradeCounts} countsB - Grade counts for option B
 * @param {Grade} _medianGrade - Unused, kept for API compatibility
 * @param {Record<string, number>} _gradeRankings - Unused (see header)
 * @return {number} Positive if A > B, negative if B > A, 0 if tied
 */
export function balinskiGaugeTieBreaker(
  countsA: GradeCounts,
  countsB: GradeCounts,
  _medianGrade?: Grade,
  _gradeRankings?: Record<string, number>
): number {
  return -compareMajorityJudgment(countsA, countsB);
}

/** Counts for a response, from its stored counts or its raw grade list. */
function countsOf(r: {
  medianGrade?: Grade | string;
  gradeCounts?: GradeCounts;
  gradesReceived?: Array<{grade?: string}>;
}): GradeCounts {
  if (r.gradeCounts && totalCount(r.gradeCounts) > 0) return r.gradeCounts;
  if (r.gradesReceived && r.gradesReceived.length > 0) {
    return countsFromGrades(r.gradesReceived.map((g) => g.grade));
  }
  // Only a median is known: treat it as a single grade at that letter.
  const c = countsFromGrades([]);
  const l = normalizeGrade(r.medianGrade);
  if (l) c[l] = 1;
  return c;
}

/**
 * Compare two responses by their grade distributions.
 * Cascade: majority grade → majority ranking → number of grades → tie.
 * @param {any} responseA - First response with grades
 * @param {any} responseB - Second response with grades
 * @param {Record<string, number>} _gradeRankings - Unused (see header)
 * @return {number} Positive if A > B, negative if B > A, 0 if tied
 */
export function compareResponsesByGrades(
  responseA: {
    medianGrade: Grade;
    gradeCounts: GradeCounts;
    gradesReceived: any[];
  },
  responseB: {
    medianGrade: Grade;
    gradeCounts: GradeCounts;
    gradesReceived: any[];
  },
  _gradeRankings?: Record<string, number>
): number {
  const mj = compareMajorityJudgment(countsOf(responseA), countsOf(responseB));
  if (mj !== 0) return -mj;

  // Outside majority judgment: more grades is weak evidence of more support.
  const nDiff =
    (responseA.gradesReceived?.length ?? 0) - (responseB.gradesReceived?.length ?? 0);
  if (nDiff !== 0) return nDiff;

  return 0;
}

/**
 * Majority judgment comparison for leaderboard sorting (best first).
 * @param {any} mjA - Majority judgment A
 * @param {any} mjB - Majority judgment B
 * @param {Record<string, number>} _gradeRankings - Unused (see header)
 * @return {number} Negative if A ranks higher, positive if B ranks higher
 */
export function compareMajorityJudgments(
  mjA: {medianGrade: Grade; gradeCounts: GradeCounts; N: number},
  mjB: {medianGrade: Grade; gradeCounts: GradeCounts; N: number},
  _gradeRankings?: Record<string, number>
): number {
  const mj = compareMajorityJudgment(countsOf(mjA), countsOf(mjB));
  if (mj !== 0) return mj;

  // Outside majority judgment: more grades wins.
  return mjB.N - mjA.N;
}

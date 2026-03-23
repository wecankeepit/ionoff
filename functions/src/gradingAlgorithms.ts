/**
 * Grading Algorithms - Single Source of Truth
 *
 * All grading calculations use alphabetical ordering of grades:
 * A < B < C < D < F
 *
 * NO numeric conversion - grades are ordinal values
 */

export type Grade = "A" | "B" | "C" | "D" | "F" | "A/B" | "B/C" | "C/D" | "D/F";

/**
 * Grade counts for efficient storage (scalable to millions of grades)
 */
export interface GradeCounts {
  A: number;
  B: number;
  C: number;
  D: number;
  F: number;
}

/**
 * Build grade counts from array of grade strings
 * @param {string[]} grades - Array of grade strings
 * @return {GradeCounts} Grade counts object
 */
export function buildGradeCounts(grades: string[]): GradeCounts {
  const counts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};

  // Filter out invalid grades before counting
  const validGrades = grades.filter((g) =>
    g && ["A", "B", "C", "D", "F", "A/B", "B/C", "C/D", "D/F"].includes(g)
  );

  for (const grade of validGrades) {
    // Handle both single grades and blend grades
    const cleanGrade = grade.split("/")[0] as keyof GradeCounts;
    if (counts[cleanGrade] !== undefined) {
      counts[cleanGrade]++;
    }
  }

  return counts;
}

/**
 * Calculate median grade from array of grade strings
 * Uses alphabetical ordering: A < B < C < D < F
 * @param {string[]} grades - Array of grade strings
 * @return {Grade} Median grade (may be blend like "A/B")
 */
export function calculateMedianFromGrades(grades: string[]): Grade {
  // Filter out invalid grades (N/A, null, undefined, empty strings)
  const validGrades = grades.filter((g) =>
    g && ["A", "B", "C", "D", "F"].includes(g)
  );

  if (validGrades.length === 0) return "C";

  // Sort alphabetically (A < B < C < D < F)
  const sortedGrades = [...validGrades].sort();
  const total = sortedGrades.length;
  const mid = Math.floor(total / 2);

  if (total % 2 === 1) {
    // Odd: return middle element
    return sortedGrades[mid] as Grade;
  } else {
    // Even: blend two middle elements
    const leftGrade = sortedGrades[mid - 1];
    const rightGrade = sortedGrades[mid];

    if (leftGrade === rightGrade) {
      return leftGrade as Grade;
    } else {
      return `${leftGrade}/${rightGrade}` as Grade;
    }
  }
}

/**
 * Calculate median grade from counts
 * O(1) complexity - scalable to millions of grades
 * @param {GradeCounts} counts - Grade counts
 * @param {number} total - Total number of grades
 * @return {Grade} Median grade
 */
export function calculateMedianFromCounts(
  counts: GradeCounts,
  total: number
): Grade {
  if (total === 0) return "C";

  const grades: (keyof GradeCounts)[] = ["A", "B", "C", "D", "F"];
  const mid = Math.floor(total / 2);

  if (total % 2 === 1) {
    // Odd: find single middle element at position mid
    let cumulative = 0;
    for (const grade of grades) {
      cumulative += counts[grade];
      if (cumulative > mid) return grade as Grade;
    }
  } else {
    // Even: find two middle elements at positions (mid-1) and mid
    let cumulative = 0;
    let leftGrade = "";
    let rightGrade = "";

    for (const grade of grades) {
      const prevCumulative = cumulative;
      cumulative += counts[grade];

      // Check if left position (mid-1) is in this grade's range
      if (prevCumulative <= mid - 1 && mid - 1 < cumulative && !leftGrade) {
        leftGrade = grade;
      }

      // Check if right position (mid) is in this grade's range
      if (prevCumulative <= mid && mid < cumulative && !rightGrade) {
        rightGrade = grade;
      }

      if (leftGrade && rightGrade) break;
    }

    return (leftGrade === rightGrade ?
      leftGrade :
      `${leftGrade}/${rightGrade}`) as Grade;
  }

  return "F" as Grade; // Fallback
}

/**
 * Convert grade to numeric value for display purposes only
 * (Not used for calculations - only for human-readable display)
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
 * Balinski Gauge Tie-Breaking Algorithm (Sequential Removal Method)
 *
 * True Majority Judgment / Balinski method: sequentially remove median grades
 * and recompute until tie is broken.
 *
 * Algorithm:
 * 1. Both start with median m
 * 2. Remove one instance of m from each
 * 3. Recompute new median
 * 4. Compare new medians (better median wins)
 * 5. Repeat until tie broken or all grades exhausted
 *
 * Implementation using counts (efficient, no actual removal):
 * - Make working copies of counts
 * - Decrement median count for both
 * - Recompute median from new counts
 * - Compare
 *
 * Example: Both have median B
 * - Option 1: B|B|B → remove one B → B|B → median = B
 * - Option 2: C|A|B → remove one B → C|A → median = A/C
 * - B < A/C, so Option 1 wins (B is better)
 *
 * @param {GradeCounts} countsA - Grade counts for option A
 * @param {GradeCounts} countsB - Grade counts for option B
 * @param {Grade} _medianGrade - The median grade (unused, kept for API compat)
 * @param {Record<string, number>} gradeRankings - K3 rankings from Firestore
 * @return {number} Positive if A > B, negative if B > A, 0 if tied
 */
export function balinskiGaugeTieBreaker(
  countsA: GradeCounts,
  countsB: GradeCounts,
  _medianGrade: Grade,
  gradeRankings: Record<string, number>
): number {
  // K3 rankings must be passed in (loaded from Firestore majorityJudgmentWords)
  // NO hardcoded rankings - this ensures single source of truth

  // Create working copies to avoid mutating originals
  const workingA = {...countsA};
  const workingB = {...countsB};

  // Calculate total grades for each
  let totalA = Object.values(workingA).reduce((sum, count) => sum + count, 0);
  let totalB = Object.values(workingB).reduce((sum, count) => sum + count, 0);

  // Sequential removal loop (Balinski gauge algorithm)
  while (totalA > 0 && totalB > 0) {
    // Recompute medians
    const newMedianA = calculateMedianFromCounts(workingA, totalA);
    const newMedianB = calculateMedianFromCounts(workingB, totalB);

    // Compare new medians using K3 rankings
    const rankA = gradeRankings[newMedianA] || 9;
    const rankB = gradeRankings[newMedianB] || 9;

    if (rankA < rankB) return 1; // A is better (lower rank)
    if (rankA > rankB) return -1; // B is better (lower rank)

    // Still tied - remove one instance of median from each
    // Extract base median (handle blends like "B/C" -> "B")
    const baseMedianA = newMedianA.split("/")[0] as keyof GradeCounts;
    const baseMedianB = newMedianB.split("/")[0] as keyof GradeCounts;

    if (workingA[baseMedianA] > 0) {
      workingA[baseMedianA]--;
      totalA--;
    }
    if (workingB[baseMedianB] > 0) {
      workingB[baseMedianB]--;
      totalB--;
    }

    // If both are now empty, it's a tie
    if (totalA === 0 && totalB === 0) return 0;

    // Safety: if we can't remove any more, break
    if (totalA === 0 || totalB === 0) break;
  }

  // If one has more remaining grades, it wins
  if (totalA > totalB) return 1;
  if (totalB > totalA) return -1;

  // All grades exhausted and still tied
  return 0;
}

/**
 * Compare two responses by their grade distributions
 * Full cascade: median → Balinski gauge → total grades → tie
 *
 * @param {any} responseA - First response with grades
 * @param {any} responseB - Second response with grades
 * @param {Record<string, number>} gradeRankings - K3 rankings from Firestore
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
  gradeRankings: Record<string, number>
): number {
  // Step 1: Compare median grades using K3 ranking system from Firestore
  // K3 system: 1=best (A), 15=worst (F), lower number = better
  const rankA = gradeRankings[responseA.medianGrade] || 9;
  const rankB = gradeRankings[responseB.medianGrade] || 9;

  // A wins (better grade = lower rank)
  if (rankA < rankB) return 1;
  // B wins (better grade = lower rank)
  if (rankA > rankB) return -1;

  // Step 2: Medians tied - use Balinski gauge
  const balinskiResult = balinskiGaugeTieBreaker(
    responseA.gradeCounts,
    responseB.gradeCounts,
    responseA.medianGrade, // Both have same median
    gradeRankings
  );
  if (balinskiResult !== 0) return balinskiResult;

  // Step 3: Still tied - compare total number of grades
  const nDiff =
    responseA.gradesReceived.length - responseB.gradesReceived.length;
  if (nDiff !== 0) return nDiff;

  // Step 4: Perfect tie - will use originalIndex as final fallback
  return 0;
}

/**
 * Majority Judgment comparison for leaderboard sorting
 * @param {any} mjA - Majority judgment A
 * @param {any} mjB - Majority judgment B
 * @param {Record<string, number>} gradeRankings - K3 rankings from Firestore
 * @return {number} Comparison result for sorting
 */
export function compareMajorityJudgments(
  mjA: {medianGrade: Grade; gradeCounts: GradeCounts; N: number},
  mjB: {medianGrade: Grade; gradeCounts: GradeCounts; N: number},
  gradeRankings: Record<string, number>
): number {
  // Step 1: Compare median grades using K3 ranking system from Firestore
  // K3 system: 1=best (A), 15=worst (F), lower number = better
  const rankA = gradeRankings[mjA.medianGrade] || 9;
  const rankB = gradeRankings[mjB.medianGrade] || 9;

  if (rankA < rankB) return -1; // A better (lower rank = better)
  if (rankA > rankB) return 1; // B better

  // Step 2: Medians tied - use Balinski gauge
  const balinskiResult = balinskiGaugeTieBreaker(
    mjA.gradeCounts,
    mjB.gradeCounts,
    mjA.medianGrade, // Both have same median
    gradeRankings
  );
  // Negate for sort order
  if (balinskiResult !== 0) return -balinskiResult;

  // Step 3: Still tied - more grades wins
  return mjB.N - mjA.N;
}


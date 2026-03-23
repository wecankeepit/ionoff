/**
 * Majority Judgment Service
 * 
 * Implements majority judgment algorithm for aggregating grades across
 * multiple judgments. Uses median-based ranking with confidence interval
 * tie-breaking for statistical rigor.
 * 
 * GRADE SCALE (ordinal):
 * A   = 5 = super intelligent
 * A/B = 4.5 = almost super intelligent
 * B   = 4 = generally intelligent
 * B/C = 3.5 = almost generally intelligent
 * C   = 3 = artificially intelligent
 * C/D = 2.5 = almost artificially intelligent
 * D   = 2 = unintelligent
 * D/F = 1.5 = almost unintelligent
 * F   = 1 = failure
 */

export type Grade = 'A' | 'A/B' | 'B' | 'B/C' | 'C' | 'C/D' | 'D' | 'D/F' | 'F';

/**
 * Grade counts for scalable Balinski gauge computation
 */
export interface GradeCounts {
  A: number;
  B: number;
  C: number;
  D: number;
  F: number;
}

/**
 * Simplified Majority Judgment interface (matches backend schema)
 * Backend stores only essential fields for alphabetical median calculation
 */
export interface MajorityJudgment {
  medianGrade: Grade; // Median grade (e.g., "B" or "A/B")
  judgmentsNumber: number; // Number of grades/judgments contributing to this judgment
  promptsNumber: number; // Number of unique user prompts
  gradeCounts: GradeCounts; // Aggregated counts for Balinski gauge tie-breaking
  gradeDistribution?: string[]; // DEPRECATED: Legacy array format (for backward compatibility)
}

/**
 * @deprecated Old complex schema - kept for backward compatibility
 * Backend no longer calculates these fields
 */
export interface MajorityJudgmentLegacy {
  medianGrade: Grade;
  medianValue: number;
  numJudgments: number;
  proportion: number;
  confidenceInterval: [number, number];
  lowerBound: number;
  gradeDistribution: Record<Grade, number>;
  description: string;
}

/**
 * Convert letter grade to numerical value
 */
export function gradeToValue(grade: string): number {
  const normalized = grade.trim().toUpperCase();
  
  // Handle various formats
  const gradeMap: Record<string, number> = {
    'A': 5,
    'A/B': 4.5,
    'A-': 4.5,  // Alternative format
    'B+': 4.5,  // Alternative format
    'B': 4,
    'B/C': 3.5,
    'B-': 3.5,  // Alternative format
    'C+': 3.5,  // Alternative format
    'C': 3,
    'C/D': 2.5,
    'C-': 2.5,  // Alternative format
    'D+': 2.5,  // Alternative format
    'D': 2,
    'D/F': 1.5,
    'D-': 1.5,  // Alternative format
    'F': 1,
  };
  
  return gradeMap[normalized] ?? 3; // Default to C if unrecognized
}

/**
 * Convert numerical value back to letter grade
 */
export function valueToGrade(value: number): Grade {
  if (value >= 4.75) return 'A';
  if (value >= 4.25) return 'A/B';
  if (value >= 3.75) return 'B';
  if (value >= 3.25) return 'B/C';
  if (value >= 2.75) return 'C';
  if (value >= 2.25) return 'C/D';
  if (value >= 1.75) return 'D';
  if (value >= 1.25) return 'D/F';
  return 'F';
}

/**
 * Get human-readable description for a grade
 */
export function getGradeDescription(grade: Grade): string {
  const descriptions: Record<Grade, string> = {
    'A': 'super intelligent',
    'A/B': 'almost super intelligent',
    'B': 'generally intelligent',
    'B/C': 'almost generally intelligent',
    'C': 'artificially intelligent',
    'C/D': 'almost artificially intelligent',
    'D': 'unintelligent',
    'D/F': 'almost unintelligent',
    'F': 'failure',
  };
  return descriptions[grade] || 'unknown';
}

/**
 * Calculate median of an array of numbers
 */
function calculateMedian(values: number[]): number {
  if (values.length === 0) return 0;
  
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  
  if (sorted.length % 2 === 0) {
    // Even number: average of two middle values
    return (sorted[mid - 1] + sorted[mid]) / 2;
  } else {
    // Odd number: middle value
    return sorted[mid];
  }
}

/**
 * Calculate exact binomial confidence interval (Clopper-Pearson method)
 * 
 * Uses beta distribution quantiles for exact coverage.
 * For 80% CI, we use alpha = 0.20 (10% on each tail)
 */
function calculateExactCI(
  successes: number,
  trials: number,
  confidence: number = 0.80
): [number, number] {
  if (trials === 0) return [0, 1];
  
  const alpha = 1 - confidence;
  
  // Special cases
  if (successes === 0) {
    return [0, 1 - Math.pow(alpha / 2, 1 / trials)];
  }
  if (successes === trials) {
    return [Math.pow(alpha / 2, 1 / trials), 1];
  }
  
  // Approximation using Wilson score interval (simpler than beta quantiles)
  // This is still quite accurate and doesn't require special function libraries
  const p = successes / trials;
  const z = getZScore(confidence);
  const denominator = 1 + (z * z) / trials;
  const center = (p + (z * z) / (2 * trials)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) / trials) + (z * z) / (4 * trials * trials))) / denominator;
  
  return [
    Math.max(0, center - margin),
    Math.min(1, center + margin)
  ];
}

/**
 * Get z-score for a given confidence level
 */
function getZScore(confidence: number): number {
  // Common confidence levels
  const zScores: Record<number, number> = {
    0.80: 1.282, // 80% confidence
    0.90: 1.645, // 90% confidence
    0.95: 1.960, // 95% confidence
    0.99: 2.576, // 99% confidence
  };
  
  return zScores[confidence] ?? 1.282; // Default to 80%
}

/**
 * @deprecated This function uses the old complex calculation logic.
 * The backend now calculates majority judgments and stores simplified results.
 * This function is kept for backward compatibility but should not be used for new code.
 * 
 * Calculate majority judgment for a set of grades
 * Handles test-retest by taking median of repeated grades from same source.
 */
export function calculateMajorityJudgment(
  grades: Array<{grade: string; isTestRetest?: boolean; source?: string}>
): MajorityJudgmentLegacy {
  if (grades.length === 0) {
    return {
      medianGrade: 'C',
      medianValue: 3,
      numJudgments: 0,
      proportion: 0,
      confidenceInterval: [0, 1],
      lowerBound: 0,
      gradeDistribution: {} as Record<Grade, number>,
      description: 'no judgments',
    };
  }
  
  // Step 1: Handle test-retest by grouping by source and taking median
  const gradesBySource = new Map<string, number[]>();
  
  grades.forEach(({ grade, source }) => {
    const value = gradeToValue(grade);
    const key = source || Math.random().toString(); // Unique key if no source
    
    if (!gradesBySource.has(key)) {
      gradesBySource.set(key, []);
    }
    gradesBySource.get(key)!.push(value);
  });
  
  // Get median grade for each source (handles test-retest)
  const consolidatedValues = Array.from(gradesBySource.values()).map(vals =>
    calculateMedian(vals)
  );
  
  // Step 2: Calculate overall median
  const medianValue = calculateMedian(consolidatedValues);
  const medianGrade = valueToGrade(medianValue);
  
  // Step 3: Calculate proportion at or above median
  const atOrAboveMedian = consolidatedValues.filter(v => v >= medianValue).length;
  const proportion = atOrAboveMedian / consolidatedValues.length;
  
  // Step 4: Calculate 80% confidence interval for proportion
  const confidenceInterval = calculateExactCI(atOrAboveMedian, consolidatedValues.length, 0.80);
  
  // Step 5: Build grade distribution (using consolidated values)
  const distribution: Record<string, number> = {
    'A': 0, 'A/B': 0, 'B': 0, 'B/C': 0, 'C': 0, 'C/D': 0, 'D': 0, 'D/F': 0, 'F': 0
  };
  
  consolidatedValues.forEach(value => {
    const grade = valueToGrade(value);
    distribution[grade] = (distribution[grade] || 0) + 1;
  });
  
  return {
    medianGrade,
    medianValue,
    numJudgments: consolidatedValues.length,
    proportion,
    confidenceInterval,
    lowerBound: confidenceInterval[0],
    gradeDistribution: distribution as Record<Grade, number>,
    description: getGradeDescription(medianGrade),
  };
}

/**
 * Compare two majority judgments using Balinski's gauge approach
 * 
 * NOTE: This function now requires K3 rankings to be passed in.
 * Load rankings once at app start using getGradeRankings() from gradeDescriptionsService
 * 
 * Returns:
 *  - Negative if mjA ranks higher than mjB
 *  - Positive if mjB ranks higher than mjA
 *  - 0 if they are tied
 */
export function compareMajorityJudgments(
  mjA: MajorityJudgment,
  mjB: MajorityJudgment,
  gradeRankings?: Record<string, number>
): number {
  // Use provided rankings or fall back to default K3 system
  // In production, rankings should ALWAYS be provided from Firestore
  const rankings = gradeRankings || getDefaultK3Rankings();
  const gradeA = rankings[mjA.medianGrade] || 9;
  const gradeB = rankings[mjB.medianGrade] || 9;
  
  // Normalize to -1/0/+1 (matches backend behavior exactly)
  if (gradeA < gradeB) {
    return -1; // A better (lower rank = better)
  }
  if (gradeA > gradeB) {
    return 1; // B better
  }
  
  // Medians are equal - apply Balinski gauge tie-breaking
  // Use counts-based approach (scalable to millions of grades)
  if (!mjA.gradeCounts || !mjB.gradeCounts) {
    console.warn('⚠️ Missing gradeCounts, using judgmentsNumber fallback', {
      mjA: mjA.medianGrade,
      mjB: mjB.medianGrade,
      hasCountsA: !!mjA.gradeCounts,
      hasCountsB: !!mjB.gradeCounts
    });
    const judgmentsA = mjA.judgmentsNumber ?? 0;
    const judgmentsB = mjB.judgmentsNumber ?? 0;
    return judgmentsB - judgmentsA; // Fallback if counts missing
  }
  
  const result = balinskiGaugeTieBreakerWithCounts(mjA.gradeCounts, mjB.gradeCounts, rankings);
  console.log('🔍 Balinski gauge comparison:', {
    countsA: mjA.gradeCounts,
    countsB: mjB.gradeCounts,
    result: result < 0 ? 'A wins' : result > 0 ? 'B wins' : 'tie'
  });
  if (result !== 0) return result;
  
  // Step 3: Still tied - more grades wins (matches backend behavior)
  const judgmentsA = mjA.judgmentsNumber ?? 0;
  const judgmentsB = mjB.judgmentsNumber ?? 0;
  return judgmentsB - judgmentsA;
}

/**
 * Get default K3 rankings (fallback only - should load from Firestore)
 * This matches the majorityJudgmentWords collection
 */
function getDefaultK3Rankings(): Record<string, number> {
  console.warn('⚠️ Using default K3 rankings - should load from Firestore');
  return {
    'A': 1, 'A/B': 2, 'A/C': 3, 'B': 4, 'A/D': 5,
    'B/C': 6, 'A/F': 7, 'B/D': 8, 'C': 9, 'B/F': 10,
    'C/D': 11, 'C/F': 12, 'D': 13, 'D/F': 14, 'F': 15
  };
}

/**
 * Balinski Gauge Tie-Breaking Algorithm (Counts-Based)
 * 
 * Scalable version using grade counts instead of arrays.
 * Works with millions of grades without performance degradation.
 * 
 * When two candidates have the same median grade, iteratively remove
 * the median from both and compare the new medians until a winner emerges.
 * 
 * Returns:
 *  - Negative if A ranks higher than B
 *  - Positive if B ranks higher than A
 *  - 0 if they remain tied
 */
function balinskiGaugeTieBreakerWithCounts(
  countsA: GradeCounts,
  countsB: GradeCounts,
  gradeRankings: Record<string, number>
): number {
  // K3 rankings must be passed in from Firestore (single source of truth)
  
  // Work with copies so we don't mutate the originals
  let remainingA = { ...countsA };
  let remainingB = { ...countsB };
  
  // Iteratively remove medians and compare (Balinski gauge algorithm)
  while (getTotalCount(remainingA) > 0 && getTotalCount(remainingB) > 0) {
    const totalA = getTotalCount(remainingA);
    const totalB = getTotalCount(remainingB);
    
    // Calculate current medians from counts
    const medianA = calculateMedianFromCounts(remainingA, totalA);
    const medianB = calculateMedianFromCounts(remainingB, totalB);
    
    // Compare medians using K3 rankings
    const rankA = gradeRankings[medianA] || 9;
    const rankB = gradeRankings[medianB] || 9;
    
    if (rankA < rankB) {
      return -1; // A wins (lower rank = better)
    }
    if (rankA > rankB) {
      return 1; // B wins (lower rank = better)
    }
    
    // Medians are equal - remove one instance of the median from each
    // Extract base median (handle blends like "B/C" -> "B")
    const gradeToRemoveA = medianA.split('/')[0] as keyof GradeCounts;
    const gradeToRemoveB = medianB.split('/')[0] as keyof GradeCounts;
    
    if (remainingA[gradeToRemoveA] > 0) {
      remainingA[gradeToRemoveA]--;
    }
    if (remainingB[gradeToRemoveB] > 0) {
      remainingB[gradeToRemoveB]--;
    }
  }
  
  // If one candidate has remaining grades, it wins
  const finalTotalA = getTotalCount(remainingA);
  const finalTotalB = getTotalCount(remainingB);
  
  if (finalTotalA > finalTotalB) {
    return -1; // A wins (has more support)
  }
  if (finalTotalB > finalTotalA) {
    return 1; // B wins (has more support)
  }
  
  // Complete tie (unlikely but possible)
  return 0;
}

/**
 * Get total count from grade counts
 */
function getTotalCount(counts: GradeCounts): number {
  return counts.A + counts.B + counts.C + counts.D + counts.F;
}

/**
 * Calculate median grade from counts
 * O(1) complexity - no arrays needed
 */
function calculateMedianFromCounts(counts: GradeCounts, total: number): string {
  if (total === 0) return 'F';
  
  const grades: (keyof GradeCounts)[] = ['A', 'B', 'C', 'D', 'F'];
  const mid = Math.floor(total / 2);
  
  if (total % 2 === 1) {
    // Odd: find single middle element at position mid
    let cumulative = 0;
    for (const grade of grades) {
      cumulative += counts[grade];
      if (cumulative > mid) return grade;
    }
  } else {
    // Even: find two middle elements at positions (mid-1) and mid
    let cumulative = 0;
    let leftGrade = '';
    let rightGrade = '';
    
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
    
    return leftGrade === rightGrade ? leftGrade : `${leftGrade}/${rightGrade}`;
  }
  
  return 'F'; // Fallback
}

/**
 * Get the median grade from a sorted array of grades
 * @deprecated Use calculateMedianFromCounts for scalability
 */
function getMedianGrade(sortedGrades: string[]): string {
  if (sortedGrades.length === 0) return 'F';
  
  const mid = Math.floor(sortedGrades.length / 2);
  
  if (sortedGrades.length % 2 === 1) {
    return sortedGrades[mid];
  } else {
    // For even length, take the better of the two middle grades
    const left = sortedGrades[mid - 1];
    const right = sortedGrades[mid];
    
    const gradeOrder: Record<string, number> = {
      'A': 5, 'A/B': 4.5, 'B': 4, 'B/C': 3.5, 'C': 3,
      'C/D': 2.5, 'D': 2, 'D/F': 1.5, 'F': 1
    };
    
    const leftValue = gradeOrder[left] || 3;
    const rightValue = gradeOrder[right] || 3;
    
    return leftValue >= rightValue ? left : right;
  }
}

/**
 * Remove one instance of a specific grade from an array
 */
function removeOneInstance(grades: string[], gradeToRemove: string): string[] {
  const index = grades.indexOf(gradeToRemove);
  if (index === -1) return grades;
  
  return [...grades.slice(0, index), ...grades.slice(index + 1)];
}

/**
 * Check if two confidence intervals overlap significantly
 * Used for clustering models with statistically indistinguishable performance
 */
export function confidenceIntervalsOverlap(
  ciA: [number, number],
  ciB: [number, number]
): boolean {
  const [lowerA, upperA] = ciA;
  const [lowerB, upperB] = ciB;
  
  // Check if there's any overlap
  return !(upperA < lowerB || upperB < lowerA);
}












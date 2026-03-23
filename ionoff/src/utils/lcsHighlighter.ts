/**
 * LCS (Longest Common Subsequence) Highlighting Utilities
 * 
 * This module provides functions to:
 * 1. Compute LCS between two texts
 * 2. Extract matching segments
 * 3. Apply highlighting to text based on matches
 */

export interface HighlightSegment {
  text: string;
  isHighlighted: boolean;
  color?: string;
}

export interface LCSMatch {
  text1Start: number;
  text1End: number;
  text2Start: number;
  text2End: number;
  length: number;
  matchedText: string;
}

/**
 * Compute LCS table between two strings
 * Uses dynamic programming to find longest common subsequence
 * Note: Currently using simpler substring matching for performance
 * This function is reserved for future enhancement
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function computeLCSTable(text1: string, text2: string): number[][] {
  const m = text1.length;
  const n = text2.length;
  const table: number[][] = Array(m + 1)
    .fill(0)
    .map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (text1[i - 1] === text2[j - 1]) {
        table[i][j] = table[i - 1][j - 1] + 1;
      } else {
        table[i][j] = Math.max(table[i - 1][j], table[i][j - 1]);
      }
    }
  }

  return table;
}

/**
 * Find all substantial matching segments between two texts
 * Returns matches that are at least minLength characters long
 */
export function findLCSMatches(
  text1: string,
  text2: string,
  minLength: number = 20
): LCSMatch[] {
  const matches: LCSMatch[] = [];
  
  // Normalize texts for comparison (but keep originals for positions)
  const normalized1 = text1.toLowerCase();
  const normalized2 = text2.toLowerCase();

  // Find all matching substrings of at least minLength
  for (let i = 0; i < normalized1.length; i++) {
    for (let j = 0; j < normalized2.length; j++) {
      let k = 0;
      while (
        i + k < normalized1.length &&
        j + k < normalized2.length &&
        normalized1[i + k] === normalized2[j + k]
      ) {
        k++;
      }

      // If we found a substantial match
      if (k >= minLength) {
        const matchedText = text1.substring(i, i + k);
        
        // Check if this match overlaps with existing matches
        const overlaps = matches.some(
          (m) =>
            (i >= m.text1Start && i < m.text1End) ||
            (i + k > m.text1Start && i + k <= m.text1End)
        );

        if (!overlaps) {
          matches.push({
            text1Start: i,
            text1End: i + k,
            text2Start: j,
            text2End: j + k,
            length: k,
            matchedText,
          });
        }
      }
    }
  }

  // Sort matches by position in text1
  return matches.sort((a, b) => a.text1Start - b.text1Start);
}

/**
 * Apply highlighting to text based on match positions
 * Splits text into segments, marking which ones are highlighted
 */
export function applyHighlighting(
  text: string,
  matchPositions: Array<{ start: number; end: number }>,
  color: string
): HighlightSegment[] {
  if (matchPositions.length === 0) {
    return [{ text, isHighlighted: false }];
  }

  // Sort and merge overlapping positions
  const sortedPositions = [...matchPositions].sort((a, b) => a.start - b.start);
  const mergedPositions: Array<{ start: number; end: number }> = [];

  for (const pos of sortedPositions) {
    if (
      mergedPositions.length === 0 ||
      pos.start > mergedPositions[mergedPositions.length - 1].end
    ) {
      mergedPositions.push({ ...pos });
    } else {
      // Merge overlapping segments
      mergedPositions[mergedPositions.length - 1].end = Math.max(
        mergedPositions[mergedPositions.length - 1].end,
        pos.end
      );
    }
  }

  // Build segments
  const segments: HighlightSegment[] = [];
  let currentPos = 0;

  for (const pos of mergedPositions) {
    // Add non-highlighted text before match
    if (currentPos < pos.start) {
      segments.push({
        text: text.substring(currentPos, pos.start),
        isHighlighted: false,
      });
    }

    // Add highlighted match
    segments.push({
      text: text.substring(pos.start, pos.end),
      isHighlighted: true,
      color,
    });

    currentPos = pos.end;
  }

  // Add remaining non-highlighted text
  if (currentPos < text.length) {
    segments.push({
      text: text.substring(currentPos),
      isHighlighted: false,
    });
  }

  return segments;
}

/**
 * Merge multiple color highlighting layers into a single segment list
 * When segments overlap, the first color takes precedence
 */
export function mergeHighlightLayers(
  text: string,
  layers: Array<{
    matchPositions: Array<{ start: number; end: number }>;
    color: string;
  }>
): HighlightSegment[] {
  // Create a map of position -> color
  const positionColors = new Map<number, string>();

  // Process layers in order (first layer has priority)
  for (const layer of layers) {
    for (const pos of layer.matchPositions) {
      for (let i = pos.start; i < pos.end; i++) {
        if (!positionColors.has(i)) {
          positionColors.set(i, layer.color);
        }
      }
    }
  }

  // Build segments from position map
  const segments: HighlightSegment[] = [];
  let currentColor: string | undefined;
  let segmentStart = 0;

  for (let i = 0; i <= text.length; i++) {
    const color = positionColors.get(i);
    
    if (i === text.length || color !== currentColor) {
      // End current segment
      if (i > segmentStart) {
        segments.push({
          text: text.substring(segmentStart, i),
          isHighlighted: currentColor !== undefined,
          color: currentColor,
        });
      }
      
      segmentStart = i;
      currentColor = color;
    }
  }

  return segments;
}


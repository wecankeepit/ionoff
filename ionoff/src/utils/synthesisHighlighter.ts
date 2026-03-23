/**
 * Synthesis-specific highlighting utilities
 * Applies background colors to matched words
 */

import { blendColors } from './colorBlending';
import { tokenizeWithPositions } from './wordLevelHighlighter';

export interface SynthesisSegment {
  text: string;
  isHighlighted: boolean;
  backgroundColor?: string;
  matchCount?: number;
}

/**
 * Creates background-colored highlighting for synthesis message
 * Words that match candidates get colored backgrounds
 */
export function createSynthesisBackgroundHighlighting(
  synthesisText: string,
  candidateTextsWithColors: Array<{ text: string; color: string }>
): SynthesisSegment[] {
  const tokens = tokenizeWithPositions(synthesisText);
  
  // Build word sets for each candidate
  const candidateWordMaps: Array<{ words: Set<string>; color: string }> =
    candidateTextsWithColors.map(({ text, color }) => ({
      words: new Set(
        tokenizeWithPositions(text)
          .filter(t => t.isWord)
          .map(t => t.word.toLowerCase())
      ),
      color,
    }));

  const segments: SynthesisSegment[] = [];
  
  for (const token of tokens) {
    if (!token.isWord) {
      segments.push({ text: token.word, isHighlighted: false });
      continue;
    }

    const lowerWord = token.word.toLowerCase();
    const matchingColors: string[] = [];
    
    for (const candidateMap of candidateWordMaps) {
      if (candidateMap.words.has(lowerWord)) {
        matchingColors.push(candidateMap.color);
      }
    }

    if (matchingColors.length > 0) {
      const blendedColor = blendColors(matchingColors);
      segments.push({
        text: token.word,
        isHighlighted: true,
        backgroundColor: blendedColor,
        matchCount: matchingColors.length,
      });
    } else {
      segments.push({ text: token.word, isHighlighted: false });
    }
  }
  
  return segments;
}




























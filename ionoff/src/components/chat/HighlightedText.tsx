import React from 'react';
import { HighlightSegment } from '../../utils/lcsHighlighter';
import { WordSegment } from '../../utils/wordLevelHighlighter';

interface HighlightedTextProps {
  segments: HighlightSegment[] | WordSegment[];
  className?: string;
}

/**
 * Renders text with highlighted segments
 * Each segment can have its own background color
 * Supports both character-level (HighlightSegment) and word-level (WordSegment)
 */
export const HighlightedText: React.FC<HighlightedTextProps> = ({
  segments,
  className = '',
}) => {
  return (
    <span className={className}>
      {segments.map((segment, index) => {
        const isWordSegment = 'matchCount' in segment;
        const matchCount = isWordSegment ? (segment as WordSegment).matchCount : undefined;

        return (
          <span
            key={index}
            style={
              segment.isHighlighted && segment.color
                ? {
                    color: segment.color, // Direct text color (can be highlighter or gray)
                    fontWeight: matchCount && matchCount > 1 ? 'bold' : 'normal',
                  }
                : undefined
            }
            title={
              matchCount && matchCount > 1
                ? `Matched by ${matchCount} models`
                : undefined
            }
          >
            {segment.text}
          </span>
        );
      })}
    </span>
  );
};


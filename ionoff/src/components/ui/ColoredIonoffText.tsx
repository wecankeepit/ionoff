import React from 'react';

// Use EXACT chip background colors (same as MultiColorIonoff)
const VIBRANT_COLOR_MAP: Record<string, string> = {
  '#FFE119': '#FFE119', // Yellow
  '#3CB44B': '#3CB44B', // Green
  '#FABED4': '#FABED4', // Pink
  '#F58231': '#F58231', // Orange
  '#4363D8': '#4363D8', // Blue
  '#911EB4': '#911EB4', // Purple
  '#F032E6': '#F032E6', // Magenta
  '#42D4F4': '#42D4F4', // Cyan
  '#469990': '#469990', // Teal
  '#BFEF45': '#BFEF45', // Lime
  '#E6194B': '#E6194B', // Red
};

interface InlineColoredIonoffProps {
  colors?: string[];
  className?: string;
}

/**
 * Renders "ionoff" inline with AI-dependent segmentation and coloring
 * Uses the same logic as MultiColorIonoff but without black background boxes
 * 
 * T=1: "ionoff" (all one color)
 * T=2: "i" | "onoff"
 * T=3: "i" | "on" | "off"
 * T=4: "i" | "on" | "o" | "ff"
 * T=5: "i" | "on" | "o" | "f" | "f"
 * T=6+: "i" | "o" | "n" | "o" | "f" | "f"
 */
export const InlineColoredIonoff: React.FC<InlineColoredIonoffProps> = ({
  colors = [],
  className = '',
}) => {
  // Default 3-color fallback when no colors provided
  const effectiveColors = colors.length > 0 ? colors : ['#FFE119', '#3CB44B', '#FABED4'];
  
  // Define segment patterns based on number of colors (same logic as MultiColorIonoff)
  const getSegments = (numColors: number): Array<{ text: string; colorIndex: number }> => {
    if (numColors === 1) {
      return [{ text: 'ionoff', colorIndex: 0 }];
    } else if (numColors === 2) {
      return [
        { text: 'i', colorIndex: 0 },
        { text: 'onoff', colorIndex: 1 },
      ];
    } else if (numColors === 3) {
      return [
        { text: 'i', colorIndex: 0 },
        { text: 'on', colorIndex: 1 },
        { text: 'off', colorIndex: 2 },
      ];
    } else if (numColors === 4) {
      return [
        { text: 'i', colorIndex: 0 },
        { text: 'on', colorIndex: 1 },
        { text: 'o', colorIndex: 2 },
        { text: 'ff', colorIndex: 3 },
      ];
    } else if (numColors === 5) {
      return [
        { text: 'i', colorIndex: 0 },
        { text: 'on', colorIndex: 1 },
        { text: 'o', colorIndex: 2 },
        { text: 'f', colorIndex: 3 },
        { text: 'f', colorIndex: 4 },
      ];
    } else {
      // T >= 6: Each letter separate
      return [
        { text: 'i', colorIndex: 0 },
        { text: 'o', colorIndex: 1 },
        { text: 'n', colorIndex: 2 },
        { text: 'o', colorIndex: 3 },
        { text: 'f', colorIndex: 4 },
        { text: 'f', colorIndex: 5 },
      ];
    }
  };

  const segments = getSegments(effectiveColors.length);

  return (
    <span className={className}>
      {segments.map((segment, index) => {
        const baseColor = effectiveColors[segment.colorIndex] || effectiveColors[0];
        const textColor = VIBRANT_COLOR_MAP[baseColor.toUpperCase()] || baseColor;
        
        return (
          <span
            key={index}
            style={{
              color: textColor,
              fontWeight: 'inherit',
            }}
          >
            {segment.text}
          </span>
        );
      })}
    </span>
  );
};

// Legacy exports for backwards compatibility
interface ColoredIonoffTextProps {
  className?: string;
}

// Default vibrant colors for the ionoff letters when colorized (legacy)
const IONOFF_COLORS = [
  '#E6194B', // i - Red
  '#3CB44B', // o - Green  
  '#FFE119', // n - Yellow
  '#4363D8', // o - Blue
  '#F58231', // f - Orange
  '#911EB4', // f - Purple
];

/**
 * Renders "ionoff" with each letter in a different vibrant color (legacy)
 * Used inline in text to make "ionoff" stand out
 */
export const ColoredIonoffText: React.FC<ColoredIonoffTextProps> = ({
  className = '',
}) => {
  const letters = 'ionoff'.split('');
  
  return (
    <span className={className}>
      {letters.map((letter, index) => (
        <span
          key={index}
          style={{
            color: IONOFF_COLORS[index],
            fontWeight: 'inherit',
          }}
        >
          {letter}
        </span>
      ))}
    </span>
  );
};

/**
 * Processes a text string and replaces "ionoff" with colorized version (legacy)
 * Returns JSX elements array
 */
export const colorizeIonoffInText = (text: string, className?: string): React.ReactNode[] => {
  const parts = text.split(/(ionoff)/gi);
  
  return parts.map((part, index) => {
    if (part.toLowerCase() === 'ionoff') {
      return <ColoredIonoffText key={index} className={className} />;
    }
    return <span key={index}>{part}</span>;
  });
};

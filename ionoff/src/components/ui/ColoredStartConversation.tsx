import React from 'react';

// Same vibrant color map as MultiColorIonoff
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

interface ColoredStartConversationProps {
  colors: string[]; // Array of colors from active AI models
  className?: string;
}

/**
 * Get segment patterns for "start conversation" based on number of colors
 * Returns array of { word: 'start' | 'conversation', text: string, colorIndex: number }
 */
const getSegments = (numColors: number): Array<{ word: 'start' | 'conversation'; text: string; colorIndex: number }> => {
  if (numColors === 1) {
    // All one color
    return [
      { word: 'start', text: 'start', colorIndex: 0 },
      { word: 'conversation', text: 'conversation', colorIndex: 0 },
    ];
  } else if (numColors === 2) {
    // Split by word
    return [
      { word: 'start', text: 'start', colorIndex: 0 },
      { word: 'conversation', text: 'conversation', colorIndex: 1 },
    ];
  } else if (numColors === 3) {
    // "start" + "conver" + "sation"
    return [
      { word: 'start', text: 'start', colorIndex: 0 },
      { word: 'conversation', text: 'conver', colorIndex: 1 },
      { word: 'conversation', text: 'sation', colorIndex: 2 },
    ];
  } else if (numColors === 4) {
    // "sta" + "rt" + "conver" + "sation"
    return [
      { word: 'start', text: 'sta', colorIndex: 0 },
      { word: 'start', text: 'rt', colorIndex: 1 },
      { word: 'conversation', text: 'conver', colorIndex: 2 },
      { word: 'conversation', text: 'sation', colorIndex: 3 },
    ];
  } else if (numColors === 5) {
    // "sta" + "rt" + "conv" + "ersa" + "tion"
    return [
      { word: 'start', text: 'sta', colorIndex: 0 },
      { word: 'start', text: 'rt', colorIndex: 1 },
      { word: 'conversation', text: 'conv', colorIndex: 2 },
      { word: 'conversation', text: 'ersa', colorIndex: 3 },
      { word: 'conversation', text: 'tion', colorIndex: 4 },
    ];
  } else {
    // 6+ colors: "st" + "art" + "con" + "ver" + "sat" + "ion"
    return [
      { word: 'start', text: 'st', colorIndex: 0 },
      { word: 'start', text: 'art', colorIndex: 1 },
      { word: 'conversation', text: 'con', colorIndex: 2 },
      { word: 'conversation', text: 'ver', colorIndex: 3 },
      { word: 'conversation', text: 'sat', colorIndex: 4 },
      { word: 'conversation', text: 'ion', colorIndex: 5 },
    ];
  }
};

/**
 * Renders "start conversation" with AI-dependent colorization
 * - Segments text into chunks based on number of active AIs
 * - Uses same vibrant colors as ionoff logo
 * - No background blocking, just colored text
 * - Space between words remains neutral
 */
export const ColoredStartConversation: React.FC<ColoredStartConversationProps> = ({
  colors,
  className = '',
}) => {
  if (colors.length === 0) {
    return <span className={className}>start conversation</span>;
  }

  const segments = getSegments(colors.length);
  
  // Group segments by word to render with space between
  const startSegments = segments.filter(s => s.word === 'start');
  const conversationSegments = segments.filter(s => s.word === 'conversation');

  const renderSegments = (segs: typeof segments) => {
    return segs.map((segment, index) => {
      const baseColor = colors[segment.colorIndex] || colors[0];
      const textColor = VIBRANT_COLOR_MAP[baseColor.toUpperCase()] || baseColor;
      
      return (
        <span
          key={index}
          style={{ color: textColor }}
        >
          {segment.text}
        </span>
      );
    });
  };

  return (
    <span className={className}>
      {renderSegments(startSegments)}
      <span> </span>
      {renderSegments(conversationSegments)}
    </span>
  );
};





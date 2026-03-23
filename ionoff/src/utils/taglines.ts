/**
 * Get a random tagline from the provided array
 * @param taglines Array of tagline strings
 * @returns Random tagline string
 */
export function getRandomTagline(taglines: string[]): string {
  if (!taglines || taglines.length === 0) {
    return "when the AIs battle, you win"; // Fallback
  }
  const randomIndex = Math.floor(Math.random() * taglines.length);
  return taglines[randomIndex];
}

/**
 * Get a random tagline excluding the specified one
 * @param taglines Array of tagline strings
 * @param exclude Tagline to exclude from selection
 * @returns Random tagline string that's different from exclude
 */
export function getRandomTaglineExcluding(taglines: string[], exclude: string): string {
  if (!taglines || taglines.length === 0) {
    return "when the AIs battle, you win"; // Fallback
  }

  // Filter out the excluded tagline
  const available = taglines.filter(tagline => tagline !== exclude);
  
  // If all taglines are excluded or only one tagline exists, return a random one
  if (available.length === 0) {
    return taglines[0]; // Fallback to first tagline
  }
  
  // Pick a random one from the available taglines
  const randomIndex = Math.floor(Math.random() * available.length);
  return available[randomIndex];
}


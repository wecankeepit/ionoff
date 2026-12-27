export interface Place { in?: string; at?: string; side?: 'beside' | 'before' | 'after'; name: string; whole?: boolean; corner?: boolean }
export interface Story { note?: string; places: Place[]; passages: { text: string; at: number[]; code?: string[] }[] }
export type StoryMessage = { type: 'story'; place: number } | { type: 'story-places'; there: number[] };
export function storyMarks(post: (message: StoryMessage) => void, places: (Place & { id: number })[]): { show(place: number): void; focus(place: number): void };
export function storyPanel(options: {
  story: Story;
  show?: (place: number) => void;
  closed?: (place: number) => void;
  size?: (px: number) => void;
  code?: (path: string) => string;
}): { open(place: number): void; close(): void; host: HTMLElement; take(where: string, message: StoryMessage): void };

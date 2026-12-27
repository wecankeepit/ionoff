import { Story, storyMarks, storyPanel } from './story';

/**
 * How ionoff came to be: a faint question mark beside a part opens the passages behind it. The list is annotations.json at the
 * top of the repository; ionoff/story.mjs makes the page's story.json out of it and says where the parts are.
 */
export async function startStory(): Promise<void> {
  const answer = await fetch('/story.json', { cache: 'no-cache' }).catch(() => null);
  // An address that isn't there answers with the page itself.
  const story: Story | null = answer?.ok ? await answer.json().catch(() => null) : null;
  if (!story) return;
  const page = document.documentElement;
  const panel = storyPanel({
    story,
    show: (place) => marks.show(place),
    closed: (place) => marks.focus(place),
    size: (px) => page.style.setProperty('--story-width', `${px}px`),
  });
  const marks = storyMarks(
    (message) => panel.take('page', message),
    story.places.map((place, id) => ({ ...place, id })).filter((place) => place.at),
  );
}

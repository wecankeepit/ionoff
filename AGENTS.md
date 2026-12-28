# Where things are

**What a visitor sees is in `ionoff/src/`** (React, TypeScript, Tailwind classes). A change to the look or the behavior of the page is made
there, and needs nothing installed, built or tested: whoever takes the change builds it. Import only packages that are already in
`ionoff/package.json`.

- `index.css`: the colors, as variables, light in `:root` and dark in `.dark`. A color change usually belongs there. Colors must stay
  readable in both.
- `components/chat/ChatLayout.tsx`: the page as a whole: top bar, sidebar, chat, prompt box, light and dark. It is long; search in it.
- `components/chat/ChatWindow.tsx`: the conversation. `ChatInput.tsx`: the prompt box. `ModelChip.tsx`: an AI model's label.
  `ResponseDots.tsx`, `GradeMatrixGenerator.tsx`: the answers and their grades.
- `components/sidebar/ChatSidebar.tsx`: earlier conversations and leaderboards.
- `components/ui/`: buttons, sliders, help texts, the colored word "ionoff".
- `hooks/`, `services/`: data and logic behind the page. `useTaglines.ts`, `useWelcomes.ts`: the lines on the empty page.
- `wikiware/`: the box in which visitors change the site. A change to the page doesn't need it.

**The server** is `functions/src/`: how questions reach the AI models and how answers are graded. It isn't part of the page.

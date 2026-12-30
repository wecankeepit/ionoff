/**
 * story.mjs: makes public/story.json out of annotations.json at the top of the repository, for the question marks that tell
 * how each part of ionoff came to be. `npm start` and `npm run build` run it first; a mistake in the list stops the build.
 * How the list is written: functions/wikiware/story.js.
 *
 * ionoff has question marks of its own, which explain a control until it has been used. So these keep away from the
 * controls: several parts share one, beside the group they belong to, and what sits in no group has only a name.
 * The places are marked in the components with data-story.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { readStory } = createRequire(import.meta.url)('../functions/wikiware/story.js');

const beside = (key, side, name, more) => ({ in: 'page', at: `[data-story="${key}"]`, side, name, ...more });
const settings = beside('settings', 'beside', 'the settings at the top');
const models = beside('models', 'beside', 'the row of AIs');
const prompt = beside('prompt', 'beside', 'the prompt box');
const account = beside('account', 'before', 'the way ionoff is paid for');
const dots = beside('dots', 'before', 'the row of dots');
const answers = beside('answers', 'after', 'the answers');
const only = (name) => ({ name });

const PARTS = {
  project: null,
  // On a phone the button is folded away during a conversation, and the corner is taken: each other mark leads to the whole story too.
  'theme-button': beside('whole', 'beside', 'the control for light and dark', { whole: true, corner: false }),
  'priority-slider': settings, 'number-slider': settings, 'model-lists': settings,
  'model-chips': models, highlighting: models,
  'prompt-box': prompt, 'prompt-settings': prompt, 'thinking-slider': prompt, 'web-search': prompt,
  cost: account, balance: account, login: account,
  'progress-dots': dots, 'stop-button': dots, 'clean-view': dots,
  answers, stars: answers, details: answers,
  'final-answer': beside('final', 'after', 'the final answer'),
  motto: beside('motto', 'after', 'the motto'), logo: beside('motto', 'after', 'the motto'),
  'history-search': beside('search', 'beside', 'the search'),
  'conversation-list': beside('conversations', 'after', 'the list of conversations'),
  grading: only('the grading'), 'instant-judging': only('the grading'), rubric: only('the grading'), 'grading-matrix': only('the grading'),
  ranking: only('the ranking'), leaderboard: only('the leaderboards'),
  'self-evaluation': only('the tests of ionoff itself'), 'batch-tests': only('the tests of ionoff itself'),
  coach: only('the coach'), published: only('published conversations'), voting: only('the voting'),
  'question-marks': only('the help for the controls'),
  windowshades: only('the folding away of top and bottom'), 'phone-layout': only('ionoff on a phone'),
  architecture: only('the architecture'),
  // The one mark that is there from the start. It shows and hides all the others.
  changes: { in: 'page', at: 'wikiware-box .spot', side: 'after', name: 'the box at the bottom', control: true, corner: false }, 'opening-scene': only('the opening scene of its first months'),
};

const at = (path) => new URL(path, import.meta.url);
const { story, warnings } = readStory(readFileSync(at('../annotations.json'), 'utf8'), PARTS);
writeFileSync(at('public/story.json'), JSON.stringify(story) + '\n');
warnings.forEach((w) => console.warn(`story: ${w}`));
console.log(`story.json: ${story.passages.length} passages, ${story.places.length} places`);

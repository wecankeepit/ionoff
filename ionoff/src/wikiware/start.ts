/**
 * Lets use improve ionoff: the prompt box at the foot of the window, and a record of what a visit looked like.
 * Everything about ionoff is here. The other files in this folder are shared with the sibling sites and are never edited here (see
 * wikiware/README.md in the desk repo). The server part is functions/src/changeIonoff.ts.
 */
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase/config';
import { chooseAccount, onAccountChange, onAccountProblem, own } from './ionoffAccount';
import { mount, BoxAccount, Wish } from './box';
import type { Picture } from './pictures';
import { tab } from './tabCouncil';
import { visitRecorder, visitWatch } from './visit';

const VISITS = `https://us-central1-${process.env.REACT_APP_FIREBASE_PROJECT_ID}.cloudfunctions.net/changeIonoff`;

interface Answer { say: string; css: string; later: boolean; pictures?: Picture[]; cost?: number }

const ASKS = /^\s*(please |can you |could you |i want |i'd like )*(to )?(make|change|move|hide|remove|show|fix|add|put|turn|use|give)\b/i;
const ABOUT_THE_PAGE = /\bionoff\b|\b(this|the) (site|web ?site|page|app|screen|header|sidebar|side ?bar|menu|prompt box|text box|dots|buttons?|background|font)\b/i;

/** Whether a prompt is clearly about ionoff itself. It only leads to an offer, so a miss costs nothing. */
export const looksLikeWish = (text: string): boolean =>
  text.length < 300 && ASKS.test(text) && ABOUT_THE_PAGE.test(text);

export function startWikiware(): void {
  const visit = visitRecorder((part: any, leaving: boolean) => {
    // What sits in a text field was not sent to anyone yet: only its length is kept.
    part.sketches.forEach((sketch: any) => sketch.rows.forEach((row: any[]) => { if (row[4] === 'type') row[13] = ''; }));
    fetch(VISITS, { method: 'POST', keepalive: leaving, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { visit: part } }) }).catch(() => {});
  });
  visitWatch((message: unknown) => visit.take('page', message));

  // Which AI answers: the visitor's own account, else free AI.
  const account: BoxAccount = {
    get line() { return { ...own.line, busy: own.busy }; },
    act: (typed: string) => {
      if (own.on) void own.signOut();
      else chooseAccount({ draft: typed });
    },
  };
  onAccountChange(() => account.changed?.());
  onAccountProblem((words) => { box.open(own.luggage?.draft); box.tell(words); });

  const ask = httpsCallable<object, Answer>(functions, 'changeIonoff', { timeout: 180000 });
  const box = mount({
    name: 'ionoff',
    account,
    // The row has its place at the very bottom, below ionoff's own prompt (index.css, app-height), and answers follow ionoff's last one.
    room: 'site',
    answers: '[data-scroll-container="chat"]',
    attach: true,
    mark: true,
    ask: async (wish: Wish) => {
      try {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const data = await own.through(async (more) => (await ask({ ...wish, ...more, zone })).data);
        if (own.on) own.spent(data.cost);
        return data;
      } catch (error: any) {
        if (error?.details?.account === 'signin') own.lost();
        // What our own server says is meant for the visitor; anything else is not. A pass that wasn't given explains itself.
        const ours = error?.account || /^functions\/(resource-exhausted|failed-precondition|unauthenticated|unavailable)$/.test(error?.code || '');
        throw Object.assign(new Error('changeIonoff failed'), { say: ours ? error.message : '' });
      }
    },
    protect: ['[data-wikiware-keep]'],
    promptBox: '[data-wikiware-prompt]',
    looksLikeWish,
    note: 'Only you see your changes.',
    onEvent: (kind: string) => {
      if (kind === 'undone') visit.count('undo');
      if (kind === 'reset') visit.count('reset');
    },
  });
  if (own.luggage && !own.luggage.chat) box.open(own.luggage.draft);
  void own.start();
  tab.start();
}

/**
 * A chat on the visitor's own subscriptions: carries between ionoff's server and onebrowser's window, which holds their sign-in.
 * Free AI that works in the visitor's own browser (tabCouncil.ts) is carried the same way.
 * The server writes the prompt and keeps what the council says (functions/src/plansCouncil.ts); this only passes both on.
 */
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase/config';
import type { Council } from './account';
import { chatsOn, own } from './ionoffAccount';
import { tab } from './tabCouncil';

interface Said extends Partial<Council> { text?: string; failed?: string }
interface Reply { wait?: true; over?: true; ask?: string; ais?: number; ticket?: string }
/** Puts a prompt to a council in this browser. */
export type Asks = (prompt: string, how: { ais: number; ticket?: string; stop: AbortSignal; heard: (council: Council) => void }) => Promise<{ text: string; by: string; council?: Council }>;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** onebrowser's window takes one question at a time, so each waits for the one before. */
let before: Promise<unknown> = Promise.resolve();

/** Call it with every prompt that was just written into a conversation. It does nothing unless their subscriptions or their browser answer. */
export function carryPrompt(conversationId: string, promptId: string, inTab = false): void {
  if (inTab) void carry(conversationId, promptId, Promise.resolve(), tab.council).catch(() => {});
  else if (chatsOn() === 'plans') before = Promise.all([before, carry(conversationId, promptId, before)]).catch(() => {});
}

export async function carry(conversationId: string, promptId: string, turn: Promise<unknown>, asks: Asks = (prompt, how) => own.council(prompt, how)): Promise<void> {
  const call = httpsCallable<object, Reply>(functions, 'changeIonoff');
  const post = async (more: { alive?: true; said?: Said } = {}): Promise<Reply> => (await call({ council: { conversationId, promptId, ...more } })).data;

  let got: Reply = { wait: true };
  for (let tries = 0; got.wait && tries < 45; tries++) {
    if (tries) await pause(2000);
    got = await post().catch(() => ({ wait: true }));
  }
  if (!got.ask) return;

  const stop = new AbortController();
  let said: Said = { stage: 'answering', seats: [], answers: [], grades: [] };
  // One after the other, so that the last word is the newest
  let sending: Promise<unknown> = Promise.resolve();
  const send = (more: { alive?: true; said?: Said }) => {
    sending = sending.then(() => post(more)).then(({ over }) => { if (over) stop.abort(); }).catch(() => {});
  };
  // The window reports every small step; the server gets only what changed, at most every other second
  let told = '', late: ReturnType<typeof setTimeout> | undefined;
  const heard = (now: Council) => {
    said = now;
    late = late || setTimeout(() => {
      late = undefined;
      if (JSON.stringify(said) !== told) { told = JSON.stringify(said); send({ said }); }
    }, told ? 2000 : 0);
  };
  const beat = setInterval(() => send({ alive: true }), 10_000);
  send({ alive: true });
  try {
    await turn;
    if (stop.signal.aborted) return;
    const { text, by, council } = await asks(got.ask, { ais: got.ais || 1, ...(got.ticket && { ticket: got.ticket }), stop: stop.signal, heard });
    const [name, model = ''] = by.split(', ');
    said = { ...(council || { seats: [{ seat: 'own', name, model }], answers: [{ seat: 'own', text }], grades: [] }), stage: 'done', text };
  } catch (error: any) {
    said = { ...said, failed: error.message || 'No answer came.' };
  } finally {
    clearInterval(beat);
    clearTimeout(late);
  }
  await sending;
  for (let tries = 0; !stop.signal.aborted && tries < 4; tries++) {
    try { await post({ said }); return; } catch { await pause(3000); }
  }
}

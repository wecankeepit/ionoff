/**
 * Free AI in the visitor's own browser: the gateway's page stands in a small frame of this one and runs an open-source harness, so that each free AI can look
 * things up before it answers. Which harness and which AIs is the gateway's choice; its run contract describes the messages. Browsers that can't do it, and
 * addresses whose free calls are used up, leave the prompt to the server (functions/src/tabCouncil.ts).
 */
import type { Council } from './account';
import type { Asks } from './plansCouncil';

const FRAME = 'https://bloomwinnow.firebaseapp.com/work-on.html';
const HOME = new URL(FRAME).origin;
/** The free calls of an internet address come back within the hour. */
const REST_MS = 60 * 60_000;
/** After this many failures in a row the server answers for the rest of the visit. */
const PATIENCE = 2;

interface Running { done: (x: { text: string; by: string; council?: Council }) => void; fail: (e: Error) => void; heard: (council: Council) => void }

let frame: HTMLIFrameElement | null = null;
let can = false;
let restUntil = 0;
let failures = 0;
let count = 0;
const running = new Map<string, Running>();

/**
 * The frame says what works in it and whose software that is, so it is in sight whenever it works: in a row of its own between ionoff's prompt and the box
 * at the very bottom. The page gives it that room (index.css, app-height), so it lies over nothing.
 */
const ROW = 52;
const show = () => {
  if (!frame) return;
  const works = running.size > 0;
  document.documentElement.style.setProperty('--tab-room', works ? `${ROW}px` : '0px');
  frame.style.cssText = `position:fixed;left:0;bottom:var(--wikiware-room, 0px);width:100%;height:${ROW}px;border:0;border-top:1px solid hsl(var(--border));background:hsl(var(--background));z-index:40;${works ? '' : 'visibility:hidden;'}`;
};
const tell = (message: object) => frame?.contentWindow?.postMessage(message, HOME);

function heard(e: MessageEvent): void {
  const m = e.data;
  if (e.origin !== HOME || !frame || e.source !== frame.contentWindow || !m || typeof m !== 'object') return;
  if (m.type === 'bw-ready') can = Array.isArray(m.jobs) ? m.jobs.includes('council') : m.can === true;
  const mine = running.get(m.id);
  if (!mine) return;
  if (m.type === 'bw-progress' && m.council) mine.heard(m.council);
  if (m.type === 'bw-done') { failures = 0; mine.done({ text: String(m.reply || ''), by: String(m.by?.model || ''), council: m.council }); }
  if (m.type === 'bw-failed') {
    if (m.kind === 'allowance') restUntil = Date.now() + REST_MS;
    else if (m.kind !== 'stopped') failures++;
    mine.fail(new Error(String(m.say || 'It did not work.').slice(0, 300)));
  }
}

const council: Asks = (prompt, { ais, ticket, stop, heard: hears }) => new Promise((yes, no) => {
  const id = `c${++count}`;
  const end = (how: () => void) => { running.delete(id); show(); how(); };
  running.set(id, { done: (x) => end(() => yes(x)), fail: (e) => end(() => no(e)), heard: hears });
  show();
  stop.addEventListener('abort', () => tell({ type: 'bw-stop', id }), { once: true });
  tell({ type: 'bw-work', id, job: 'council', wish: prompt, ais, ...(ticket ? { ticket } : {}) });
});

export const tab = {
  /** Whether free AIs can work in this browser right now. */
  get ready(): boolean { return can && failures < PATIENCE && Date.now() > restUntil; },
  council,
  /** Puts the frame in the page and asks it. It is small: the harness itself is only fetched for the first prompt. */
  start(): void {
    if (frame) return;
    window.addEventListener('message', heard);
    frame = document.createElement('iframe');
    frame.title = 'Free AI at work in your browser';
    frame.src = FRAME;
    show();
    document.body.appendChild(frame);
    let tries = 0;
    const ask = setInterval(() => { if (can || ++tries > 40) clearInterval(ask); else tell({ type: 'bw-hello' }); }, 500);
  },
};

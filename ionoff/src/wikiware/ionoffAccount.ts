/**
 * The visitor's own AI account on ionoff: one sign-in, for the box at the foot of the window and for ionoff's chat.
 * The sign-in itself is shared with the sibling sites (account.js). The key never reaches this page: the server lends a pass.
 */
import { httpsCallable } from 'firebase/functions';
import { auth, functions } from '../firebase/config';
import { accountWindow, ownAccount, Provider } from './account';

/** What to come back to after the sign-in: words typed in the box, or the chat, which keeps its prompt itself. */
interface Luggage { draft?: string; chat?: boolean }

// Your own app at GitHub, for visitors with a Copilot plan; "" leaves the choice out. The same id is in functions/wikiware.settings.js.
const copilot = { clientId: '' };

// The third choice, a visitor's own subscriptions through onebrowser. Its window answers only the addresses entered there, so this
// copy leaves the choice out. With a bloomwinnow of your own: { ...BLOOMWINNOW, window: '<its address>/ask-for.html' }, BLOOMWINNOW being in account.js.
const gateway = null;

// The sign-in goes through ionoff's own address, so that its cookie is the site's: a callable function wraps what it takes and gives.
const signIn = async (what: string, body: object) => {
  const res = await fetch(`/or/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: body }) });
  const { result, error } = await res.json();
  return result || { error: error?.message || 'The sign-in could not be checked. Try again.' };
};

const PASS_MS = 5 * 60_000;
const watchers = new Set<() => void>();
let lent = { uid: '', until: 0, plans: false };
let tellProblem: (words: string) => void = () => {};
let luggage: Luggage = {};

export const own = ownAccount<Luggage>({
  label: 'ionoff.com', copilot, gateway, call: signIn,
  back: '/', // the one address the app at GitHub returns to; the visitor's own page is put back
  changed: () => {
    if (!own.on && lent.until) void lendOwnAccount().catch(() => {});
    watchers.forEach((tell) => tell());
  },
  problem: (words: string) => tellProblem(words),
});

/** Which account of the visitor's own chats run on, if any. Their subscriptions count once onebrowser's window can be asked. */
export const chatsOn = (): 'own' | 'copilot' | 'plans' | null => own.plans ? (own.ready ? 'plans' : null) : !own.on ? null : own.state.provider === 'copilot' ? 'copilot' : 'own';

const pick = (provider: Provider) => void own.leave(provider, luggage);
const accounts = accountWindow({ copilot, gateway, pick });

/** Opens the window with the accounts to choose from. */
export function chooseAccount(comeBackTo: Luggage): void {
  luggage = comeBackTo;
  accounts.open();
}

/** Calls `tell` whenever the visitor signs in or out. Returns what stops that. */
export function onAccountChange(tell: () => void): () => void {
  watchers.add(tell);
  return () => { watchers.delete(tell); };
}

export function onAccountProblem(tell: (words: string) => void): void {
  tellProblem = tell;
}

/** Before each call that runs on the visitor's AI: lends the server their account, or takes it back after they signed out. */
export async function lendOwnAccount(): Promise<void> {
  const uid = auth.currentUser?.uid || '';
  const on = chatsOn(), plans = on === 'plans';
  if (on ? lent.uid === uid && lent.plans === plans && lent.until - Date.now() > 60_000 : !lent.until) return;
  const pass = on && !plans ? await own.pass() : '';
  await httpsCallable(functions, 'changeIonoff')({ lend: pass, plans });
  lent = { uid, until: on ? Date.now() + PASS_MS : 0, plans };
}

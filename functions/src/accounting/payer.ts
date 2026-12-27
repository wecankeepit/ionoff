/**
 * Whose account an AI call runs on. ionoff takes no money, so there are five answers, tried in this order:
 *
 *  - own: the visitor signed in to an OpenRouter account of theirs (../../wikiware/accounts.js). The browser lends a pass, good
 *    for five minutes, right before it asks.
 *  - copilot: the same with their GitHub Copilot plan. The answers, grades and combined answer run on it (../copilotCouncil.ts). Small
 *    things around them, such as the title, use free models, because only GitHub's own program can ask on such a plan.
 *  - plans: subscriptions of theirs, asked through onebrowser by their own browser (../plansCouncil.ts). Small things run on free models too.
 *  - balance: what is left of a balance from when ionoff still had them. Nothing can be added to it.
 *  - free: free models only, through the gateway (../freeCouncil.ts) or on a key that can't spend.
 *
 * A handler calls `payer.enterWith(await payerFor(uid))` once. From there on, every call to a model in that request is checked in
 * one place (the interceptor below), whatever key or model the code that makes it had in mind.
 */
import {AsyncLocalStorage} from "node:async_hooks";
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import axios, {InternalAxiosRequestConfig} from "axios";
import {
  checkUserBalance,
  getSystemFunctionalityKey,
  getUserApiKey,
  isJubileeModeEnabled,
  provisionSystemFunctionalityKey,
} from "./openRouterKeyManager";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const accounts = require("../../wikiware/accounts");

export interface Payer {
  /** "house" is jubileeMode: a demo on ionoff's own key. */
  kind: "own" | "copilot" | "plans" | "balance" | "free" | "house";
  key: string;
  /** For "free", "copilot" and "plans": the free models, best first. */
  models?: string[];
  /** For "copilot": the visitor's sign-in at GitHub. Never logged or kept. */
  token?: string;
}

export const payer = new AsyncLocalStorage<Payer>();

/** Free prompts a day. OpenRouter allows an account 1,000 free requests a day, and one prompt takes about 12. */
export const FREE_A_DAY = {each: 20, all: 60};
export const FREE_MAX_AIS = 3;
/** Free models can take minutes. An answer gets this long, and the grades get the shorter time once the answers are in. */
export const FREE_WAIT_MS = {answer: 120_000, grades: 60_000};
export const FREE_USED_UP = "Today's free AI is used up. It comes back at midnight UTC, or you can use AI you've already paid for.";

/**
 * Whether calls to OpenRouter in this request may use free models only.
 * @return {boolean} True for free AI, for a GitHub Copilot plan and for subscriptions asked through onebrowser
 */
export function onFreeModels(): boolean {
  return ["free", "copilot", "plans"].includes(payer.getStore()?.kind || "");
}

const db = () => admin.firestore();
const lentDoc = (uid: string) => db().doc(`wikiwarePrivate/lent-${uid}`);
const isFree = (model: unknown): model is string => typeof model === "string" && /:free$/.test(model);

/**
 * Keeps the pass to the visitor's own account for the prompt that is about to be sent, or forgets it.
 * @param {string} uid - The visitor
 * @param {string} pass - What /or/pass gave, or "" after signing out
 * @param {boolean} plans - Whether the browser asks subscriptions of theirs instead
 * @return {Promise<boolean>} Whether an own account now pays
 */
export async function lend(uid: string, pass: string, plans = false): Promise<boolean> {
  const held = pass ? accounts.openPass(pass) : null;
  const own = !!held;
  await lentDoc(uid).set({
    pass: own ? pass : "", plans, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60_000),
  });
  return own || plans;
}

/** A model as OpenRouter's public list describes it, as far as it matters here. */
export interface OfferedModel {
  id: string;
  name: string;
  context_length?: number;
  pricing?: {prompt?: string; completion?: string};
  architecture?: {input_modalities?: string[]; output_modalities?: string[]};
}

/**
 * Picks the models that anyone can chat with for free. Left out: filters that only judge whether a text is safe, models made only to
 * call tools, and second names ("~maker/model-latest") of models that are listed anyway.
 * @param {OfferedModel[]} offered - OpenRouter's list
 * @return {OfferedModel[]} The free ones
 */
export function freeOnes(offered: OfferedModel[]): OfferedModel[] {
  return offered.filter(({id, pricing, architecture}) =>
    isFree(id) && Number(pricing?.prompt) === 0 && Number(pricing?.completion) === 0 && !/^~|guard|safety|moderation|toolcall/i.test(id) &&
    (architecture?.input_modalities || ["text"]).includes("text") && (architecture?.output_modalities || ["text"]).join() === "text");
}

let offers: {at: number; models: OfferedModel[]} = {at: 0, models: []};

/**
 * What OpenRouter offers for free right now. Free models come and go within days, so a list from yesterday isn't enough.
 * @return {Promise<OfferedModel[]>} The models, or an empty list when OpenRouter doesn't say
 */
export async function offeredFree(): Promise<OfferedModel[]> {
  if (Date.now() - offers.at < 10 * 60_000) return offers.models;
  try {
    const {data} = await axios.get("https://openrouter.ai/api/v1/models", {timeout: 10_000});
    offers = {at: Date.now(), models: freeOnes(data.data)};
  } catch (error) {
    logger.warn("The free models OpenRouter offers could not be read", {error: (error as Error).message});
  }
  return offers.models;
}

/**
 * Puts the free models in order: the ones ionoff has ranked first, then the others.
 * @param {string[]} ranked - Ids ionoff knows, best first
 * @param {string[]} offered - Ids that are free right now; empty when that is unknown
 * @return {string[]} Ids to ask
 */
export function inOrder(ranked: string[], offered: string[]): string[] {
  if (!offered.length) return ranked;
  return [...ranked.filter((id) => offered.includes(id)), ...offered.filter((id) => !ranked.includes(id))];
}

/**
 * The free models to ask right now, best first.
 * @return {Promise<string[]>} OpenRouter ids
 */
export async function freeModels(): Promise<string[]> {
  const [lists, offered] = await Promise.all([db().doc("system/modelLists").get(), offeredFree()]);
  const ranked = (lists.data()?.freeUnified?.models || []).map((m: {openrouterId?: string}) => m.openrouterId).filter(isFree);
  return inOrder(ranked, offered.map(({id}) => id));
}

/**
 * Finds who pays for this visitor's calls.
 * @param {string} uid - The visitor
 * @return {Promise<Payer>} Who pays
 */
export async function payerFor(uid: string): Promise<Payer> {
  const house = process.env.OPENROUTER_API_KEY;
  if (house && await isJubileeModeEnabled()) return {kind: "house", key: house};
  const lent = (await lentDoc(uid).get()).data();
  const held = accounts.openPass(lent?.pass);
  if (held?.provider === "openrouter") return {kind: "own", key: held.key};
  const copilot = held?.provider === "copilot";
  const plans = !held && lent?.plans === true && lent.expireAt?.toMillis() > Date.now();
  if (!copilot && !plans && (await checkUserBalance(uid)).canSend) {
    const key = await getUserApiKey(uid);
    if (key) return {kind: "balance", key};
  }
  // Free models never use the cent, so a paid model called by mistake can cost no more than that.
  const key = await getSystemFunctionalityKey("free-chats") ||
    (await provisionSystemFunctionalityKey("free-chats", "Chats on free models", 0.01)).fullKey;
  const models = await freeModels();
  return copilot ? {kind: "copilot", key, models, token: held.key} : {kind: plans ? "plans" : "free", key, models};
}

const freeDoc = () => db().doc(`wikiwarePrivate/freeChats-${new Date().toISOString().slice(0, 10)}`);

/**
 * How many free prompts this visitor has left today.
 * @param {string} uid - The visitor
 * @return {Promise<number>} Prompts
 */
export async function freeLeft(uid: string): Promise<number> {
  const used = (await freeDoc().get()).data();
  return Math.max(0, Math.min(FREE_A_DAY.each - (used?.by?.[uid] || 0), FREE_A_DAY.all - (used?.all || 0)));
}

/**
 * Takes one of today's free prompts.
 * @param {string} uid - The visitor
 * @return {Promise<boolean>} False when none is left
 */
export async function takeFreePrompt(uid: string): Promise<boolean> {
  return db().runTransaction(async (transaction) => {
    const used = (await transaction.get(freeDoc())).data() || {};
    const mine = used.by?.[uid] || 0;
    if (mine >= FREE_A_DAY.each || (used.all || 0) >= FREE_A_DAY.all) return false;
    transaction.set(freeDoc(), {
      all: (used.all || 0) + 1, by: {[uid]: mine + 1}, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 2 * 86_400_000),
    }, {merge: true});
    return true;
  });
}

/**
 * Which models a prompt runs on when free models are all there is: the free ones that were asked for, then the best others.
 * @param {string[]} wanted - The models the visitor's page chose
 * @param {string[]} free - The free models, best first
 * @return {string[]} At most FREE_MAX_AIS ids
 */
export function freeSelection(wanted: string[], free: string[]): string[] {
  const asked = wanted.filter((id) => free.includes(id));
  const most = Math.min(FREE_MAX_AIS, wanted.length || FREE_MAX_AIS);
  return [...asked, ...free.filter((id) => !asked.includes(id))].slice(0, most);
}

/**
 * Waits for a piece of work, but on free AI no longer than the grades may take.
 * @param {Promise<T>} work - The work
 * @return {Promise<T | null>} What it gave, or null when free AI took too long
 */
export async function patiently<T>(work: Promise<T>): Promise<T | null> {
  if (!onFreeModels()) return work;
  let timer: NodeJS.Timeout | undefined;
  const enough = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FREE_WAIT_MS.grades);
  });
  return Promise.race([work, enough]).finally(() => clearTimeout(timer));
}

/**
 * Reads the grades from a review that states each one plainly, so that no second call to a model is needed for it.
 * @param {string} review - What the grader wrote
 * @param {number} count - How many candidates it graded
 * @return {Record<string, string> | null} candidate1_grade and so on, or null unless every grade is clear
 */
export function plainGrades(review: string, count: number): Record<string, string> | null {
  const grades: Record<string, string> = {};
  for (let n = 1; n <= count; n++) {
    const said = [...review.matchAll(new RegExp(
      `[Cc]andidate[ _#]*${n}(?:[ _]*(?:[Ff]inal )?[Gg]rade)?["'*]*\\s*[:=–-]\\s*["'*]*([ABCDF])[+-]?["'*]*[ \\t]*(?=$|[\\n\\r,;}|.)])`, "g"))];
    if (!said.length || new Set(said.map((s) => s[1])).size > 1) return null;
    grades[`candidate${n}_grade`] = said[0][1];
  }
  return grades;
}

/**
 * The Google key, for the calls that go to Google directly. On free AI and on an account of the visitor's own there is none, so
 * that those calls go to OpenRouter.
 * @return {string | undefined} The key
 */
export function googleKey(): string | undefined {
  return payer.getStore()?.kind === "own" || onFreeModels() ? undefined : process.env.GOOGLE_API_KEY;
}

/**
 * Makes a request to a model fit who pays for it.
 * @param {InternalAxiosRequestConfig} config - The request
 * @return {InternalAxiosRequestConfig} The request, on the payer's key and, for free AI, on a free model
 */
export function fit(config: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
  const who = payer.getStore();
  if (!who || (who.kind !== "own" && !onFreeModels())) return config;
  const url = config.url || "";
  if (url.startsWith("https://generativelanguage.googleapis.com/")) throw new Error(`No direct call to Google when ${who.kind} AI pays.`);
  if (!/^https:\/\/openrouter\.ai\/api\/v1\/(chat\/completions|decisions)$/.test(url)) return config;
  config.headers.set("Authorization", `Bearer ${who.key}`);
  if (who.kind === "own") return config;
  config.timeout = Math.min(config.timeout || Infinity, FREE_WAIT_MS.answer);

  if (url.endsWith("/decisions")) throw new Error("No free model takes decisions.");
  const body = {...config.data};
  for (const paid of ["plugins", "models", "web_search_options"]) body[paid] = undefined;
  const asked = String(body.model || "").replace(/:online$/, "");
  const known = who.models || [];
  if (known.includes(asked)) {
    body.model = asked;
  } else {
    // A paid model was meant, so any free one will do: OpenRouter goes on to the next when one is busy, among three at most.
    body.model = known[0];
    if (known.length > 1) body.models = known.slice(0, 3);
  }
  if (!body.model) throw new Error("No free model is known.");
  body.provider = {...body.provider, max_price: {prompt: 0, completion: 0}};
  config.data = body;
  return config;
}
axios.interceptors.request.use(fit);

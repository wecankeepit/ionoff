/**
 * The place where using ionoff improves it. One function takes these things:
 *
 * A wish: a visitor says in the box (ionoff/src/wikiware/box.js) what should be different, or asks about ionoff.
 * A model answers, with style rules for that visitor's own browser. A wish that needs new code is kept for the daily cycle.
 * A visit: what a visit looked like, from ionoff/src/wikiware/visit.js.
 * A sign-in: /or/* on ionoff.com, for a visitor who uses an AI account of their own (../wikiware/accounts.js).
 * A loan: right before a prompt in ionoff's own chat, the pass to that account (accounting/payer.ts).
 * What a chat's council has so far, when it runs on the visitor's own subscriptions (plansCouncil.ts).
 *
 * One function and not three, because a new one can't be opened to the public with the rights this project's deploys have.
 *
 * Who pays: the visitor's own account when they signed in to one, else free models. Never ionoff.
 *
 * Wishes and visits are kept for 90 days in collections that no browser can read, without saying who it was.
 * ../wikiware/ is shared with the sibling sites and is never edited here: see wikiware/README.md in the desk repo.
 */
import {onCall, HttpsError, CallableRequest} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {getFirestore, FieldValue, Timestamp} from "firebase-admin/firestore";
import axios from "axios";
import {lend} from "./accounting/payer";
import {carried} from "./plansCouncil";
/* eslint-disable @typescript-eslint/no-var-requires */
const accounts = require("../wikiware/accounts");
const free = require("../wikiware/free");
const limits = require("../wikiware/limits");
const record = require("../wikiware/record");
const turns = require("../wikiware/turn");
const visits = require("../wikiware/visits");
const web = require("../wikiware/web");
const {site: SITE, gateway: GATEWAY} = require("../wikiware/settings");
/* eslint-enable @typescript-eslint/no-var-requires */

const PUBLIC_COPY = "wecankeepit/ionoff";
const FILE_CHARS = 60_000;
const LIGHT_MAX = 60; // a minute, for calls that ask no model
const USED_UP = "Today's free AI is used up. It comes back at midnight UTC, or you can use AI you've already paid for.";

const INSTRUCTIONS = `You are the prompt box at the very bottom of ionoff.com, for ionoff itself. The site is called ionoff. ionoff asks several AI models at once and shows their answers in one \
chat. Its motto is "better than any lone AI chatbot". A visitor writes to you to change how ionoff looks, in their own \
browser only, to ask how ionoff works, or to say what they think of it. Questions about anything else belong in ionoff's own prompt box; say so in one sentence.

It is a React app styled with Tailwind, with a light and a dark theme (class "dark" on the html element).

Answer with one JSON object and nothing else.

To look something up in the source first: {"read": ["<path from source-files>"]}, ${turns.READ} A change of looks rarely needs it: the page \
below says most.

To answer a question: {"say": "..."}, short and plain; Markdown is fine. If you don't know, say so; never invent a feature or a price.

To change the looks: {"say": "one short plain sentence about what changed", and one or both of:
- ${turns.CSS} The change must be plain to see at once on the page below. Many letter sizes here are fixed in px, so html or body alone \
changes little: for larger text, set the size on the elements that hold text, textarea, input and button included, each clearly larger than \
its size in the page. No rules for print or for parts that aren't there. Never hide or cover balances, costs or sign-in.
- ${turns.LATER}}
Change only what was asked.`;

let fileList: string[] = [];
let fileListAt = 0;

/**
 * Paths in the public copy that a wish or a question may need. Empty when GitHub can't be reached: the page is enough for most.
 * @return {Promise<string[]>} Paths
 */
async function sourceFiles(): Promise<string[]> {
  if (Date.now() - fileListAt < 6 * 3_600_000) return fileList;
  fileListAt = Date.now();
  try {
    const res = await axios.get(
      `https://api.github.com/repos/${PUBLIC_COPY}/git/trees/main?recursive=1`, {timeout: 5000});
    fileList = res.data.tree.map((f: {path: string}) => f.path)
      .filter((path: string) => /^(README\.md|ionoff\/(src\/.*\.(tsx?|css)|tailwind\.config\.js)|functions\/src\/.*\.ts)$/.test(path));
  } catch (error) {
    logger.warn("changeIonoff: no list of source files", {error: (error as Error).message});
  }
  return fileList;
}

/**
 * Reads files of the public copy.
 * @param {string[]} paths - What the model asked for
 * @return {Promise<string>} The files, each cut to a size a model can take in
 */
async function openFiles(paths: string[]): Promise<string> {
  const files = await Promise.all(paths.map(async (path) => {
    const body = !fileList.includes(path) ? undefined : await axios.get(
      `https://raw.githubusercontent.com/${PUBLIC_COPY}/main/${path}`,
      {timeout: 8000, responseType: "text", transformResponse: (x) => x}).then((res) => String(res.data), () => undefined);
    return turns.openedFile(path, body, FILE_CHARS);
  }));
  return files.join("\n");
}

/** What renews ionoff's nameless account at the gateway to free models, kept where only the server can read. */
const gatewayDoc = () => getFirestore().doc("wikiwarePrivate/gateway");
export const signIn = free.member({
  store: {
    load: async () => (await gatewayDoc().get()).data()?.refresh,
    save: (refresh: string) => gatewayDoc().set({refresh}),
  },
});

/**
 * Keeps one part of a visit. Needs no sign-in, and nothing about who it was is kept.
 * @param {CallableRequest} request - The call, with the part in data.visit
 */
async function keepVisit(request: CallableRequest): Promise<void> {
  if (!SITE.origins.includes(request.rawRequest.get("origin") || "")) return;
  const kept = await visits.add(request.data.visit, {
    agent: request.rawRequest.get("user-agent"), db: getFirestore, values: {FieldValue, Timestamp},
  });
  if (!kept) return;
  await visits.report({
    project: "ionoff", address: "",
  }).catch((error: Error) => logger.warn("changeIonoff: visit not reported", {error: error.message}));
}

/**
 * The visitor's sign-in to an AI account of their own. Reached as /or/* on ionoff.com, so that its cookie is the site's.
 * @param {CallableRequest} request - The call
 * @param {string} what - session, status, pass or signout
 * @return {Promise<object>} What the browser may know: never the key
 */
async function signedIn(request: CallableRequest, what: string): Promise<object> {
  const {rawRequest: req} = request;
  req.res?.set("Cache-Control", "private, no-store");
  try {
    const out = await accounts.account(what, {origin: req.headers.origin, cookie: req.headers.cookie, body: request.data});
    if (out.cookie) req.res?.set("Set-Cookie", out.cookie);
    return out.body;
  } catch (error) {
    logger.error("changeIonoff: sign-in", {error: (error as Error).message});
    return {error: "The sign-in could not be checked. Try again."};
  }
}

const text = (x: unknown, most: number): string => (typeof x === "string" ? x.slice(0, most) : "");

/**
 * What the visitor said, with the talk before it.
 * @param {object} data - What the browser sent. A page opened before there was a talk sends the wish alone.
 * @return {object[]} The messages, the visitor's words last
 */
export function talkOf(data: {wish?: unknown; messages?: unknown}): {role: string; content: string}[] {
  const wish = text(data?.wish, 4000).trim();
  const before = Array.isArray(data?.messages) ? data.messages.slice(-7, -1) : [];
  return [
    ...before.filter((m) => m && typeof m.content === "string" && m.content)
      .map((m) => ({role: m.role === "assistant" ? "assistant" : "user", content: m.content.slice(0, 2000)})),
    {role: "user", content: wish},
  ];
}

export const changeIonoff = onCall(
  {timeoutSeconds: 180, memory: "1GiB", maxInstances: 5},
  async (request) => {
    const started = Date.now();
    const address = limits.addressOf(request.rawRequest);
    const what = /^\/or\/(\w+)$/.exec(request.rawRequest.path)?.[1];
    if (what || request.data?.visit || typeof request.data?.lend === "string" || request.data?.council) {
      if (!limits.burstRateLimit(`light:${address}`, LIGHT_MAX)) throw new HttpsError("resource-exhausted", "Too many requests. Try again in a minute.");
      if (what) return signedIn(request, what);
      if (request.data.visit) {
        await keepVisit(request);
        return {};
      }
      if (!request.auth?.uid) throw new HttpsError("unauthenticated", "The page is still signing in. Try again in a moment.");
      if (request.data.council) return carried(request.auth.uid, request.data.council);
      return {own: await lend(request.auth.uid, request.data.lend, request.data.plans === true)};
    }

    if (!request.auth?.uid) throw new HttpsError("unauthenticated", "The page is still signing in. Try again in a moment.");
    const messages = talkOf(request.data);
    const wish = messages[messages.length - 1].content;
    if (!wish) throw new HttpsError("invalid-argument", "Say what should change.");
    // On their own subscriptions one question comes here several times (wikiware/turn.js, viaBrowser).
    if (!(request.data.plans ? limits.burstRateLimit(`own:${address}`, 20) : limits.burstRateLimit(address))) {
      throw new HttpsError("resource-exhausted", "Too many requests. Try again in a minute.");
    }

    const held = accounts.openPass(request.data.pass);
    if (request.data.pass && !held) {
      throw new HttpsError("failed-precondition", "Your sign-in has run out. Sign in again.", {account: "signin"});
    }
    const over = held ? null : turns.viaBrowser(request.data.plans);
    const pays = held ? "own" : over ? "subscriptions" : "free";
    if (pays === "free" && !GATEWAY) {
      throw new HttpsError("failed-precondition", "This copy of ionoff has no free AI: sign in to an account of yours below.");
    }
    if (pays === "free" && !(await limits.checkDailyIpLimit(address) && await limits.checkGlobalDailyCap())) {
      throw new HttpsError("resource-exhausted", USED_UP);
    }

    const target = text(request.data.target, 3000);
    const deadline = started + 160_000;
    const ask = over || held ? over || accounts.asker(held, {deadline}) :
      free.asker({signIn, deadline, zone: text(request.data.zone, 60), log: (line: object) => logger.info("changeIonoff: model", line)});
    const files = await sourceFiles();
    const more = {pointedAt: target.split("\n")[0]};
    try {
      const answer = await turns.answerTurn({
        messages, instructions: INSTRUCTIONS, open: files.length ? openFiles : null, web, pictures: true, files: request.data.files, zone: text(request.data.zone, 60),
        context: [
          ["pointed-at", target],
          ["page", text(request.data.page, 24_000), "tag#id.classes, width x height, letter size, color"],
          ["earlier-changes", text(request.data.css, 20_000)],
          ["source-files", files.join("\n")],
        ],
      }, ask);
      if (answer.ask) return {ask: answer.ask, kept: answer.kept};
      await record.keep(record.rowOf(wish, answer, more));
      logger.info("changeIonoff", {model: answer.by, cost: answer.cost, pays, changed: !!(answer.css || answer.pictures), later: answer.later});
      return {say: answer.say, css: answer.css, pictures: answer.pictures, later: answer.later, ...(held && answer.cost !== null ? {cost: answer.cost} : {})};
    } catch (e) {
      const error = e as Error & {account?: string; detail?: string};
      const usedUp = error instanceof free.UsedUp;
      await record.keep(record.rowOf(wish, null, {...more, ...(error.account || usedUp ? {failed: error.account || "free runs used up"} : {})}));
      logger.warn("changeIonoff: no answer", {pays, error: error.message, detail: error.detail});
      if (usedUp) throw new HttpsError("resource-exhausted", USED_UP);
      if (error.account) throw new HttpsError("failed-precondition", error.message, held ? {account: error.account} : undefined);
      throw new HttpsError("unavailable", held || over ? "No answer came. Your words are still here, so you can try again." :
        "Free AI can't answer right now. Try again later, or use AI you've already paid for.");
    }
  }
);

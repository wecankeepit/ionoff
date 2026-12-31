/**
 * Free chats through the gateway to free models that ionoff's sibling sites share (../wikiware/free.js, `gateway` in the settings).
 *
 * One free prompt is one run there: up to three AIs answer, grade each other without knowing who wrote what, and the best one writes the
 * combined answer. This file starts that run, follows it, and writes what comes back in the shape the page already reads, so that the page
 * can't tell the two routes apart. The combined answer is part of the run, so triggerSynthesis only waits for it (`councilAnswer`).
 *
 * The way back: set `freeChats` to "direct" in system/config. Free prompts then go to OpenRouter on ionoff's own free key again, with the next prompt.
 *
 * `freeHarness` there says whose AIs answer from inside the gateway's best free harness of the day, where they can look things up and compute: "on" for
 * everybody's, or one user's id for a trial. The model alone answers when the harness is slow or busy.
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import {FREE_MAX_AIS, FREE_USED_UP, freeModels, freeSelection} from "./accounting/payer";
import {signIn} from "./changeIonoff";
import {knownNow} from "./freeWeb";
import {Asked, CouncilRecord, forgottenAt, Grades, LETTERS, runDoc, Said, stopped} from "./councilRecord";
import {noteGraded} from "./finalAnswer";
/* eslint-disable @typescript-eslint/no-var-requires */
const free = require("../wikiware/free");
const {site: SITE, gateway: GATEWAY} = require("../wikiware/settings");
/* eslint-enable @typescript-eslint/no-var-requires */

/** What the records name as the instructions for grading and combining, which are the gateway's and not ionoff's. */
export const COUNCIL_PROMPTS = "shared-council-1";
const LOOK_EVERY_MS = 2_000;
const PHASE_ONE_MS = 450_000;
const PHASE_TWO_MS = 300_000;
const PROMPT_CHARS = 390_000; // the gateway takes 400,000
// Asked for "How do I keep basil alive indoors?", the AIs wrote eleven sections with tables, and it took over two minutes (26 December 2026)
const LENGTH = "Make the answer no longer than the question needs, but keep the details someone needs to act on it.";
// Measured in ten free chats on 26 December 2026: both think for 40 to 120 seconds before they grade, and 6 of their 16 grades never came
const SLOW_GRADERS = ["nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "z-ai/glm-4.7-flash"];
const makerOf = (id: string): string => id.split("/")[0];
const COLORS = ["#4f46e5", "#0d9488", "#b45309"];

type Row = {[key: string]: any};
interface Run {cid: string; tid: string}

export const FREE_FAILED = "Free AI can't answer right now. Try again later, or use your own AI, free or paid.";

/** Free AI gave nothing. */
class NoFreeAnswer extends Error {}

/**
 * What the visitor is told when free AI gave no answer. The page opens the window with the accounts to choose from when it sees the reason.
 * @param {unknown} error - What went wrong
 * @return {object} The reason for the page and the words for the visitor
 */
export function freeFailure(error: unknown): {reason: "FREE_USED_UP" | "FREE_FAILED"; words: string} {
  return error instanceof free.UsedUp ? {reason: "FREE_USED_UP", words: FREE_USED_UP} : {reason: "FREE_FAILED", words: FREE_FAILED};
}

/**
 * Whether a free prompt goes to the gateway. The settings that need calls of ionoff's own (a person's answer among the AIs', the
 * tournament, the check of the combined answer) keep the direct route.
 * @param {Row} message - The visitor's message
 * @param {Row | undefined} config - system/config
 * @return {boolean} True for the gateway
 */
export function throughGateway(message: Row, config: Row | undefined): boolean {
  if (!GATEWAY || config?.freeChats === "direct") return false;
  const sent = message.sendConfig || {};
  return !(message.txtEnabled || sent.txt || message.selfEvalEnabled || sent.selfeval || sent.plusHumanEnabled || message.baselineModel);
}

/**
 * Whether a model can do a council's whole job, which is to grade long answers as well as to write one. On 26 December 2026 the weak ones among three
 * made a combined answer take five minutes: too small to grade, or free only at a place that takes a few lines a minute. A model that failed every
 * time the gateway lately asked it doesn't sit either.
 * @param {Row} m - A row of the gateway's list
 * @return {boolean} True for a seat
 */
export function canGrade(m: Row): boolean {
  const billions = Number(/(?:^|[-/])(\d+(?:\.\d+)?)b(?=[-:]|$)/.exec(m.id)?.[1] || Infinity);
  const failing = m.live?.errors >= 2 && !m.live.okAnswers;
  return !SLOW_GRADERS.includes(m.id) && !failing && billions >= 8 && (m.measuredSpeed ?? 20) >= 20 &&
    (m.sources || []).some((s: Row) => s.free && !s.tpm && !s.otpm && (s.rpm ?? 5) >= 5);
}

/**
 * The models to seat: the ones the visitor's page asked for, as far as they are free today and up to it, then the gateway's best
 * ones in its own order, which follows how good they are and how often they really answer. Different makers first: two sizes of one model agree too easily.
 * @param {string[]} wanted - OpenRouter ids
 * @param {Row[]} catalog - The gateway's list
 * @param {boolean} europe - Google's free models may not serve visitors there
 * @return {string[]} At most FREE_MAX_AIS ids, never more than were asked for
 */
export function seatsFor(wanted: string[], catalog: Row[], europe: boolean): string[] {
  const usable = catalog
    .map((m) => europe ? {...m, sources: (m.sources || []).filter((s: Row) => s.host !== "aistudio.google.com")} : m)
    .filter(canGrade);
  const most = Math.min(FREE_MAX_AIS, wanted.length || FREE_MAX_AIS);
  const offered: string[] = free.choose(usable, wanted);
  const seated = offered.filter((id) => wanted.includes(id));
  for (const id of offered) if (!seated.some((s) => makerOf(s) === makerOf(id))) seated.push(id);
  return [...new Set([...seated, ...offered])].slice(0, most);
}

/**
 * The AIs that answer a free prompt right now, for the page to list before there is one. The page asks for them again with its prompt.
 * @param {boolean} europe - Whether the visitor is there
 * @return {Promise<string[]>} OpenRouter ids, or an empty list when that is unknown
 */
export async function freeSeats(europe: boolean): Promise<string[]> {
  try {
    const config = (await admin.firestore().doc("system/config").get()).data();
    return throughGateway({}, config) ? seatsFor([], await free.catalog(), europe) : freeSelection([], await freeModels());
  } catch (error) {
    logger.warn("freeCouncil: who sits is unknown", {error: (error as Error).message});
    return [];
  }
}

/**
 * The talk as one prompt, and how long to answer. When it is too long, the oldest parts go first.
 * @param {Said[]} history - The messages, the prompt last
 * @param {string} known - The day and time, and what the web says about it (freeWeb.ts)
 * @param {number} most - Letters
 * @return {string} The prompt
 */
export function asPrompt(history: Said[], known = "", most = PROMPT_CHARS): string {
  const now = history[history.length - 1]?.content || "";
  const before: string[] = [];
  let room = most - now.length - known.length - 200;
  for (const {role, content} of history.slice(0, -1).reverse()) {
    const part = role === "user" ? `<prompt>\n${content}\n</prompt>` : `<response>\n${content}\n</response>`;
    room -= part.length + 1;
    if (room < 0) break;
    before.unshift(part);
  }
  if (!before.length) return `${known}${known && "The prompt to answer:\n"}${now.slice(0, most - known.length)}\n\n${LENGTH}`;
  return `${known}The conversation so far:\n${before.join("\n")}\n\nThe current prompt, which is the one to answer:\n${now}\n\n${LENGTH}`;
}

/**
 * The answers that are in, one per seat, in the order they came. A seat that changed its model after a failure has a later answer.
 * @param {Row[]} events - The run's events
 * @return {Row[]} seat, model, text and tokens
 */
export function answersIn(events: Row[]): {seat: string; model: string; text: string; usage: Row}[] {
  const bySeat = new Map<string, any>();
  for (const e of inOrder(events)) {
    if (e.step !== "respond" || e.status !== "ok" || !e.to?.peerId || !e.response?.text?.trim()) continue;
    // `entry` is the catalog's name of the model that was really asked, `model` what its host calls it
    bySeat.set(e.to.peerId, {seat: e.to.peerId, model: e.to.entry || e.to.model, text: e.response.text, usage: e.response.usage || {}});
  }
  return [...bySeat.values()];
}

/**
 * The grades each seat gave. The first grade counts when a seat graded an answer twice.
 * @param {Row[]} events - The run's events
 * @return {Map} Grading seat to graded seat to letter
 */
export function gradesIn(events: Row[]): Map<string, Map<string, string>> {
  const by = new Map<string, Map<string, string>>();
  for (const e of inOrder(events)) {
    if (!["grade", "extract"].includes(e.step) || !e.parsed?.graderPeerId) continue;
    const given = by.get(e.parsed.graderPeerId) || new Map<string, string>();
    for (const g of e.parsed.grades || []) if (LETTERS.includes(g.grade) && !given.has(g.peerId)) given.set(g.peerId, g.grade);
    if (given.size) by.set(e.parsed.graderPeerId, given);
  }
  return by;
}

const inOrder = (events: Row[]): Row[] => [...events].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
const ended = (turn: Row): boolean => turn.status === "done" || turn.status === "error";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const documents = () => `https://firestore.googleapis.com/v1/projects/${GATEWAY.web.projectId}/databases/(default)/documents`;
const SEEN = ["seq", "step", "status", "to.peerId", "to.model", "to.entry", "response.text", "response.usage", "parsed"].map((f) => `mask.fieldPaths=${f}`).join("&");

/**
 * Calls one of the gateway's functions.
 * @param {string} name - runTurn or cancelTurn
 * @param {object} data - What it takes
 * @return {Promise<Row>} What it gives
 */
async function call(name: string, data: object): Promise<Row> {
  const res = await fetch(`https://us-central1-${GATEWAY.web.projectId}.cloudfunctions.net/${name}`, {
    method: "POST",
    headers: {"Authorization": `Bearer ${await signIn()}`, "Content-Type": "application/json", "Origin": SITE.address,
      "X-Site-Key": free.siteKey()},
    body: JSON.stringify({data}), signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({})) as Row;
  if (body.error?.status === "RESOURCE_EXHAUSTED") throw new free.UsedUp(String(body.error.message || "").slice(0, 200));
  if (!res.ok || !body.result) throw new NoFreeAnswer(`${name} ${res.status} ${String(body.error?.message || "").slice(0, 200)}`);
  return body.result;
}

/**
 * Reads a document, or a list of them, that belongs to the run.
 * @param {string} path - Where
 * @return {Promise<Row>} As Firestore's REST interface gives it
 */
async function look(path: string): Promise<Row> {
  const res = await fetch(`${documents()}/${path}`, {
    headers: {Authorization: `Bearer ${await signIn()}`}, signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`reading the run answered ${res.status}`);
  return await res.json() as Row;
}
const plain = (doc: Row): Row => free.fromFirestore({mapValue: {fields: doc.fields}}) || {};
const turnOf = async ({cid, tid}: Run): Promise<Row> =>
  plain(await look(`conversations/${cid}/turns/${tid}?mask.fieldPaths=status&mask.fieldPaths=error&mask.fieldPaths=synthesis`));
const eventsOf = async ({cid, tid}: Run): Promise<Row[]> =>
  ((await look(`conversations/${cid}/turns/${tid}/events?pageSize=300&${SEEN}`)).documents || []).map(plain);
const stop = ({cid, tid}: Run) => call("cancelTurn", {cid, tid}).catch(() => undefined);

/**
 * Asks the council, and writes its answers and grades into the conversation as they come.
 * @param {object} o - The prompt and what the records need
 * @return {Promise<string>} "answered", or "cancelled" when the visitor pressed stop
 */
export async function askCouncil(o: Asked): Promise<"answered" | "cancelled"> {
  const began = Date.now();
  const europe = o.message.sendConfig?.region === "eea";
  const models = seatsFor(o.wanted, await free.catalog(), europe);
  if (!models.length) throw new NoFreeAnswer("the gateway names no free model");
  const [known, config] = await Promise.all([knownNow(o), admin.firestore().doc("system/config").get().catch(() => null)]);
  const carry = ["on", o.userId].includes(config?.data()?.freeHarness);
  if (await stopped(o.conversationId, o.promptId)) return "cancelled";

  const run = await call("runTurn", {
    prompt: asPrompt(o.history, known),
    ...(europe ? {region: "eea"} : {}),
    council: {
      peers: models.map((model, i) => ({id: `s${i + 1}`, role: "council", color: COLORS[i], root: "free", model, ...(carry ? {carry} : {})})),
      secretary: {id: "secretary", role: "secretary", color: "#64748b"},
      grounding: "off", level: 2, stop: 1, // level 2: each AI grades all answers in one call, which is the fewest calls
    },
  }) as Run;
  logger.info("freeCouncil: asked", {conversationId: o.conversationId, models, europe, carry});
  await runDoc(o.conversationId, o.promptId).set({
    cid: run.cid, tid: run.tid, expireAt: forgottenAt(),
  });

  const record = new CouncilRecord(o, models.length, "free", COUNCIL_PROMPTS);
  await record.seated(models.map((model, i) => ({seat: `s${i + 1}`, model})));
  const {kept} = record;
  let turn: Row = {};
  let events: Row[] = [];
  do {
    await pause(LOOK_EVERY_MS);
    if (await stopped(o.conversationId, o.promptId)) {
      await stop(run);
      return "cancelled";
    }
    try {
      // The state first: what it says is done is then among the events
      turn = await turnOf(run);
      events = await eventsOf(run);
    } catch (error) {
      logger.warn("freeCouncil: could not look", {error: (error as Error).message});
      continue;
    }
    for (const answer of answersIn(events)) await record.answer(answer);
  } while (!ended(turn) && turn.status !== "synthesizing" && Date.now() - began < PHASE_ONE_MS);

  if (!ended(turn) && turn.status !== "synthesizing") await stop(run);
  if (!kept.length) throw new NoFreeAnswer(String(turn.error || "no answer in time").slice(0, 200));

  const given: Grades = kept.length > 1 ? gradesIn(events) : new Map();
  await record.finish(given);
  if (kept.length > 1) await noteGraded(o.conversationId, o.promptId);
  logger.info("freeCouncil: answers and grades are in", {
    conversationId: o.conversationId, answers: kept.length, graders: given.size, status: turn.status, ms: Date.now() - began,
  });
  return "answered";
}

/**
 * The combined answer of the run that answered this prompt.
 * @param {string} conversationId - The conversation
 * @param {string} promptId - The prompt
 * @return {Promise<object | null>} null when no council answered this prompt. `text` is empty when the council wrote no combined answer
 */
export async function councilAnswer(conversationId: string, promptId: string): Promise<{text: string; model: string} | null> {
  const run = promptId ? (await runDoc(conversationId, promptId).get()).data() as Run & Row | undefined : undefined;
  if (!run) return null;
  const until = Date.now() + PHASE_TWO_MS;
  while (run.copilot) {
    // Written by copilotCouncil.ts, which is still at work in the function that answered the prompt, or handed in by the page (plansCouncil.ts)
    const {written} = (await runDoc(conversationId, promptId).get().catch(() => null))?.data() as Row || {};
    if (written) return {text: written.text, model: written.model};
    if (Date.now() > until || await stopped(conversationId, promptId)) return {text: "", model: ""};
    await pause(LOOK_EVERY_MS);
  }
  for (;;) {
    const turn = await turnOf(run).catch(() => ({} as Row));
    // Some writers put the name their instructions give the combined answer above it
    if (ended(turn)) return {text: (turn.synthesis?.text || "").replace(/^([\s#*]*)candidate[ _]new\b[*\s]*(?::[*\s]*|\n+)/i, "$1"), model: turn.synthesis?.model || ""};
    if (Date.now() > until || await stopped(conversationId, promptId)) {
      await stop(run);
      return {text: "", model: ""};
    }
    await pause(LOOK_EVERY_MS);
  }
}

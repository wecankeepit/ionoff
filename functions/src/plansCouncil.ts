/**
 * Chats on the visitor's own subscriptions, through onebrowser on a computer of theirs.
 *
 * Up to three of their plans answer, grade each other without knowing who wrote what, and the best one writes the combined answer. That
 * council runs at the gateway, asked by a small window in the visitor's browser, because their sign-in never leaves that window. So the
 * page carries: it fetches the prompt this file wrote, and hands in what the council has so far (../../ionoff/src/wikiware/plansCouncil.ts,
 * through changeIonoff). The function that took the prompt waits for that and writes it in the shape the page has always read.
 *
 * Free AI can work the same way, in a frame of the visitor's own browser (tabCouncil.ts).
 *
 * What a page hands in is the visitor's own to make up. It reaches only their own conversation, so its grades stay out of the shared ranking.
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import {openRouterId} from "./copilotCouncil";
import {Asked, CouncilRecord, forgottenAt, Grades, LETTERS, runDoc, stopped} from "./councilRecord";
import {noteGraded} from "./finalAnswer";
import {asPrompt} from "./freeCouncil";
import {clock} from "./freeWeb";

export const PLANS_MAX_AIS = 3;
const PLANS_PROMPTS = "shared-council-1";
const LOOK_EVERY_MS = 2_000;
const PROMPT_CHARS = 300_000; // a document holds 1 MiB, and a letter takes up to three bytes
const ANSWER_CHARS = 90_000;

/** How long to wait for a page, and what its council is filed under. */
export interface Way {
  priority?: string;
  /** For a page's first word, between two words, and for the whole council */
  waits: {first: number; silent: number; all: number};
  /** Opens the gateway's own free models to the frame, for this one prompt. */
  ticket?: string;
}
const PLANS: Way = {waits: {first: 150_000, silent: 150_000, all: 450_000}}; // a page in the background may speak only once a minute

type Row = {[key: string]: any};
interface Seat {seat: string; name: string; model: string}
/** What the page handed in. */
export interface Said {
  stage: string;
  seats: Seat[];
  answers: {seat: string; text: string}[];
  grades: {by: string; of: string; grade: string}[];
  writer: string;
  text: string;
  failed: string;
}

export const PLANS_FAILED = "Your subscriptions couldn't answer that. Try again, or go back to free AI.";
class NoAnswer extends Error {}

/**
 * @param {unknown} error - What went wrong
 * @return {object} The reason for the page and the words for the visitor
 */
export const plansFailure = (error: unknown): {reason: "PLANS_FAILED"; words: string} =>
  ({reason: "PLANS_FAILED", words: error instanceof NoAnswer ? error.message : PLANS_FAILED});

const saidDoc = (conversationId: string, promptId: string) =>
  admin.firestore().doc(`wikiwarePrivate/council-${conversationId}-${promptId}-said`);
const words = (x: unknown, most: number): string => typeof x === "string" ? x.slice(0, most) : "";
const rows = (x: unknown, most: number): Row[] => Array.isArray(x) ? x.slice(0, most).filter((r) => r && typeof r === "object") : [];

/**
 * What a page may hand in, and nothing else.
 * @param {Row} x - What it sent
 * @return {Said} The council so far
 */
export function saidBy(x: Row): Said {
  const seats = rows(x.seats, PLANS_MAX_AIS).map((s) => ({seat: words(s.seat, 20), name: words(s.name, 40), model: words(s.model, 80)}));
  const known = (seat: unknown): seat is string => seats.some((s) => s.seat === seat);
  return {
    stage: words(x.stage, 20), seats,
    answers: rows(x.answers, PLANS_MAX_AIS).filter((a) => known(a.seat)).map((a) => ({seat: a.seat, text: words(a.text, ANSWER_CHARS)})).filter((a) => a.text.trim()),
    grades: rows(x.grades, PLANS_MAX_AIS ** 2).filter((g) => known(g.by) && known(g.of) && LETTERS.includes(g.grade)).map(({by, of, grade}) => ({by, of, grade})),
    writer: known(x.writer) ? x.writer : "", text: words(x.text, ANSWER_CHARS), failed: words(x.failed, 400),
  };
}

const modelOf = ({name, model}: Seat): string => model.includes("/") ? model : model ? openRouterId(model) : name;

/**
 * The page's side: fetches the prompt, says that it is still there, or hands in what the council has.
 * @param {string} uid - Who asks
 * @param {Row} data - conversationId, promptId, and `alive` or `said`
 * @return {Promise<object>} `wait` before the prompt is written, `ask` with it, `over` when nothing more is needed
 */
export async function carried(uid: string, data: Row): Promise<{wait?: true; over?: true; ask?: string; ais?: number; ticket?: string}> {
  const ids = [data?.conversationId, data?.promptId];
  if (!ids.every((id) => typeof id === "string" && /^[\w-]{1,128}$/.test(id))) return {over: true};
  const [conversationId, promptId] = ids as string[];
  const run = (await runDoc(conversationId, promptId).get()).data();
  if (!run) return {wait: true};
  if (run.uid !== uid || run.over) return {over: true};
  if (!data.said && !data.alive) return {ask: run.prompt, ais: run.ais, ...(run.ticket && {ticket: run.ticket})};
  const said = data.said ? saidBy(data.said) : undefined;
  await saidDoc(conversationId, promptId).set({at: Date.now(), expireAt: forgottenAt(), ...(said && {said})}, {merge: true});
  if (said && (said.stage === "done" || said.failed)) {
    const writer = said.seats.find((s) => s.seat === said.writer);
    // The combined answer, for triggerSynthesis. Without one, the best answer stands
    await runDoc(conversationId, promptId).update({prompt: "", over: true, written: {text: writer ? withoutName(said.text) : "", model: writer ? modelOf(writer) : ""}});
  }
  return data.alive && await stopped(conversationId, promptId) ? {over: true} : {};
}

// Some writers put the name their instructions give the combined answer above it
const withoutName = (text: string): string => text.replace(/^([\s#*]*)candidate[ _]new\b[*\s]*(?::[*\s]*|\n+)/i, "$1");

/**
 * Leaves the prompt for the page, and writes answers and grades into the conversation as the page hands them in.
 * @param {Asked} o - The prompt and what the records need
 * @param {Way} way - Whose AIs the page asks
 * @return {Promise<string>} "answered", or "cancelled" when the visitor pressed stop
 */
export async function askPlans(o: Asked, way = PLANS): Promise<"answered" | "cancelled"> {
  const began = Date.now();
  const run = runDoc(o.conversationId, o.promptId);
  const ais = Math.min(PLANS_MAX_AIS, o.wanted.length || PLANS_MAX_AIS);
  // `copilot` tells triggerSynthesis that the combined answer comes to this document
  await run.set({copilot: true, uid: o.userId, ais, prompt: asPrompt(o.history, clock(o.message), PROMPT_CHARS), expireAt: forgottenAt(),
    ...(way.ticket && {ticket: way.ticket})});
  const record = new CouncilRecord(o, ais, way.priority || o.message.sendConfig?.prioritize || "custom", PLANS_PROMPTS, true);
  const {kept} = record;
  let said: Said | undefined;
  let heard = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    if (await stopped(o.conversationId, o.promptId)) {
      await run.update({over: true});
      return "cancelled";
    }
    const now = await saidDoc(o.conversationId, o.promptId).get().then((d) => d.data(), () => undefined);
    said = now?.said || said;
    heard = now?.at || heard;
    if (said?.seats.length) {
      const {seats, answers} = said;
      await record.seated([...seats].sort((a, b) => a.seat < b.seat ? -1 : 1).map((s) => ({seat: s.seat, model: modelOf(s)})));
      for (const {seat, text} of answers) await record.answer({seat, text, model: modelOf(seats.find((s) => s.seat === seat) as Seat)});
    }
    if (said && (said.failed || ["combining", "done"].includes(said.stage))) break;
    if (Date.now() - (heard || began) > (heard ? way.waits.silent : way.waits.first) || Date.now() - began > way.waits.all) break;
  }
  if (!kept.length) {
    await run.update({over: true, prompt: ""});
    throw new NoAnswer(said?.failed || "No answer came from your subscriptions. Keep this page and onebrowser's window open while they work, or go back to free AI.");
  }
  const given: Grades = new Map();
  for (const {by, of, grade} of said?.grades || []) given.set(by, (given.get(by) || new Map<string, string>()).set(of, grade));
  await record.finish(given);
  if (kept.length > 1) await noteGraded(o.conversationId, o.promptId);
  logger.info("plansCouncil: done", {conversationId: o.conversationId, answers: kept.length, graders: given.size, ms: Date.now() - began});
  return "answered";
}

/**
 * Chats on the visitor's own GitHub Copilot plan.
 *
 * On a paid plan up to three AIs of different makers answer, grade each other without knowing who wrote what, and the best one writes the
 * combined answer. On GitHub's free plan nobody can name a model: GitHub picks one, and its answer is the answer.
 *
 * All of it happens in the function that takes the prompt, because the sign-in is lent for a few minutes only. triggerSynthesis waits for the
 * combined answer (`councilAnswer` in freeCouncil.ts). GitHub's own program does the asking (../wikiware/copilot.js).
 */
import * as logger from "firebase-functions/logger";
import {plainGrades} from "./accounting/payer";
import {Answer, Asked, CouncilRecord, forgottenAt, Grades, LETTERS, runDoc, stopped} from "./councilRecord";
import {noteGraded} from "./finalAnswer";
import {asPrompt} from "./freeCouncil";
import {knownNow} from "./freeWeb";
/* eslint-disable @typescript-eslint/no-var-requires */
const accounts = require("../wikiware/accounts");
const copilot = require("../wikiware/copilot");
/* eslint-enable @typescript-eslint/no-var-requires */

export const COPILOT_MAX_AIS = 3;
const COPILOT_PROMPTS = "copilot-council-1";
const WAIT_MS = {answer: 180_000, grades: 60_000, combined: 120_000};
const LOOK_EVERY_MS = 2_000;
const AUTO = "auto";
/** GitHub names models without their maker, OpenRouter with it. */
const MAKERS: {[family: string]: string} = {
  claude: "anthropic", gpt: "openai", gemini: "google", grok: "x-ai", kimi: "moonshotai", mai: "microsoft", llama: "meta-llama", mistral: "mistralai",
};
const CATEGORIES = ["versatile", "lightweight", "powerful"];
const PRICES = ["low", "medium", "high", "very_high"];

/** A model as GitHub's list describes it, as far as it matters here. */
export interface Listed {id: string; modelPickerCategory?: string; modelPickerPriceCategory?: string}
interface Asker {(prompt: string): Promise<{text: string; by: string | null}>}

/** What the visitor is told when the plan gave no answer. */
export const COPILOT_FAILED = "GitHub Copilot couldn't answer that. Try again, or go back to free AI.";

/**
 * @param {unknown} error - What went wrong
 * @return {object} The reason for the page and the words for the visitor
 */
export function copilotFailure(error: unknown): {reason: "COPILOT_FAILED"; words: string} {
  return {reason: "COPILOT_FAILED", words: error instanceof accounts.AccountError ? (error as Error).message : COPILOT_FAILED};
}

const family = (id: string): string => /^[a-z]+/i.exec(id)?.[0].toLowerCase() || id;
const bare = (id: string): string => id.toLowerCase().replace(/^.*\//, "").replace(/:.*$/, "").replace(/\./g, "-");

/**
 * The name ionoff's records and pages know a model by.
 * @param {string} id - GitHub's name
 * @param {string[]} wanted - OpenRouter ids the page chose
 * @return {string} An OpenRouter id
 */
export function openRouterId(id: string, wanted: string[] = []): string {
  const maker = MAKERS[family(id)];
  return wanted.find((w) => bare(w) === bare(id)) || (maker ? `${maker}/${id}` : id);
}

/**
 * The models to ask: those the page chose, as far as the plan has them, then one each of other makers. Models for writing code sit only when chosen.
 * @param {string[]} wanted - OpenRouter ids
 * @param {Listed[]} listed - What the plan offers by name
 * @return {string[]} GitHub's names, at most COPILOT_MAX_AIS and never more than were asked for. "auto" when none can be named
 */
export function modelsToAsk(wanted: string[], listed: Listed[]): string[] {
  if (!listed.length) return [AUTO];
  const most = Math.min(COPILOT_MAX_AIS, wanted.length || COPILOT_MAX_AIS);
  const chosen = wanted.flatMap((w) => listed.find(({id}) => bare(id) === bare(w))?.id || []);
  const place = (order: string[], what?: string) => what && order.includes(what) ? order.indexOf(what) : 1;
  const others = listed.filter(({id, modelPickerPriceCategory}) => !/cod(e|ex)\b/i.test(id) && modelPickerPriceCategory !== "very_high")
    .sort((a, b) => place(CATEGORIES, a.modelPickerCategory) - place(CATEGORIES, b.modelPickerCategory) ||
      place(PRICES, a.modelPickerPriceCategory) - place(PRICES, b.modelPickerPriceCategory));
  const seated = [...new Set(chosen)];
  for (const {id} of others) if (!seated.some((s) => family(s) === family(id))) seated.push(id);
  return seated.length ? seated.slice(0, most) : [AUTO];
}

const listOf = (answers: Answer[]): string => answers.map(({text}, i) => `<candidate_${i + 1}>\n${text}\n</candidate_${i + 1}>`).join("\n\n");

const gradingPrompt = (talk: string, answers: Answer[]): string => `Several AIs answered the same prompt. Grade each answer on how correct, useful and clear it is: \
A (excellent), B (good), C (fair), D (poor) or F (fails). Length and order don't count.

<prompt>\n${talk}\n</prompt>

${listOf(answers)}

Reply with one line for each candidate and nothing else, such as "Candidate 1: B".`;

const combiningPrompt = (talk: string, answers: Answer[]): string => `Several AIs answered the same prompt. Write the one answer that is better than each of them: keep \
what is right and useful, leave out what is wrong or repeated. Don't mention the candidates.

<prompt>\n${talk}\n</prompt>

${listOf(answers)}

Reply with the answer only.`;

/**
 * The answer with the best grades. The first one when there are none.
 * @param {Answer[]} answers - The answers
 * @param {Grades} given - The grades
 * @return {Answer} The best
 */
export function bestOf(answers: Answer[], given: Grades): Answer {
  const mark = ({seat}: Answer) => {
    const marks = [...given.values()].flatMap((by) => by.has(seat) ? [LETTERS.length - LETTERS.indexOf(by.get(seat) as string)] : []);
    return marks.length ? marks.reduce((a, b) => a + b, 0) / marks.length : 0;
  };
  return [...answers].sort((a, b) => mark(b) - mark(a))[0];
}

/**
 * Asks on the visitor's plan, and writes answers, grades and the combined answer as they come.
 * @param {Asked} o - The prompt, what the records need, and the visitor's sign-in at GitHub
 * @return {Promise<string>} "answered", or "cancelled" when the visitor pressed stop
 */
export async function askCopilot(o: Asked & {token: string}): Promise<"answered" | "cancelled"> {
  const began = Date.now();
  const asker = (model: string, ms: number): Asker => accounts.asker({provider: "copilot", key: o.token}, {model, deadline: Date.now() + ms});
  const [listed, known]: [Listed[], string] = await Promise.all([copilot.models(o.token).catch((error: Error) => {
    logger.warn("copilotCouncil: no list of models", {error: error.message.slice(0, 200)});
    return [];
  }), knownNow(o)]);
  if (await stopped(o.conversationId, o.promptId)) return "cancelled";
  const models = modelsToAsk(o.wanted, listed);
  const talk = asPrompt(o.history, known);
  const record = new CouncilRecord(o, models.length, o.message.sendConfig?.prioritize || "custom", COPILOT_PROMPTS);
  if (models[0] !== AUTO) await record.seated(models.map((model, i) => ({seat: `s${i + 1}`, model: openRouterId(model, o.wanted)})));
  logger.info("copilotCouncil: asked", {conversationId: o.conversationId, models, listed: listed.length});

  let over = false;
  const failures: Error[] = [];
  const answerOf = async (model: string, seat: string) => {
    try {
      const {text, by} = await asker(model, WAIT_MS.answer)(talk);
      if (!text.trim()) throw new Error("an empty answer");
      const id = openRouterId(model === AUTO ? by || AUTO : model, o.wanted);
      // GitHub's own pick is known once it answered. The page keeps its list for the next prompt when the plan has named AIs, which only failed now
      if (!over && model === AUTO) await record.seated([{seat, model: id}], models[0] === AUTO);
      if (!over) await record.answer({seat, model: id, text});
    } catch (error) {
      failures.push(error as Error);
      logger.warn("copilotCouncil: no answer", {model, error: (error as Error).message, detail: (error as {detail?: string}).detail});
    }
  };
  // Resolves false when the visitor pressed stop before the work was done
  const unlessStopped = async (work: Promise<unknown>): Promise<boolean> => {
    let done = false;
    const ended = work.finally(() => {
      done = true;
    });
    while (!done) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([ended, new Promise((resolve) => {
        timer = setTimeout(resolve, LOOK_EVERY_MS);
      })]).finally(() => clearTimeout(timer));
      if (!done && await stopped(o.conversationId, o.promptId)) {
        over = true;
        return false;
      }
    }
    return true;
  };

  if (!await unlessStopped(Promise.all(models.map((model, i) => answerOf(model, `s${i + 1}`))))) return "cancelled";
  // A plan can list models it doesn't let anyone name. GitHub's own pick is open to every plan
  if (!record.kept.length && models[0] !== AUTO && !await unlessStopped(answerOf(AUTO, "auto"))) return "cancelled";
  const {kept} = record;
  if (!kept.length) throw failures[failures.length - 1];

  const given: Grades = new Map();
  if (kept.length > 1) {
    const seats = new Map(kept.map((k) => [k.seat, models[Number(k.seat.slice(1)) - 1]]));
    const prompt = gradingPrompt(talk, kept);
    const graded = await unlessStopped(Promise.all(kept.map(async ({seat}) => {
      const said = await asker(seats.get(seat) as string, WAIT_MS.grades)(prompt).catch((error: Error) => {
        logger.warn("copilotCouncil: no grades", {model: seats.get(seat), error: error.message});
        return null;
      });
      const grades = said && plainGrades(said.text, kept.length);
      if (grades) given.set(seat, new Map(kept.map((k, i) => [k.seat, grades[`candidate${i + 1}_grade`]])));
    })));
    if (!graded) return "cancelled";
    // Before the go-ahead: from then on the page may ask for the combined answer at any moment
    await runDoc(o.conversationId, o.promptId).set({copilot: true, expireAt: forgottenAt()});
    await record.finish(given);
    if (kept.length > 1) await noteGraded(o.conversationId, o.promptId);
    const best = bestOf(kept, given);
    const text = await asker(seats.get(best.seat) as string, WAIT_MS.combined)(combiningPrompt(talk, kept)).then((said) => said.text, (error: Error) => {
      logger.warn("copilotCouncil: no combined answer", {model: best.model, error: error.message});
      return ""; // the best answer stands
    });
    await runDoc(o.conversationId, o.promptId).update({written: {text, model: best.model}});
  } else {
    await record.finish(given);
    if (kept.length > 1) await noteGraded(o.conversationId, o.promptId);
  }
  logger.info("copilotCouncil: done", {conversationId: o.conversationId, answers: kept.length, graders: given.size, ms: Date.now() - began});
  return "answered";
}

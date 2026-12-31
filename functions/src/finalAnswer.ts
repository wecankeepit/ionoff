/**
 * The final answer without the page. The open page asks for it once the grades are in, and it is the quicker one. But a tab that was closed or
 * put to sleep asks hours later or never, so `finishAnswer` (index.ts) looks a little later and asks in its place. Both go through the same lock.
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import {payer} from "./accounting/payer";
import {compareMajorityJudgment, countsFromGrades, normalizeGrade, totalCount} from "./majorityJudgment";

type Row = {[key: string]: any};

/** Notes that wait for `finishAnswer`: conversations/{conversationId}/_graded/{promptId}. No visitor can read or write them. */
export const GRADED = "_graded";
/** The page waits four seconds after the last grade and may have to wake a function. */
export const PAGE_FIRST_MS = 20_000;

/**
 * Notes that a prompt's answers are graded. Never throws: the page can still ask.
 * @param {string} conversationId - The conversation
 * @param {string} promptId - The prompt
 */
export async function noteGraded(conversationId: string, promptId: string): Promise<void> {
  await admin.firestore().doc(`conversations/${conversationId}/${GRADED}/${promptId}`)
    .set({at: new Date(), pays: payer.getStore()?.kind || ""})
    .catch((error: Error) => logger.error("finalAnswer: no note", {conversationId, error: error.message}));
}

const millis = (at: any): number => at?.toMillis?.() ?? new Date(at || 0).getTime();

/**
 * Ranks the AIs of a conversation, best first, by majority judgment over all its peer grades, as the page does (calculateRankings).
 * @param {Row[]} messages - The conversation's messages
 * @param {string} promptId - The prompt, whose decision scores part a tie at level 0
 * @param {boolean} instant - Whether the prompt ran at level 0
 * @return {string[]} Displayed model names
 */
export function rankedNames(messages: Row[], promptId: string, instant: boolean): string[] {
  const letters = new Map<string, string[]>();
  const scores = new Map<string, number[]>();
  for (const {rawGradingData: raw, isGradingResponse} of messages) {
    if (!isGradingResponse || !raw || raw.isSelfEval === true) continue;
    (raw.candidateModelIds || []).forEach((name: string, i: number) => {
      const letter = String(raw.extractedGrades?.[`candidate${i + 1}_grade`] || "").trim().toUpperCase().replace(/^[*\-•>\s]+/, "");
      if (!/^[ABCDF]$/.test(letter)) return;
      letters.set(name, [...letters.get(name) || [], letter]);
      const score = raw.candidateDecisionScores?.[i];
      if (raw.judgeType === "decision" && raw.userPromptMessageId === promptId && Number.isFinite(score)) scores.set(name, [...scores.get(name) || [], score]);
    });
  }
  const mean = (name: string) => {
    const all = scores.get(name);
    return instant && all ? all.reduce((a, b) => a + b, 0) / all.length : null;
  };
  return [...letters].map(([name, given]) => ({name, counts: countsFromGrades(given.map(normalizeGrade)), mean: mean(name)}))
    .sort((a, b) => compareMajorityJudgment(a.counts, b.counts) ||
      (a.mean !== null && b.mean !== null ? b.mean - a.mean : 0) || totalCount(b.counts) - totalCount(a.counts))
    .map(({name}) => name);
}

/**
 * What the page would send to triggerSynthesis for a prompt.
 * @param {string} conversationId - The conversation
 * @param {string} userId - Its owner
 * @param {string} promptId - The prompt
 * @param {Row[]} messages - All messages of the conversation, each with its id, oldest first
 * @return {Row | null} null when there is nothing to combine, when it is there already, or when a person has a part in it
 */
export function askFor(conversationId: string, userId: string, promptId: string, messages: Row[]): Row | null {
  const prompt = messages.find((m) => m.id === promptId);
  if (!prompt || prompt.role !== "user" || !prompt.content || prompt.overwritten) return null;
  const sent = prompt.sendConfig || {};
  if (sent.txt || sent.plusHumanEnabled || prompt.txtEnabled || prompt.plusHumanEnabled) return null; // waits for a person
  const mine = messages.filter((m) => m.userPromptMessageId === promptId && m.role === "assistant");
  if (mine.some((m) => m.isSynthesized && !m.synthesisVariant)) return null;

  const ranked = rankedNames(messages, promptId, sent.instantJudging === true && !prompt.instantJudgingFallback);
  const place = (name: string) => ranked.includes(name) ? ranked.indexOf(name) : 999;
  const aiResponses = mine
    .filter((m) => m.isPromptResponse === true && m.modelUsed && !m.isSynthesized && !m.synthesisVariant && !m.isGradingResponse && !m.isHumanResponse)
    .map((m) => ({
      modelId: m.actualModelId || m.modelUsed.replace(/\s*\((high|low|medium|default)\)\s*$/, ""),
      displayedModelId: m.modelUsed, content: m.content, costUSD: m.costUSD || 0, isHumanResponse: false,
    }))
    .sort((a, b) => place(a.displayedModelId) - place(b.displayedModelId));
  if (aiResponses.length < 2) return null;

  return {
    conversationId, userId, aiResponses, userPrompt: prompt.content, userPromptMessageId: promptId,
    conversationHistory: messages
      .filter((m) => millis(m.timestamp) < millis(prompt.timestamp) && (m.role === "user" || (m.role === "assistant" && m.isSynthesized === true)))
      .map(({role, content}) => ({role, content})),
    reasoningEffort: sent.reasoning || "default", webEnabled: sent.webGrounding ?? true, selfEvalEnabled: sent.selfeval ?? false,
    txtEnabled: false, plusHumanEnabled: false, prioritize: sent.prioritize || "balance", gradingPromptVersion: "v1",
  };
}

/**
 * Looks whether the page has asked for the final answer, and asks in its place if not.
 * @param {object} o - `pays`: whose account the answers ran on; `paysNow`: whose account a call would run on now; `ask`: triggerSynthesis's work
 * @return {Promise<string>} What was done, for the log
 */
export async function finishWithoutPage(o: {
  conversationId: string; promptId: string; pays: string; paysNow: (uid: string) => Promise<string>; ask: (data: Row) => Promise<Row>;
}): Promise<string> {
  const conversation = admin.firestore().doc(`conversations/${o.conversationId}`);
  const lock = (await conversation.collection("_locks").doc(`synthesis-${o.promptId}`).get()).data();
  if (lock && lock.status !== "failed") return "the page asked";
  const {userId, cancelProcessing} = (await conversation.get()).data() || {};
  if (!userId || userId === "batch-test-system") return "not a visitor's";
  if (cancelProcessing) return "stopped";
  const {docs} = await conversation.collection("messages").orderBy("timestamp", "asc").get();
  const data = askFor(o.conversationId, userId, o.promptId, docs.map((d) => ({...d.data(), id: d.id})));
  if (!data) return "nothing to combine";
  // A visitor lends their own account for five minutes. Once that is over, only their page can lend it again
  if (o.pays === "own" && await o.paysNow(userId) !== "own") return "left to the page: its account is needed";
  const said = await o.ask(data);
  return said.success ? "asked without the page" : `not asked: ${said.message}`;
}

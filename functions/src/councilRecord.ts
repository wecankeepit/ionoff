/**
 * What a council leaves in the conversation: answers, grades and the go-ahead for the combined answer, in the shape the page has always read
 * from ionoff's own calls. Used by freeCouncil.ts, copilotCouncil.ts and plansCouncil.ts.
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import {getDisplayedModelID} from "./modelDisplayUtils";

type Row = {[key: string]: any};
export interface Said {role: string; content: string}
export interface Answer {seat: string; model: string; text: string; usage?: Row}
/** Grading seat to graded seat to letter. */
export type Grades = Map<string, Map<string, string>>;

/** A prompt for a council, and what the records need. */
export interface Asked {
  conversationId: string;
  promptId: string;
  userId: string;
  message: Row;
  history: Said[];
  /** The models the visitor's page chose, as OpenRouter ids */
  wanted: string[];
  reasoningEffort: "default" | "low" | "high";
  countWords: (text: string) => number;
  cleanup: (text: string) => string;
}

export const LETTERS = ["A", "B", "C", "D", "F"];

/** What a council's run is remembered by until its combined answer is read. Only the server can read it. */
export const runDoc = (conversationId: string, promptId: string) =>
  admin.firestore().doc(`wikiwarePrivate/council-${conversationId}-${promptId}`);
const KEPT_MS = 2 * 86_400_000;
export const forgottenAt = () => admin.firestore.Timestamp.fromMillis(Date.now() + KEPT_MS);

/**
 * Whether the visitor pressed stop, for this prompt or for the whole conversation.
 * @param {string} conversationId - The conversation
 * @param {string} promptId - The prompt
 * @return {Promise<boolean>} True when the run should end
 */
export async function stopped(conversationId: string, promptId: string): Promise<boolean> {
  const talk = await admin.firestore().doc(`conversations/${conversationId}`).get().catch(() => null);
  return talk?.get("cancelProcessing") === true || talk?.data()?.promptCancellations?.[promptId]?.cancelProcessing === true;
}

/** Writes one council's records. */
export class CouncilRecord {
  /** The answers that are in the conversation, in the order they came */
  readonly kept: (Answer & {shown: string; chipId: number | null})[] = [];
  private readonly began = Date.now();
  private readonly conversation: admin.firestore.DocumentReference;
  private readonly messages: admin.firestore.CollectionReference;
  private readonly chips: Row[];
  /** Who sits where, as the page was last told */
  private sitting: {seat: string; model: string}[] = [];
  private telling: Promise<void> = Promise.resolve();

  /**
   * @param {Asked} o - The prompt
   * @param {number} seats - How many AIs were asked
   * @param {string} priority - What the grades are filed under
   * @param {string} promptVersion - What the records name as the instructions for grading
   * @param {boolean} apart - Whether the grades stay out of the ranking everyone shares
   */
  constructor(private readonly o: Asked, private readonly seats: number, private readonly priority: string, private readonly promptVersion: string,
    private readonly apart = false) {
    this.conversation = admin.firestore().collection("conversations").doc(o.conversationId);
    this.messages = this.conversation.collection("messages");
    this.chips = o.message.chipAssignments || [];
  }

  /**
   * Tells the page which AIs really answer, when they aren't the ones it chose. Until 26 December 2026 the page listed three AIs while three
   * others answered. The colors stay where they are: the first AI has the first color.
   * @param {object[]} sitting - Each seat with the OpenRouter id of its AI
   * @param {boolean} next - Whether the page's list for the next prompt changes too
   */
  async seated(sitting: {seat: string; model: string}[], next = true): Promise<void> {
    const {o, chips} = this;
    this.sitting = sitting;
    if (!chips.length || sitting.map(({model}) => model).join() === chips.map((c) => c.openrouterId).join()) return;
    const before: Row[] = o.message.sendConfig?.selectedModels || [];
    // One after the other, so that the last word is the newest
    this.telling = this.telling.then(async () => {
      const now = await Promise.all(sitting.map(async ({model}, i) => ({
        chipId: i, color: chips[i % chips.length].color, openrouterId: model, displayedModelID: await getDisplayedModelID(model),
      })));
      const selectedModels = now.map(({openrouterId, displayedModelID}) => before.find((m) => m.openrouterId === openrouterId) ||
        {openrouterId, name: displayedModelID, creator: openrouterId.split("/")[0], reasoning: "default"});
      await this.messages.doc(o.promptId).update({"chipAssignments": now, "sendConfig.selectedModels": selectedModels});
      if (next) await this.conversation.update({"modelParameters.selectedModels": now.map(({openrouterId}) => openrouterId)});
    }).catch((error: Error) => {
      logger.warn("councilRecord: the page wasn't told who answers", {conversationId: o.conversationId, error: error.message});
    });
    await this.telling;
  }

  /**
   * The place of a seat, and so its color.
   * @param {string} seat - The seat
   * @param {string} model - The AI that answered there
   * @return {number | null} null when the page sent no list
   */
  private chipOf(seat: string, model: string): number | null {
    if (!this.chips.length) return null;
    const at = this.sitting.findIndex((s) => s.seat === seat);
    return at >= 0 ? at : this.chips.find((c) => c.openrouterId === model)?.chipId ?? null;
  }

  /**
   * Adds an answer, unless that seat has one already.
   * @param {Answer} answer - The answer
   */
  async answer({seat, model, text, usage = {}}: Answer): Promise<void> {
    if (this.kept.some((k) => k.seat === seat)) return;
    // A seat can change its AI after a failure
    if (this.sitting.some((s) => s.seat === seat && s.model !== model)) {
      await this.seated(this.sitting.map((s) => s.seat === seat ? {seat, model} : s));
    }
    const shown = await getDisplayedModelID(model, this.o.reasoningEffort);
    const chipId = this.chipOf(seat, model);
    const queryIndex = this.kept.push({seat, model, shown, chipId, text, usage}) - 1;
    await this.messages.add({
      role: "assistant", content: text, timestamp: new Date(), costUSD: 0,
      isSynthesized: false, isPromptResponse: true,
      modelUsed: shown, actualModelId: model, userPromptMessageId: this.o.promptId,
      ...(chipId !== null && {chipId}),
      debug: {
        responseTokens: usage.completion || 0, promptTokens: usage.prompt || 0,
        totalTokens: (usage.prompt || 0) + (usage.completion || 0), costUSD: 0,
        modelUsed: shown, actualModelId: model, elapsedSeconds: Math.round((Date.now() - this.began) / 1000),
        parallelQuery: true, queryIndex, totalParallelQueries: this.seats, reasoningEffort: this.o.reasoningEffort,
        ...(chipId !== null && {chipId}),
      },
    });
  }

  /**
   * Adds the grades and lets the page go on. A single answer is the combined answer as well.
   * @param {Grades} given - The grades; none are kept for a single answer
   */
  async finish(given: Grades): Promise<void> {
    const {o, kept, messages} = this;
    if (kept.length === 1) {
      const [only] = kept;
      await messages.add({
        role: "assistant", content: o.cleanup(only.text), timestamp: new Date(), costUSD: 0, isSynthesized: true,
        modelUsed: only.shown, actualModelId: only.model, userPromptMessageId: o.promptId,
        debug: {costUSD: 0, modelUsed: only.shown, actualModelId: only.model, t1Direct: true, noGradingNeeded: true},
      });
    }
    for (const [seat, letters] of kept.length > 1 ? given : []) {
      const graderIdx = kept.findIndex((k) => k.seat === seat);
      if (graderIdx < 0) continue;
      const grader = kept[graderIdx];
      const candidates = kept.map((k, i) => i).filter((i) => letters.has(kept[i].seat));
      if (!candidates.length) continue;
      await messages.add({
        role: "assistant", content: `${grader.shown} grading extraction (raw)`, timestamp: new Date(),
        modelUsed: grader.shown, chipId: grader.chipId, isGradingResponse: true, userPromptMessageId: o.promptId,
        rawGradingData: {
          extractedGrades: Object.fromEntries(candidates.map((i, n) => [`candidate${n + 1}_grade`, letters.get(kept[i].seat)])),
          graderModelId: grader.shown, graderOpenrouterId: grader.model, graderIdx,
          candidateIndices: candidates,
          candidateModelIds: candidates.map((i) => kept[i].shown),
          candidateOpenrouterIds: candidates.map((i) => kept[i].model),
          selfCandidateNum: candidates.indexOf(graderIdx) + 1, selfgradeEnabled: true,
          conversationId: o.conversationId, userId: o.userId, userPromptMessageId: o.promptId,
          prioritySetting: this.priority, aisNumber: this.seats, reasoningEffort: o.reasoningEffort,
          webGroundingSetting: false, selfevalPrehocSetting: false,
          promptWordCount: o.countWords(o.message.content || ""),
          responseWordCount: candidates.map((i) => o.countWords(kept[i].text)),
          gradingPromptVersion: this.promptVersion, usedFallback: false, plusHumanOn: false,
          candidateIsHumanResponse: candidates.map(() => false),
          candidateHumanUserIds: candidates.map(() => null),
          candidateExcludeFromGlobal: candidates.map(() => this.apart),
          isSelfEval: false,
        },
      });
    }
    await this.conversation.update({processing: false, lastProcessedAt: new Date(), phase1Complete: true});
    // No more grades will come, so the page may ask for the combined answer. The AIs graded, so level 0 (instant judging) ran as level 1
    await messages.doc(o.promptId).update({gradingDone: true, ...(o.message.sendConfig?.instantJudging && {instantJudgingFallback: true})});
  }
}

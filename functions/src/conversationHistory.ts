/**
 * Conversation history — the single server-side builder of the message
 * history that every model call in a turn sees (the parallel response calls,
 * peer grading, synthesis and compaction).
 *
 * Two properties matter for cost, because every provider prices a repeated
 * prompt prefix at a fraction of a fresh one:
 *
 * 1. Append-only. Once a turn's assistant entry has been sent to a model it is
 *    pinned (`historyResponseMessageId` on the user message) and never swapped
 *    for a "better" response later. A history that changes behind the model
 *    invalidates the provider's prefix cache on every call that follows.
 *
 * 2. Bounded. Long histories are compacted: older turns are folded into a
 *    summary produced by a call that is a strict extension of the history
 *    itself (the instruction is appended at the tail, nothing is prepended),
 *    so the compaction call reuses the same cached prefix. See
 *    historyCompaction.ts.
 *
 * Edited prompts (`overwritten: true`) and their responses are excluded.
 */

import * as logger from "firebase-functions/logger";
import {
  applyHistoryCompaction,
  CompactionMode,
} from "./historyCompaction";

export {toChatMessages, SUMMARY_PREAMBLE} from "./historyCompaction";

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
  /** True for the synthetic entry that carries a compaction summary. */
  summary?: boolean;
}

export interface HistoryTurn {
  userMessageId: string;
  user: HistoryMessage;
  assistant?: HistoryMessage;
  assistantMessageId?: string;
  /** Whether the assistant entry was already pinned on the user message. */
  pinned: boolean;
}

export interface BuildHistoryOptions {
  /**
   * The user prompt this turn is answering. History stops at this message
   * (its own responses are never included). When omitted, the last user
   * message in the conversation is treated as current.
   */
  currentUserPromptId?: string;
  /** Pin newly resolved assistant entries so later turns reuse them. */
  pin?: boolean;
  /**
   * "off": never compact; "read": use an existing summary but never create
   * one; "write": create or refresh the summary when the history is long.
   */
  compaction?: CompactionMode;
  /** Used for the compaction call's cost ledger entry. */
  userId?: string;
}

/**
 * Estimate tokens from characters (4 chars/token, same rule as search).
 * @param {string} text - Text to estimate
 * @return {number} Approximate token count
 */
export function estimateTokens(text: string): number {
  return Math.ceil((text || "").length / 4);
}

/**
 * Tokens in a list of history messages.
 * @param {HistoryMessage[]} messages - Messages to measure
 * @return {number} Approximate token count
 */
export function historyTokens(messages: Array<{content: string}>): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
}

/**
 * Read the conversation's messages and resolve one assistant entry per user
 * prompt, without compaction. Exported for tests and diagnostics.
 * @param {any} db - Firestore
 * @param {string} conversationId - Conversation id
 * @param {BuildHistoryOptions} options - Options
 * @return {Promise<{turns: HistoryTurn[]; current?: HistoryTurn}>} Turns
 */
export async function resolveHistoryTurns(
  db: any,
  conversationId: string,
  options: BuildHistoryOptions = {}
): Promise<{turns: HistoryTurn[]; current?: HistoryTurn}> {
  const snapshot = await db
    .collection("conversations")
    .doc(conversationId)
    .collection("messages")
    .orderBy("timestamp", "asc")
    .get();

  const userMessages: Array<{
    id: string;
    content: string;
    pinnedId?: string;
  }> = [];
  const synthByPrompt = new Map<string, {id: string; content: string}>();
  const modelByPrompt = new Map<
    string,
    Array<{id: string; content: string; timestamp: any}>
  >();
  const byId = new Map<string, {role: string; content: string}>();

  snapshot.docs.forEach((doc: any) => {
    const data = doc.data();
    if (data.overwritten === true) return;
    byId.set(doc.id, {role: data.role, content: data.content});

    if (data.role === "user") {
      userMessages.push({
        id: doc.id,
        content: data.content,
        pinnedId: data.historyResponseMessageId || undefined,
      });
      return;
    }
    if (data.role !== "assistant") return;
    const promptId = data.userPromptMessageId;
    if (!promptId) return;

    if (data.isSynthesized === true && !data.synthesisVariant) {
      if (!synthByPrompt.has(promptId)) {
        synthByPrompt.set(promptId, {id: doc.id, content: data.content});
      }
    } else if (
      data.isPromptResponse === true &&
      !data.isGradingResponse &&
      !data.isDebugInfo &&
      !data.isCostSummary &&
      !data.isGradeMatrix
    ) {
      if (!modelByPrompt.has(promptId)) modelByPrompt.set(promptId, []);
      modelByPrompt.get(promptId)!.push({
        id: doc.id,
        content: data.content,
        timestamp: data.timestamp,
      });
    }
  });

  // Locate the current prompt; everything after it is ignored.
  let currentIndex = userMessages.length - 1;
  if (options.currentUserPromptId) {
    const idx = userMessages.findIndex(
      (m) => m.id === options.currentUserPromptId
    );
    if (idx >= 0) {
      currentIndex = idx;
    } else {
      logger.warn("History: current prompt not found, using last prompt", {
        conversationId,
        currentUserPromptId: options.currentUserPromptId,
      });
    }
  }

  const turns: HistoryTurn[] = [];
  let current: HistoryTurn | undefined;

  for (let i = 0; i <= currentIndex && i < userMessages.length; i++) {
    const um = userMessages[i];
    const turn: HistoryTurn = {
      userMessageId: um.id,
      user: {role: "user", content: um.content},
      pinned: false,
    };
    if (i === currentIndex) {
      current = turn;
      break;
    }

    // 1. Pinned entry (append-only rule) if it still exists and is valid.
    if (um.pinnedId) {
      const pinned = byId.get(um.pinnedId);
      if (pinned && pinned.role === "assistant") {
        turn.assistant = {role: "assistant", content: pinned.content};
        turn.assistantMessageId = um.pinnedId;
        turn.pinned = true;
      }
    }
    // 2. Otherwise the synthesized response, else the earliest model response.
    if (!turn.assistant) {
      const synth = synthByPrompt.get(um.id);
      if (synth) {
        turn.assistant = {role: "assistant", content: synth.content};
        turn.assistantMessageId = synth.id;
      } else {
        const responses = modelByPrompt.get(um.id);
        if (responses && responses.length > 0) {
          responses.sort((a, b) => toMillis(a.timestamp) - toMillis(b.timestamp));
          turn.assistant = {role: "assistant", content: responses[0].content};
          turn.assistantMessageId = responses[0].id;
        }
      }
    }
    turns.push(turn);
  }

  return {turns, current};
}

/**
 * Build the history for a turn: prior turns (compacted when long) followed
 * by the current prompt as the final user message.
 * @param {any} db - Firestore
 * @param {string} conversationId - Conversation id
 * @param {BuildHistoryOptions} options - Options
 * @return {Promise<HistoryMessage[]>} Ordered messages ending with the prompt
 */
export async function buildConversationHistory(
  db: any,
  conversationId: string,
  options: BuildHistoryOptions = {}
): Promise<HistoryMessage[]> {
  const {turns, current} = await resolveHistoryTurns(
    db, conversationId, options
  );

  // Pin newly resolved entries so the history never changes behind a model.
  if (options.pin !== false) {
    const toPin = turns.filter((t) => t.assistant && !t.pinned);
    if (toPin.length > 0) {
      try {
        const batch = db.batch();
        const messagesRef = db
          .collection("conversations")
          .doc(conversationId)
          .collection("messages");
        toPin.forEach((t) => {
          batch.update(messagesRef.doc(t.userMessageId), {
            historyResponseMessageId: t.assistantMessageId,
          });
          t.pinned = true;
        });
        await batch.commit();
      } catch (error) {
        logger.warn("History: failed to pin assistant entries", {
          conversationId,
          count: toPin.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  let prior: HistoryMessage[] = [];
  const mode: CompactionMode = options.compaction || "off";
  if (mode === "off") {
    prior = flattenTurns(turns);
  } else {
    prior = await applyHistoryCompaction(db, conversationId, turns, {
      mode,
      userId: options.userId,
      currentUserPromptId: current?.userMessageId,
    });
  }

  return current ? [...prior, current.user] : prior;
}

/**
 * Flatten turns to alternating user/assistant messages.
 * @param {HistoryTurn[]} turns - Turns
 * @return {HistoryMessage[]} Messages
 */
export function flattenTurns(turns: HistoryTurn[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const t of turns) {
    out.push(t.user);
    if (t.assistant) out.push(t.assistant);
  }
  return out;
}

/**
 * Build the <context> block used by the grading and synthesis templates.
 * Byte-identical to the previous inline builders for uncompacted histories.
 * @param {Array} priorHistory - History WITHOUT the current prompt
 * @param {string} currentPrompt - The prompt being answered
 * @return {string} Context block ending in a blank line
 */
export function buildContextBlock(
  priorHistory: Array<{role: string; content: string; summary?: boolean}>,
  currentPrompt: string
): string {
  let block = "<context>\n";
  priorHistory.forEach((msg) => {
    if (msg.summary) {
      block += "<earlier conversation summary>\n" +
        `${msg.content}\n</earlier conversation summary>\n`;
    } else if (msg.role === "user") {
      block += `<prompt>\n${msg.content}\n</prompt>\n`;
    } else {
      block += `<response>\n${msg.content}\n</response>\n`;
    }
  });
  block += `<current prompt>\n${currentPrompt}\n</current prompt>\n`;
  block += "<response>\ncandidate\n</response>\n";
  block += "</context>\n\n";
  return block;
}

/**
 * Firestore Timestamp / Date / string to epoch millis.
 * @param {any} value - Timestamp-like value
 * @return {number} Milliseconds
 */
function toMillis(value: any): number {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const d = new Date(value);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

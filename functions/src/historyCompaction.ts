/**
 * History compaction — folds the older part of a long conversation into a
 * summary so that the seven-or-so calls per turn that carry the history
 * (three responses, three gradings, one synthesis) stop re-reading it.
 *
 * Tail-appended, as in DeepSeek Harness: the summarizer request is the
 * history itself with one instruction appended at the end. Nothing is
 * prepended, so for a provider that already holds the history's prefix in
 * cache the compaction call is a strict extension and is priced as such.
 *
 * The latest summary is stored on the conversation document under
 * `historyCompaction` and reused until the verbatim tail grows past the
 * trigger again. Only the turn-processing function creates summaries
 * (mode "write"); synthesis reads them (mode "read") so both see the same
 * history within a turn.
 *
 * Tunables live in Firestore at system/historyCompaction so they can be
 * changed, or the feature switched off, without a deploy:
 *   { enabled: true, triggerTokens: 8000, keepRecentExchanges: 2,
 *     summaryMaxWords: 700, model: "google/gemini-2.5-flash" }
 */

import * as logger from "firebase-functions/logger";
import {callGeminiWithFallback} from "./geminiCallService";
import {extractCacheUsage, logApiCost} from "./accounting/costLogger";
import type {HistoryMessage, HistoryTurn} from "./conversationHistory";

export type CompactionMode = "off" | "read" | "write";

export const SUMMARY_PREAMBLE =
  "Summary of the earlier part of this conversation " +
  "(older turns condensed to save context):";

export interface CompactionConfig {
  enabled: boolean;
  /** Compact when the verbatim prior history exceeds this many tokens. */
  triggerTokens: number;
  /** Most recent exchanges kept verbatim after the summary. */
  keepRecentExchanges: number;
  summaryMaxWords: number;
  /** OpenRouter-style id; Google models go direct with OpenRouter fallback. */
  model: string;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  enabled: true,
  triggerTokens: 8000,
  keepRecentExchanges: 2,
  summaryMaxWords: 700,
  model: "google/gemini-2.5-flash",
};

interface StoredCompaction {
  summary: string;
  /** Id of the last user message folded into the summary. */
  throughUserMessageId: string;
  createdAt?: any;
  tokensBefore?: number;
  tokensAfter?: number;
  model?: string;
  costUSD?: number;
  turnsFolded?: number;
}

let cachedConfig: {value: CompactionConfig; at: number} | null = null;
const CONFIG_TTL_MS = 60_000;

/**
 * Load tunables (cached per instance for a minute).
 * @param {any} db - Firestore
 * @return {Promise<CompactionConfig>} Effective config
 */
export async function loadCompactionConfig(db: any): Promise<CompactionConfig> {
  if (cachedConfig && Date.now() - cachedConfig.at < CONFIG_TTL_MS) {
    return cachedConfig.value;
  }
  let value = {...DEFAULT_COMPACTION_CONFIG};
  try {
    const doc = await db.collection("system").doc("historyCompaction").get();
    if (doc.exists) {
      const d = doc.data() || {};
      value = {
        enabled: d.enabled !== false,
        triggerTokens: positiveNumber(d.triggerTokens, value.triggerTokens),
        keepRecentExchanges: Math.max(
          0, positiveNumber(d.keepRecentExchanges, value.keepRecentExchanges)
        ),
        summaryMaxWords: positiveNumber(d.summaryMaxWords, value.summaryMaxWords),
        model: typeof d.model === "string" && d.model ? d.model : value.model,
      };
    }
  } catch (error) {
    logger.warn("Compaction: config read failed, using defaults", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  cachedConfig = {value, at: Date.now()};
  return value;
}

/**
 * Decide which turns to fold. Pure; exported for tests.
 * @param {HistoryTurn[]} turns - Prior turns in order
 * @param {StoredCompaction | null} existing - Current summary, if any
 * @param {CompactionConfig} config - Tunables
 * @return {object} Plan
 */
export function planCompaction(
  turns: HistoryTurn[],
  existing: StoredCompaction | null,
  config: CompactionConfig
): {
  /** Summary in force before this plan (null if none or stale). */
  summary: string | null;
  /** Turns after the summary, kept verbatim if no new compaction happens. */
  tail: HistoryTurn[];
  /** Turns to fold into a new summary (empty = nothing to do). */
  fold: HistoryTurn[];
  /** Turns kept verbatim after a new compaction. */
  keep: HistoryTurn[];
  tailTokens: number;
} {
  let summary: string | null = null;
  let tail = turns;
  if (existing && existing.summary) {
    const idx = turns.findIndex(
      (t) => t.userMessageId === existing.throughUserMessageId
    );
    if (idx >= 0) {
      summary = existing.summary;
      tail = turns.slice(idx + 1);
    }
    // A stale summary (its last turn was edited away) is ignored and the
    // whole history is treated as verbatim; it will be recompacted.
  }

  const tailTokens = tail.reduce((sum, t) => sum + turnTokens(t), 0);
  const foldable = tail.length - config.keepRecentExchanges;
  if (!config.enabled || tailTokens < config.triggerTokens || foldable <= 0) {
    return {summary, tail, fold: [], keep: tail, tailTokens};
  }
  return {
    summary,
    tail,
    fold: tail.slice(0, foldable),
    keep: tail.slice(foldable),
    tailTokens,
  };
}

/**
 * Apply compaction to prior turns and return the prior history messages.
 * Never throws: on any failure the uncompacted history is returned.
 * @param {any} db - Firestore
 * @param {string} conversationId - Conversation id
 * @param {HistoryTurn[]} turns - Prior turns (current prompt excluded)
 * @param {object} ctx - Mode and ledger context
 * @return {Promise<HistoryMessage[]>} Prior history, possibly compacted
 */
export async function applyHistoryCompaction(
  db: any,
  conversationId: string,
  turns: HistoryTurn[],
  ctx: {mode: CompactionMode; userId?: string; currentUserPromptId?: string}
): Promise<HistoryMessage[]> {
  const verbatim = (): HistoryMessage[] => {
    const out: HistoryMessage[] = [];
    for (const t of turns) {
      out.push(t.user);
      if (t.assistant) out.push(t.assistant);
    }
    return out;
  };
  if (ctx.mode === "off" || turns.length === 0) return verbatim();

  try {
    const config = await loadCompactionConfig(db);
    const convRef = db.collection("conversations").doc(conversationId);
    const convDoc = await convRef.get();
    const convData = convDoc.data() || {};
    const existing: StoredCompaction | null =
      convData.historyCompaction?.summary ? convData.historyCompaction : null;

    let plan = planCompaction(turns, existing, config);

    if (plan.fold.length > 0 && ctx.mode === "write") {
      const created = await createSummary(db, conversationId, plan, config, {
        userId: ctx.userId || convData.userId || "unknown",
        currentUserPromptId: ctx.currentUserPromptId,
      });
      if (created) {
        plan = planCompaction(turns, created, config);
      }
    }

    const out: HistoryMessage[] = [];
    if (plan.summary) {
      out.push({role: "user", content: plan.summary, summary: true});
    }
    for (const t of plan.tail) {
      out.push(t.user);
      if (t.assistant) out.push(t.assistant);
    }
    return out;
  } catch (error) {
    logger.error("Compaction: failed, using verbatim history", {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return verbatim();
  }
}

/**
 * Run the tail-appended summarizer and store the result.
 * @param {any} db - Firestore
 * @param {string} conversationId - Conversation id
 * @param {object} plan - Output of planCompaction with a non-empty fold
 * @param {CompactionConfig} config - Tunables
 * @param {object} ledger - Cost ledger context
 * @return {Promise<StoredCompaction | null>} Stored summary, or null
 */
async function createSummary(
  db: any,
  conversationId: string,
  plan: ReturnType<typeof planCompaction>,
  config: CompactionConfig,
  ledger: {userId: string; currentUserPromptId?: string}
): Promise<StoredCompaction | null> {
  const {messages, tokensBefore} = buildCompactionRequest(plan, config);
  const startedAt = Date.now();
  const result = await callGeminiWithFallback({
    messages,
    temperature: 0.2,
    maxOutputTokens: 4096,
    isCollabogradeRelated: false,
    userSelectedModel: config.model,
    conversationId,
    db,
    debugLabel: "History Compaction",
    skipFirestoreLogging: true,
    validationFn: (response) => {
      const text = (response?.content || "").trim();
      if (text.length < 40) {
        return {valid: false, error: "Summary too short"};
      }
      return {valid: true};
    },
  });

  if (!result.success || !result.content) {
    logger.warn("Compaction: summarizer failed", {
      conversationId,
      errorSummary: result.errorSummary,
    });
    return null;
  }

  const summary = result.content.trim();
  const lastFolded = plan.fold[plan.fold.length - 1];
  const stored: StoredCompaction = {
    summary,
    throughUserMessageId: lastFolded.userMessageId,
    createdAt: new Date(),
    tokensBefore,
    tokensAfter: Math.ceil(summary.length / 4),
    model: result.modelUsed || config.model,
    costUSD: result.costUSD || 0,
    turnsFolded: plan.fold.length,
  };

  const convRef = db.collection("conversations").doc(conversationId);
  await convRef.set({historyCompaction: stored}, {merge: true});

  // Visible in the app's debug view, like every other API call.
  try {
    await convRef.collection("messages").add({
      role: "assistant",
      content: "**History Compaction** → `" +
        `${stored.model}\` (${plan.fold.length} turns, ` +
        `~${tokensBefore} → ~${stored.tokensAfter} tokens, ` +
        `${Math.round((Date.now() - startedAt) / 1000)}s)\n\n` +
        summary,
      timestamp: new Date(),
      costUSD: stored.costUSD,
      isSynthesized: false,
      modelUsed: "ionoff-debug",
      isDebugInfo: true,
      isHistoryCompaction: true,
      ...(ledger.currentUserPromptId && {
        userPromptMessageId: ledger.currentUserPromptId,
      }),
      debug: {
        apiCallType: "history_compaction",
        provider: result.provider,
        throughUserMessageId: stored.throughUserMessageId,
        tokensBefore,
        tokensAfter: stored.tokensAfter,
        usage: result.usage,
      },
    });
  } catch (error) {
    logger.warn("Compaction: debug message write failed", {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logApiCost({
    conversationId,
    modelId: stored.model || config.model,
    userId: ledger.userId,
    costUSD: stored.costUSD || 0,
    promptTokens: result.usage?.prompt_tokens || 0,
    completionTokens: result.usage?.completion_tokens || 0,
    totalTokens: result.usage?.total_tokens || 0,
    openRouterModel: config.model,
    success: true,
    callType: "compaction",
    provider: result.provider,
    ...extractCacheUsage(result.usage),
  }).catch((error) => {
    logger.error("Compaction: cost log failed", {error});
  });

  logger.info("Compaction: summary stored", {
    conversationId,
    turnsFolded: plan.fold.length,
    tokensBefore,
    tokensAfter: stored.tokensAfter,
    model: stored.model,
    costUSD: stored.costUSD,
  });
  return stored;
}

/**
 * The summarizer request: the history being folded (with any earlier
 * summary in front of it, exactly as the models saw it) plus one trailing
 * instruction. Pure; exported for tests and the live check script.
 * @param {object} plan - Output of planCompaction
 * @param {CompactionConfig} config - Tunables
 * @return {object} Chat messages and the token estimate of what is folded
 */
export function buildCompactionRequest(
  plan: {summary: string | null; fold: HistoryTurn[]},
  config: CompactionConfig
): {messages: Array<{role: string; content: string}>; tokensBefore: number} {
  const folded: HistoryMessage[] = [];
  if (plan.summary) {
    folded.push({role: "user", content: plan.summary, summary: true});
  }
  for (const t of plan.fold) {
    folded.push(t.user);
    if (t.assistant) folded.push(t.assistant);
  }
  const messages = toChatMessages(folded);
  messages.push({role: "user", content: compactionInstruction(config)});
  const tokensBefore = folded.reduce(
    (s, m) => s + Math.ceil(m.content.length / 4), 0
  );
  return {messages, tokensBefore};
}

/**
 * The trailing instruction. Appended after the history, never prepended.
 * @param {CompactionConfig} config - Tunables
 * @return {string} Instruction text
 */
export function compactionInstruction(config: CompactionConfig): string {
  return "You are now acting as a compaction engine. Condense the " +
    "conversation above into a summary that lets a model which sees only " +
    "your summary plus the most recent exchanges continue the conversation " +
    "seamlessly.\n\n" +
    "Keep: the user's goals, constraints and stated preferences (including " +
    "style and format); every decision reached; facts, figures, names, " +
    "dates, URLs, code identifiers and partial results that were stated; " +
    "and any open questions. Drop pleasantries and repetition. If the " +
    "conversation above already begins with a summary of earlier turns, " +
    "fold it in rather than restating it.\n\n" +
    `Write plain prose or short bullets, under ${config.summaryMaxWords} ` +
    "words. Do not address the user, do not add commentary, and do not " +
    "answer any question in the conversation. Output the summary only.";
}

/**
 * Tokens in a turn (user + assistant).
 * @param {HistoryTurn} t - Turn
 * @return {number} Approximate tokens
 */
function turnTokens(t: HistoryTurn): number {
  return Math.ceil(t.user.content.length / 4) +
    (t.assistant ? Math.ceil(t.assistant.content.length / 4) : 0);
}

/**
 * Convert history to plain chat messages for a role-based API. A summary
 * entry is merged into the user message that follows it so roles keep
 * alternating (some providers reject consecutive same-role messages).
 * Re-exported by conversationHistory.ts.
 * @param {Array} history - History possibly containing a summary entry
 * @return {Array<{role: string; content: string}>} Chat messages
 */
export function toChatMessages(
  history: Array<{role: string; content: string; summary?: boolean}>
): Array<{role: string; content: string}> {
  const out: Array<{role: string; content: string}> = [];
  let pending: string | null = null;
  for (const m of history) {
    if (m.summary) {
      pending = m.content;
      continue;
    }
    if (pending !== null) {
      if (m.role === "user") {
        out.push({
          role: "user",
          content: `${SUMMARY_PREAMBLE}\n${pending}\n\n---\n\n${m.content}`,
        });
      } else {
        out.push({role: "user", content: `${SUMMARY_PREAMBLE}\n${pending}`});
        out.push({role: m.role, content: m.content});
      }
      pending = null;
      continue;
    }
    out.push({role: m.role, content: m.content});
  }
  if (pending !== null) {
    out.push({role: "user", content: `${SUMMARY_PREAMBLE}\n${pending}`});
  }
  return out;
}

/**
 * Positive finite number or fallback.
 * @param {any} v - Candidate
 * @param {number} fallback - Default
 * @return {number} Value
 */
function positiveNumber(v: any, fallback: number): number {
  return typeof v === "number" && isFinite(v) && v >= 0 ? v : fallback;
}

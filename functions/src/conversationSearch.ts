/**
 * Conversation search — noragsearch-style LLM selection over a user's own
 * conversations.
 *
 * Design (ported from the noragsearch thesis: search is a *selection*
 * problem, so let a model grade every candidate on a rubric and let code do
 * the sorting):
 *
 *  1. Load every conversation owned by the caller.
 *  2. Maintain a cached per-conversation *digest* under
 *     `users/{uid}/searchDigests/{conversationId}` holding a prompts-only
 *     text and a prompts+responses text. Digests are invalidated by the
 *     conversation's `lastUpdatedAt`, so a search never has to re-read
 *     thousands of message subcollections.
 *  3. Pack digests greedily into *binders* under a token budget (one model
 *     call per binder), replicating a small set of duplicate-control
 *     candidates across binders as a grading-bias check.
 *  4. Grade each binder with a cheap, high-context model on the caller's
 *     own OpenRouter sub-key using a 5-level relevance rubric.
 *  5. Collapse multi-ballot candidates with ionoff's majority-judgment
 *     median, rank deterministically by K3 grade then recency, cut to
 *     `maxHits`, and log cost to accounting.
 *
 * Chunk-level failures emit zero ballots (no synthetic F grades); ungraded
 * candidates get one retry binder and otherwise sort below F.
 */

import * as admin from "firebase-admin";
import axios from "axios";
import {onCall, HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {onFreeModels, payer, payerFor} from "./accounting/payer";
import {logApiCost} from "./accounting/costLogger";
import {calculateMedianFromGrades} from "./gradingAlgorithms";
import {getGradeRankings} from "./gradeRankingsLoader";
import {callGeminiWithFallback} from "./geminiCallService";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Cheap, 1M-context grader. Overridable via system/config.conversationSearchGraderModel. */
const DEFAULT_GRADER_MODEL = "google/gemini-2.5-flash-lite";

/**
 * Per-binder budget in estimated tokens (chars / 4). Kept small so the wave
 * is balanced: at 120k a single binder that filled to budget took ~16 s
 * while the median 10k-token binder took ~4 s. Typical binders of 20 short
 * digests are well under this; only oversized-conversation parts hit it.
 */
const BINDER_TOKEN_BUDGET = 40_000;

/**
 * Per-conversation digest caps. Prompts are deliberately NOT cut for search
 * purposes (decided 2026-09-08): the prompts bound is only a Firestore
 * document-size safety net (1 MiB per digest doc); the largest prompts text
 * in the corpus at the time was ~510k chars. The packer gives an oversized
 * conversation a binder of its own. Responses are still capped, since the
 * full corpus is already ~1.85M tokens at 8k chars each.
 */
const DIGEST_PROMPTS_MAX_CHARS = 900_000;
const DIGEST_FULL_MAX_CHARS = 8_000;

/**
 * Hard cap on candidates per binder. The model must emit one verdict (with
 * a short rationale) per candidate, so OUTPUT size — not input — is the
 * binding constraint: ~600 candidates truncated the JSON mid-stream in
 * testing, while 45 graded cleanly. Set to 20 from first principles
 * (2026-09-08): per-item grading by a small model on subtle / inverted
 * criteria starts to lose agreement with single-item grading somewhere in
 * the 10–20 range, and the corpus is read once regardless of binder count,
 * so smaller binders cost only per-call overhead. Not swept empirically.
 */
const MAX_CANDIDATES_PER_BINDER = 20;

/**
 * Largest single candidate the grader sees. A conversation whose digest is
 * bigger than this (e.g. one pasted 500k-char document) is split into parts
 * at paragraph boundaries — noragsearch's split_oversized_source — each
 * graded as a normal candidate and merged back to one conversation by best
 * grade. Without this, a 128k-token candidate reliably lost its verdict in
 * the wave and cost a ~25 s serial retry.
 */
const MAX_CANDIDATE_TOKENS = 30_000;

/** Generous output ceiling; 20 verdicts need well under 2K tokens. */
const MAX_OUTPUT_TOKENS = 16_000;

/** Candidates replicated across every binder (only when >= 2 binders). */
const DUPLICATE_CONTROL_COUNT = 2;

/** Parallel binder calls (binders are small, so fan out wider). 80 keeps a
 * ~1,400-conversation corpus at 20 per binder in a single wave. */
const CONCURRENCY = 80;

/** Parallel digest rebuilds when the cache is cold. */
const DIGEST_BUILD_CONCURRENCY = 12;

const MAX_QUERY_CHARS = 500;
const MAX_HITS_CAP = 50;

/**
 * Every search grades the whole corpus, so the full ranked list is returned
 * and the client pages through it for free (no re-grading). Bounded only
 * as a payload safety cap.
 */
const MAX_RETURNED_HITS = 2000;

/** Ungraded candidates sort below F. */
const UNGRADED_RANK = 99;

const FALLBACK_K3: Record<string, number> = {
  "A": 1, "A/B": 2, "A/C": 3, "B": 4, "A/D": 5, "B/C": 6, "A/F": 7,
  "B/D": 8, "C": 9, "B/F": 10, "C/D": 11, "C/F": 12, "D": 13, "D/F": 14, "F": 15,
};

/** Rubric labels the grader emits, mapped to internal base grades. */
const LABEL_TO_GRADE: Record<string, string> = {
  TOTALLY_RELEVANT: "A",
  VERY_RELEVANT: "B",
  MINIMALLY_RELEVANT: "C",
  IRRELEVANT: "D",
  TOTALLY_IRRELEVANT: "F",
};

export type SearchCorpus = "prompts" | "full";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Digest {
  conversationId: string;
  title: string;
  signature: string;
  promptsText: string;
  fullText: string;
  msgCount: number;
  /** Number of user prompts (turns); absent on digests built before this field. */
  promptCount?: number;
}

interface Candidate {
  cid: string; // short id shown to the model, e.g. "C007"
  conversationId: string;
  title: string;
  text: string;
  lastUpdatedMs: number;
  turns: number;
  originalIndex: number;
  ballots: string[];
  rationale?: string;
  /** 1-based part index when an oversized conversation was split; else absent. */
  part?: number;
  partCount?: number;
}

interface Binder {
  id: string;
  candidates: Candidate[];
  estTokens: number;
}

export interface SearchHit {
  conversationId: string;
  title: string;
  grade: string;
  rationale?: string;
  lastUpdatedAt: number;
  /** Number of user prompts in the conversation. */
  turns: number;
}

export interface SearchStats {
  conversations: number;
  candidates: number;
  digestsRebuilt: number;
  binders: number;
  reasonerCalls: number;
  ungraded: number;
  costUSD: number;
  durationMs: number;
  graderModel: string;
  /** The grader's own one-sentence reading of the request (free text). */
  interpretation?: string;
  /** Count of candidates per effective grade (plus "ungraded"), K3-orderable. */
  gradeDistribution?: Record<string, number>;
  /** Requested page size (the client pages the full ranked list). */
  pageSize?: number;
  /** Wall-clock per phase: load (Firestore), pack, wave (LLM), retry, rank. */
  phaseMs?: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Split text into parts of at most maxTokens (estimated), preferring
 * paragraph boundaries; a single paragraph larger than the budget is cut
 * at the budget. Returns [text] when it already fits.
 */
function splitOversized(text: string, maxTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) return [text];
  const maxChars = maxTokens * 4;
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\n+/)) {
    let piece = para;
    while (piece.length > maxChars) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      out.push(piece.slice(0, maxChars));
      piece = piece.slice(maxChars);
    }
    if (!piece) continue;
    if (cur && cur.length + 2 + piece.length > maxChars) {
      out.push(cur);
      cur = piece;
    } else {
      cur = cur ? cur + "\n\n" + piece : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + "\n…[truncated]";
}

/** Approximate turn count for digests that predate promptCount. */
function estimateTurns(promptsText: string): number {
  const t = (promptsText || "").replace(/\n…\[truncated\]$/, "").trim();
  return t ? t.split(/\n\n+/).length : 0;
}

function normalizeGrade(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const g = raw.replace(/\s+/g, "").toUpperCase();
  if (LABEL_TO_GRADE[g]) return LABEL_TO_GRADE[g];
  if (["A", "B", "C", "D", "F"].includes(g)) return g;
  if (g.length >= 2 && /[+-]$/.test(g) && "ABCDF".includes(g[0])) return g[0];
  return "";
}

/** Extract the first JSON object containing a "verdicts" key from free text. */
function extractVerdictsJson(
  text: string
): {verdicts?: unknown[]; searcher_wants?: string; searcher_want?: string; _salvaged?: boolean} | null {
  const direct = tryParse(text);
  if (direct && Array.isArray(direct.verdicts)) return direct;
  // Strip code fences, then scan balanced-brace spans.
  const cleaned = text.replace(/```(?:json)?/gi, "");
  let depth = 0;
  let start = -1;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const candidate = tryParse(cleaned.slice(start, i + 1));
        if (candidate && Array.isArray(candidate.verdicts)) return candidate;
        start = -1;
      }
    }
  }
  return salvageVerdicts(text);
}

/**
 * Last-resort salvage when the model's JSON is malformed (typically an
 * unescaped quote inside a rationale). The signal we need is strictly
 * regular even in broken JSON: a candidate_id like C123 paired with a
 * single-letter grade, always in that order. Rationale is best-effort and
 * may be truncated at a stray quote. Returns null if nothing is recoverable.
 */
function salvageVerdicts(
  text: string
): {verdicts: unknown[]; searcher_wants?: string; _salvaged: true} | null {
  const verdicts: Array<{candidate_id: string; grade: string; rationale?: string}> = [];
  const chunks = text.split(/"candidate_id"\s*:\s*/);
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const cid = chunk.match(/^"?\s*(C\d+)/i);
    if (!cid) continue;
    const grade = chunk.match(/"(?:grade|judgment)"\s*:\s*"([^"]{1,24})"/);
    if (!grade) continue;
    const rationale = chunk.match(/"rationale"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    verdicts.push({
      candidate_id: cid[1].toUpperCase(),
      grade: grade[1],
      ...(rationale && {rationale: rationale[1]}),
    });
  }
  if (verdicts.length === 0) return null;
  const wants = text.match(/"searcher_wants?"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return {verdicts, ...(wants && {searcher_wants: wants[1]}), _salvaged: true};
}

function tryParse(s: string): any | null {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === "string" ? p : p?.text ?? ""))
      .join(" ");
  }
  return "";
}

/**
 * Build a digest by reading a conversation's messages once.
 * - promptsText: every user turn.
 * - fullText: user turns interleaved with ionoff's synthesized responses
 *   (falling back to raw model responses if a conversation never
 *   synthesized). Debug / grading chatter is excluded.
 */
export async function buildDigest(
  db: admin.firestore.Firestore,
  conversationId: string,
  title: string,
  signature: string
): Promise<Digest> {
  const snap = await db
    .collection(`conversations/${conversationId}/messages`)
    .orderBy("timestamp", "asc")
    .get();

  const prompts: string[] = [];
  const full: string[] = [];
  let hasSynth = false;
  for (const d of snap.docs) {
    if (d.data().role === "assistant" && d.data().isSynthesized) {
      hasSynth = true;
      break;
    }
  }

  for (const d of snap.docs) {
    const m = d.data();
    if (m.isDebugInfo) continue;
    const text = messageText(m.content).trim();
    if (!text) continue;
    if (m.role === "user") {
      prompts.push(text);
      full.push(`USER: ${text}`);
    } else if (m.role === "assistant") {
      const isCanonical = hasSynth ? !!m.isSynthesized : !!m.isPromptResponse;
      if (isCanonical) full.push(`IONOFF: ${text}`);
    }
  }

  return {
    conversationId,
    title,
    signature,
    promptsText: truncate(prompts.join("\n\n"), DIGEST_PROMPTS_MAX_CHARS),
    fullText: truncate(full.join("\n\n"), DIGEST_FULL_MAX_CHARS),
    msgCount: snap.size,
    promptCount: prompts.length,
  };
}

interface ConvMeta {
  id: string;
  title: string;
  lastUpdatedMs: number;
}

/**
 * Ensure every conversation has a fresh digest, rebuilding stale/missing
 * ones. Returns the digest map and how many were rebuilt.
 */
export async function ensureDigests(
  db: admin.firestore.Firestore,
  uid: string,
  convs: ConvMeta[],
  corpus: SearchCorpus
): Promise<{digests: Map<string, Digest>; rebuilt: number}> {
  // Load only the text field this search mode needs: each digest carries
  // both a prompts-only and a prompts+responses text, and pulling both for
  // 1,300+ conversations was ~15 MB per search.
  const textField = corpus === "prompts" ? "promptsText" : "fullText";
  const digestsSnap = await db.collection(`users/${uid}/searchDigests`)
    .select("signature", "title", "promptCount", textField).get();
  const digests = new Map<string, Digest>();
  for (const d of digestsSnap.docs) {
    digests.set(d.id, d.data() as Digest);
  }

  const stale = convs.filter((c) => {
    const existing = digests.get(c.id);
    return !existing || existing.signature !== String(c.lastUpdatedMs);
  });

  if (stale.length > 0) {
    logger.info("conversationSearch: rebuilding digests", {
      uid,
      stale: stale.length,
      total: convs.length,
    });
    const built = await mapWithConcurrency(stale, DIGEST_BUILD_CONCURRENCY, async (c) => {
      try {
        return await buildDigest(db, c.id, c.title, String(c.lastUpdatedMs));
      } catch (e: any) {
        logger.warn("conversationSearch: digest build failed", {id: c.id, error: e.message});
        return null;
      }
    });
    // Persist in batches of 400 (Firestore batch limit is 500).
    let batch = db.batch();
    let n = 0;
    for (const dg of built) {
      if (!dg) continue;
      digests.set(dg.conversationId, dg);
      batch.set(db.doc(`users/${uid}/searchDigests/${dg.conversationId}`), {
        ...dg,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      n++;
      if (n % 400 === 0) {
        await batch.commit();
        batch = db.batch();
      }
    }
    if (n % 400 !== 0) await batch.commit();
  }

  return {digests, rebuilt: stale.length};
}

// ---------------------------------------------------------------------------
// Binders
// ---------------------------------------------------------------------------

function packBinders(candidates: Candidate[]): Binder[] {
  const binders: Binder[] = [];
  let current: Binder | null = null;
  const overhead = 60; // per-candidate framing tokens
  for (const c of candidates) {
    const t = estimateTokens(c.text) + overhead;
    if (
      !current ||
      current.candidates.length >= MAX_CANDIDATES_PER_BINDER ||
      current.estTokens + t > BINDER_TOKEN_BUDGET
    ) {
      current = {id: `b${binders.length + 1}`, candidates: [], estTokens: 0};
      binders.push(current);
    }
    current.candidates.push(c);
    current.estTokens += t;
  }
  return binders;
}

/** Replicate the first N candidates into every other binder as bias controls. */
function addDuplicateControls(binders: Binder[], candidates: Candidate[]): Candidate[] {
  if (binders.length < 2) return [];
  // Controls ride along in every binder, so never pick a split part or an
  // unusually large candidate.
  const controls = candidates
    .filter((c) => !c.part && estimateTokens(c.text) <= 4_000)
    .slice(0, DUPLICATE_CONTROL_COUNT);
  for (const b of binders) {
    for (const ctrl of controls) {
      if (!b.candidates.includes(ctrl)) {
        b.candidates.push(ctrl);
        b.estTokens += estimateTokens(ctrl.text) + 60;
      }
    }
  }
  return controls;
}

// ---------------------------------------------------------------------------
// Prompting
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the selection engine for a search over one person's private archive of AI chat conversations.

The person has typed a SEARCH REQUEST in their own words. It can be anything a person might ask for: a topic, a question, a description, a comparison, an exclusion ("nothing to do with X"), a superlative ("the least / most ..."), a mood, or something oblique. Do NOT assume it is a keyword or a topic to match. Work out, in context, what this person is actually hoping to find, and then judge each candidate conversation as an ANSWER to that request.

First, restate in one sentence, in your own words, what the searcher is looking for. Then grade EVERY candidate on how well it satisfies that — how glad the searcher would be to see it in the results:

- A: exactly what they are looking for; a top result.
- B: clearly what they are looking for, even if not a perfect fit.
- C: only partly or marginally what they are looking for.
- D: not really what they are looking for.
- F: clearly not what they are looking for.

Grade against the searcher's actual request, whatever it is. If the request is for conversations that AVOID something, a conversation full of that thing is an F and one free of it may be an A. If the request asks for the "least" or "most" of something, grade by how well each conversation fits that ordering. Substance and intent decide the grade, never keyword overlap: a conversation can be an A without sharing a single word with the request, and an F while sharing many.

Expect that most candidates will be D or F. That is normal, not a problem, and never a reason to refuse. It is fine if no candidate earns an A.

Hard rules:
- One verdict for EVERY candidate_id in the MANIFEST, exactly once. Never invent candidate_ids.
- Rationale before grade, at most 12 words.
- NEVER refuse, apologize, ask a question, or add commentary. Your ENTIRE response is the JSON object below, with no preamble and no code fences.

Output format, a single JSON object:
{"searcher_wants":"<one sentence in your own words>","verdicts":[{"candidate_id":"C001","rationale":"<= 12 words","grade":"B"}, ...]}`;

function buildUserMessage(query: string, binder: Binder): string {
  const manifest = binder.candidates.map((c) => c.cid).join(", ");
  const parts: string[] = [];
  parts.push(`SEARCH REQUEST (in the searcher's own words):\n${query}\n`);
  parts.push(`MANIFEST (grade all of these): ${manifest}\n`);
  parts.push("CANDIDATES:\n");
  for (const c of binder.candidates) {
    parts.push(
      `===== candidate_id: ${c.cid} =====\nTITLE: ${c.title}\n${c.text}\n`
    );
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

async function gradeBinder(
  binder: Binder,
  query: string,
  apiKey: string,
  model: string,
  uid: string
): Promise<{ok: boolean; costUSD: number; error?: string; interpretation?: string}> {
  const byCid = new Map(binder.candidates.map((c) => [c.cid, c]));
  const started = Date.now();
  // Retry transient failures (429 rate limits, 5xx, network) with jittered
  // exponential backoff so high concurrency degrades gracefully instead of
  // leaving a whole binder ungraded.
  const post = async (body: Record<string, unknown>) => {
    let lastErr: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await axios.post("https://openrouter.ai/api/v1/chat/completions", body, {
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://ionoff.app",
            "X-Title": "ionoff",
          },
          timeout: 300_000,
        });
      } catch (e: any) {
        lastErr = e;
        const status = e.response?.status;
        const transient = !status || status === 429 || status >= 500;
        if (!transient || attempt === 3) throw e;
        const delay = 500 * 2 ** attempt + Math.random() * 300;
        logger.warn("conversationSearch: transient error; backing off", {
          binder: binder.id, status, attempt, delayMs: Math.round(delay),
        });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastErr;
  };

  const baseBody: Record<string, unknown> = {
    model,
    temperature: 0,
    max_tokens: MAX_OUTPUT_TOKENS,
    messages: [
      {role: "system", content: SYSTEM_PROMPT},
      {role: "user", content: buildUserMessage(query, binder)},
    ],
    usage: {include: true},
  };

  try {
    // Force a JSON object so the model can't answer with a prose refusal.
    // If a model/provider rejects response_format, fall back to prompt-only.
    let text = "";
    let usage: any = {};
    let costUSD = 0;
    let providerUsed = "openrouter";

    if (model.startsWith("google/")) {
      // ionoff convention: Google models go direct to the Gemini API, with
      // OpenRouter as the automatic fallback. The rubric is folded into the
      // single user turn (the helper has no system-instruction path).
      const r = await callGeminiWithFallback({
        messages: [{role: "user", content: SYSTEM_PROMPT + "\n\n" + buildUserMessage(query, binder)}],
        temperature: 0,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        responseMimeType: "application/json",
        isCollabogradeRelated: true,
        userSelectedModel: model,
        googleApiKey: process.env.GOOGLE_API_KEY,
        openRouterApiKey: apiKey,
        skipFirestoreLogging: true,
        debugLabel: "conversationSearch",
      });
      if (!r.success || !r.content) {
        logger.warn("conversationSearch: gemini grader failed", {
          binder: binder.id, error: r.errorSummary,
        });
        await safeLogCost(uid, model, r.costUSD ?? 0, r.usage ?? {}, false);
        return {ok: false, costUSD: r.costUSD ?? 0, error: r.errorSummary || "gemini failed"};
      }
      text = r.content;
      usage = r.usage || {};
      costUSD = r.costUSD ?? (parseFloat((usage.cost ?? usage.total_cost ?? 0).toString()) || 0);
      providerUsed = r.provider || "gemini";
    } else {
      // Force a JSON object so the model cannot answer with a prose refusal.
      // If a model/provider rejects response_format, fall back to prompt-only.
      let resp;
      try {
        resp = await post({...baseBody, response_format: {type: "json_object"}});
      } catch (e: any) {
        const status = e.response?.status;
        const detail = JSON.stringify(e.response?.data ?? "").toLowerCase();
        const looksLikeFormatRejection =
          status && status >= 400 && status < 500 &&
          (detail.includes("response_format") || detail.includes("json_object") ||
            detail.includes("not supported") || detail.includes("unsupported"));
        if (!looksLikeFormatRejection) throw e;
        logger.warn("conversationSearch: response_format rejected; retrying without", {
          binder: binder.id, status,
        });
        resp = await post(baseBody);
      }
      usage = resp.data?.usage || {};
      costUSD = parseFloat((usage.cost ?? usage.total_cost ?? 0).toString()) || 0;
      text = resp.data?.choices?.[0]?.message?.content ?? "";
    }
    const parsed = extractVerdictsJson(text);

    if (!parsed) {
      logger.warn("conversationSearch: unparseable verdicts", {
        binder: binder.id,
        preview: text.slice(0, 200),
      });
      await safeLogCost(uid, model, costUSD, usage, false);
      return {ok: false, costUSD, error: "unparseable"};
    }

    // The model restates the request in its own words (free text, no schema);
    // surface it so the user can see how the request was read.
    const rawWants = (parsed as any).searcher_wants ?? (parsed as any).searcher_want;
    const interpretation = typeof rawWants === "string" && rawWants.trim() ?
      rawWants.trim().slice(0, 300) : undefined;
    if ((parsed as any)._salvaged) {
      logger.info("conversationSearch: salvaged verdicts from malformed JSON", {
        binder: binder.id,
        recovered: (parsed.verdicts as any[]).length,
      });
    }

    let accepted = 0;
    for (const v of parsed.verdicts as any[]) {
      const cid = String(v?.candidate_id ?? "").trim().toUpperCase();
      const cand = byCid.get(cid);
      if (!cand) continue;
      const grade = normalizeGrade(v?.judgment ?? v?.grade);
      if (!grade) continue;
      cand.ballots.push(grade);
      if (!cand.rationale && typeof v?.rationale === "string") {
        cand.rationale = v.rationale.slice(0, 240);
      }
      accepted++;
    }

    logger.info("conversationSearch: binder graded", {
      binder: binder.id,
      provider: providerUsed,
      candidates: binder.candidates.length,
      accepted,
      costUSD,
      ms: Date.now() - started,
    });
    await safeLogCost(uid, model, costUSD, usage, true);
    return {ok: true, costUSD, interpretation};
  } catch (e: any) {
    const msg = e.response?.data?.error?.message || e.message;
    logger.error("conversationSearch: binder call failed", {binder: binder.id, error: msg});
    return {ok: false, costUSD: 0, error: msg};
  }
}

async function safeLogCost(
  uid: string,
  model: string,
  costUSD: number,
  usage: any,
  success: boolean
): Promise<void> {
  try {
    await logApiCost({
      conversationId: "conversation-search",
      modelId: `search-grader:${model}`,
      userId: uid,
      costUSD,
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0,
      openRouterModel: model,
      success,
    });
  } catch (e: any) {
    logger.warn("conversationSearch: cost log failed", {error: e.message});
  }
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function effectiveGrade(c: Candidate): string {
  if (c.ballots.length === 0) return "";
  if (c.ballots.length === 1) return c.ballots[0];
  return calculateMedianFromGrades(c.ballots);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export async function runConversationSearch(params: {
  uid: string;
  query: string;
  maxHits: number;
  corpus: SearchCorpus;
  apiKey: string;
  graderModel: string;
}): Promise<{hits: SearchHit[]; stats: SearchStats; biasWarning?: string}> {
  const {uid, query, maxHits, corpus, apiKey, graderModel} = params;
  const db = admin.firestore();
  const t0 = Date.now();

  // 1. Conversations owned by the caller.
  const convSnap = await db.collection("conversations").where("userId", "==", uid)
    .select("title", "lastUpdatedAt", "createdAt").get();
  const convs: ConvMeta[] = convSnap.docs.map((d) => {
    const data = d.data();
    const lu = data.lastUpdatedAt?.toMillis?.() ?? data.createdAt?.toMillis?.() ?? 0;
    return {id: d.id, title: data.title || "Untitled", lastUpdatedMs: lu};
  });

  // 2. Fresh digests.
  const {digests, rebuilt} = await ensureDigests(db, uid, convs, corpus);

  const tLoadEnd = Date.now();

  // 3. Candidates with non-empty text for the chosen corpus, newest first.
  const candidates: Candidate[] = [];
  let conversationCount = 0;
  const ordered = [...convs].sort((a, b) => b.lastUpdatedMs - a.lastUpdatedMs);
  for (const c of ordered) {
    const dg = digests.get(c.id);
    if (!dg) continue;
    const text = (corpus === "prompts" ? dg.promptsText : dg.fullText).trim();
    if (!text) continue;
    const pieces = splitOversized(text, MAX_CANDIDATE_TOKENS);
    const convIndex = conversationCount++;
    pieces.forEach((piece, k) => {
      const idx = candidates.length;
      const title = dg.title || c.title;
      candidates.push({
        cid: `C${String(idx + 1).padStart(3, "0")}`,
        conversationId: c.id,
        title: pieces.length > 1 ? `${title} (part ${k + 1} of ${pieces.length})` : title,
        text: piece,
        lastUpdatedMs: c.lastUpdatedMs,
        turns: dg.promptCount ?? estimateTurns(dg.promptsText),
        originalIndex: convIndex,
        ballots: [],
        ...(pieces.length > 1 ? {part: k + 1, partCount: pieces.length} : {}),
      });
    });
  }

  if (candidates.length === 0) {
    return {
      hits: [],
      stats: {
        conversations: convs.length, candidates: 0, digestsRebuilt: rebuilt,
        binders: 0, reasonerCalls: 0, ungraded: 0, costUSD: 0,
        durationMs: Date.now() - t0, graderModel,
      },
    };
  }

  // 4. Binders + duplicate controls.
  const binders = packBinders(candidates);
  const controls = addDuplicateControls(binders, candidates);

  const tPack = Date.now();

  // 5. Main blast.
  let costUSD = 0;
  let calls = 0;
  let interpretation: string | undefined;
  const results = await mapWithConcurrency(binders, CONCURRENCY, (b) =>
    gradeBinder(b, query, apiKey, graderModel, uid)
  );
  for (const r of results) {
    costUSD += r.costUSD;
    calls++;
    interpretation ??= r.interpretation;
  }

  const tWave = Date.now();

  // 6. One retry binder for anything ungraded.
  let ungraded = candidates.filter((c) => c.ballots.length === 0);
  if (ungraded.length > 0) {
    const retryBinders = packBinders(ungraded);
    const retryResults = await mapWithConcurrency(retryBinders, CONCURRENCY, (b) =>
      gradeBinder({...b, id: `retry-${b.id}`}, query, apiKey, graderModel, uid)
    );
    for (const r of retryResults) {
      costUSD += r.costUSD;
      calls++;
      interpretation ??= r.interpretation;
    }
    ungraded = candidates.filter((c) => c.ballots.length === 0);
  }

  const tRetry = Date.now();

  // 7. Bias warning from duplicate controls.
  let biasWarning: string | undefined;
  const disagreeing = controls.filter((c) => new Set(c.ballots).size > 1);
  if (disagreeing.length > 0) {
    biasWarning =
      `${disagreeing.length}/${controls.length} duplicate-control candidates ` +
      "received different grades across binders.";
  }

  // 8. Deterministic rank + cut.
  let k3: Record<string, number>;
  try {
    k3 = await getGradeRankings();
  } catch {
    k3 = FALLBACK_K3;
  }
  // Collapse split parts back to one entry per conversation, keeping the
  // best-graded part (a conversation discussed X if any part of it did).
  const rankOf = (g: string) =>
    g ? (k3[g] ?? FALLBACK_K3[g] ?? UNGRADED_RANK) : UNGRADED_RANK;
  const bestByConv = new Map<string, {c: Candidate; grade: string}>();
  for (const c of candidates) {
    const grade = effectiveGrade(c);
    const prev = bestByConv.get(c.conversationId);
    if (!prev || rankOf(grade) < rankOf(prev.grade)) {
      bestByConv.set(c.conversationId, {c, grade});
    }
  }
  const ranked = [...bestByConv.values()]
    .sort((x, y) => {
      const rx = rankOf(x.grade);
      const ry = rankOf(y.grade);
      if (rx !== ry) return rx - ry;
      if (x.c.lastUpdatedMs !== y.c.lastUpdatedMs) return y.c.lastUpdatedMs - x.c.lastUpdatedMs;
      return x.c.originalIndex - y.c.originalIndex;
    });

  // Grade distribution over every graded candidate (noragsearch's
  // "top-k grade distribution" metric, here for the whole corpus).
  const gradeDistribution: Record<string, number> = {};
  for (const r of ranked) {
    const g = r.grade || "ungraded";
    gradeDistribution[g] = (gradeDistribution[g] ?? 0) + 1;
  }

  const hits: SearchHit[] = ranked.slice(0, MAX_RETURNED_HITS).map(({c, grade}) => ({
    conversationId: c.conversationId,
    title: c.part ? c.title.replace(/ \(part \d+ of \d+\)$/, "") : c.title,
    grade: grade || "—",
    rationale: c.rationale,
    lastUpdatedAt: c.lastUpdatedMs,
    turns: c.turns,
  }));

  const tRank = Date.now();
  const stats: SearchStats = {
    conversations: convs.length,
    candidates: ranked.length,
    digestsRebuilt: rebuilt,
    binders: binders.length,
    reasonerCalls: calls,
    ungraded: ranked.filter((r) => !r.grade).length,
    costUSD,
    durationMs: Date.now() - t0,
    graderModel,
    interpretation,
    gradeDistribution,
    pageSize: maxHits,
    phaseMs: {
      load: tLoadEnd - t0,
      pack: tPack - tLoadEnd,
      wave: tWave - tPack,
      retry: tRetry - tWave,
      rank: tRank - tRetry,
    },
  };

  logger.info("conversationSearch: complete", {uid, ...stats, hits: hits.length});
  return {hits, stats, biasWarning};
}

// ---------------------------------------------------------------------------
// Callable
// ---------------------------------------------------------------------------

export const searchConversations = onCall(
  {
    timeoutSeconds: 540,
    memory: "1GiB",
    invoker: "public",
    // Google graders go direct to Gemini (ionoff convention), with OpenRouter fallback.
    secrets: ["GOOGLE_API_KEY"], // onCall standard: endpoint reachable; auth still enforced via request.auth
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in to search your conversations.");
    }

    const query = String(request.data?.query ?? "").trim();
    if (!query) throw new HttpsError("invalid-argument", "query is required");
    if (query.length > MAX_QUERY_CHARS) {
      throw new HttpsError("invalid-argument", `query must be <= ${MAX_QUERY_CHARS} chars`);
    }

    const rawMax = Number(request.data?.maxHits ?? 10);
    const maxHits = Math.min(MAX_HITS_CAP, Math.max(1, Math.floor(rawMax) || 10));

    const corpus: SearchCorpus = request.data?.corpus === "full" ? "full" : "prompts";

    const pays = await payerFor(uid);
    payer.enterWith(pays);
    if (onFreeModels()) {
      throw new HttpsError(
        "failed-precondition",
        "Search reads many conversations at once, so it needs an OpenRouter account of yours."
      );
    }
    const apiKey = pays.key;

    let graderModel = DEFAULT_GRADER_MODEL;
    try {
      const cfg = await admin.firestore().doc("system/config").get();
      const override = cfg.data()?.conversationSearchGraderModel;
      if (typeof override === "string" && override.trim()) graderModel = override.trim();
    } catch {
      // keep default
    }

    return runConversationSearch({uid, query, maxHits, corpus, apiKey, graderModel});
  }
);

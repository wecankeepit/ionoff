// Version: 2025-11-07-comprehensive-timeout-fix-v2
import {setGlobalOptions} from "firebase-functions";
import {onDocumentCreated} from "firebase-functions/v2/firestore";
import {
  onRequest as onHttpRequest,
  onCall,
  HttpsError,
} from "firebase-functions/v2/https";
import {onSchedule} from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import axios from "axios";
import * as https from "https";

// noragsearch-style LLM selection over a user's own conversations.
export {searchConversations} from "./conversationSearch";
// Level 0 instant judging: decision-model roster (nightly + manual trigger).
export {
  updateDecisionRosterDaily,
  triggerUpdateDecisionRoster,
} from "./decisionRoster";
import {jsonrepair} from "jsonrepair";
import * as admin from "firebase-admin";
import {initializeApp} from "firebase-admin/app";
import {getFirestore, FieldValue, Timestamp} from "firebase-admin/firestore";
import {
  callGeminiWithFallback,
  DEFAULT_HOUSEKEEPING_MODEL,
} from "./geminiCallService";
import {
  buildConversationHistory,
  buildContextBlock,
  toChatMessages,
} from "./conversationHistory";
import {extractCacheUsage} from "./accounting/costLogger";
import {
  readSwitches,
  runInstantJudging,
  runShadowJudging,
  JudgingTurn,
} from "./instantJudging";
import {
  provisionUserKey,
  checkUserBalance,
  getUserApiKey,
  getKeyDetails,
  getSystemFunctionalityKey,
  isJubileeModeEnabled,
  getEffectiveApiKey,
  logDailySystemUsage,
  addFundsToUserKey,
  fetchOpenRouterManagementCreditsSnapshot,
} from "./accounting/openRouterKeyManager";
import {
  fetchOrchestrationPrompt,
  fetchOrchestrationPromptWithVersion,
  fetchAllActiveSynthesisPrompts,
} from "./promptFetcher";
// Majority judgment aggregation now handled by batch Cloud Function
// (except for self-eval which still uses real-time updates)
import {
  // updateMajorityJudgmentForModel, // Unused - batch aggregation
  // updateConversationMajorityJudgment, // Unused - batch aggregation
  // updateConversationCreatorJudgment, // Unused - batch aggregation
  // updateCreatorJudgment, // Unused - batch aggregation
  updateSelfEvalMajorityJudgment,
  updateConversationSelfEvalMajorityJudgment,
  updateGlobalSelfEvalMajorityJudgment,
} from "./majorityJudgmentUtils";
import {
  extractCreatorPrefix,
  getDisplayedModelID,
} from "./modelDisplayUtils";
import {
  calculateMedianFromGrades,
  calculateMedianFromCounts,
  buildGradeCounts,
  compareResponsesByGrades,
} from "./gradingAlgorithms";
import {getGradeRankings} from "./gradeRankingsLoader";
import {
  trackModelFailure,
  filterHealthyModels,
  resetModelHealth,
  cleanupOldFailures,
} from "./modelHealthTracker";

// For cost control, you can set the maximum number of containers that can be
// running at the same time. This helps mitigate the impact of unexpected
// traffic spikes by instead downgrading performance. This limit is a
// per-function limit. You can override the limit for each function using the
// `maxInstances` option in the function's options, e.g.
// `onRequest({ maxInstances: 5 }, (req, res) => { ... })`.
// NOTE: setGlobalOptions does not apply to functions using the v1 API. V1
// functions should each use functions.runWith({ maxInstances: 10 }) instead.
// In the v1 API, each function can only serve one request per container, so
// this is the maximum concurrent request count.
// Initialize Firebase Admin SDK
initializeApp();

setGlobalOptions({
  maxInstances: 10,
  timeoutSeconds: 540, // 9 minutes for robust synthesis fallback
});

/**
 * Wrap a Firestore write operation with a timeout
 * @param {Promise} promise - Firestore write promise
 * @param {number} timeoutMs - Timeout in milliseconds
 * @param {string} operation - Operation name for logging
 * @return {Promise} Promise that rejects on timeout
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${operation} timed out after ${timeoutMs}ms`)),
        timeoutMs
      )
    ),
  ]);
}

/**
 * Clean up markdown formatting in ionoff synthesis responses
 * Handles low-hanging fruit formatting improvements before display/storage
 * @param {string} content - Raw synthesis response content
 * @return {string} Cleaned up content with improved markdown formatting
 */
function cleanupMarkdown(content: string): string {
  let cleaned = content;

  // 1. Fix bold text: **text** should be rendered, not shown as literal
  // Already handled by frontend markdown renderer, but ensure proper spacing
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "**$1**");

  // 2. Fix list formatting: ensure proper spacing around lists
  // Add blank line before lists if missing
  cleaned = cleaned.replace(/([^\n])\n(\*\s{3})/g, "$1\n\n$2");

  // 3. Clean up excessive asterisks in list items
  // "**Sat, Nov 8th:**" → "**Sat, Nov 8th:**" (no change needed)
  // But fix patterns like "**text:**" at start of list items
  cleaned = cleaned.replace(/^\*\s{3}\*\*([^*]+)\*\*:/gm, "* **$1:**");

  // 4. Normalize bullet point spacing
  // "*   " (4 spaces) → "* " (1 space) for cleaner rendering
  cleaned = cleaned.replace(/^\*\s{3}/gm, "* ");

  // 5. Fix multiple blank lines (max 2 consecutive)
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");

  // 6. Fix spacing after colons in bold headers
  // "**Header:**text" → "**Header:** text"
  cleaned = cleaned.replace(/\*\*([^*]+):\*\*([^ \n])/g, "**$1:** $2");

  // 7. Ensure proper spacing around temperature ranges
  // No changes needed, but could add spacing around degree symbols if desired

  // 8. Trim trailing whitespace from lines
  cleaned = cleaned.split("\n")
    .map((line) => line.trimEnd())
    .join("\n");

  // 9. Ensure single trailing newline
  cleaned = cleaned.trim() + "\n";

  return cleaned;
}

/**
 * Write individual grade to the grades collection
 * @param {any} db Firestore database instance
 * @param {string} grade Grade value (A, B, C, D, or F)
 * @param {string} conversationId Conversation ID
 * @param {string} userId User ID
 * @param {string} modelId Displayed model ID (with reasoning suffix if any)
 * @param {string} messageId Message ID that received this grade
 * @param {string} graderModelId Model ID that gave this grade
 * @param {string} userPromptMessageId User prompt message ID that triggered
 * @param {string} prioritySetting Priority setting (balance, speed, etc.)
 * @param {number} aisNumber Number of AIs in comparison (T value)
 * @param {string} reasoningSetting Reasoning effort (high, low, default)
 * @param {boolean} webGroundingSetting Web grounding enabled/disabled
 * @param {boolean} selfevalPrehocSetting Self-eval enabled/disabled
 * @param {number} promptWordCount Word count of user prompt
 * @param {number} responseWordCount Word count of AI response
 * @param {boolean} isRetest Whether this is a retest grade
 * @param {string|null} originalGradeId ID of original grade if retest
 * @param {string|null} retestType Type of retest (peer-cleanup, self-eval)
 * @param {string|null} retestReason Reason for retest
 * @param {boolean} isSelfEval Whether this is a self-eval grade
 * @param {string|null} gradingPromptVersion Grading prompt version ID
 * @param {string|null} synthesisPromptVersion Synthesis prompt version ID
 * @param {string|null} synthesisPromptVariant Synthesis prompt variant
 * @param {string|null} ionoffVersion ionoff version identifier
 * @return {Promise<string|null>} Document ID of grade or null if invalid
 */
/**
 * Build grade data object (no longer writes to Firestore immediately)
 * Grades will be embedded in messages and batch-written at end of sequence
 * @param {any} db - Firestore database instance (kept for compatibility)
 * @param {string} grade - Letter grade (A, B, C, D, F)
 * @param {string} conversationId - ID of the conversation
 * @param {string} userId - ID of the user
 * @param {string} modelId - ID of the model being graded
 * @param {string} messageId - ID of the message being graded
 * @param {string} graderModelId - ID of the model giving the grade
 * @param {string} userPromptMessageId - ID of the user prompt message
 * @param {string} prioritySetting - Priority setting
 * @param {number} aisNumber - Number of AIs in the conversation
 * @param {string} reasoningSetting - Reasoning setting
 * @param {boolean} webGroundingSetting - Web grounding enabled
 * @param {boolean} selfevalPrehocSetting - Self-eval prehoc enabled
 * @param {number} promptWordCount - Word count of prompt
 * @param {number} responseWordCount - Word count of response
 * @param {boolean} isRetest - Is this a retest grade
 * @param {string | null} originalGradeId - Original grade ID for retests
 * @param {string | null} retestType - Type of retest
 * @param {string | null} retestReason - Reason for retest
 * @param {boolean} isSelfEval - Is this a self-eval grade
 * @param {string | null} gradingPromptVersion - Version of grading prompt
 * @param {string | null} synthesisPromptVersion - Version of synthesis prompt
 * @param {string | null} synthesisPromptVariant - Variant of synthesis prompt
 * @param {string | null} ionoffVersion - Combined ionoff version identifier
 * @param {boolean} isSpecial - Is this a special model (e.g., baseline)
 * @param {boolean} isBaselineModel - Is this specifically a baseline model
 * @param {string | null} specialModelId - ID of special model if applicable
 * @param {object | null} baselineMetadata - Metadata for baseline responses
 * @param {boolean} fallbackGrader - Was a fallback grader used
 * @param {boolean} isHumanResponse - Is this grade for a human response
 * @param {string | null} humanResponseAuthor - userId of human response author
 * @param {boolean} excludeFromGlobalLeaderboard - Exclude from global
 *   leaderboard
 * @param {boolean} plusHumanOn - Was +human feature enabled for this round
 * @param {boolean} ionoffEquals - True if synthesis variant is final ionoff
 * @param {boolean} isSelfGrade - True if grader graded its own response
 * @return {Promise<object | null>} Grade data object or null
 */
async function buildGradeData(
  db: any,
  grade: string,
  conversationId: string,
  userId: string,
  modelId: string,
  messageId: string,
  graderModelId: string,
  userPromptMessageId: string,
  prioritySetting: string,
  aisNumber: number,
  reasoningSetting: string,
  webGroundingSetting: boolean,
  selfevalPrehocSetting: boolean,
  promptWordCount: number,
  responseWordCount: number,
  isRetest = false,
  originalGradeId: string | null = null,
  retestType: "peer-cleanup" | "self-eval" | null = null,
  retestReason: string | null = null,
  isSelfEval = false,
  gradingPromptVersion: string | null = null,
  synthesisPromptVersion: string | null = null,
  synthesisPromptVariant: string | null = null,
  ionoffVersion: string | null = null,
  isSpecial = false,
  isBaselineModel = false,
  specialModelId: string | null = null,
  baselineMetadata: any = null,
  fallbackGrader = false,
  isHumanResponse = false,
  humanResponseAuthor: string | null = null,
  excludeFromGlobalLeaderboard = false,
  plusHumanOn = false,
  ionoffEquals = false,
  isSelfGrade = false
): Promise<any | null> {
  // Only write valid grades (A, B, C, D, F)
  const validGrades = ["A", "B", "C", "D", "F"];
  if (!validGrades.includes(grade)) {
    logger.warn("Invalid grade, skipping write to grades collection", {
      grade,
      modelId,
    });
    return null;
  }

  logger.info("📝 Building grade data object", {
    grade,
    modelId,
    messageId,
    isSelfEval,
    graderModelId,
    conversationId,
    userId,
  });

  try {
    const creator = extractCreatorPrefix(modelId);
    logger.info("📝 Extracted creator prefix", {
      modelId,
      creator,
      isSelfEval,
    });

    const gradeData: any = {
      grade,
      timestamp: new Date(),
      conversationId,
      userId,
      modelId,
      creator,
      messageId,
      graderModelId,
      userPromptMessageId,
      prioritySetting,
      aisNumber,
      reasoningSetting,
      webGroundingSetting,
      selfevalPrehocSetting,
      promptWordCount,
      responseWordCount,
      active: true,
      isRetest,
      isSelfEval,
      fallbackGrader,
      isSelfGrade, // True when grader graded its own response
    };

    // Add orchestration prompt version metadata
    if (gradingPromptVersion) {
      gradeData.gradingPromptVersion = gradingPromptVersion;
    }
    if (synthesisPromptVersion) {
      gradeData.synthesisPromptVersion = synthesisPromptVersion;
    }
    if (synthesisPromptVariant) {
      gradeData.synthesisPromptVariant = synthesisPromptVariant;
    }
    if (ionoffVersion) {
      gradeData.ionoffVersion = ionoffVersion;
    }
    if (ionoffEquals) {
      gradeData.ionoffEquals = true;
    }

    // Add special model metadata
    if (isSpecial) {
      gradeData.isSpecial = true;
    }
    if (isBaselineModel) {
      gradeData.isBaselineModel = true;
    }
    if (specialModelId) {
      gradeData.specialModelId = specialModelId;
    }
    if (baselineMetadata) {
      gradeData.baselineMetadata = baselineMetadata;
    }

    // Add retest metadata only if this is a retest
    if (isRetest && originalGradeId) {
      gradeData.originalGradeId = originalGradeId;
      gradeData.retestType = retestType;
      gradeData.retestReason = retestReason;
    }

    // 🧑 Add +human feature fields
    if (isHumanResponse) {
      gradeData.isHumanResponse = true;
      gradeData.humanResponseAuthor = humanResponseAuthor;
      // Store the userId as candidateModelId
      gradeData.candidateModelId = modelId;
      if (excludeFromGlobalLeaderboard) {
        gradeData.excludeFromGlobalLeaderboard = true;
      }
    }
    if (plusHumanOn) {
      gradeData.plusHumanOn = true;
    }

    // NO LONGER WRITE TO FIRESTORE - return data for embedding in message
    // Client will write to grades collection after synthesis to reduce load
    logger.info("✅ Grade data built (will be embedded in message)", {
      grade,
      modelId,
      creator,
      graderModelId,
      isRetest,
      isSelfEval,
      isHumanResponse,
      plusHumanOn,
      gradeDataKeys: Object.keys(gradeData),
      hasModelId: !!gradeData.modelId,
      hasCreator: !!gradeData.creator,
    });

    return gradeData;
  } catch (error) {
    logger.error("❌ Error building grade data", {
      error,
      grade,
      modelId,
    });
    return null;
  }
}

/**
 * Count words in a text string
 * @param {string} text Text to count words in
 * @return {number} Word count
 */
function countWords(text: string): number {
  if (!text || typeof text !== "string") return 0;
  return text.trim().split(/\s+/).filter((word) => word.length > 0).length;
}

/**
 * Build ionoff version identifier from orchestration prompt versions
 * Format: ionoff-grading-v{version}-synthesis-v{version}-{variant}
 * @param {string} gradingVersion - Grading prompt version ID
 * @param {string} synthesisVersion - Synthesis prompt version ID
 * @param {string} synthesisVariant - Synthesis variant (optional)
 * @return {string} ionoff version identifier
 */
function buildIonoffVersion(
  gradingVersion: string,
  synthesisVersion: string,
  synthesisVariant?: string
): string {
  let version =
    `ionoff-grading-v${gradingVersion}-synthesis-v${synthesisVersion}`;
  if (synthesisVariant) {
    version += `-${synthesisVariant}`;
  }
  return version;
}

/**
 * Helper function to call Gemini API with retry logic for 503 errors
 * @param {string} prompt The prompt to send to Gemini
 * @param {string} googleApiKey The Google API key for authentication
 * @param {number} maxRetries Maximum number of retry attempts
 * @return {Promise<any>} The Gemini API response
 */
async function callGeminiWithRetry(
  prompt: string,
  googleApiKey: string,
  maxRetries = 3
): Promise<any> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await axios.post(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
        `${DEFAULT_HOUSEKEEPING_MODEL}:generateContent`,
        {
          contents: [{parts: [{text: prompt}]}],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 8000,
          },
        },
        {
          headers: {"x-goog-api-key": googleApiKey},
          timeout: 30000, // 30 second timeout
        }
      );
      return response;
    } catch (error: any) {
      const status = error.response?.status;
      const isRateLimitOrUnavailable = status === 503 ||
        status === 429 ||
        status === 500;

      if (isRateLimitOrUnavailable && attempt < maxRetries) {
        // Exponential backoff: 1s, 2s, 4s (fast for lite tier 1)
        const delay = Math.pow(2, attempt - 1) * 1000;
        logger.warn(`Gemini API error ${status}, retrying in ${delay}ms`, {
          attempt,
          maxRetries,
          status,
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        throw error;
      }
    }
  }
  throw new Error("Max retries exceeded");
}

/**
 * Fetch the conversation history for a turn's API calls.
 *
 * Delegates to the server-side builder in conversationHistory.ts, which
 * excludes edited (overwritten) prompts, pins each prior turn's assistant
 * entry the first time it is sent (append-only, so provider prefix caches
 * keep hitting), and compacts long histories (historyCompaction.ts).
 * The returned array ends with the current prompt as its last user message.
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @param {object} options - currentUserPromptId, compaction mode, userId
 * @return {Promise<Array>} History array ending with the current prompt
 */
async function fetchConversationHistory(
  conversationId: string,
  db: any,
  options: {
    currentUserPromptId?: string;
    compaction?: "off" | "read" | "write";
    userId?: string;
  } = {}
): Promise<Array<{role: string; content: string}>> {
  return buildConversationHistory(db, conversationId, {
    currentUserPromptId: options.currentUserPromptId,
    compaction: options.compaction || "read",
    userId: options.userId,
    pin: true,
  });
}

/**
 * Check if processing has been cancelled by the user
 * @param {any} db - Firestore database instance
 * @param {string} conversationId - Conversation ID to check
 * @return {Promise<boolean>} True if cancelled, false otherwise
 */
async function checkCancellation(db: any, conversationId: string):
  Promise<boolean> {
  try {
    const conversationDoc = await db.collection("conversations")
      .doc(conversationId)
      .get();
    const conversationData = conversationDoc.data();
    return conversationData?.cancelProcessing === true;
  } catch (error) {
    logger.error("Error checking cancellation flag", {error});
    return false; // Don't cancel on error
  }
}

/**
 * Handle cancellation by posting a message and clearing the flag
 * @param {any} db - Firestore database instance
 * @param {string} conversationId - Conversation ID
 * @param {string} stage - Stage where cancellation occurred
 * @return {Promise<void>}
 */
async function handleCancellation(
  db: any,
  conversationId: string,
  stage: string
): Promise<void> {
  logger.info("Processing cancelled by user", {conversationId, stage});

  // Post cancellation message
  await db.collection("conversations")
    .doc(conversationId)
    .collection("messages")
    .add({
      role: "assistant",
      content: `⏹️ **Processing stopped** at ${stage} stage to save costs`,
      timestamp: new Date(),
      isSynthesized: false,
      modelUsed: "ionoff-system",
    });

  // Clear cancellation flag and mark processing as complete
  await db.collection("conversations")
    .doc(conversationId)
    .update({
      cancelProcessing: false,
      cancelRequestedAt: null,
      processing: false,
      processingCompletedAt: new Date(),
    });
}
/**
 * Classify user prompt by reading level and communication type
 * Uses workhorse model stack (Gemini API → OpenRouter fallback)
 * @param {string} userPrompt - The user's prompt text
 * @param {string} conversationId - Conversation ID for debug messages
 * @param {string} userPromptMessageId - User prompt message ID to update
 * @param {any} db - Firestore database instance
 * @return {Promise<object | null>} Classification results or null on failure
 */
async function classifyUserPrompt(
  userPrompt: string,
  conversationId: string,
  userPromptMessageId: string,
  db: any
): Promise<{
  readingLevel: string;
  communicationType: string;
  typeCount: number;
} | null> {
  const startTime = Date.now();

  // Skip very short prompts
  if (!userPrompt || userPrompt.trim().length < 5) {
    logger.info("Prompt classification: Prompt too short, skipping", {
      promptLength: userPrompt?.length || 0,
    });
    return null;
  }

  try {
    // 📤 Save debug message: API call sent
    await withTimeout(
      db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: "**Prompt Analysis API Call** → " +
            `\`${DEFAULT_HOUSEKEEPING_MODEL}\` [Gemini API]\n\n` +
            "Analyzing reading level and communication type...",
          timestamp: new Date(),
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isPromptAnalysisDebug: true,
          debug: {
            apiCallType: "prompt_classification",
            provider: "Gemini",
          },
        }),
      10000,
      "Save prompt classification API call debug message"
    );

    logger.info("Prompt classification: Calling Gemini workhorse", {
      conversationId,
      promptLength: userPrompt.length,
    });

    const classificationPrompt = `Analyze this user prompt and classify it:

PROMPT:
"""
${userPrompt.substring(0, 500)}${userPrompt.length > 500 ? "..." : ""}
"""

Respond with ONLY a JSON object (no markdown, no explanation):
{
  "readingLevel": "<grade: '5' or '8-10' or '12+'>",
  "communicationType": "<'human'|'code'|'other'>",
  "typeCount": <number>
}

Classification guide:
- readingLevel: Flesch-Kincaid (1-12 for K-12, 12+ for college)
- communicationType (choose PRIMARY type, no mixed):
  - "human": Natural language prose/conversation
  - "code": Programming code or technical commands
  - "other": Keyword queries, structured data, etc.
- typeCount: Count based on type chosen above:
  - If "human": number of sentences
  - If "code": number of lines
  - If "other": number of words`;

    // Use workhorse model stack (housekeeping call)
    const result = await callGeminiWithFallback({
      prompt: classificationPrompt,
      temperature: 0.1,
      maxOutputTokens: 200,
      responseMimeType: "application/json",
      isCollabogradeRelated: false,
      conversationId,
      db,
      debugLabel: "Prompt Analysis",
      skipFirestoreLogging: true, // We'll log our own debug messages
      validationFn: (response) => {
        try {
          const parsed = JSON.parse(response.content);
          if (!parsed.readingLevel || !parsed.communicationType) {
            return {valid: false, error: "Missing required fields"};
          }
          if (parsed.typeCount === undefined) {
            return {valid: false, error: "Missing typeCount"};
          }
          return {valid: true};
        } catch {
          return {valid: false, error: "Invalid JSON response"};
        }
      },
    });

    const elapsedMs = Date.now() - startTime;

    if (!result.success || !result.content) {
      logger.warn("Prompt classification: Failed to classify", {
        conversationId,
        errorSummary: result.errorSummary,
      });

      // Save error debug message
      await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: "**Prompt Analysis Error** ⚠️\n\n" +
              "Classification failed: " + (result.errorSummary || "Unknown") +
              "\nElapsed: " + elapsedMs + "ms\n\n" +
              "_Classification failed but main pipeline continues._",
            timestamp: new Date(),
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isPromptAnalysisDebug: true,
            debug: {
              apiCallType: "prompt_classification_error",
              error: result.errorSummary,
              elapsedMs,
            },
          }),
        10000,
        "Save prompt classification error debug message"
      );

      return null;
    }

    // Parse the classification result
    const classification = JSON.parse(result.content);
    const readingLevel = String(classification.readingLevel);
    const communicationType = classification.communicationType;
    const typeCount = Number(classification.typeCount) || 0;

    logger.info("Prompt classification: Complete", {
      conversationId,
      userPromptMessageId,
      readingLevel,
      communicationType,
      typeCount,
      elapsedMs,
      modelUsed: result.modelUsed,
    });

    // 📥 Save debug message: Result received
    await withTimeout(
      db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: "**Prompt Analysis Result** ← " +
            "`" + (result.modelUsed || "gemini") + "`\n\n" +
            "- **Reading Level**: " + readingLevel + "\n" +
            "- **Communication Type**: " + communicationType + "\n" +
            "- **Type Count**: " + typeCount + "\n" +
            "- **Elapsed**: " + elapsedMs + "ms",
          timestamp: new Date(),
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isPromptAnalysisDebug: true,
          debug: {
            apiCallType: "prompt_classification_result",
            readingLevel,
            communicationType,
            typeCount,
            elapsedMs,
            modelUsed: result.modelUsed,
          },
        }),
      10000,
      "Save prompt classification result debug message"
    );

    // 🎯 Update user prompt message with classification
    await withTimeout(
      db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .doc(userPromptMessageId)
        .update({
          promptReadingLevel: readingLevel,
          promptCommunicationType: communicationType,
          promptTypeCount: typeCount,
        }),
      10000,
      "Update user message with prompt classification"
    );

    logger.info("Prompt classification: Updated user message", {
      conversationId,
      userPromptMessageId,
      readingLevel,
      communicationType,
      typeCount,
    });

    return {readingLevel, communicationType, typeCount};
  } catch (error) {
    const elapsedMs = Date.now() - startTime;
    logger.error("Prompt classification: Error", {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
      elapsedMs,
    });

    // Try to save error message
    try {
      await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: "**Prompt Analysis Error** ⚠️\n\n" +
              "Error: " +
              (error instanceof Error ? error.message : String(error)) +
              "\nElapsed: " + elapsedMs + "ms\n\n" +
              "_Classification failed but main pipeline continues._",
            timestamp: new Date(),
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isPromptAnalysisDebug: true,
            debug: {
              apiCallType: "prompt_classification_error",
              error: error instanceof Error ? error.message : String(error),
              elapsedMs,
            },
          }),
        10000,
        "Save prompt classification error debug message"
      );
    } catch (saveError) {
      logger.error("Prompt classification: Failed to save error message", {
        saveError,
      });
    }

    return null;
  }
}

// Cloud Function that triggers when a new user message is added
export const processUserMessage = onDocumentCreated(
  {
    document: "conversations/{conversationId}/messages/{messageId}",
    // EUMPWU: OpenRouter key now comes from user's Firestore doc, not secrets
    secrets: ["GOOGLE_API_KEY", "OPENROUTER_API_KEY"],
  },
  async (event) => {
    const messageData = event.data?.data();
    const messageId = event.params.messageId;
    const conversationId = event.params.conversationId;

    // CRITICAL: Add document ID to messageData for userPromptMessageId
    if (messageData) {
      (messageData as any).id = messageId;
    }

    // Only process user messages
    if (!messageData || messageData.role !== "user") {
      logger.info("Skipping non-user message", {
        messageId,
        role: messageData?.role,
      });
      return;
    }

    logger.info("Processing user message", {
      conversationId,
      messageId,
      content: messageData.content,
    });

    const db = getFirestore();

    // 🛡️ MESSAGE-LEVEL IDEMPOTENCY CHECK WITH RETRY
    // Eventarc can deliver events simultaneously, causing race conditions.
    // Use transaction with retry to ensure only ONE instance proceeds.
    const lockRef = db
      .collection("conversations")
      .doc(conversationId)
      .collection("_messageLocks")
      .doc(messageId);

    // Try up to 3 times with exponential backoff
    let canProceed = false;
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts && !canProceed) {
      attempts++;

      try {
        canProceed = await db.runTransaction(async (transaction) => {
          const lockDoc = await transaction.get(lockRef);

          // Check if this message has already been processed
          if (lockDoc.exists) {
            const lockData = lockDoc.data();
            const lockStatus = lockData?.status;
            const lockedAt = lockData?.timestamp?.toDate();

            logger.warn(
              "🛡️ Lock exists, skipping (attempt " + attempts + ")", {
                conversationId,
                messageId,
                lockStatus,
                lockedAt: lockedAt?.toISOString(),
              });

            return false; // Lock exists, another instance handling
          }

          // Atomically create lock for this message
          transaction.set(lockRef, {
            timestamp: new Date(),
            status: "processing",
          });

          logger.info("✅ Acquired lock (attempt " + attempts + ")", {
            conversationId,
            messageId,
          });

          return true; // Acquired lock successfully
        });

        if (!canProceed && attempts < maxAttempts) {
          // Wait before retry (exponential backoff: 100ms, 200ms, 400ms)
          const delay = Math.pow(2, attempts - 1) * 100;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      } catch (error) {
        logger.error("Transaction failed (attempt " + attempts + ")", {
          conversationId,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });

        if (attempts >= maxAttempts) {
          // Final attempt failed - abort to prevent duplicates
          logger.error("All attempts failed, aborting", {
            conversationId,
            messageId,
          });
          return;
        }

        // Wait before retry
        const delay = Math.pow(2, attempts - 1) * 100;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    if (!canProceed) {
      logger.info("Could not acquire lock after retries, exiting", {
        conversationId,
        messageId,
        attempts,
      });
      return; // Exit - another instance is handling this
    }

    // 📊 Management-account credits (OPENROUTER_API_KEY): one GET /credits per
    // globally processed user-send; delta = newRemaining − previous snapshot.
    // Also appends system/accounting/openRouterManagementSnapshots for series.
    try {
      const creditsSnap = await fetchOpenRouterManagementCreditsSnapshot();
      if (creditsSnap !== null) {
        const newRemaining = creditsSnap.remaining;
        const accountingRef = db.doc("system/accounting");
        let prior: number | null = null;
        let delta = 0;
        await db.runTransaction(async (transaction) => {
          const snap = await transaction.get(accountingRef);
          prior = snap.exists &&
            typeof snap.data()?.openRouterManagementRemaining === "number" ?
            snap.data()!.openRouterManagementRemaining as number :
            null;
          delta = prior !== null ? newRemaining - prior : 0;
          transaction.set(
            accountingRef,
            {
              openRouterManagementRemaining: newRemaining,
              openRouterManagementPreviousRemaining: prior,
              openRouterManagementDelta: delta,
              openRouterManagementUpdatedAt:
                FieldValue.serverTimestamp(),
              openRouterManagementLastTriggerConversationId: conversationId,
              openRouterManagementLastTriggerMessageId: messageId,
            },
            {merge: true},
          );
        });

        try {
          const convSnap = await db.collection("conversations")
            .doc(conversationId)
            .get();
          const triggerUserId =
            (convSnap.data()?.userId as string | undefined) ?? null;
          await db
            .collection("system")
            .doc("accounting")
            .collection("openRouterManagementSnapshots")
            .add({
              recordedAt: FieldValue.serverTimestamp(),
              remaining: creditsSnap.remaining,
              totalCredits: creditsSnap.totalCredits,
              totalUsage: creditsSnap.totalUsage,
              previousRemaining: prior,
              delta,
              conversationId,
              messageId,
              triggerUserId,
            });
        } catch (logErr: unknown) {
          logger.warn("OpenRouter management snapshot history write failed", {
            conversationId,
            messageId,
            error: logErr instanceof Error ? logErr.message : String(logErr),
          });
        }

        logger.info("OpenRouter management account snapshot (per send)", {
          conversationId,
          messageId,
        });
      }
    } catch (snapErr: unknown) {
      logger.warn("OpenRouter management snapshot skipped", {
        conversationId,
        messageId,
        error: snapErr instanceof Error ? snapErr.message : String(snapErr),
      });
    }

    // CRITICAL: Set processing flag to prevent premature synthesis triggers
    // This flag is checked by triggerSynthesis to ensure Phase 1 is complete
    await db.collection("conversations").doc(conversationId).update({
      processing: true,
      processingStartedAt: new Date(),
    });
    logger.info("🚀 Processing flag set to true", {conversationId, messageId});

    // 🎯 PHASE 2: Handle prompt editing - mark original/downstream as edited
    const isEditOf = messageData?.sendConfig?.isEditOf;
    if (isEditOf) {
      logger.info("✏️ Edit of prompt, marking original as overwritten", {
        conversationId,
        messageId,
        originalPromptId: isEditOf,
      });

      const messagesRef = db.collection("conversations")
        .doc(conversationId).collection("messages");
      const gradesRef = db.collection("grades");
      const now = new Date();

      // 1. Mark original prompt as overwritten
      try {
        await messagesRef.doc(isEditOf).update({
          overwritten: true,
          overwrittenBy: messageId,
          overwrittenAt: now,
        });
        logger.info("✅ Marked original prompt as overwritten", {
          originalPromptId: isEditOf,
        });
      } catch (error) {
        logger.error("❌ Failed to mark original prompt as overwritten", {
          originalPromptId: isEditOf,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // 2. Mark downstream assistant messages as overwritten
      try {
        const downstreamMessages = await messagesRef
          .where("userPromptMessageId", "==", isEditOf)
          .get();

        const batch = db.batch();
        let count = 0;
        for (const doc of downstreamMessages.docs) {
          batch.update(doc.ref, {
            overwritten: true,
            overwrittenAt: now,
          });
          count++;
        }
        if (count > 0) {
          await batch.commit();
          logger.info("✅ Marked downstream messages as overwritten", {
            count,
            originalPromptId: isEditOf,
          });
        }
      } catch (error) {
        logger.error("❌ Failed to mark downstream messages as overwritten", {
          originalPromptId: isEditOf,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // 3. Deactivate all grades for the original prompt
      try {
        const grades = await gradesRef
          .where("conversationId", "==", conversationId)
          .where("userPromptMessageId", "==", isEditOf)
          .get();

        const batch = db.batch();
        let count = 0;
        for (const doc of grades.docs) {
          batch.update(doc.ref, {
            active: false,
            overwrittenAt: now,
          });
          count++;
        }
        if (count > 0) {
          await batch.commit();
          logger.info("✅ Deactivated grades for overwritten prompt", {
            count,
            originalPromptId: isEditOf,
          });
        }
      } catch (error) {
        logger.error("❌ Failed to deactivate grades for overwritten prompt", {
          originalPromptId: isEditOf,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // 4. Set edit metadata on the new message
      try {
        await messagesRef.doc(messageId).update({
          isEditOf: isEditOf,
          // TODO: Could query original to increment if also an edit
          editGeneration: 1,
        });
        logger.info("✅ Set edit metadata on new message", {
          messageId,
          isEditOf,
        });
      } catch (error) {
        logger.error("❌ Failed to set edit metadata on new message", {
          messageId,
          isEditOf,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Fetch conversation history for grading context
    const conversationHistory = await fetchConversationHistory(
      conversationId,
      db,
      {currentUserPromptId: messageId, compaction: "write"}
    );
    logger.info("Fetched conversation history", {
      historyLength: conversationHistory.length,
      compacted: conversationHistory.some((m: any) => m.summary === true),
    });

    // Check if this is the first user message
    const messagesSnapshot = await withTimeout(
      db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("role", "==", "user")
        .get(),
      30000,
      "Check if first user message"
    ) as any;

    // Count only non-overwritten user messages
    const activeUserMessages = messagesSnapshot.docs.filter(
      (doc: any) => !doc.data().overwritten
    );
    const isFirstUserMessage = activeUserMessages.length === 1;

    // Generate conversation title for first user message OR when editing
    // first prompt. This ensures the title reflects the current prompt.
    const shouldGenerateTitle = isFirstUserMessage || isEditOf;

    if (shouldGenerateTitle) {
      logger.info("Generating/regenerating title", {
        isFirstUserMessage,
        isEditOf: !!isEditOf,
      });
      generateConversationTitleWithGemini(conversationId, db)
        .catch((error) => {
          logger.warn("Title generation failed (non-critical)", {error});
        });
    } else {
      logger.info("Skipping title generation for subsequent user message");
    }

    try {
      // Get the conversation to retrieve parameters
      const conversationDoc = await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .get(),
        30000,
        "Fetch conversation parameters at startup"
      ) as any;
      const conversationData = conversationDoc.data();

      // Read parameters from user message's sendConfig (preferred)
      // or fall back to conversation doc
      const targetCount = messageData?.sendConfig?.ais ||
        conversationData?.modelParameters?.targetCount || 2;
      const reasoningEffort = messageData?.sendConfig?.reasoning ||
        conversationData?.modelParameters?.reasoningEffort || "default";
      const prioritize = messageData?.sendConfig?.prioritize ||
        conversationData?.modelParameters?.prioritize || "balance";
      const selectedModels = messageData?.sendConfig?.selectedModels ||
        conversationData?.modelParameters?.selectedModels || null;

      // Read selfgrade setting from system config (defaults to true)
      let selfgradeEnabled = true; // Default: ON
      try {
        const systemConfigDoc = await db.collection("system")
          .doc("config")
          .get();
        if (systemConfigDoc.exists) {
          const configData = systemConfigDoc.data();
          // Default to true if field doesn't exist
          selfgradeEnabled = configData?.selfgrade !== false;
        }
        logger.info("Selfgrade setting loaded", {selfgradeEnabled});
      } catch (configError) {
        logger.warn("Failed to load selfgrade config, defaulting to true", {
          error: configError instanceof Error ?
            configError.message : String(configError),
        });
      }

      logger.info("Retrieved conversation parameters", {
        conversationId,
        targetCount,
        reasoningEffort,
        prioritize,
        selectedModels,
        selfgradeEnabled,
      });

      // Note: processing flag already set atomically in transaction above
      // No need to set it again here

      // 🔐 EUMPWU + Coopital: Get API key for this prompt
      // Priority: jubileeMode → user key → try-before-pay → block
      const conversationUserId = conversationData?.userId;
      let openRouterApiKey: string | null = null;
      let isAnonymousPrompt = false;

      // 🎉 Check jubileeMode first - allows demos without auth complexity
      const jubileeMode = await isJubileeModeEnabled();
      if (jubileeMode) {
        openRouterApiKey = process.env.OPENROUTER_API_KEY || null;
        if (openRouterApiKey) {
          logger.info("🎉 JubileeMode: Using global OR key for demo", {
            conversationId,
            messageId,
          });
        }
      } else if (conversationUserId) {
        openRouterApiKey = await getUserApiKey(conversationUserId);
      }

      // 🤝 Coopital try-before-pay: If user has no key, check if they have
      // free prompts remaining (anonymous users get N free default-setting prompts)
      if (!openRouterApiKey && conversationUserId) {
        const systemAccountingDoc = await db.doc("system/accounting").get();
        const tbpThreshold =
          systemAccountingDoc.data()?.tryBeforePayThreshold || 0;

        if (tbpThreshold > 0) {
          // Check user's anonymous prompt count
          const userStatsRef = db.doc(
            `users/${conversationUserId}/accounting/stats`
          );
          const userStatsDoc = await userStatsRef.get();
          const anonPromptCount =
            userStatsDoc.data()?.anonymousPromptCount || 0;

          if (anonPromptCount < tbpThreshold) {
            // Allowed: use try-before-pay system key
            const tbpKey = await getSystemFunctionalityKey("try-before-pay");
            if (tbpKey) {
              openRouterApiKey = tbpKey;
              isAnonymousPrompt = true;

              // Increment anonymous prompt count
              await userStatsRef.set({
                anonymousPromptCount: FieldValue.increment(1),
              }, {merge: true});

              logger.info("🤝 Coopital: Try-before-pay prompt allowed", {
                conversationId,
                userId: conversationUserId,
                promptNumber: anonPromptCount + 1,
                threshold: tbpThreshold,
              });
            }
          } else {
            logger.info("🤝 Coopital: Try-before-pay limit reached", {
              conversationId,
              userId: conversationUserId,
              count: anonPromptCount,
              threshold: tbpThreshold,
            });
          }
        }
      }

      if (!openRouterApiKey) {
        // EUMPWU ENFORCEMENT: User has no personal key and no free prompts
        logger.error("🚫 EUMPWU: User has no OpenRouter key", {
          conversationId,
          messageId,
          userId: conversationUserId || "unknown",
        });

        // Update conversation with error status
        await db.collection("conversations").doc(conversationId).update({
          processing: false,
          lastError: "NO_PAYMENT",
          lastErrorMessage: "Please add funds to your account to send prompts.",
          lastErrorAt: new Date(),
        });

        // Update the message to indicate failure
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .doc(messageId)
          .update({
            status: "failed",
            failureReason: "NO_PAYMENT",
            failureMessage: "Please add funds to your account to send prompts.",
          });

        // Release the lock
        await lockRef.update({status: "failed_no_payment"});

        return; // Exit - user needs to pay first
      }

      logger.info("🔐 EUMPWU: Using user's personal OpenRouter key", {
        conversationId,
        userId: conversationUserId,
      });

      // 💰 IONOFF COST: Capture pre-prompt OR usage for accurate cost calculation
      // This allows frontend to calculate ionoff response cost as (post - pre) delta
      let prePromptOrUsage: number | null = null;
      try {
        // Get user's key hash from Firestore
        const userKeyDoc = await db
          .doc(`users/${conversationUserId}/openRouter/keyInfo`)
          .get();
        if (userKeyDoc.exists) {
          const keyInfo = userKeyDoc.data();
          if (keyInfo?.keyHash) {
            const keyDetails = await getKeyDetails(keyInfo.keyHash);
            prePromptOrUsage = keyDetails.usage;
            logger.info("💰 Captured pre-prompt OR usage", {
              conversationId,
              messageId,
              prePromptOrUsage,
            });

            // Store on the user prompt message for frontend cost calculation
            await db.collection("conversations")
              .doc(conversationId)
              .collection("messages")
              .doc(messageId)
              .update({
                prePromptOrUsage,
              });
          }
        }
      } catch (error: any) {
        // Non-blocking - cost calculation will fall back to header estimates
        logger.warn("Failed to capture pre-prompt OR usage", {
          error: error.message,
          conversationId,
          messageId,
        });
      }

      let topTModels: string[] = [];
      let availableModels: any[] = [];
      const modelCapabilities = new Map<string, any>();

      // 🛡️ Cap anonymous try-before-pay prompts to max 3 AIs
      const ANON_MAX_AIS = 3;
      if (isAnonymousPrompt && selectedModels &&
          Array.isArray(selectedModels) && selectedModels.length > ANON_MAX_AIS) {
        logger.info("🛡️ Capping anonymous user AIs", {
          requested: selectedModels.length,
          capped: ANON_MAX_AIS,
        });
        selectedModels.length = ANON_MAX_AIS;
      }

      // Use selectedModels if available, otherwise fetch from topModels
      if (selectedModels && Array.isArray(selectedModels) &&
          selectedModels.length > 0) {
        // Fix: selectedModels may be objects with openrouterId or strings
        // Extract openrouterId if object, otherwise use string directly
        topTModels = selectedModels.map((m: any) =>
          typeof m === "string" ? m : m.openrouterId
        ).filter((id: string) => id);

        // Fetch model lists for capabilities AND fallback pool
        const modelListsDoc = await withTimeout(
          db.collection("system")
            .doc("modelLists")
            .get(),
          30000,
          "Fetch modelLists for capabilities (selected models path)"
        ) as any;

        if (modelListsDoc.exists) {
          const modelListsData = modelListsDoc.data();

          // Determine which list to use for fallback based on prioritize
          let listKey = "top"; // default
          if (prioritize === "free" || prioritize === "cheap") {
            listKey = "freeUnified"; // Use unified deduplicated free list
          } else if (prioritize === "balance") {
            listKey = "balanced";
          } else if (prioritize === "speed") {
            listKey = "speedy";
          } else if (prioritize === "intelligence") {
            listKey = "top";
          }

          // Set availableModels to FULL list from same tier for fallback
          availableModels = modelListsData?.[listKey]?.models || [];

          logger.info("Using pre-selected models with fallback pool", {
            selectedModels: topTModels,
            fallbackTier: listKey,
            fallbackPoolSize: availableModels.length,
          });

          // Load capabilities from all model lists
          const listTypes = ["top", "balanced", "speedy", "cheap", "free"];
          listTypes.forEach((listType) => {
            const models = modelListsData?.[listType]?.models || [];
            models.forEach((model: any) => {
              modelCapabilities.set(model.openrouterId, {
                defaultReasoningEffort: model.defaultReasoningEffort,
                name: model.name,
              });
            });
          });
        } else {
          // No model lists found - no fallback available
          availableModels = [];
          logger.warn("modelLists document not found, no fallback pool");
        }
      } else {
        // Fallback: fetch from modelLists consolidated structure
        const modelListsDoc = await withTimeout(
          db.collection("system")
            .doc("modelLists")
            .get(),
          30000,
          "Fetch modelLists (no selected models path)"
        ) as any;

        if (modelListsDoc.exists) {
          const modelListsData = modelListsDoc.data();

          // Determine which list to use based on prioritize setting
          let listKey = "top"; // default
          if (prioritize === "free" || prioritize === "cheap") {
            listKey = "freeUnified"; // Use unified deduplicated free list
          } else if (prioritize === "balance") {
            listKey = "balanced";
          } else if (prioritize === "speed") {
            listKey = "speedy";
          } else if (prioritize === "intelligence") {
            listKey = "top";
          }

          // Use the appropriate tier for fallback pool
          availableModels = modelListsData?.[listKey]?.models || [];

          // Create a lookup map for model capabilities from ALL lists
          const listTypes = ["top", "balanced", "speedy", "cheap", "free"];
          listTypes.forEach((listType) => {
            const models = modelListsData?.[listType]?.models || [];
            models.forEach((model: any) => {
              modelCapabilities.set(model.openrouterId, {
                defaultReasoningEffort: model.defaultReasoningEffort,
                name: model.name,
              });
            });
          });

          logger.info("Using auto-fetched models with fallback pool", {
            fallbackTier: listKey,
            fallbackPoolSize: availableModels.length,
          });
        } else {
          logger.warn("topModels document not found");
        }

        // Determine models based on targetCount
        topTModels = availableModels
          .slice(0, Math.min(targetCount, availableModels.length))
          .map((m: any) => m.openrouterId)
          .filter((id: string) => id);

        logger.info("Using default topModels selection", {
          topTModels,
        });
      }

      logger.info("Processing strategy", {
        targetCount,
        topTModels,
        strategy: "parallel_unified",
      });

      // 🎯 Start prompt classification in parallel (non-blocking)
      // Uses workhorse model stack (Gemini API → OpenRouter fallback)
      const classificationPromise = classifyUserPrompt(
        messageData.content,
        conversationId,
        messageId,
        db
      ).catch((err) => {
        // Log but don't throw - classification is informational only
        logger.warn("Prompt classification failed (non-critical)", {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });

      // Unified workflow: Use parallel queries for all T values (including T=1)
      // T=1 will have 1 model, no peer grading, and direct output
      // T=2+ will have peer grading and synthesis
      // Run model queries and classification in parallel
      await Promise.all([
        handleParallelQueries(
          topTModels,
          modelCapabilities,
          openRouterApiKey,
          messageData,
          conversationId,
          db,
          reasoningEffort,
          conversationHistory,
          messageId,
          prioritize,
          targetCount,
          availableModels, // Pass full pool for retry+fallback
          selfgradeEnabled, // Pass self-grading system setting
          isAnonymousPrompt // Coopital: flag anonymous try-before-pay prompts
        ),
        classificationPromise, // Non-blocking, errors already caught
      ]);
    } catch (error) {
      logger.error("Error processing user message", {
        conversationId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });

      // Save error message to Firestore
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: "I'm experiencing technical difficulties. " +
              "Please try again later.",
            timestamp: new Date(),
            isSynthesized: false,
          });
      } catch (saveError) {
        logger.error("Failed to save error message", {saveError});
      }

      // 🎯 MARK CONVERSATION AS NO LONGER PROCESSING (error path)
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .update({
            processing: false,
            lastProcessedAt: new Date(),
          });
        logger.info("✅ Conversation marked as processing complete (error)");

        // 💰 Sync balance with OpenRouter (must await)
        try {
          await checkSystemBalance(true);
          logger.info("✅ Balance synced with OpenRouter (error path)");
        } catch (balanceErr: any) {
          logger.warn("Balance sync failed", {error: balanceErr.message});
        }
      } catch (updateError) {
        logger.error("Failed to clear processing flag", {updateError});
      }
    }
  }
);

/**
 * Normalize model ID by stripping API configuration suffixes
 * Note: :online suffix is no longer used in API calls
 * @param {string} modelId - Raw model ID (may include legacy :online)
 * @return {string} Normalized model ID (without :online)
 */
function normalizeModelId(modelId: string): string {
  return modelId.replace(/:online$/, "");
}
/**
 * Extract and separate reasoning from message content
 * Different models format reasoning differently:
 * - Some use message.reasoning (string)
 * - Some use message.reasoning_details (array of objects)
 * @param {any} message - The message object from OpenRouter response
 * @return {{content: string, reasoning: any}} Separated content and reasoning
 */
function extractReasoning(message: any): {content: string; reasoning: any} {
  if (!message) {
    return {content: "", reasoning: null};
  }

  const content = message.content || "";
  let reasoning = null;

  // Check for reasoning in various formats
  if (message.reasoning) {
    // Simple string reasoning
    reasoning = {
      text: message.reasoning,
      format: "string",
    };
  } else if (message.reasoning_details &&
    Array.isArray(message.reasoning_details) &&
    message.reasoning_details.length > 0) {
    // Structured reasoning details
    reasoning = {
      details: message.reasoning_details,
      format: "structured",
    };
  }

  return {content, reasoning};
}

/**
 * NOTE: stripReasoningFromContent function removed
 * Reasoning is now separated at the source when responses are first received
 * via extractReasoning(), so content fields are already clean
 * No additional stripping is needed for context blocks
 */

/**
 * Assemble the data the level 0 judging module needs for this turn.
 * @param {object} args - Turn state from handleParallelQueries
 * @return {Promise<JudgingTurn>} Judging turn
 */
async function buildJudgingTurn(args: {
  db: any;
  openRouterApiKey: string;
  conversationId: string;
  userPromptMessageId: string;
  isAnonymousPrompt: boolean;
  messageData: any;
  conversationHistory: Array<{role: string; content: string}>;
  arrivedResponses: any[];
  prioritySetting: string;
  aisNumber: number;
  reasoningEffort: string;
  promptWordCount: number;
  gradingPromptVersion: string | null;
}): Promise<JudgingTurn> {
  const conversationDoc = await withTimeout(
    args.db.collection("conversations").doc(args.conversationId).get(),
    30000,
    "Fetch conversation doc for instant judging"
  ) as any;
  return {
    db: args.db,
    apiKey: args.openRouterApiKey,
    conversationId: args.conversationId,
    userId: conversationDoc.data()?.userId || "",
    userPromptMessageId: args.userPromptMessageId,
    isAnonymous: args.isAnonymousPrompt,
    // The same context block peer graders see.
    contextBlock: buildContextBlock(
      args.conversationHistory.slice(0, -1),
      args.messageData?.content || ""
    ),
    candidates: args.arrivedResponses.map((r: any) => ({
      displayedModelId: r.displayedModelId || r.modelId,
      modelId: r.modelId,
      content: r.content || "",
    })),
    prioritySetting: args.prioritySetting,
    aisNumber: args.aisNumber,
    reasoningEffort: args.reasoningEffort,
    webGroundingSetting: args.messageData?.webEnabled ?? true,
    promptWordCount: args.promptWordCount,
    gradingPromptVersion: args.gradingPromptVersion,
    fetchTemplate: fetchOrchestrationPrompt,
    logApiCost,
    countWords,
  };
}

/**
 * Handle parallel queries to multiple models (T > 1)
 * With progressive peer grading that starts as responses arrive
 * Includes retry logic and automatic fallback to additional models
 * @param {string[]} modelIds - Array of model IDs to query
 * @param {Map<string, any>} modelCapabilities - Model capabilities map
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {any} messageData - User message data
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {Array} conversationHistory - Conversation history array
 * @param {string} userPromptMessageId - User prompt message ID
 * @param {string} prioritySetting - Priority setting for this prompt
 * @param {number} aisNumber - Number of AIs for this prompt (target count)
 * @param {any[]} availableModels - Full pool of models for fallback
 * @param {boolean} selfgradeEnabled - Whether self-grading is enabled
 * @return {Promise<void>} Promise that resolves when all queries complete
 */
async function handleParallelQueries(
  modelIds: string[],
  modelCapabilities: Map<string, any>,
  openRouterApiKey: string,
  messageData: any,
  conversationId: string,
  db: any,
  reasoningEffort: "default" | "low" | "high" = "default",
  conversationHistory: Array<{role: string; content: string}> = [],
  userPromptMessageId = "",
  prioritySetting = "balance",
  aisNumber = 3,
  availableModels: any[] = [],
  selfgradeEnabled = true,
  isAnonymousPrompt = false
) {
  // Calculate prompt word count once for all grades
  const promptWordCount = countWords(messageData?.content || "");

  // 🆔 EXTRACT CHIP ASSIGNMENTS from user message
  // Chip-ID architecture: immutable index-based color/model pairing
  // chipAssignments: Array<{chipId: number; color: string;
  // openrouterId: string; displayedModelID: string}>
  const chipAssignments = messageData?.chipAssignments || null;

  // Create lookup map: openrouterId -> chipId for fast matching
  const chipIdMap = new Map<string, number>();
  if (chipAssignments && Array.isArray(chipAssignments)) {
    chipAssignments.forEach((assignment: any) => {
      chipIdMap.set(assignment.openrouterId, assignment.chipId);
    });
    logger.info("🆔 Chip assignments loaded from user message", {
      assignmentCount: chipAssignments.length,
      chipIds: Array.from(chipIdMap.entries()),
    });
  } else {
    logger.warn(
      "⚠️ No chip assignments found in user message (legacy?)",
      {
        hasChipAssignments: !!messageData?.chipAssignments,
      }
    );
  }

  // 🧪 CHECK FOR BASELINE MODEL (for testing)
  // Baseline model data passed via message document for automated testing
  const baselineModel = messageData?.baselineModel || null;
  if (baselineModel) {
    logger.info("📊 Baseline model detected for self-eval testing", {
      modelId: baselineModel.modelId,
      hasMetadata: !!baselineModel.metadata,
    });
  }

  // Extract txtEnabled toggle (default: false)
  const txtEnabled = messageData?.txtEnabled ?? false;
  logger.info("🏆 TxT mode status", {txtEnabled});

  // 🎯 LEVEL 0 (instant judging) switches. Decided before any response
  // arrives so progressive peer grading is not started when a decision-model
  // panel will judge instead. Switch off: the turn runs as level 1.
  const instantJudgingRequested =
    messageData?.sendConfig?.instantJudging === true;
  const judgingSwitches = await readSwitches(db);
  const instantJudgingActive =
    instantJudgingRequested && judgingSwitches.enabled;
  if (instantJudgingRequested && !judgingSwitches.enabled) {
    logger.info("Level 0 requested but system/instantJudging.enabled is " +
      "off; running as level 1");
    await db.collection("conversations").doc(conversationId)
      .collection("messages").doc(userPromptMessageId)
      .update({instantJudgingFallback: true})
      .catch((error: unknown) => {
        logger.error("Failed to mark instantJudgingFallback", {error});
      });
  }

  // 🧑 EXTRACT +HUMAN FEATURE DATA
  const plusHumanContent = messageData?.plusHumanContent;
  const plusHumanEnabled = messageData?.sendConfig?.plusHumanEnabled ?? false;
  const humanLeaderboardEnabled =
    messageData?.sendConfig?.humanLeaderboardEnabled ?? true;

  // Get userId from conversation document
  let conversationUserId: string | null = null;
  if (plusHumanEnabled && plusHumanContent) {
    try {
      const conversationDoc = await db.collection("conversations")
        .doc(conversationId)
        .get();
      conversationUserId = conversationDoc.data()?.userId || null;
    } catch (error) {
      logger.error("Failed to fetch userId from conversation", {error});
    }
  }
  logger.info("🧑 +Human feature status", {
    plusHumanEnabled,
    hasHumanContent: !!plusHumanContent,
    plusHumanContentValue: plusHumanContent,
    humanLeaderboardEnabled,
    userId: conversationUserId ? "present" : "missing",
    userIdValue: conversationUserId,
    sendConfig: messageData?.sendConfig,
    allConditionsMet: !!(plusHumanEnabled &&
      plusHumanContent &&
      conversationUserId),
  });

  // 🧑 CREATE HUMAN RESPONSE MESSAGE (if +human enabled)
  let humanResponseMessageId: string | null = null;
  if (plusHumanEnabled && plusHumanContent && conversationUserId) {
    try {
      const humanResponseRef = await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: plusHumanContent,
          timestamp: new Date(),
          isHumanResponse: true,
          humanUserId: conversationUserId,
          excludeFromGlobalLeaderboard: !humanLeaderboardEnabled,
          // For conversation/user-level aggregation
          modelUsed: conversationUserId,
          actualModelId: conversationUserId,
          // CRITICAL: Link to prompt for parallel processing
          ...(messageData.id && {userPromptMessageId: messageData.id}),
        });

      humanResponseMessageId = humanResponseRef.id;
      logger.info("✅ Created human response message", {
        humanResponseMessageId,
        userId: conversationUserId,
        excludeFromGlobalLeaderboard: !humanLeaderboardEnabled,
      });
    } catch (error) {
      logger.error("❌ Failed to create human response message", {error});
    }
  } else {
    logger.info("⏭️ Skipping human response creation", {
      plusHumanEnabled,
      hasPlusHumanContent: !!plusHumanContent,
      hasUserId: !!conversationUserId,
      reason: !plusHumanEnabled ?
        "plusHumanEnabled is false" :
        !plusHumanContent ?
          "plusHumanContent is empty" :
          !conversationUserId ? "userId is missing" : "unknown",
    });
  }

  // 🧑 PREPARE HUMAN RESPONSE DATA
  // (will be added to arrivedResponses later)
  // Store this now so we can add it to arrivedResponses after initialized
  const humanResponseData = (plusHumanEnabled &&
      plusHumanContent &&
      conversationUserId &&
      humanResponseMessageId) ? {
      success: true,
      modelId: conversationUserId,
      displayedModelId: conversationUserId,
      chipId: null, // 🆔 Humans not in original chipAssignments
      content: plusHumanContent,
      reasoning: null,
      usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
      costUSD: 0,
      elapsedTime: 0,
      arrivalIndex: -1, // Will be set when added to arrivedResponses
      arrivalTime: Date.now(),
      firestoreDocId: humanResponseMessageId,
      originalIndex: -1,
      isHumanResponse: true,
      humanUserId: conversationUserId,
      excludeFromGlobalLeaderboard: !humanLeaderboardEnabled,
    } : null;

  // 📋 FETCH ORCHESTRATION PROMPT VERSIONS
  // These versions will be tracked in all grades for this conversation flow
  let gradingPromptVersion: string | null = null;
  let synthesisPromptVersion: string | null = null;
  let synthesisPromptVariant: string | null = null;
  let ionoffVersion: string | null = null;
  let ionoffMessageId: string | null = null;

  try {
    const gradingPromptInfo =
      await fetchOrchestrationPromptWithVersion(db, "grading");
    gradingPromptVersion = gradingPromptInfo.version;
    logger.info("📋 Grading prompt version captured",
      {gradingPromptVersion});
  } catch (error) {
    logger.warn("Failed to fetch grading prompt version", {error});
  }

  // Synthesis prompt version will be fetched if/when synthesis occurs
  // (only for T >= 2)

  // Extract per-model reasoning efforts from sendConfig
  // Frontend parses AA model names for "(high)" or "(low)" keywords
  // and sends per-model reasoning effort in selectedModels array
  const modelReasoningMap = new Map<string, "default" | "low" | "high">();
  if (messageData?.sendConfig?.selectedModels) {
    for (const model of messageData.sendConfig.selectedModels) {
      if (model.reasoning) {
        modelReasoningMap.set(model.openrouterId, model.reasoning);
      }
    }
    logger.info("📊 Per-model reasoning efforts parsed from frontend", {
      modelsWithCustomReasoning: Array.from(modelReasoningMap.entries()),
    });
  }

  logger.info("Starting parallel queries with progressive grading", {
    modelCount: modelIds.length,
    models: modelIds,
    promptWordCount,
    gradingPromptVersion,
  });

  const startTime = Date.now();
  const expectedCount = modelIds.length;

  // Shared state for progressive grading
  const arrivedResponses: any[] = [];
  const gradingState = new ProgressiveGradingState();
  const allGradingTasks: Promise<any>[] = [];

  // 🧑 HUMAN RESPONSE HANDLING
  // TxT mode: Human participates in peer grading (grades & gets graded)
  // Non-TxT mode: Human only in self-eval (doesn't grade, only gets graded)
  if (humanResponseData) {
    if (txtEnabled) {
      // TxT mode: Add human to peer grading pool
      humanResponseData.arrivalIndex = arrivedResponses.length;
      arrivedResponses.push(humanResponseData);
      logger.info("✅ Added human response to peer grading (TxT mode)", {
        arrivalIndex: humanResponseData.arrivalIndex,
        userId: humanResponseData.humanUserId,
        txtEnabled: true,
      });
    } else {
      // Non-TxT mode: Human only in self-eval (handled later)
      logger.info("✅ Human response ready for self-eval only (non-TxT mode)", {
        userId: humanResponseData.humanUserId,
        excludeFromGlobal: humanResponseData.excludeFromGlobalLeaderboard,
        txtEnabled: false,
      });
    }
  }

  // Pre-compute initial fallback pool BEFORE queryPromises execute
  // Excludes models we're trying; doesn't know which fail yet
  // Full fallback pool refined later after Promise.allSettled
  const initialFallbackPool = (availableModels || [])
    .map((m) => m.openrouterId)
    .filter((id) => !modelIds.includes(id));

  // Create query promises that trigger grading as they complete
  const queryPromises = modelIds.map(async (modelId, index) => {
    const requestStartTime = Date.now();

    try {
      logger.info(`Parallel request ${index + 1}/${modelIds.length}`, {
        modelId,
      });

      // Get per-model reasoning effort (parsed from AA model name)
      // Falls back to global reasoningEffort if not specified
      const effectiveReasoning =
        modelReasoningMap.get(modelId) || reasoningEffort;

      if (effectiveReasoning !== reasoningEffort) {
        logger.info("Using model-specific reasoning effort", {
          modelId,
          modelReasoning: effectiveReasoning,
          globalReasoning: reasoningEffort,
          source: "frontend_aa_parse",
        });
      }

      // Build request body with web search and reasoning
      const requestBody = await buildRequestBody(
        modelId,
        modelCapabilities,
        messageData,
        effectiveReasoning,
        conversationHistory,
        messageData.webEnabled ?? true // Default to true if not specified
      );

      // 🔀 ROUTING: Google models with web grounding → Direct Gemini API
      // All other models → OpenRouter
      const isGoogleModel = modelId.startsWith("google/");
      const webEnabled = messageData.webEnabled ?? true;
      const googleApiKey = process.env.GOOGLE_API_KEY;

      let aiResponse: string;
      let reasoning: any = null;
      let usage: any;
      let costUSD: number;
      let elapsedTime: number;
      let provider = "OpenRouter";

      if (isGoogleModel && webEnabled && googleApiKey) {
        // Route to direct Gemini API with native Google Search grounding
        logger.info("Routing to direct Gemini API with native grounding", {
          modelId,
          index,
        });

        // 🔍 SAVE GEMINI API REQUEST (with tools field)
        const geminiContents = toChatMessages(conversationHistory).map((msg) => ({
          role: msg.role === "user" ? "user" : "model",
          parts: [{text: msg.content}],
        }));

        const geminiRequestBody = {
          contents: geminiContents,
          // No generationConfig - use Gemini API defaults
          tools: [{googleSearch: {}}],
        };

        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `**API Call ${index + 1}/${modelIds.length}** → ` +
              `\`${modelId}\` [Gemini API]\n\n` +
              "```json\n" +
              JSON.stringify(geminiRequestBody, null, 2) +
              "\n```",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
            debug: {
              apiCallType: "model_query_gemini",
              requestBody: geminiRequestBody,
              provider: "Gemini",
            },
          });

        // 🎯 FIX: Use callGeminiWithFallback for proper same-model OpenRouter
        // retry before falling back to a different model
        const result = await callGeminiWithFallback({
          messages: toChatMessages(conversationHistory),
          tools: [{googleSearch: {}}],
          isCollabogradeRelated: true,
          userSelectedModel: modelId,
          conversationId,
          db,
          debugLabel: `Model Query ${index + 1}`,
          googleApiKey,
          openRouterApiKey,
          skipFirestoreLogging: true, // Already logged above
          validationFn: (response) => {
            if (!response.content || response.content.trim().length === 0) {
              return {valid: false, error: "Empty model response"};
            }
            return {valid: true};
          },
        });

        if (!result.success || !result.content) {
          logger.error(
            "Gemini call failed after all fallback attempts",
            {
              modelId,
              errorSummary: result.errorSummary,
              attemptHistory: result.attemptHistory,
            }
          );
          throw new Error(
            result.errorSummary ||
            "All Gemini fallback attempts failed"
          );
        }

        aiResponse = result.content;
        usage = result.usage;
        costUSD = result.costUSD || 0;
        elapsedTime = Math.round((Date.now() - requestStartTime) / 1000);
        provider = result.provider || "Gemini";

        logger.info("Gemini call succeeded", {
          modelId,
          provider: result.provider,
          elapsedTime,
          responseLength: aiResponse.length,
          costUSD,
          usedFallback: result.attemptHistory.length > 1,
        });
      } else {
        // 🔍 SAVE OPENROUTER API REQUEST
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `**API Call ${index + 1}/${modelIds.length}** → ` +
              `\`${modelId}\` [OpenRouter]\n\n` +
              "```json\n" +
              JSON.stringify(requestBody, null, 2) +
              "\n```",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
            debug: {
              apiCallType: "model_query",
              requestBody: requestBody,
              provider: "OpenRouter",
            },
          });

        // Route to OpenRouter (non-Google or web grounding off)
        logger.info("Routing to OpenRouter", {
          modelId,
          isGoogleModel,
          webEnabled,
          index,
        });

        const response = await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          requestBody,
          {
            headers: {
              "Authorization": `Bearer ${openRouterApiKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://ionoff.app",
              "X-Title": "ionoff",
            },
            timeout: 600000, // 10 minute timeout
          }
        );

        // Extract response and separate reasoning
        if (
          response.data?.choices &&
          response.data.choices.length > 0 &&
          response.data.choices[0].message
        ) {
          const message = response.data.choices[0].message;
          const extracted = extractReasoning(message);
          aiResponse = extracted.content;
          reasoning = extracted.reasoning;
          usage = response.data.usage;
          elapsedTime = Math.round((Date.now() - requestStartTime) / 1000);

          // Use OpenRouter's reported cost directly (authoritative)
          // usage.cost is the actual amount charged to the API key
          costUSD = usage?.cost || 0;

          logger.info("Parallel query succeeded via OpenRouter", {
            modelId,
            elapsedTime,
            responseLength: aiResponse.length,
            costUSD,
            promptTokens: usage?.prompt_tokens,
            completionTokens: usage?.completion_tokens,
          });
        } else {
          throw new Error("No valid response from OpenRouter");
        }
      }

      // ✅ Validate response has non-empty content
      if (!aiResponse || aiResponse.trim().length === 0) {
        throw new Error("Response content is empty");
      }

      // Common processing for both Google direct and OpenRouter responses
      // Compute displayed model ID for grading purposes
      // Uses AA model names from system/modelLists
      const actualModelId = normalizeModelId(modelId);
      const displayedModelId = await getDisplayedModelID(
        actualModelId,
        reasoningEffort
      );

      // 🆔 CHIP-ID LOOKUP: Get chipId for this model
      // For fallback models not in original chipAssignments,
      // this will be undefined. Convert to null for Firestore.
      const chipId = chipIdMap.get(modelId) ?? null;

      const responseData: any = {
        success: true,
        modelId: actualModelId, // Keep actual for API reference
        displayedModelId, // Use for grading and leaderboards
        chipId: chipId, // 🆔 Link to frozen color (null for fallback models)
        content: aiResponse,
        reasoning, // Store reasoning separately
        usage,
        costUSD,
        elapsedTime,
        arrivalIndex: arrivedResponses.length,
        arrivalTime: Date.now(),
        firestoreDocId: "", // Will be set after saving
        originalIndex: -1, // Will be set after saving
        // 🎯 Track settings used for this response (needed for peer review parity)
        effectiveReasoning, // The reasoning level this model actually used
        webEnabled, // Whether web grounding was enabled
      };

      // Add to arrived responses
      arrivedResponses.push(responseData);
      const currentIndex = arrivedResponses.length - 1;

      logger.info("Response arrived", {
        actualModelId,
        displayedModelId,
        arrivalIndex: currentIndex,
        totalArrived: arrivedResponses.length,
        expectedTotal: expectedCount,
      });

      // 💾 SAVE TO FIRESTORE IMMEDIATELY (Real-time update #1)
      // Use displayedModelId for grading and leaderboard aggregation

      logger.info("🆔 Chip-ID lookup for response", {
        modelId,
        actualModelId,
        displayedModelId,
        chipId: chipId !== undefined ? chipId : "NOT_FOUND",
        chipIdMapSize: chipIdMap.size,
      });

      const messageRef = await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: responseData.content,
            // Use actual API arrival time
            timestamp: new Date(responseData.arrivalTime),
            costUSD: responseData.costUSD,
            isSynthesized: false,
            isPromptResponse: true, // CRITICAL: Mark as actual prompt response
            // For grading aggregation (AA name, not openrouterId)
            modelUsed: displayedModelId,
            actualModelId: actualModelId, // Keep actual for reference
            // 🆔 Immutable link to frozen color assignment
            ...(chipId !== null && chipId !== undefined && {chipId}),
            ...(messageData.id && {userPromptMessageId: messageData.id}),
            debug: {
              responseTokens: responseData.usage?.completion_tokens || 0,
              promptTokens: responseData.usage?.prompt_tokens || 0,
              totalTokens: responseData.usage?.total_tokens || 0,
              cachedTokens: extractCacheUsage(responseData.usage).cachedTokens,
              costUSD: responseData.costUSD,
              modelUsed: displayedModelId,
              actualModelId: actualModelId,
              elapsedSeconds: responseData.elapsedTime,
              parallelQuery: true,
              queryIndex: currentIndex,
              totalParallelQueries: expectedCount,
              peerGraded: false,
              gradingInProgress: true,
              reasoningEffort,
              openrouterRequest: requestBody,
              ...(chipId !== null && chipId !== undefined && {chipId: chipId}),
            },
          }),
        30000,
        `Save initial response for ${displayedModelId}`
      ) as any;

      // Store Firestore doc ID for later updates
      responseData.firestoreDocId = messageRef.id;
      responseData.originalIndex = currentIndex;

      logger.info("💾 Response saved to Firestore (real-time)", {
        modelId,
        docId: messageRef.id,
        arrivalIndex: currentIndex,
      });

      // Log API cost for accounting (async, non-blocking)
      logApiCost({
        conversationId,
        modelId: displayedModelId,
        userId: conversationUserId || "unknown",
        costUSD: responseData.costUSD || 0,
        promptTokens: responseData.usage?.prompt_tokens || 0,
        completionTokens: responseData.usage?.completion_tokens || 0,
        totalTokens: responseData.usage?.total_tokens || 0,
        openRouterModel: actualModelId,
        success: true,
        isAnonymous: isAnonymousPrompt,
        callType: "response",
        provider,
        ...extractCacheUsage(responseData.usage),
      }).catch((error) => {
        logger.error("Failed to log API cost:", error);
      });

      // NOTE: Response already added to arrivedResponses at line 1774
      // Do NOT add again here (would create duplicates)

      logger.info("✅ Response in arrivedResponses array", {
        modelId,
        arrayLength: arrivedResponses.length,
        txtEnabled,
        willTriggerProgressive: arrivedResponses.length >= 2 && !txtEnabled,
      });

      // Trigger grading for this newly arrived response
      // SKIP progressive grading in TxT mode - we'll do batch grading later
      if (arrivedResponses.length >= 2 && !txtEnabled &&
          !instantJudgingActive) {
        const newTasks = dispatchProgressiveGrading(
          arrivedResponses,
          gradingState,
          openRouterApiKey,
          messageData,
          modelCapabilities,
          reasoningEffort,
          conversationId,
          db,
          conversationHistory,
          messageData.webEnabled ?? true,
          txtEnabled,
          initialFallbackPool, // Pre-computed (available before callbacks)
          selfgradeEnabled
        );
        allGradingTasks.push(...newTasks);
      }

      return responseData;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const errorStatus = (error as any)?.response?.status;
      const errorData = (error as any)?.response?.data;

      logger.warn("Parallel query failed", {
        modelId,
        error: errorMsg,
        status: errorStatus,
        errorData,
      });

      // 📊 TRACK MODEL HEALTH
      // Track this failure for health monitoring
      const errorCode = errorStatus ? String(errorStatus) : "unknown";
      await trackModelFailure(modelId, errorCode);

      // 💾 SAVE ERROR TO FIRESTORE for user visibility
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `❌ **API Call Failed** → \`${modelId}\`\n\n` +
              `**Error**: ${errorMsg}\n` +
              (errorStatus ? `**Status Code**: ${errorStatus}\n` : "") +
              (errorData ?
                // eslint-disable-next-line max-len
                `**Details**: \`\`\`json\n${JSON.stringify(errorData, null, 2)}\n\`\`\`\n` :
                "") +
              "\n*This model failed to respond and was excluded.*",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-error",
            failedModelId: modelId,
            debug: {
              apiCallType: "model_query_error",
              error: errorMsg,
              errorStatus,
              errorData,
            },
          });
      } catch (saveError) {
        logger.error("Failed to save error message to Firestore", {
          modelId,
          saveError,
        });
      }

      return {success: false, modelId, error: errorMsg};
    }
  });

  // Wait for all queries to complete
  await Promise.allSettled(queryPromises);

  const queryPhaseTime = Math.round((Date.now() - startTime) / 1000);
  const gradingStartTime = Date.now();

  logger.info("Initial parallel queries completed", {
    totalRequests: modelIds.length,
    requestedT: modelIds.length,
    successful: arrivedResponses.length,
    failed: modelIds.length - arrivedResponses.length,
    queryPhaseTime,
  });

  // 🔄 FALLBACK LOGIC
  // If we don't have enough successful responses, replace failed models
  // with fallback models from the pool (no retry to avoid rate limits)
  const targetCount = aisNumber;
  const failedModelIds = modelIds.filter((id) =>
    !arrivedResponses.some((r) => r.modelId === normalizeModelId(id))
  );

  logger.info("Pre-retry check", {
    availableModelsType: typeof availableModels,
    availableModelsIsArray: Array.isArray(availableModels),
    availableModelsLength: availableModels?.length,
    targetCount,
    failedCount: failedModelIds.length,
  });

  // 💾 SAVE DEBUG TO FIRESTORE for immediate visibility
  // Only for T>=2 (T=1 doesn't use retry/fallback)
  if (targetCount >= 2) {
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: "🔍 **Retry Debug** (after initial queries)\n\n" +
          `**Successful**: ${arrivedResponses.length}/${targetCount}\n` +
          `**Failed**: ${failedModelIds.join(", ") || "none"}\n` +
          `**Available Models**: ${availableModels?.length || 0}\n` +
          // eslint-disable-next-line max-len
          `**Fallback Pool**: will be ${(availableModels || []).length - modelIds.length} models\n`,
        timestamp: new Date(),
        costUSD: 0,
        isSynthesized: false,
        modelUsed: "ionoff-debug",
        isDebugInfo: true,
      });
  }

  // Build fallback pool (exclude already tried models)
  const fallbackPool = (availableModels || [])
    .map((m) => m.openrouterId)
    .filter((id) => !modelIds.includes(id) && !failedModelIds.includes(id));

  logger.info("Fallback preparation", {
    currentSuccesses: arrivedResponses.length,
    targetCount,
    failedFromInitial: failedModelIds.length,
    fallbackPoolSize: fallbackPool.length,
    failedModels: failedModelIds,
    availableModelsCount: availableModels.length,
  });

  // Continue replacing failed models until targetCount or exhaust options
  const needMoreResponses = arrivedResponses.length < targetCount;
  const hasFailedModels = failedModelIds.length > 0;
  const hasFallbackPool = fallbackPool.length > 0;
  const shouldEnterFallbackLoop = needMoreResponses &&
    (hasFailedModels || hasFallbackPool);

  logger.info("Fallback loop decision", {
    needMoreResponses,
    hasFailedModels,
    hasFallbackPool,
    shouldEnterFallbackLoop,
  });

  // 💾 SAVE FALLBACK DECISION TO FIRESTORE
  // Only for T>=2 (T=1 doesn't use fallback)
  if (targetCount >= 2) {
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: "🔍 **Fallback Loop Decision**\n\n" +
          `**Need More**: ${needMoreResponses} ` +
          `(${arrivedResponses.length}/${targetCount})\n` +
          `**Has Failed**: ${hasFailedModels} (${failedModelIds.length})\n` +
          `**Has Fallback**: ${hasFallbackPool} (${fallbackPool.length})\n` +
          `**Will Enter Loop**: ${shouldEnterFallbackLoop ? "✅ YES" : "❌ NO"}`,
        timestamp: new Date(),
        costUSD: 0,
        isSynthesized: false,
        modelUsed: "ionoff-debug",
        isDebugInfo: true,
      });
  }
  let fallbackRoundCount = 0;
  while (arrivedResponses.length < targetCount &&
         (failedModelIds.length > 0 || fallbackPool.length > 0)) {
    fallbackRoundCount++;
    logger.info(`🔄 Fallback round ${fallbackRoundCount} starting`, {
      currentSuccesses: arrivedResponses.length,
      targetCount,
      failedCount: failedModelIds.length,
      fallbackPoolSize: fallbackPool.length,
    });

    // 💾 SAVE FALLBACK ROUND START TO FIRESTORE for immediate visibility
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        // eslint-disable-next-line max-len
        content: "🔄 **Fallback Round " + fallbackRoundCount + "**\n\nAttempting to fill " +
          (targetCount - arrivedResponses.length) + " more slot(s)...",
        timestamp: new Date(),
        costUSD: 0,
        isSynthesized: false,
        modelUsed: "ionoff-debug",
        isDebugInfo: true,
      });

    const modelsToTry: string[] = [];

    // For each failed model, immediately pull from fallback pool
    // (no retry of same model to avoid rate limit issues)
    for (const failedId of failedModelIds.splice(0, failedModelIds.length)) {
      if (fallbackPool.length > 0 && arrivedResponses.length < targetCount) {
        const nextModel = fallbackPool.shift();
        if (nextModel) {
          modelsToTry.push(nextModel);
          logger.info("📥 Pulling fallback model", {
            model: nextModel,
            reason: `${failedId} failed, using fallback`,
          });

          // 💾 SAVE FALLBACK TO FIRESTORE
          await db.collection("conversations")
            .doc(conversationId)
            .collection("messages")
            .add({
              role: "assistant",
              content: "📥 **Fallback Model** → `" + nextModel + "`\n\n" +
                "Replacing: `" + failedId + "` (failed)\n" +
                "Remaining in pool: " + fallbackPool.length,
              timestamp: new Date(),
              costUSD: 0,
              isSynthesized: false,
              modelUsed: "ionoff-debug",
              isDebugInfo: true,
              modelSwap: {
                removed: failedId,
                added: nextModel,
              },
            });
        }
      }
    }

    if (modelsToTry.length === 0) {
      break; // No more models to try
    }

    logger.info("Trying fallback models", {
      fallbackCount: modelsToTry.length,
      models: modelsToTry,
      currentSuccesses: arrivedResponses.length,
      targetCount,
    });

    // Try fallback models in parallel (same logic as initial queries)
    const fallbackPromises = modelsToTry.map(async (modelId, index) => {
      const requestStartTime = Date.now();

      try {
        logger.info(`Fallback request ${index + 1}/${modelsToTry.length}`, {
          modelId,
        });

        // Build request body
        const requestBody = await buildRequestBody(
          modelId,
          modelCapabilities,
          messageData,
          reasoningEffort,
          conversationHistory,
          messageData.webEnabled ?? true
        );

        // Call OpenRouter
        const response = await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          requestBody,
          {
            headers: {
              "Authorization": `Bearer ${openRouterApiKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://ionoff.app",
              "X-Title": "ionoff",
            },
            timeout: 600000,
          }
        );

        // Extract response
        if (
          response.data?.choices &&
          response.data.choices.length > 0 &&
          response.data.choices[0].message
        ) {
          const message = response.data.choices[0].message;
          const {content, reasoning} = extractReasoning(message);
          const usage = response.data.usage;
          const elapsedTime =
            Math.round((Date.now() - requestStartTime) / 1000);

          // Use OpenRouter's reported cost directly (authoritative)
          const costUSD = usage?.cost || 0;

          logger.info("Retry succeeded", {
            modelId,
            elapsedTime,
            costUSD,
            promptTokens: usage?.prompt_tokens,
            completionTokens: usage?.completion_tokens,
          });

          // 💾 SAVE RETRY SUCCESS TO FIRESTORE
          await db.collection("conversations")
            .doc(conversationId)
            .collection("messages")
            .add({
              role: "assistant",
              content: "✅ **Fallback Succeeded** → `" + modelId + "`\n\n" +
                "**Cost**: $" + costUSD.toFixed(6) + "\n" +
                "**Time**: " + elapsedTime + "s",
              timestamp: new Date(),
              costUSD: 0,
              isSynthesized: false,
              modelUsed: "ionoff-debug",
              isDebugInfo: true,
            });

          // Compute displayed model ID
          const actualModelId = normalizeModelId(modelId);
          const displayedModelId = await getDisplayedModelID(
            actualModelId,
            reasoningEffort
          );

          // For fallback models, use global reasoning and webEnabled
          const fallbackWebEnabled = messageData.webEnabled ?? true;

          const responseData: any = {
            success: true,
            modelId: actualModelId,
            displayedModelId,
            content,
            reasoning,
            usage,
            costUSD,
            elapsedTime,
            arrivalIndex: arrivedResponses.length,
            arrivalTime: Date.now(),
            firestoreDocId: "",
            originalIndex: -1,
            // 🎯 Track settings used for this response (needed for peer review parity)
            effectiveReasoning: reasoningEffort, // Fallbacks use global reasoning
            webEnabled: fallbackWebEnabled, // Whether web grounding was enabled
          };

          // Add to arrived responses
          arrivedResponses.push(responseData);
          const currentIndex = arrivedResponses.length - 1;

          // Save to Firestore
          const messageRef = await db.collection("conversations")
            .doc(conversationId)
            .collection("messages")
            .add({
              role: "assistant",
              content: responseData.content,
              timestamp: new Date(),
              costUSD: responseData.costUSD,
              isSynthesized: false,
              isPromptResponse: true, // Mark as actual prompt response
              modelUsed: displayedModelId,
              actualModelId: actualModelId,
              // 🆔 Include chipId only if defined
              ...(responseData.chipId != null && {chipId: responseData.chipId}),
              ...(messageData.id && {userPromptMessageId: messageData.id}),
              debug: {
                responseTokens: responseData.usage?.completion_tokens || 0,
                promptTokens: responseData.usage?.prompt_tokens || 0,
                totalTokens: responseData.usage?.total_tokens || 0,
                cachedTokens: extractCacheUsage(responseData.usage).cachedTokens,
                costUSD: responseData.costUSD,
                modelUsed: displayedModelId,
                actualModelId: actualModelId,
                elapsedSeconds: responseData.elapsedTime,
                parallelQuery: true,
                retrySuccess: true,
                queryIndex: currentIndex,
                totalParallelQueries: expectedCount,
                peerGraded: false,
                gradingInProgress: true,
                reasoningEffort,
                openrouterRequest: requestBody,
              },
            });

          responseData.firestoreDocId = messageRef.id;
          responseData.originalIndex = currentIndex;

          // Log API cost for accounting (async, non-blocking)
          logApiCost({
            conversationId,
            modelId: displayedModelId,
            userId: conversationUserId || "unknown",
            costUSD: responseData.costUSD || 0,
            promptTokens: responseData.usage?.prompt_tokens || 0,
            completionTokens: responseData.usage?.completion_tokens || 0,
            totalTokens: responseData.usage?.total_tokens || 0,
            openRouterModel: actualModelId,
            success: true,
            isAnonymous: isAnonymousPrompt,
            callType: "response",
            provider: "OpenRouter",
            ...extractCacheUsage(responseData.usage),
          }).catch((error) => {
            logger.error("Failed to log fallback cost:", error);
          });

          // Trigger grading if enough responses
          // SKIP progressive grading in TxT mode - we'll do batch grading later
          if (arrivedResponses.length >= 2 && !txtEnabled &&
              !instantJudgingActive) {
            const newTasks = dispatchProgressiveGrading(
              arrivedResponses,
              gradingState,
              openRouterApiKey,
              messageData,
              modelCapabilities,
              reasoningEffort,
              conversationId,
              db,
              conversationHistory,
              messageData.webEnabled ?? true,
              txtEnabled,
              fallbackPool,
              selfgradeEnabled
            );
            allGradingTasks.push(...newTasks);
          }

          return {success: true, modelId: actualModelId};
        } else {
          throw new Error("Invalid response structure");
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorStatus = (error as any)?.response?.status;

        logger.warn("Retry failed", {
          modelId,
          error: errorMsg,
          status: errorStatus,
        });

        // 💾 SAVE RETRY FAILURE TO FIRESTORE
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: "❌ **Fallback Failed** → `" + modelId + "`\n\n" +
              "**Error**: " + errorMsg + "\n" +
              (errorStatus ? "**Status**: " + errorStatus + "\n" : ""),
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
          });

        // Always add back to failed list
        // On next round, it will trigger fallback logic (line 971-998)
        failedModelIds.push(modelId);

        return {success: false, modelId, error: errorMsg};
      }
    });

    await Promise.allSettled(fallbackPromises);

    logger.info("Fallback round completed", {
      currentSuccesses: arrivedResponses.length,
      targetCount,
      remainingFailed: failedModelIds.length,
      fallbackPoolRemaining: fallbackPool.length,
    });
  }

  logger.info("Final parallel queries completed (with fallbacks)", {
    totalRequests: modelIds.length,
    requestedT: modelIds.length,
    successful: arrivedResponses.length,
    targetCount,
    failed: modelIds.length - arrivedResponses.length,
    totalTime: Math.round((Date.now() - startTime) / 1000),
  });

  if (arrivedResponses.length === 0) {
    throw new Error("All parallel queries failed (including retries)");
  }

  // Shadow-mode run (below). Started in parallel with peer grading; it never
  // rejects, and is awaited before this function returns (Cloud Run throttles
  // the CPU once the invocation ends, which could cut a pending write short).
  let shadowRun: Promise<void> = Promise.resolve();

  // 🎯 LEVEL 0: a panel of decision models judges every response in one fast
  // call each (logic lives in instantJudging.ts). When no eligible panel can
  // be formed, the turn runs as level 1 (peer grading) instead.
  if (instantJudgingActive) {
    const judging = await runInstantJudging(
      await buildJudgingTurn({
        db,
        openRouterApiKey,
        conversationId,
        userPromptMessageId,
        isAnonymousPrompt,
        messageData,
        conversationHistory,
        arrivedResponses,
        prioritySetting,
        aisNumber,
        reasoningEffort,
        promptWordCount,
        gradingPromptVersion,
      })
    );
    if (judging.ran) {
      if (await checkCancellation(db, conversationId)) {
        await handleCancellation(db, conversationId, "after instant judging");
        return;
      }
      await db.collection("conversations")
        .doc(conversationId)
        .update({
          processing: false,
          lastProcessedAt: new Date(),
          phase1Complete: true,
        });
      logger.info("✅ Phase 1 complete (generate + instant judging) - " +
        "awaiting frontend synthesis trigger", {
        panel: judging.panel,
      });
      try {
        await checkSystemBalance(true);
      } catch (err: any) {
        logger.warn("Balance sync failed (instant judging)", {
          error: err.message,
        });
      }
      return;
    }
    // No eligible panel: run this turn as level 1. Progressive grading was
    // skipped as responses arrived, so dispatch it now for all of them.
    await db.collection("conversations").doc(conversationId)
      .collection("messages").doc(userPromptMessageId)
      .update({instantJudgingFallback: true})
      .catch((error: unknown) => {
        logger.error("Failed to mark instantJudgingFallback", {error});
      });
    if (arrivedResponses.length >= 2 && !txtEnabled) {
      allGradingTasks.push(...dispatchProgressiveGrading(
        arrivedResponses,
        gradingState,
        openRouterApiKey,
        messageData,
        modelCapabilities,
        reasoningEffort,
        conversationId,
        db,
        conversationHistory,
        messageData.webEnabled ?? true,
        txtEnabled,
        fallbackPool,
        selfgradeEnabled
      ));
    }
  } else if (judgingSwitches.shadow && arrivedResponses.length >= 2) {
    // 👤 SHADOW MODE: run the panel silently next to ordinary peer grading.
    // Started here without waiting so it runs alongside peer grading, and it
    // never throws: it must not delay or fail the real turn.
    shadowRun = buildJudgingTurn({
      db,
      openRouterApiKey,
      conversationId,
      userPromptMessageId,
      isAnonymousPrompt,
      messageData,
      conversationHistory,
      arrivedResponses,
      prioritySetting,
      aisNumber,
      reasoningEffort,
      promptWordCount,
      gradingPromptVersion,
    }).then((turn) => runShadowJudging(turn)).catch((error: unknown) => {
      logger.warn("Shadow instant judging could not start (ignored)", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  // Critical: Enforce collabograde principles for T>2
  // For T>2, we MUST have ≥3 responses for proper blinded peer review
  // If we have <3 responses, skip peer grading but continue to
  // synthesis/self-eval
  const canDoPeerGrading = arrivedResponses.length >= 2;
  if (modelIds.length >= 3 && !canDoPeerGrading) {
    const failedModels = modelIds.filter((id) =>
      !arrivedResponses.some((r) => r.modelId === id)
    );

    logger.warn(
      "T≥3 request: insufficient responses for peer grading, " +
      "will skip grading but continue to synthesis/self-eval",
      {
        requestedT: modelIds.length,
        receivedResponses: arrivedResponses.length,
        failedModels,
      });

    // Don't throw error - continue to synthesis and self-eval
    // Note: Peer grading will be skipped, but synthesis can still run
  }

  // Handle T=2 case ONLY if exactly T=2 was requested
  if (modelIds.length === 2 && arrivedResponses.length === 2) {
    logger.info("T=2 detected: Initiating self-grading for both models");

    // Create T=2 self-grading tasks: each model grades both responses
    const t2GradingTasks = [
      executeT2SelfGradingTask(
        0, // graderIdx
        arrivedResponses[0], // grader
        arrivedResponses[1], // peer
        1, // peerIdx
        openRouterApiKey,
        messageData,
        modelCapabilities,
        reasoningEffort,
        conversationId,
        db,
        conversationHistory,
        messageData.webEnabled ?? true
      ),
      executeT2SelfGradingTask(
        1, // graderIdx
        arrivedResponses[1], // grader
        arrivedResponses[0], // peer
        0, // peerIdx
        openRouterApiKey,
        messageData,
        modelCapabilities,
        reasoningEffort,
        conversationId,
        db,
        conversationHistory,
        messageData.webEnabled ?? true
      ),
    ];

    // Wait for both T=2 grading tasks to complete
    const t2Results = await Promise.allSettled(t2GradingTasks);

    logger.info("T=2 self-grading completed", {
      successfulTasks: t2Results.filter((r) => r.status === "fulfilled").length,
      failedTasks: t2Results.filter((r) => r.status === "rejected").length,
    });

    // Continue to grading result collection and synthesis
    // The rest of the function will handle the grading matrix
    allGradingTasks.push(...t2GradingTasks);
  }

  // Handle T=2 case with only 1 response: Error
  if (modelIds.length === 2 && arrivedResponses.length < 2) {
    const failedModels = modelIds.filter((id) =>
      !arrivedResponses.some((r) => r.modelId === id)
    );

    logger.error("T=2 request failed: only 1 response received", {
      requestedT: 2,
      receivedResponses: arrivedResponses.length,
      failedModels,
    });

    throw new Error(
      `T=2 request failed: only ${arrivedResponses.length} of 2 models ` +
      "responded. T=2 requires both models for mutual self-grading. " +
      `Failed model: ${failedModels.join(", ")}`
    );
  }

  // Handle T=1 case: Save response directly without grading
  if (arrivedResponses.length === 1) {
    logger.info("T=1 case: Saving single response directly", {
      modelId: arrivedResponses[0].modelId,
      conversationId,
    });

    // Save the single response as the final ionoff response
    // Apply markdown cleanup before storage/display
    const cleanedContent = cleanupMarkdown(arrivedResponses[0].content);
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: cleanedContent,
        timestamp: new Date(),
        costUSD: arrivedResponses[0].costUSD || 0,
        isSynthesized: true, // Mark as final ionoff response
        modelUsed: arrivedResponses[0].displayedModelId,
        actualModelId: arrivedResponses[0].modelId,
        // CRITICAL: Link to prompt for parallel processing
        ...(messageData.id && {userPromptMessageId: messageData.id}),
        debug: {
          responseTokens: arrivedResponses[0].usage?.completion_tokens || 0,
          promptTokens: arrivedResponses[0].usage?.prompt_tokens || 0,
          totalTokens: arrivedResponses[0].usage?.total_tokens || 0,
          costUSD: arrivedResponses[0].costUSD || 0,
          modelUsed: arrivedResponses[0].displayedModelId,
          actualModelId: arrivedResponses[0].modelId,
          elapsedSeconds: arrivedResponses[0].elapsedTime,
          t1Direct: true,
          noGradingNeeded: true,
        },
      });

    logger.info("T=1 response saved successfully", {
      conversationId,
      actualModelId: arrivedResponses[0].modelId,
      displayedModelId: arrivedResponses[0].displayedModelId,
    });

    // Update conversation title for 2nd+ responses
    const synthesizedCount = await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .where("isSynthesized", "==", true)
      .get();

    if (synthesizedCount.size > 1) {
      await generateConversationTitleWithGemini(conversationId, db);
    }

    // 🎯 MARK CONVERSATION AS NO LONGER PROCESSING (T=1 path)
    await db.collection("conversations")
      .doc(conversationId)
      .update({
        processing: false,
        lastProcessedAt: new Date(),
      });
    logger.info("✅ Conversation marked as processing complete (T=1)");

    // 💰 Sync balance with OpenRouter (must await before return)
    try {
      await checkSystemBalance(true);
      logger.info("✅ Balance synced with OpenRouter (T=1)");
    } catch (err: any) {
      logger.warn("Balance sync failed (T=1)", {error: err.message});
    }

    await shadowRun;
    return; // Exit early for T=1
  }

  // Safety check: Ensure we have at least 2 responses for grading
  if (arrivedResponses.length < 1) {
    throw new Error(
      "Internal error: No responses arrived in parallel execution path."
    );
  }
  // Final cleanup: Handle any remaining single ungraded peers with test-retest
  // Only run peer grading if we have enough responses
  if (canDoPeerGrading) {
    if (txtEnabled) {
      // TxT mode: Create full round-robin grading tasks
      logger.info("TxT mode: Creating full round-robin grading tasks", {
        totalModels: arrivedResponses.length,
      });

      for (
        let graderIdx = 0;
        graderIdx < arrivedResponses.length;
        graderIdx++
      ) {
        const grader = arrivedResponses[graderIdx];
        const allPeerIndices = Array.from(
          {length: arrivedResponses.length},
          (_, i) => i
        ).filter((i) => i !== graderIdx);

        // 🎯 DISTINCT GRADERS: Filter fallback pool to exclude all current graders
        const currentGraderModelIds = arrivedResponses.map((r) => r.modelId);
        const gradingFallbackPool = fallbackPool.filter(
          (modelId) => !currentGraderModelIds.includes(modelId)
        );

        logger.info("TxT: Creating batch grading task", {
          graderIdx,
          graderModel: grader.modelId,
          peerIndices: allPeerIndices,
          peerCount: allPeerIndices.length,
          gradingFallbackPoolSize: gradingFallbackPool.length,
        });

        // Create and launch batch grading task
        const task = executeBatchGradingTask(
          graderIdx,
          grader,
          allPeerIndices.map((idx) => arrivedResponses[idx]),
          allPeerIndices,
          openRouterApiKey,
          messageData,
          modelCapabilities,
          reasoningEffort,
          conversationId,
          db,
          conversationHistory,
          messageData.webEnabled ?? true,
          gradingFallbackPool, // Use filtered pool
          selfgradeEnabled
        );

        allGradingTasks.push(task);
      }
    } else {
      // Normal mode: Use final cleanup for test-retest
      logger.info("Final cleanup phase for remaining ungraded peers");
      const cleanupTasks = dispatchFinalCleanup(
        arrivedResponses,
        gradingState,
        openRouterApiKey,
        messageData,
        modelCapabilities,
        reasoningEffort,
        conversationId,
        db,
        conversationHistory,
        messageData.webEnabled ?? true,
        txtEnabled,
        fallbackPool,
        selfgradeEnabled
      );
      allGradingTasks.push(...cleanupTasks);
    }
  } else {
    logger.warn("Skipping peer grading: insufficient responses", {
      receivedResponses: arrivedResponses.length,
      requiredForGrading: 3,
    });
  }

  // 🔄 SAVE EACH GRADING RESPONSE AS A SEPARATE MESSAGE (Real-time)
  // Track fallback pool for grading failures (mutable array)
  const gradingFallbackPool = [...fallbackPool];

  const gradingPromises = allGradingTasks.map(async (task, taskIndex) => {
    try {
      const result = await task;
      if (result && result.metadata && result.gradingContent) {
        const graderResponse = arrivedResponses[result.graderIdx];

        // Extract grades using hierarchical fallback
        const extraction = await extractGradesWithGemini(
          result.gradingContent,
          result.candidateCount,
          result.graderIdx,
          graderResponse?.modelId || result.metadata.model,
          conversationId,
          db,
          openRouterApiKey
        );

        // Log grading completion for debugging (no Firestore writes)
        logger.info("Grading completed", {
          graderIdx: result.graderIdx,
          graderModel: graderResponse?.displayedModelId,
          candidateCount: result.candidateCount,
          extractedGrades: extraction.grades,
          costUSD: result.metadata.costUSD + extraction.metadata.costUSD,
        });

        // Step 4: Store RAW extraction for frontend processing
        // Frontend will handle validation, normalization, and mapping
        result.rawExtraction = {
          grades: extraction.grades, // Raw Gemini response
          candidateIndices: result.candidateIndices, // Which models were graded
          graderIdx: result.graderIdx,
        };

        // For backward compatibility and fallback logic, keep simple validation
        const validGrades = ["A", "B", "C", "D", "F"];
        let hasInvalidGrade = false;

        // Map candidate numbers to peer indices for collectGradingResults
        const extractedGrades: {[peerIdx: number]: string} = {};
        for (let i = 0; i < result.candidateIndices.length; i++) {
          const peerIdx = result.candidateIndices[i]; // Peer index in matrix
          const rawGrade = extraction.grades[`candidate${i + 1}_grade`];
          const grade = String(rawGrade || "").trim().toUpperCase()
            .replace(/^[*\-•>\s]+/, "")
            .replace(/[+-]$/, "")
            .replace(/\/[A-F]$/, "");

          if (!validGrades.includes(grade)) {
            hasInvalidGrade = true;
            logger.warn("⚠️ Invalid grade in extraction", {
              candidateNum: i + 1,
              peerIdx,
              rawGrade,
              normalizedGrade: grade,
            });
          } else {
            extractedGrades[peerIdx] = grade; // Map to peer index
          }
        }

        // Add extractedGrades to result for collectGradingResults
        result.extractedGrades = extractedGrades;

        // If any grade is invalid, throw error to trigger fallback
        if (hasInvalidGrade) {
          throw new Error(
            "Invalid grades extracted. Expected only A/B/C/D/F."
          );
        }
      }
      return result;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error("❌ Grading task error - attempting fallback", {
        error: errorMsg,
        taskIndex,
        fallbackPoolSize: gradingFallbackPool.length,
      });

      // Implement fallback grader logic
      if (gradingFallbackPool.length > 0) {
        // Get the original task's parameters. A task that threw (e.g. every
        // API attempt failed) carries them on the error; before 2026-11 this
        // read null and silently skipped both fallback graders.
        const originalResult = await task.catch((taskError: any) =>
          taskError?.gradingTaskContext ? {
            graderIdx: taskError.gradingTaskContext.graderIdx,
            candidateIndices: taskError.gradingTaskContext.peerIndices,
          } : null
        );
        if (originalResult &&
            originalResult.graderIdx !== undefined &&
            originalResult.candidateIndices) {
          const graderIdx = originalResult.graderIdx;
          // Peers only: executeBatchGradingTask re-inserts the grader's own
          // slot itself when self-grading applies.
          const candidateIndices: number[] = (
            originalResult.originalCandidateIndices ||
            originalResult.candidateIndices
          ).filter((idx: number) => idx !== graderIdx);
          const peerResponses = candidateIndices.map(
            (idx: number) => arrivedResponses[idx]
          );

          logger.info("🔄 Attempting fallback grader for failed task", {
            originalGraderIdx: graderIdx,
            originalGraderModel:
              arrivedResponses[graderIdx]?.displayedModelId,
            candidateIndices,
            fallbackPoolSize: gradingFallbackPool.length,
          });

          // Try up to 2 fallback models
          for (let fbAttempt = 0;
            fbAttempt < Math.min(2, gradingFallbackPool.length);
            fbAttempt++) {
            const fallbackModelId = gradingFallbackPool[fbAttempt];

            logger.info(
              `🔄 Fallback attempt ${fbAttempt + 1} for grading task`,
              {
                fallbackModel: fallbackModelId,
                originalGraderIdx: graderIdx,
                candidateCount: peerResponses.length,
              }
            );

            try {
              // Create a pseudo-grader object with fallback model
              const fallbackGrader = {
                modelId: fallbackModelId,
                displayedModelId: fallbackModelId,
                chipId: null,
                // The original grader's response fills its own candidate slot
                content: arrivedResponses[graderIdx]?.content || "",
                elapsedTime: 30,
              };

              // Execute grading task with fallback model
              const fallbackResult = await executeBatchGradingTask(
                graderIdx,
                fallbackGrader,
                peerResponses,
                candidateIndices,
                openRouterApiKey,
                messageData,
                modelCapabilities,
                reasoningEffort,
                conversationId,
                db,
                conversationHistory,
                messageData.webEnabled ?? true,
                [],
                selfgradeEnabled
              );

              // Save and extract grades from fallback result
              if (fallbackResult &&
                  fallbackResult.metadata &&
                  fallbackResult.gradingContent) {
                // Extract grades with Gemini
                const extraction = await extractGradesWithGemini(
                  fallbackResult.gradingContent,
                  fallbackResult.candidateCount,
                  graderIdx,
                  fallbackModelId,
                  conversationId,
                  db,
                  openRouterApiKey
                );

                // Log fallback grading for debugging (no Firestore writes)
                logger.info("Fallback grading completed", {
                  originalGraderIdx: graderIdx,
                  originalGraderModel:
                    arrivedResponses[graderIdx]?.displayedModelId,
                  fallbackModel: fallbackModelId,
                  candidateCount: fallbackResult.candidateCount,
                  extractedGrades: extraction.grades,
                  costUSD: fallbackResult.metadata.costUSD +
                    extraction.metadata.costUSD,
                  fallbackAttempt: fbAttempt + 1,
                });

                // Add fields to fallback result (TypeScript type assertion)
                const enrichedFallbackResult = fallbackResult as any;
                enrichedFallbackResult.rawExtraction = {
                  grades: extraction.grades,
                  candidateIndices: fallbackResult.candidateIndices,
                  graderIdx: graderIdx,
                };
                enrichedFallbackResult.isFallbackGrader = true;
                enrichedFallbackResult.fallbackModelUsed = fallbackModelId;

                // Map candidate numbers to peer indices
                const extractedGrades: {[peerIdx: number]: string} = {};
                for (let i = 0; i < fallbackResult.candidateIndices.length;
                  i++) {
                  const peerIdx = fallbackResult.candidateIndices[i];
                  const rawGrade = extraction.grades[`candidate${i + 1}_grade`];
                  const grade = String(rawGrade || "").trim().toUpperCase()
                    .replace(/^[*\-•>\s]+/, "")
                    .replace(/[+-]$/, "")
                    .replace(/\/[A-F]$/, "");
                  if (["A", "B", "C", "D", "F"].includes(grade)) {
                    extractedGrades[peerIdx] = grade;
                  }
                }
                enrichedFallbackResult.extractedGrades = extractedGrades;

                logger.info("✅ Fallback grader succeeded", {
                  fallbackModel: fallbackModelId,
                  originalGraderIdx: graderIdx,
                  attempt: fbAttempt + 1,
                });

                return enrichedFallbackResult;
              }
            } catch (fbError) {
              const fbErrorMsg = fbError instanceof Error ?
                fbError.message :
                String(fbError);
              logger.warn(
                `❌ Fallback attempt ${fbAttempt + 1} failed`,
                {
                  fallbackModel: fallbackModelId,
                  error: fbErrorMsg,
                }
              );
              // Continue to next fallback
            }
          }

          logger.error("❌ All fallback graders exhausted", {
            originalGraderIdx: graderIdx,
            attemptedFallbacks: Math.min(2, gradingFallbackPool.length),
          });
        }
      }

      // Save error message to Firestore for visibility
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            // eslint-disable-next-line max-len
            content: `❌ **Grading Task Failed**\n\n**Error**: ${errorMsg}\n\nThis grading task failed and was excluded from the matrix.`,
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-error",
            debug: {
              apiCallType: "grading_task_error",
              error: errorMsg,
            },
          });
      } catch (saveError) {
        logger.error("Failed to save grading task error", {saveError});
      }

      return null;
    }
  });

  logger.info("Waiting for all grading tasks to complete", {
    totalGradingTasks: gradingPromises.length,
  });

  const gradingResults = await Promise.all(gradingPromises);

  // 🛑 CHECK FOR CANCELLATION AFTER GRADING
  if (await checkCancellation(db, conversationId)) {
    await handleCancellation(db, conversationId, "after grading");
    await shadowRun;
    return;
  }

  // Collect grades into matrix
  const {gradingMatrix} = collectGradingResults(
    gradingResults.map((r) => ({
      status: r ? "fulfilled" : "rejected",
      value: r,
      reason: r ? undefined : "Task failed",
    } as PromiseSettledResult<any>)),
    arrivedResponses.length
  );

  // Matrix generation moved to frontend - no logging needed here

  // Get userId for grade writes
  const conversationDoc = await withTimeout(
    db.collection("conversations")
      .doc(conversationId)
      .get(),
    30000, // 30 second timeout
    "Fetch conversation doc for userId"
  ) as any;
  const userId = conversationDoc.data()?.userId;

  // Ledger entries for the grading calls (analytics; non-blocking).
  for (const gradingResult of gradingResults) {
    const meta = gradingResult?.metadata;
    if (!meta) continue;
    const graderDisplayed =
      arrivedResponses[gradingResult.graderIdx]?.displayedModelId;
    logApiCost({
      conversationId,
      modelId: graderDisplayed || meta.model || "unknown",
      userId: userId || "unknown",
      costUSD: meta.costUSD || 0,
      promptTokens: meta.usage?.prompt_tokens || 0,
      completionTokens: meta.usage?.completion_tokens || 0,
      totalTokens: meta.usage?.total_tokens || 0,
      openRouterModel: meta.model || "unknown",
      success: true,
      isAnonymous: isAnonymousPrompt,
      callType: "grading",
      provider: meta.provider || "OpenRouter",
      ...extractCacheUsage(meta.usage),
    }).catch((error) => {
      logger.error("Failed to log grading cost:", error);
    });
  }

  logger.info("Embedding grades in messages", {
    responseCount: arrivedResponses.length,
    userId: userId ? "present" : "missing",
  });
  // Embed RAW grading data in messages for frontend processing
  // Frontend will handle extraction, validation, normalization
  for (let loopIdx = 0; loopIdx < gradingResults.length; loopIdx++) {
    const gradingResult = gradingResults[loopIdx];
    if (!gradingResult || !gradingResult.rawExtraction) {
      continue;
    }

    // CRITICAL: Use the ACTUAL grader index from the result, not loop index
    // (Progressive grading can create duplicate tasks,
    // making loop index unreliable)
    const graderIdx = gradingResult.rawExtraction.graderIdx;

    // Use displayedModelId for grading (includes AA model name)
    const graderModelId = arrivedResponses[graderIdx]?.displayedModelId ||
      `model_${graderIdx}`;
    const graderOpenrouterId = arrivedResponses[graderIdx]?.modelId || "";
    // 🆔 Chip-ID of grader (null for humans/fallbacks not in original selection)
    const graderChipId = arrivedResponses[graderIdx]?.chipId ?? null;

    // Build candidate model IDs array in the same order as candidateIndices
    const candidateModelIds =
      gradingResult.rawExtraction.candidateIndices.map(
        (idx: number) =>
          arrivedResponses[idx]?.displayedModelId || `model_${idx}`
      );
    const candidateOpenrouterIds =
      gradingResult.rawExtraction.candidateIndices.map(
        (idx: number) => arrivedResponses[idx]?.modelId || ""
      );

    // Calculate response word count for graded responses
    const responseWordCount = gradingResult.rawExtraction.candidateIndices.map(
      (idx: number) => countWords(arrivedResponses[idx]?.content || "")
    );

    // 🧑 Extract +human metadata for each candidate
    const candidateIsHumanResponse =
      gradingResult.rawExtraction.candidateIndices.map(
        (idx: number) => arrivedResponses[idx]?.isHumanResponse || false
      );
    const candidateHumanUserIds =
      gradingResult.rawExtraction.candidateIndices.map(
        (idx: number) => arrivedResponses[idx]?.humanUserId || null
      );
    const candidateExcludeFromGlobal =
      gradingResult.rawExtraction.candidateIndices.map(
        (idx: number) =>
          arrivedResponses[idx]?.excludeFromGlobalLeaderboard || false
      );

    // Embed raw extraction data with minimal processing
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: `${graderModelId} grading extraction (raw)`,
        timestamp: new Date(),
        // CRITICAL FIX: Frontend needs modelUsed to process grades
        modelUsed: graderModelId,
        chipId: graderChipId, // 🆔 NEW: Chip-ID of grader model
        isGradingResponse: true,
        // CRITICAL: Top-level for frontend filtering
        userPromptMessageId: userPromptMessageId,
        rawGradingData: {
          // Raw Gemini extraction
          extractedGrades: gradingResult.rawExtraction.grades,

          // Context needed for frontend processing
          graderModelId: graderModelId, // displayedModelID
          graderOpenrouterId: graderOpenrouterId, // openrouterId
          graderIdx: graderIdx,
          candidateIndices: gradingResult.rawExtraction.candidateIndices,
          candidateModelIds: candidateModelIds, // displayedModelIDs
          candidateOpenrouterIds: candidateOpenrouterIds, // openrouterIds

          // Self-grading metadata
          // Position (1-based) in candidate list where grader's own
          // response appears, or 0 if self not included
          selfCandidateNum:
            gradingResult.rawExtraction.candidateIndices.indexOf(graderIdx) + 1,
          selfgradeEnabled: selfgradeEnabled, // System setting

          // Metadata for grade construction
          conversationId: conversationId,
          userId: userId,
          userPromptMessageId: userPromptMessageId,
          prioritySetting: prioritySetting,
          aisNumber: aisNumber,
          reasoningEffort: reasoningEffort,
          webGroundingSetting: messageData.webEnabled ?? true,
          selfevalPrehocSetting: messageData.selfEvalEnabled ?? false,
          promptWordCount: promptWordCount,
          responseWordCount: responseWordCount,
          gradingPromptVersion: gradingPromptVersion,
          usedFallback: gradingResult.usedFallback || false,

          // 🧑 +Human feature metadata (per-candidate arrays)
          plusHumanOn: plusHumanEnabled,
          candidateIsHumanResponse: candidateIsHumanResponse,
          candidateHumanUserIds: candidateHumanUserIds,
          candidateExcludeFromGlobal: candidateExcludeFromGlobal,

          // Peer grading flag (explicitly false to differentiate
          // from self-eval)
          isSelfEval: false,
        },
      });

    logger.info("✅ Raw grading data embedded in message", {
      graderModelId: graderModelId,
      graderIdx: graderIdx,
      candidateCount: candidateModelIds.length,
      usedFallback: gradingResult.usedFallback || false,
    });
  }

  logger.info("All grades embedded in messages", {
    responseCount: arrivedResponses.length,
  });

  // NOTE: Majority judgment aggregation now handled by batch Cloud Function
  // called from frontend after all grades are written to Firestore

  const gradingPhaseTime = Math.round((Date.now() - gradingStartTime) / 1000);

  logger.info("✅ Grade embedding complete", {
    count: arrivedResponses.length,
    queryPhaseTime,
    gradingPhaseTime,
    totalTimeSoFar: Math.round((Date.now() - startTime) / 1000),
  });

  // ✨ RESPONSE SYNTHESIS - NOW HANDLED BY FRONTEND-TRIGGERED CALLABLE
  // TWO-PHASE FLOW: Phase 1 ends here, Phase 2 (synthesis) triggered
  // by frontend. Frontend calls triggerSynthesis() when grades received
  logger.info("✅ Phase 1 complete (generate + grade)", {
    totalResponses: arrivedResponses.length,
    gradingComplete: true,
  });

  // 🧑 TXT + HUMAN PAUSE LOGIC (Pause 1: Awaiting Model Grades)
  // If TxT mode is ON and +human is enabled, pause here to wait for human
  // to assign grades to at least 2 model responses before continuing
  if (txtEnabled && plusHumanEnabled && humanResponseMessageId) {
    // Find the last arrived model response message ID
    const lastModelMessage = arrivedResponses.length > 0 ?
      arrivedResponses[arrivedResponses.length - 1] :
      null;
    const lastModelMessageId = lastModelMessage?.firestoreDocId ||
      lastModelMessage?.messageId ||
      null;
    logger.info("🧑 TxT pause candidate", {
      responsesReceived: arrivedResponses.length,
      lastModelHasFirestoreId: !!lastModelMessage?.firestoreDocId,
      lastModelHasMessageId: !!lastModelMessage?.messageId,
      lastModelMessageId,
    });
    if (lastModelMessageId) {
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .update({
            txtPaused: true,
            txtPausePhase: "awaiting-model-grades",
            txtModelGradesRequired: 2,
            txtModelGradesReceived: 0,
            txtModelResumeMessageId: lastModelMessageId,
            processing: false, // Allow UI interaction
          });

        logger.info(
          "🧑 TxT Pause 1: Awaiting human grades on model responses",
          {
            lastModelMessageId,
            requiredGrades: 2,
          });

        // Exit early - frontend will resume via a separate callable
        await shadowRun;
        return;
      } catch (error) {
        logger.error("❌ Failed to set TxT pause state", {error});
      }
    }
  }
  // Skip synthesis in Phase 1 - will be triggered separately by frontend
  // This enables progressive grading matrix display
  let synthesisResult: any = null; // Keep for cost tracking compatibility
  const skipSynthesisInPhase1 = true; // TWO-PHASE FLOW FLAG

  if (arrivedResponses.length >= 2 && !skipSynthesisInPhase1) {
    logger.info("🔄 Starting response synthesis and fact-checking", {
      totalResponses: arrivedResponses.length,
      firstModel: arrivedResponses[0]?.modelId,
    });

    synthesisResult = await performResponseSynthesis(
      arrivedResponses,
      messageData,
      openRouterApiKey,
      reasoningEffort,
      conversationId,
      db,
      conversationHistory,
      gradingPromptVersion || undefined,
      (messageData as any).id // 🎯 Pass user prompt message ID for linking
    );

    // 🏷️ CAPTURE SYNTHESIS PROMPT VERSION AND BUILD IONOFF VERSION
    synthesisPromptVersion = synthesisResult.synthesisPromptVersion;
    synthesisPromptVariant = synthesisResult.synthesisPromptVariant;

    // Build ionoff version identifier from orchestration prompt versions
    ionoffVersion = buildIonoffVersion(
      gradingPromptVersion || "unknown",
      synthesisPromptVersion || "unknown",
      synthesisPromptVariant || undefined
    );

    logger.info("🏷️ ionoff version identifier created", {
      ionoffVersion,
      gradingPromptVersion,
      synthesisPromptVersion,
      synthesisPromptVariant,
    });

    // 💾 SAVE FINAL SYNTHESIZED RESPONSE TO FIRESTORE
    // Using SYNTHESIS-A-FINAL result as the primary ionoff response
    const ionoffMessageRef = await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: synthesisResult.finalResponse,
        timestamp: new Date(),
        costUSD: synthesisResult.totalCost,
        isSynthesized: true,
        modelUsed: arrivedResponses[0]?.displayedModelId,
        actualModelId: arrivedResponses[0]?.modelId,
        ionoffVersion, // Track ionoff version
        // CRITICAL: Link to prompt for parallel processing
        ...(messageData.id && {userPromptMessageId: messageData.id}),
        debug: {
          responseTokens: synthesisResult.totalUsage.completion_tokens,
          promptTokens: synthesisResult.totalUsage.prompt_tokens,
          totalTokens: synthesisResult.totalUsage.total_tokens,
          costUSD: synthesisResult.totalCost,
          modelUsed: arrivedResponses[0]?.displayedModelId,
          actualModelId: arrivedResponses[0]?.modelId,
          numAlternatives: synthesisResult.numAlternatives,
          elapsedSeconds: synthesisResult.elapsedSeconds,
          synthesisMethods: ["synthesis-new-plain"],
          allResponsesSaved: true,
          gradingPromptVersion,
          synthesisPromptVersion,
          synthesisPromptVariant,
          ionoffVersion,
          // Add synthesis API call details for frontend dropdown
          synthesisApiCall: synthesisResult.synthesisApiCall,
        },
      });

    ionoffMessageId = ionoffMessageRef.id;

    logger.info("✅ Synthesis complete and saved", {
      numAlternatives: synthesisResult.numAlternatives,
      totalCost: synthesisResult.totalCost,
      elapsedSeconds: synthesisResult.elapsedSeconds,
    });

    // Log API cost for synthesis (async, non-blocking)
    logApiCost({
      conversationId,
      modelId: "ionoff",
      userId: userId,
      costUSD: synthesisResult.totalCost || 0,
      promptTokens: synthesisResult.totalUsage.prompt_tokens || 0,
      completionTokens: synthesisResult.totalUsage.completion_tokens || 0,
      totalTokens: synthesisResult.totalUsage.total_tokens || 0,
      openRouterModel: "synthesis",

      success: true,
      callType: "synthesis",
      cachedTokens: synthesisResult.totalUsage.cached_tokens || 0,
    }).catch((error) => {
      logger.error("Failed to log synthesis cost:", error);
    });

    // Update conversation title only for 2nd+ responses (not first)
    const synthesizedCount = await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .where("isSynthesized", "==", true)
      .get();

    if (synthesizedCount.size > 1) {
      logger.info("Updating title after ionoff response", {
        responseNumber: synthesizedCount.size,
      });
      await generateConversationTitleWithGemini(conversationId, db);
    } else {
      logger.info("Skipping title update for first ionoff response (T>1)");
    }

    // Note: processing flag will be cleared at the end after self-eval
  }

  // 📊 PEER GRADING MATRIX GENERATION MOVED TO FRONTEND
  // Frontend will generate the matrix from local grade state
  // Backend only logs for debugging
  logger.info("Peer grading complete - matrix will be generated on frontend", {
    totalModels: arrivedResponses.length,
    matrixSize: gradingMatrix.size,
  });

  // 🎯 CLEAR PROCESSING FLAG AFTER PHASE 1 (if synthesis skipped)
  if (skipSynthesisInPhase1) {
    await db.collection("conversations")
      .doc(conversationId)
      .update({
        processing: false,
        lastProcessedAt: new Date(),
        phase1Complete: true, // Mark Phase 1 complete
      });
    logger.info(
      "✅ Phase 1 complete - processing flag cleared, " +
      "awaiting frontend synthesis trigger"
    );

    // 💰 Sync balance with OpenRouter before returning (Phase 1 early return)
    try {
      await checkSystemBalance(true);
      logger.info("✅ Balance synced with OpenRouter (Phase 1)");
    } catch (err: any) {
      logger.warn("Balance sync failed (Phase 1)", {error: err.message});
    }

    // Return early - synthesis will be triggered separately by frontend
    await shadowRun;
    return;
  }

  // 🔍 TRIGGER SELF-EVALUATION (after peer grading/cost summary)
  // Run for all ais > 1, independent of prioritization setting
  // Self-eval uses configurable models from system/selfevalGradingModelTop
  // (Falls back to top 3 models by intelligenceIndex if config not found)
  // Only run if selfEvalEnabled is true (default: false)
  const actualModelCount = modelIds.length;
  const selfEvalEnabled = messageData.selfEvalEnabled ?? false;

  // 🔍 ENHANCED DIAGNOSTIC LOGGING
  logger.info("=" .repeat(60));
  logger.info("🔍 SELF-EVAL DIAGNOSTIC CHECK");
  logger.info("=" .repeat(60));
  logger.info("messageData.selfEvalEnabled:", messageData.selfEvalEnabled);
  logger.info("selfEvalEnabled (after ?? false):", selfEvalEnabled);
  logger.info("actualModelCount:", actualModelCount);
  logger.info("arrivedResponses.length:", arrivedResponses.length);
  logger.info("Condition 1 (selfEvalEnabled):", selfEvalEnabled);
  logger.info("Condition 2 (actualModelCount > 1):", actualModelCount > 1);
  logger.info("Condition 3 (arrivedResponses.length >= 2):",
    arrivedResponses.length >= 2);
  logger.info("WILL RUN SELF-EVAL:",
    selfEvalEnabled && actualModelCount > 1 &&
    arrivedResponses.length >= 2);
  logger.info("=" .repeat(60));

  // Run self-eval if enabled and ais > 1 (requires at least 2 responses)
  if (selfEvalEnabled && actualModelCount > 1 &&
      arrivedResponses.length >= 2) {
    logger.info("✅ INSIDE IF - Starting self-evaluation");
    try {
      // 🛑 CHECK FOR CANCELLATION BEFORE SELF-EVAL
      if (await checkCancellation(db, conversationId)) {
        await handleCancellation(db, conversationId, "before self-evaluation");
        await shadowRun;
        return;
      }

      // 🔄 COLLECT ALL SYNTHESIS VARIANTS FOR SELF-EVAL
      // Get all synthesis variant messages (not the final synthesized one)
      logger.info("🔍 Querying for synthesis variant messages...", {
        conversationId,
        query:
          "synthesisVariant != null, orderBy synthesisVariant asc, " +
          "timestamp desc",
      });

      const synthesisVariantMessages = await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("synthesisVariant", "!=", null)
        .orderBy("synthesisVariant", "asc")
        .orderBy("timestamp", "desc")
        .get();

      logger.info("📊 Synthesis variant query results", {
        empty: synthesisVariantMessages.empty,
        size: synthesisVariantMessages.size,
        docIds: synthesisVariantMessages.docs.map((d: any) => d.id),
      });

      // Build array of synthesis candidates with ionoff version identifiers
      const synthesisCandidates: Array<{
        content: string;
        variant: string;
        version: string;
        ionoffVersion: string;
        ionoffEquals: boolean;
        timestamp: Date;
      }> = [];

      if (!synthesisVariantMessages.empty) {
        synthesisVariantMessages.docs.forEach((doc: any) => {
          const data = doc.data();

          // 🛡️ DEFENSIVE CHECK: Ensure this message belongs to
          // the correct conversation. This protects against Firestore
          // cache contamination and race conditions
          const docConversationId =
            data.conversationId || doc.ref.parent.parent?.id;
          if (docConversationId && docConversationId !== conversationId) {
            logger.error("❌ CROSS-CONVERSATION CONTAMINATION DETECTED", {
              context: "synthesis variant collection",
              docId: doc.id,
              docConversationId,
              expectedConversationId: conversationId,
              synthesisVariant: data.synthesisVariant,
              contentPreview: data.content?.substring(0, 50),
            });
            // Skip this contaminated document - do not add to candidates
            return;
          }

          logger.info("📄 Processing synthesis variant doc", {
            docId: doc.id,
            synthesisVariant: data.synthesisVariant,
            hasContent: !!data.content,
            contentPreview: data.content?.substring(0, 50),
            conversationId: docConversationId, // Log for verification
          });

          // Extract the actual response content (remove the header)
          const content = data.content
            .replace(/^\*\*SYNTHESIS-[A-Z-]+\s+Response\*\*\n\n/, "");

          // Build ionoff version identifier for this variant
          const variantVersion = buildIonoffVersion(
            gradingPromptVersion || "unknown",
            data.debug?.synthesisPromptVersion || "unknown",
            data.debug?.synthesisPromptVariant
          );

          synthesisCandidates.push({
            content,
            variant: data.synthesisVariant,
            version: data.debug?.synthesisPromptVersion || "unknown",
            ionoffVersion: variantVersion,
            ionoffEquals: data.debug?.ionoffEquals || false,
            timestamp: data.timestamp?.toDate() || new Date(),
          });
        });

        logger.info("✅ Collected synthesis variants for self-eval", {
          variantCount: synthesisCandidates.length,
          variants: synthesisCandidates.map((c) => ({
            variant: c.variant,
            ionoffVersion: c.ionoffVersion,
            ionoffEquals: c.ionoffEquals,
            contentPreview: c.content.substring(0, 30),
          })),
        });
      } else {
        // Fallback: use the final synthesized message if variants not found
        logger.warn("No synthesis variants found, using final synthesis");
        const synthesizedMessages = await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .where("isSynthesized", "==", true)
          .orderBy("timestamp", "desc")
          .limit(1)
          .get();

        if (!synthesizedMessages.empty) {
          const synthesisDoc = synthesizedMessages.docs[0];
          const data = synthesisDoc.data();

          // 🛡️ DEFENSIVE CHECK: Validate fallback synthesis message
          const docConversationId = data.conversationId ||
            synthesisDoc.ref.parent.parent?.id;
          if (docConversationId && docConversationId !== conversationId) {
            logger.error("❌ CROSS-CONVERSATION CONTAMINATION DETECTED", {
              context: "fallback synthesized message",
              docId: synthesisDoc.id,
              docConversationId,
              expectedConversationId: conversationId,
              contentPreview: data.content?.substring(0, 50),
            });
            // Don't add contaminated synthesis, fall through
          } else {
            synthesisCandidates.push({
              content: data.content,
              variant: "final",
              version: synthesisPromptVersion || "unknown",
              ionoffVersion: ionoffVersion || "ionoff",
              ionoffEquals: true,
              timestamp: data.timestamp?.toDate() || new Date(),
            });
          }
        }

        if (synthesisCandidates.length === 0) {
          // Ultimate fallback: use top-ranked response
          logger.warn("No synthesis found, using first response");
          synthesisCandidates.push({
            content: arrivedResponses[0].content,
            variant: "fallback",
            version: "none",
            ionoffVersion: "ionoff-fallback",
            ionoffEquals: true,
            timestamp: arrivedResponses[0].timestamp || new Date(),
          });
        }
      }

      await performSelfEvaluation(
        synthesisCandidates, // All synthesis variants
        arrivedResponses[0].content, // first response
        arrivedResponses[0].modelId, // first model ID
        arrivedResponses[0].timestamp || new Date(), // first response timestamp
        messageData,
        openRouterApiKey,
        conversationId,
        db,
        conversationHistory,
        userPromptMessageId,
        promptWordCount,
        ionoffMessageId || "", // Track the ionoff message being graded
        gradingPromptVersion,
        synthesisPromptVersion,
        synthesisPromptVariant,
        ionoffVersion,
        baselineModel, // Pass baseline model for testing
        userId || undefined, // Pass userId for grade metadata
        prioritySetting, // Pass prioritySetting for grade metadata
        aisNumber, // Pass aisNumber for grade metadata
        reasoningEffort, // Pass reasoningEffort for grade metadata
        messageData.plusHumanEnabled || false // plusHumanEnabled
      );
    } catch (error) {
      logger.error("Self-evaluation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    logger.info("=" .repeat(60));
    logger.info("❌ SELF-EVAL SKIPPED");
    logger.info("=" .repeat(60));
    if (!selfEvalEnabled) {
      logger.info("REASON: Self-eval disabled by user", {
        messageDataSelfEvalEnabled: messageData.selfEvalEnabled,
        selfEvalEnabled: selfEvalEnabled,
      });
    } else if (actualModelCount === 1) {
      logger.info("REASON: Only 1 model (need > 1)", {
        actualModelCount,
      });
    } else if (arrivedResponses.length < 2) {
      logger.info("REASON: Insufficient responses (need >= 2)", {
        actualModelCount,
        arrivedResponsesLength: arrivedResponses.length,
      });
    } else {
      logger.info("REASON: Unknown condition (shouldn't happen)", {
        actualModelCount,
        totalResponses: arrivedResponses.length,
        selfEvalEnabled,
      });
    }
    logger.info("=" .repeat(60));
  }

  // 🎯 MARK CONVERSATION AS NO LONGER PROCESSING
  // (after all work including self-eval)
  await db.collection("conversations")
    .doc(conversationId)
    .update({
      processing: false,
      lastProcessedAt: new Date(),
    });
  logger.info(
    "✅ Conversation marked as processing complete (T>1, after self-eval)"
  );

  // 💰 Sync balance with OpenRouter (must await before function ends)
  try {
    await checkSystemBalance(true);
    logger.info("✅ Balance synced with OpenRouter (T>1)");
  } catch (err: any) {
    logger.warn("Balance sync failed (T>1)", {error: err.message});
  }
  await shadowRun;
}

/**
 * Try synthesis with robust fallback across all ranked models
 * Step 1: Try with rank-1 model (or twin if provided) (2 attempts)
 * Step 2: Try with rank-2 model (2 attempts)
 * Step 3: Continue through all models until success or exhaustion
 * @param {string} synthesisPrompt - The synthesis prompt to use
 * @param {any[]} responses - All responses (models to try)
 * @param {string} synthesisType - Type: "synthesis-a-final" or "new-plain"
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @param {string} twinModelId - Optional twin model to use for rank-1 model
 * @param {boolean} useWebSearch - Whether to use web grounding for synthesis
 * @param {string} thinkingLevel - Thinking level for synthesis ("low" | "high")
 * @param {boolean} isIntelligenceLevel1 - Whether in intelligence priority level 1
 * @return {Promise<any>} Synthesis response or null if all models exhausted
 */
async function trySynthesisWithFallback(
  synthesisPrompt: string,
  responses: any[],
  synthesisType: string,
  openRouterApiKey: string,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  twinModelId?: string,
  useWebSearch = true,
  thinkingLevel?: "low" | "high",
  isIntelligenceLevel1 = false
): Promise<any> {
  // Get winner's response time for timeout calculation
  const winnerResponseTime = responses[0]?.elapsedTime || 30;
  const timeoutMs = (winnerResponseTime + 20) * 1000;

  logger.info(`Starting synthesis with parallel fallback racing for ${synthesisType}`, {
    totalModelsAvailable: responses.length,
    usingTwin: !!twinModelId,
    twinModelId,
    winnerResponseTime,
    timeoutMs,
    isIntelligenceLevel1,
  });

  // Get rank-1 model info
  const rank1Model = responses[0];
  const rank1ModelId = twinModelId || rank1Model.modelId;
  const rank1UsingTwin = !!twinModelId && twinModelId !== rank1Model.modelId;

  // Get rank-2 model info (for fallback)
  const rank2Model = responses.length > 1 ? responses[1] : null;
  let rank2ModelId: string | null = null;
  let rank2UsingTwin = false;

  if (rank2Model) {
    // For intelligence level 1, use rank-2's twin; otherwise use rank-2 directly
    if (isIntelligenceLevel1) {
      const rank2TwinInfo = await getTwinForModel(db, rank2Model.modelId);
      rank2ModelId = rank2TwinInfo.isTwin ?
        rank2TwinInfo.twinId : rank2Model.modelId;
      rank2UsingTwin = rank2TwinInfo.isTwin;
      logger.info("🔄 Rank-2 fallback model (intelligence level 1)", {
        original: rank2Model.modelId,
        twin: rank2ModelId,
        usingTwin: rank2UsingTwin,
      });
    } else {
      rank2ModelId = rank2Model.modelId;
    }
  }

  // 💾 SAVE SYNTHESIS DEBUG INFO TO FIRESTORE (matches grading format)
  if (conversationId && db) {
    const timeoutSeconds = Math.round(timeoutMs / 1000);
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: `**Synthesis Call** → \`${rank1ModelId}\` ` +
          `[${synthesisType}]\n\n` +
          `**Baseline:** ${winnerResponseTime}s, ` +
          `**Timeout:** ${timeoutSeconds}s\n\n` +
          `**Web Grounding:** ${useWebSearch ? "✓" : "✗"}\n` +
          `**Reasoning:** ${thinkingLevel || "default"}\n` +
          `**Rank-2 Fallback:** ${rank2ModelId || "none"}\n` +
          (rank1UsingTwin ? `**Using Twin:** ✓ (original: ${rank1Model.modelId})\n` : ""),
        timestamp: new Date(),
        costUSD: 0,
        isSynthesized: false,
        modelUsed: "ionoff-debug",
        isDebugInfo: true,
        debug: {
          apiCallType: "synthesis_with_fallback",
          synthesisType,
          rank1Model: rank1ModelId,
          rank1UsingTwin,
          rank2Model: rank2ModelId,
          rank2UsingTwin,
          winnerResponseTime,
          timeoutMs,
          useWebSearch,
          thinkingLevel: thinkingLevel || "default",
          isIntelligenceLevel1,
        },
      });
  }

  // Create abort controllers for racing
  const rank1Controller = new AbortController();
  const rank2Controller = new AbortController();
  const startTime = Date.now();
  let fallbackStarted = false;
  let timeoutTriggered = false;

  // Helper function to make synthesis call
  const makeSynthesisCall = async (
    modelId: string,
    controller: AbortController,
    rank: number,
    usingTwin: boolean
  ): Promise<any> => {
    logger.info(`Synthesis attempt for rank-${rank}`, {
      modelId,
      usingTwin,
      synthesisType,
    });

    const response = await callMasterEditor(
      modelId,
      synthesisPrompt,
      openRouterApiKey,
      reasoningEffort,
      synthesisType,
      conversationId,
      db,
      useWebSearch,
      thinkingLevel,
      controller.signal
    );

    return {
      ...response,
      actualModelUsed: modelId,
      wasTwinUsed: usingTwin,
      rank,
    };
  };

  // Start rank-1 request immediately
  const rank1Promise = makeSynthesisCall(
    rank1ModelId,
    rank1Controller,
    1,
    rank1UsingTwin
  ).catch((error) => ({
    error: error instanceof Error ? error.message : String(error),
    rank: 1,
    failed: true,
  }));

  // Set up timeout-triggered parallel fallback to rank-2
  let rank2Promise: Promise<any> | null = null;
  let timeoutId: NodeJS.Timeout | null = null;

  if (rank2ModelId) {
    timeoutId = setTimeout(() => {
      timeoutTriggered = true;
      fallbackStarted = true;
      logger.info("⏱️ Synthesis timeout reached, starting parallel fallback", {
        rank1Model: rank1ModelId,
        rank2Model: rank2ModelId,
        elapsedMs: Date.now() - startTime,
        timeoutMs,
        synthesisType,
      });

      // Start rank-2 request (don't abort rank-1 - race them)
      rank2Promise = makeSynthesisCall(
        rank2ModelId!,
        rank2Controller,
        2,
        rank2UsingTwin
      ).catch((error) => ({
        error: error instanceof Error ? error.message : String(error),
        rank: 2,
        failed: true,
      }));
    }, timeoutMs);
  }

  try {
    // Wait for rank-1 to complete
    const rank1Result = await rank1Promise;
    const rank1Elapsed = Math.round((Date.now() - startTime) / 1000);

    if (!rank1Result.failed) {
      // Rank-1 succeeded - clear timeout, abort any fallback
      if (timeoutId) clearTimeout(timeoutId);
      if (fallbackStarted) rank2Controller.abort();

      logger.info("✅ Synthesis succeeded with rank-1 model!", {
        modelId: rank1ModelId,
        wasTwin: rank1UsingTwin,
        synthesisType,
        costUSD: rank1Result.costUSD,
        elapsedSeconds: rank1Elapsed,
        fallbackWasRacing: fallbackStarted,
      });

      return rank1Result;
    }

    // Rank-1 failed - check if fallback is racing
    logger.warn("❌ Rank-1 synthesis failed", {
      modelId: rank1ModelId,
      error: rank1Result.error,
      synthesisType,
      fallbackStarted,
    });

    if (fallbackStarted && rank2Promise) {
      // Wait for racing rank-2 fallback
      logger.info("Rank-1 failed, waiting for racing rank-2 fallback", {
        rank1Model: rank1ModelId,
        rank2Model: rank2ModelId,
      });

      // eslint-disable-next-line max-len
      const rank2Result: {failed?: boolean; error?: string; costUSD?: number; [key: string]: any} =
        await rank2Promise;
      const rank2Elapsed = Math.round((Date.now() - startTime) / 1000);

      if (!rank2Result.failed) {
        logger.info("✅ Synthesis succeeded with rank-2 fallback!", {
          modelId: rank2ModelId,
          wasTwin: rank2UsingTwin,
          synthesisType,
          costUSD: rank2Result.costUSD,
          elapsedSeconds: rank2Elapsed,
        });
        return rank2Result;
      }

      logger.error("❌ Both rank-1 and rank-2 synthesis failed", {
        rank1Error: rank1Result.error,
        rank2Error: rank2Result.error,
        synthesisType,
      });
    } else if (!timeoutTriggered && rank2ModelId) {
      // Rank-1 failed before timeout - try rank-2 sequentially
      if (timeoutId) clearTimeout(timeoutId);

      logger.info("Rank-1 failed before timeout, trying rank-2 sequentially", {
        rank1Model: rank1ModelId,
        rank2Model: rank2ModelId,
      });

      try {
        const rank2Result = await makeSynthesisCall(
          rank2ModelId,
          rank2Controller,
          2,
          rank2UsingTwin
        );
        const rank2Elapsed = Math.round((Date.now() - startTime) / 1000);

        logger.info("✅ Synthesis succeeded with rank-2 fallback!", {
          modelId: rank2ModelId,
          wasTwin: rank2UsingTwin,
          synthesisType,
          costUSD: rank2Result.costUSD,
          elapsedSeconds: rank2Elapsed,
        });
        return rank2Result;
      } catch (error) {
        logger.error("❌ Rank-2 sequential fallback also failed", {
          error: error instanceof Error ? error.message : String(error),
          synthesisType,
        });
      }
    }

    // Both models failed - try remaining models sequentially (rank 3+)
    for (let modelIndex = 2; modelIndex < responses.length; modelIndex++) {
      const currentModel = responses[modelIndex];
      const modelRank = modelIndex + 1;

      logger.info(`Trying synthesis with rank-${modelRank} model (sequential)`, {
        originalModelId: currentModel.modelId,
        synthesisType,
        rank: modelRank,
      });

      try {
        const response = await callMasterEditor(
          currentModel.modelId,
          synthesisPrompt,
          openRouterApiKey,
          reasoningEffort,
          synthesisType,
          conversationId,
          db,
          useWebSearch,
          thinkingLevel
        );

        logger.info(`✅ Synthesis succeeded with rank-${modelRank} model!`, {
          modelId: currentModel.modelId,
          synthesisType,
          costUSD: response.costUSD,
        });

        return {
          ...response,
          actualModelUsed: currentModel.modelId,
          wasTwinUsed: false,
        };
      } catch (error) {
        logger.warn(`❌ Rank-${modelRank} synthesis failed`, {
          modelId: currentModel.modelId,
          error: error instanceof Error ? error.message : String(error),
          synthesisType,
        });
      }
    }

    // All models exhausted
    logger.error(`❌ Synthesis failed: All ${responses.length} models ` +
      `exhausted for ${synthesisType}`, {
      synthesisType,
      modelsTriedCount: responses.length,
    });

    return null;
  } catch (error) {
    // Cleanup
    if (timeoutId) clearTimeout(timeoutId);
    rank1Controller.abort();
    rank2Controller.abort();

    logger.error("Unexpected error in synthesis fallback", {
      error: error instanceof Error ? error.message : String(error),
      synthesisType,
    });

    return null;
  }
}

/**
 * Lookup twin model ID from topTwins Firestore collection
 * Returns the twin model ID if found, otherwise returns the original ID
 * @param {any} db - Firestore database instance
 * @param {string} originalModelId - Original model OpenRouter ID
 * @return {Promise<{twinId: string, isTwin: boolean}>} Twin info
 */
async function getTwinForModel(
  db: any,
  originalModelId: string
): Promise<{twinId: string; isTwin: boolean}> {
  try {
    const modelListsDoc = await db.collection("system").doc("modelLists").get();
    if (!modelListsDoc.exists) {
      logger.warn("No modelLists document found for twin lookup");
      return {twinId: originalModelId, isTwin: false};
    }

    const data = modelListsDoc.data();
    const topTwins = data?.topTwins?.models || [];

    const twinEntry = topTwins.find(
      (t: any) => t.originalOpenrouterId?.toLowerCase() ===
        originalModelId.toLowerCase()
    );

    if (twinEntry?.twinOpenrouterId && twinEntry.isTwin) {
      logger.info("🔄 Found twin model", {
        original: originalModelId,
        twin: twinEntry.twinOpenrouterId,
      });
      return {twinId: twinEntry.twinOpenrouterId, isTwin: true};
    }

    return {twinId: originalModelId, isTwin: false};
  } catch (error) {
    logger.error("Error looking up twin model", {
      originalModelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {twinId: originalModelId, isTwin: false};
  }
}

/**
 * Check if synthesis should use twin models
 * Twins are used when: prioritize="intelligence" AND level 1 peer review
 * Level 1 = selfEvalEnabled=false, txtEnabled=false, plusHumanEnabled=false
 * @param {any} messageData - Message data containing settings
 * @return {boolean} Whether to use twin models
 */
function shouldUseTwinForSynthesis(messageData: any): boolean {
  const prioritize = messageData?.sendConfig?.prioritize || "balance";
  const selfEvalEnabled = messageData?.sendConfig?.selfEvalEnabled ?? false;
  const txtEnabled = messageData?.sendConfig?.txtEnabled ?? false;
  const plusHumanEnabled = messageData?.sendConfig?.plusHumanEnabled ?? false;

  // Level 1 = all peer review features disabled
  const isLevel1 = !selfEvalEnabled && !txtEnabled && !plusHumanEnabled;
  const isIntelligencePriority = prioritize === "intelligence";

  const useTwin = isIntelligencePriority && isLevel1;

  logger.info("🔍 Twin synthesis check", {
    prioritize,
    selfEvalEnabled,
    txtEnabled,
    plusHumanEnabled,
    isLevel1,
    useTwin,
  });

  return useTwin;
}

/**
 * Perform iterative response synthesis and fact-checking
 * Implements REQ-CGRD-016 through REQ-CGRD-020
 * @param {any[]} responses - All responses from models
 * @param {any} messageData - Original user message
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID for saving progress
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history for context
 * @param {string} gradingPromptVersion - Grading prompt version (optional)
 * @param {string} userPromptMessageId - User prompt message ID (optional)
 * @return {Promise<any>} Synthesis result with final response and metadata
 */
async function performResponseSynthesis(
  responses: any[],
  messageData: any,
  openRouterApiKey: string,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  conversationHistory: Array<{role: string; content: string}>,
  gradingPromptVersion?: string,
  userPromptMessageId?: string
): Promise<any> {
  const startTime = Date.now();

  // Find first AI model (skip human responses) for synthesis API call
  // Human responses can be in the candidates list but can't perform synthesis
  const firstAiResponse = responses.find(
    (r) => !(r as any).isHumanResponse
  );
  if (!firstAiResponse) {
    throw new Error(
      "No AI models available for synthesis (only human responses)"
    );
  }

  // Use first AI model as base for synthesis
  const baseline = firstAiResponse.content;
  const masterEditorModelId = firstAiResponse.modelId;

  // 🔄 CHECK IF WE SHOULD USE TWIN MODEL FOR SYNTHESIS
  // Twins are used when: prioritize="intelligence" AND level 1 peer review
  // Level 1 = selfEvalEnabled=false, txtEnabled=false, plusHumanEnabled=false
  const useTwin = shouldUseTwinForSynthesis(messageData);
  let twinModelId: string | undefined;

  if (useTwin) {
    const twinInfo = await getTwinForModel(db, masterEditorModelId);
    if (twinInfo.isTwin) {
      twinModelId = twinInfo.twinId;
      logger.info("🚀 Using twin model for faster synthesis", {
        originalBattleWinner: masterEditorModelId,
        twinModel: twinModelId,
      });
    } else {
      logger.info("⚡ No twin found, using original battle winner", {
        battleWinner: masterEditorModelId,
      });
    }
  }

  // 🎯 LEVEL 1 PEER REVIEW: Determine if synthesis should use "low" thinking
  // Level 1 = selfEvalEnabled=false, txtEnabled=false, plusHumanEnabled=false
  // This is the standard peer review without extra validation rounds
  const selfEvalEnabled = messageData?.sendConfig?.selfEvalEnabled ?? false;
  const txtEnabled = messageData?.sendConfig?.txtEnabled ?? false;
  const plusHumanEnabled = messageData?.sendConfig?.plusHumanEnabled ?? false;
  const isLevel1 = !selfEvalEnabled && !txtEnabled && !plusHumanEnabled;

  // For level 1, use "low" thinking to optimize synthesis speed
  // User's reasoning setting only applies to prompt generation and grading,
  // not to synthesis which is an internal pipeline operation
  const synthesisThinkingLevel: "low" | "high" | undefined = isLevel1 ?
    "low" : undefined; // undefined means use default (high for thinking models)

  // Web grounding for synthesis: match the user's initial prompt settings
  const useWebSearch = messageData?.webEnabled ?? true;

  logger.info("🎯 Synthesis configuration", {
    isLevel1,
    synthesisThinkingLevel,
    useWebSearch,
    selfEvalEnabled,
    txtEnabled,
    plusHumanEnabled,
    reasoningEffort,
  });

  // 🛑 CHECK FOR CANCELLATION BEFORE SYNTHESIS
  if (await checkCancellation(db, conversationId)) {
    await handleCancellation(db, conversationId, "before synthesis");
    return;
  }

  // 📋 FETCH ALL ACTIVE SYNTHESIS PROMPTS
  let synthesisPrompts: Array<{
    template: string;
    version: string;
    variant: string;
    ionoffEquals?: boolean;
  }> = [];

  try {
    synthesisPrompts = await fetchAllActiveSynthesisPrompts(db);
    logger.info("📋 Fetched active synthesis prompts", {
      count: synthesisPrompts.length,
      variants: synthesisPrompts.map((p) => p.variant),
      ionoffEqualsVariants: synthesisPrompts
        .filter((p) => p.ionoffEquals)
        .map((p) => p.variant),
    });
  } catch (error) {
    logger.error("Failed to fetch synthesis prompts", {error});
    throw error;
  }

  // Validate: Exactly one prompt must have ionoffEquals: true
  const ionoffEqualsPrompts = synthesisPrompts.filter((p) => p.ionoffEquals);
  if (ionoffEqualsPrompts.length === 0) {
    throw new Error(
      "No synthesis prompt has ionoffEquals: true. " +
      "One must be designated as the final ionoff response."
    );
  }
  if (ionoffEqualsPrompts.length > 1) {
    throw new Error(
      "Multiple synthesis prompts have ionoffEquals: true " +
      `(${ionoffEqualsPrompts.map((p) => p.variant).join(", ")}). ` +
      "Only one can be designated as the final ionoff response."
    );
  }

  // Build candidates from already-ranked responses
  // TWO-PHASE FLOW: Frontend ranks by majority judgment first
  // responses[0] = best (rank 1), responses[1] = 2nd best, etc.
  const candidates = responses.map((r, index) => ({
    id: String(index + 1), // "1" = best, "2" = 2nd best, etc.
    response: r.content,
  }));

  logger.info("Starting parallel synthesis with all active variants", {
    masterEditorModel: masterEditorModelId,
    r1Preview: baseline.substring(0, 100),
    totalCandidates: candidates.length,
    variantCount: synthesisPrompts.length,
    ionoffEqualsVariant: ionoffEqualsPrompts[0].variant,
  });

  // Run all synthesis variants in parallel
  const synthesisStartTime = Date.now();

  const synthesisResults = await Promise.all(
    synthesisPrompts.map(async (promptInfo) => {
      // Build prompt from template
      const synthesisPrompt = buildSynthesisPromptFromTemplate(
        promptInfo.template,
        conversationHistory,
        messageData.content,
        candidates
      );

      logger.info(`Starting synthesis variant: ${promptInfo.variant}`, {
        variant: promptInfo.variant,
        version: promptInfo.version,
        ionoffEquals: promptInfo.ionoffEquals,
      });

      // Try synthesis with robust fallback
      // Pass twinModelId to use faster twin model when conditions are met
      // For level 1 peer review: use "low" thinking to optimize speed
      // Pass useTwin flag for intelligent level 1 fallback to use twins
      const synthesisResponse = await trySynthesisWithFallback(
        synthesisPrompt,
        responses,
        `synthesis-${promptInfo.variant}`,
        openRouterApiKey,
        reasoningEffort,
        conversationId,
        db,
        twinModelId, // Use twin for rank-1 model if provided
        useWebSearch, // Match user's web grounding setting
        synthesisThinkingLevel, // "low" for level 1, undefined otherwise
        useTwin // isIntelligenceLevel1: use twins for rank-2 fallback too
      );

      return {
        promptInfo,
        synthesisResponse,
      };
    })
  );

  const synthesisElapsedTime =
    Math.round((Date.now() - synthesisStartTime) / 1000);

  logger.info("All synthesis variants completed", {
    elapsedSeconds: synthesisElapsedTime,
    variantCount: synthesisResults.length,
    successCount: synthesisResults.filter((r) => r.synthesisResponse !== null)
      .length,
  });

  // 💾 SAVE ALL SYNTHESIS VARIANTS TO FIRESTORE
  const synthesisApiCalls: any[] = [];
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalCompletionTokens = 0;
  let totalCost = 0;
  let ionoffEqualsResult: any = null;

  for (const result of synthesisResults) {
    const {promptInfo, synthesisResponse} = result;

    if (synthesisResponse) {
      // Determine actual model used (may be twin)
      const actualModelUsed = synthesisResponse.actualModelUsed ||
        masterEditorModelId;
      const wasTwinUsed = synthesisResponse.wasTwinUsed || false;

      // Track API call
      synthesisApiCalls.push({
        promptType: `synthesis-${promptInfo.variant}`,
        model: actualModelUsed,
        originalBattleWinner: masterEditorModelId,
        wasTwinUsed,
        usage: synthesisResponse.usage,
        costUSD: synthesisResponse.costUSD,
        variant: promptInfo.variant,
        ionoffEquals: promptInfo.ionoffEquals,
      });

      totalPromptTokens += (synthesisResponse.usage.prompt_tokens || 0);
      totalCachedTokens += extractCacheUsage(synthesisResponse.usage).cachedTokens;
      totalCompletionTokens += (synthesisResponse.usage.completion_tokens || 0);
      totalCost += (synthesisResponse.costUSD || 0);

      // Convert openrouterId to displayedModelID
      const displayedModelId = await getDisplayedModelID(
        actualModelUsed,
        reasoningEffort
      );

      // Save variant as separate message to Firestore
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: synthesisResponse.content, // Store clean content
          // Use actual API response arrival time
          timestamp: synthesisResponse.arrivalTime,
          costUSD: synthesisResponse.costUSD,
          isSynthesized: false, // Variants are not final synthesis
          synthesisVariant: promptInfo.variant, // Variant ID
          modelUsed: displayedModelId, // displayedModelID for grading
          openrouterId: actualModelUsed, // openrouterId for reference (may be twin)
          // Only include originalBattleWinner if twin was used
          ...(wasTwinUsed && {originalBattleWinner: masterEditorModelId}),
          wasTwinUsed, // Track if twin was used for synthesis
          userPromptMessageId, // 🎯 Link to prompt for EOP detection
          debug: {
            synthesisType: promptInfo.variant,
            synthesisPromptVersion: promptInfo.version,
            synthesisPromptVariant: promptInfo.variant,
            ionoffEquals: promptInfo.ionoffEquals,
            responseTokens: synthesisResponse.usage.completion_tokens,
            promptTokens: synthesisResponse.usage.prompt_tokens,
            totalTokens: synthesisResponse.usage.total_tokens,
            costUSD: synthesisResponse.costUSD,
            provider: synthesisResponse.provider,
            // Add API request details for UI dropdown
            openrouterRequest: synthesisResponse.requestBody,
          },
        });

      logger.info(`Saved synthesis variant: ${promptInfo.variant}`, {
        variant: promptInfo.variant,
        ionoffEquals: promptInfo.ionoffEquals,
        costUSD: synthesisResponse.costUSD,
      });

      // Track the ionoffEquals result
      if (promptInfo.ionoffEquals) {
        ionoffEqualsResult = {
          promptInfo,
          synthesisResponse,
        };
      }
    } else {
      logger.warn(`Synthesis variant failed: ${promptInfo.variant}`, {
        variant: promptInfo.variant,
        ionoffEquals: promptInfo.ionoffEquals,
      });
    }
  }

  // 📌 STORE ionoffVersionId ON CONVERSATION
  // Link this conversation to the ionoff version configuration it used
  if (ionoffEqualsResult && ionoffEqualsResult.promptInfo) {
    const linkedVariant = ionoffEqualsResult.promptInfo.variant;
    const synthesisPromptVersion = ionoffEqualsResult.promptInfo.version;
    const ionoffVersionId = buildIonoffVersion(
      gradingPromptVersion || "unknown",
      synthesisPromptVersion,
      linkedVariant
    );

    try {
      await db.collection("conversations").doc(conversationId).update({
        ionoffVersionId: ionoffVersionId,
      });

      logger.info("✅ Stored ionoffVersionId on conversation", {
        conversationId,
        linkedVariant,
        ionoffVersionId,
      });
    } catch (error: any) {
      logger.error("❌ Failed to store ionoffVersionId on conversation", {
        conversationId,
        error: error.message,
      });
    }
  }

  // 🔄 FALLBACK LOGIC: If ionoffEquals variant failed, use top-ranked response
  if (!ionoffEqualsResult || !ionoffEqualsResult.synthesisResponse) {
    logger.error(
      "⚠️ ionoffEquals synthesis variant failed - " +
      "falling back to top-ranked response",
      {
        ionoffEqualsVariant: ionoffEqualsPrompts[0].variant,
        firstModel: responses[0].modelId,
      }
    );

    // Save fallback message to Firestore
    await db.collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .add({
        role: "assistant",
        content: "⚠️ **Synthesis Failed** - Using Top-Ranked Response\n\n" +
          "The designated ionoff synthesis variant " +
          `(${ionoffEqualsPrompts[0].variant}) ` +
          "encountered errors. " +
          "Returning the highest-ranked peer-graded response instead.",
        timestamp: new Date(),
        costUSD: 0,
        isSynthesized: false,
        modelUsed: "ionoff-warning",
      });

    // Return top-ranked response as final response
    const totalElapsedTime = Math.round((Date.now() - startTime) / 1000);
    return {
      finalResponse: responses[0].content,
      numAlternatives: responses.length - 1,
      totalUsage: {
        prompt_tokens: totalPromptTokens,
        completion_tokens: totalCompletionTokens,
        total_tokens: totalPromptTokens + totalCompletionTokens,
        cached_tokens: totalCachedTokens,
      },
      totalCost,
      elapsedSeconds: totalElapsedTime,
      synthesisApiCalls,
      fallbackUsed: true,
      synthesisPromptVersion: ionoffEqualsPrompts[0].version,
      synthesisPromptVariant: ionoffEqualsPrompts[0].variant,
      // Include synthesisApiCall for consistency (fallback case)
      synthesisApiCall: {
        model: masterEditorModelId,
        provider: "Fallback",
        usage: {
          prompt_tokens: totalPromptTokens,
          completion_tokens: totalCompletionTokens,
          total_tokens: totalPromptTokens + totalCompletionTokens,
          cached_tokens: totalCachedTokens,
        },
        costUSD: totalCost,
        elapsedSeconds: totalElapsedTime,
      },
    };
  }

  // Use ionoffEquals variant as final response
  // Apply markdown cleanup before storage/display
  const rawResponse = ionoffEqualsResult.synthesisResponse.content;
  const finalResponse = cleanupMarkdown(rawResponse);
  const finalPromptInfo = ionoffEqualsResult.promptInfo;

  logger.info(
    `Using SYNTHESIS-${finalPromptInfo.variant.toUpperCase()} ` +
    "as final ionoff response (with markdown cleanup)",
    {
      variant: finalPromptInfo.variant,
      ionoffEquals: finalPromptInfo.ionoffEquals,
      cleanupApplied: rawResponse !== finalResponse,
    }
  );

  const totalElapsedTime = Math.round((Date.now() - startTime) / 1000);

  logger.info("Synthesis complete", {
    numAlternatives: responses.length - 1,
    totalApiCalls: synthesisApiCalls.length,
    variantsProcessed: synthesisResults.length,
    totalCost,
    totalElapsedTime,
    finalVariant: finalPromptInfo.variant,
  });

  // REQ-CGRD-020: Return the final synthesized response
  return {
    finalResponse: finalResponse,
    numAlternatives: responses.length - 1,
    totalUsage: {
      prompt_tokens: totalPromptTokens,
      completion_tokens: totalCompletionTokens,
      total_tokens: totalPromptTokens + totalCompletionTokens,
      cached_tokens: totalCachedTokens,
    },
    totalCost,
    elapsedSeconds: totalElapsedTime,
    synthesisApiCalls,
    synthesisPromptVersion: finalPromptInfo.version,
    synthesisPromptVariant: finalPromptInfo.variant,
    // Include synthesis API call for frontend dropdown
    synthesisApiCall: {
      model: masterEditorModelId,
      provider: ionoffEqualsResult.synthesisResponse.provider || "Unknown",
      usage: ionoffEqualsResult.synthesisResponse.usage,
      costUSD: ionoffEqualsResult.synthesisResponse.costUSD,
      elapsedSeconds: synthesisElapsedTime,
    },
  };
}

/**
 * Perform self-evaluation grading using peer grading approach
 * Grades ALL synthesis variants + battle winner + optional baseline
 * Uses same Balinski ranking logic as peer grading for consistency
 * @param {Array} synthesisCandidates - All synthesis variant candidates
 * @param {string} battleWinnerResponse - Top-ranked candidate response
 * @param {string} battleWinnerModelId - Model ID of battle winner
 * @param {Date} battleWinnerTimestamp - Battle winner timestamp
 * @param {any} messageData - Original user message
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history
 * @param {string} userPromptMessageId - User prompt message ID
 * @param {number} promptWordCount - Word count of user prompt
 * @param {string} ionoffMessageId - Message ID of ionoff response
 * @param {string|null} gradingPromptVersion - Grading prompt version
 * @param {string|null} synthesisPromptVersion - Synthesis prompt ver
 * @param {string|null} synthesisPromptVariant - Synthesis prompt var
 * @param {string|null} ionoffVersion - ionoff version identifier
 * @param {any} baselineModel - Optional baseline model for testing
 * @param {string} userId - User ID for grade metadata
 * @param {string} prioritySetting - Priority setting for grade data
 * @param {number} aisNumber - Number of AIs for grade metadata
 * @param {string} reasoningEffort - Reasoning effort for grade data
 * @param {boolean} plusHumanEnabled - Is +human feature enabled
 * @return {Promise<void>} Promise that resolves when self-eval done
 */
async function performSelfEvaluation(
  synthesisCandidates: Array<{
    content: string;
    variant: string;
    version: string;
    ionoffVersion: string;
    ionoffEquals: boolean;
    timestamp: Date;
  }>,
  battleWinnerResponse: string,
  battleWinnerModelId: string,
  battleWinnerTimestamp: Date,
  messageData: any,
  openRouterApiKey: string,
  conversationId: string,
  db: any,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  conversationHistory: Array<{role: string; content: string}>,
  userPromptMessageId: string,
  promptWordCount: number,
  ionoffMessageId: string,
  gradingPromptVersion: string | null,
  synthesisPromptVersion: string | null,
  synthesisPromptVariant: string | null,
  ionoffVersion: string | null,
  baselineModel: any = null,
  userId?: string,
  prioritySetting?: string,
  aisNumber?: number,
  reasoningEffort?: string,
  plusHumanEnabled?: boolean
): Promise<void> {
  // 🛡️ NOTE: Duplicate self-eval prevention is now handled by the lock
  // mechanism in triggerSelfEval (using _locks/selfeval-{userPromptMessageId}).
  // No additional check needed here.

  logger.info("Starting self-evaluation with ALL synthesis variants", {
    conversationId,
    plusHumanEnabled,
    variantCount: synthesisCandidates.length,
    battleWinnerModelId,
  });

  const startTime = Date.now();

  // Load K3 rankings from Firestore (single source of truth)
  const gradeRankings = await getGradeRankings();

  // 📋 BUILD ALL CANDIDATES (synthesis variants + battle winner + baseline)
  const allCandidates: Array<{
    modelId: string;
    content: string;
    timestamp: Date;
    isIonoff: boolean;
    isBattleWinner: boolean;
    isBaseline: boolean;
    ionoffVersion?: string;
    ionoffEquals?: boolean;
    isHumanResponse?: boolean;
    humanUserId?: string;
    excludeFromGlobalLeaderboard?: boolean;
  }> = [];

  // Add all synthesis variants as separate ionoff candidates
  synthesisCandidates.forEach((variant) => {
    // Use simple modelId format with underscores: ionoff_{variant}
    // STANDARDIZED: Always use ionoff_ prefix with underscores
    // Convert hyphens to underscores (e.g., "a-final" → "a_final")
    const normalizedVariant = variant.variant.replace(/-/g, "_");
    const simpleModelId = `ionoff_${normalizedVariant}`;

    // variant.content is now clean (no title headers added at source)
    allCandidates.push({
      modelId: simpleModelId,
      content: variant.content,
      timestamp: variant.timestamp,
      isIonoff: true,
      isBattleWinner: false,
      isBaseline: false,
      ionoffVersion: variant.ionoffVersion, // Keep full version for metadata
      ionoffEquals: variant.ionoffEquals, // Track which variant is final ionoff
    });
  });

  // Add battle winner (use alias "best" for self-eval leaderboards)
  allCandidates.push({
    modelId: "best", // Simple alias for UI display
    content: battleWinnerResponse,
    timestamp: battleWinnerTimestamp,
    isIonoff: false,
    isBattleWinner: true,
    isBaseline: false,
  });

  // Add baseline if present
  if (baselineModel) {
    allCandidates.push({
      modelId: baselineModel.modelId,
      content: baselineModel.responseText,
      timestamp: baselineModel.timestamp || new Date(),
      isIonoff: false,
      isBattleWinner: false,
      isBaseline: true,
    });
  }

  // 🧑 Add human response if +human feature is enabled
  if (plusHumanEnabled && userId) {
    try {
      logger.info("🧑 Fetching human response for self-eval", {
        conversationId,
        userId,
      });

      const humanResponseQuery = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("isHumanResponse", "==", true)
        .where("humanUserId", "==", userId)
        .limit(1)
        .get();

      if (!humanResponseQuery.empty) {
        const humanResponseDoc = humanResponseQuery.docs[0];
        const humanResponseData = humanResponseDoc.data();

        // 🛡️ DEFENSIVE CHECK: Ensure human response belongs to
        // correct conversation
        const docConversationId = humanResponseData.conversationId ||
          humanResponseDoc.ref.parent.parent?.id;
        if (docConversationId && docConversationId !== conversationId) {
          logger.error("❌ CROSS-CONVERSATION CONTAMINATION DETECTED", {
            context: "human response for self-eval",
            docId: humanResponseDoc.id,
            docConversationId,
            expectedConversationId: conversationId,
            humanUserId: userId,
            contentPreview: humanResponseData.content?.substring(0, 50),
          });
          // Skip this contaminated human response
        } else {
          allCandidates.push({
            modelId: userId, // Use userId as modelId for user-level aggregation
            content: humanResponseData.content || "",
            timestamp: humanResponseData.timestamp?.toDate() || new Date(),
            isIonoff: false,
            isBattleWinner: false,
            isBaseline: false,
            isHumanResponse: true,
            humanUserId: userId,
            excludeFromGlobalLeaderboard:
              humanResponseData.excludeFromGlobalLeaderboard || false,
          });

          logger.info("✅ Added human response to self-eval candidates", {
            humanUserId: userId,
            excludeFromGlobalLeaderboard:
              humanResponseData.excludeFromGlobalLeaderboard,
            timestamp: humanResponseData.timestamp?.toDate(),
            conversationId: docConversationId, // Log for verification
          });
        }
      } else {
        logger.warn("⚠️ No human response found for self-eval", {
          conversationId,
          userId,
        });
      }
    } catch (error) {
      logger.error("❌ Failed to fetch human response for self-eval", {
        error: error instanceof Error ? error.message : String(error),
        conversationId,
        userId,
      });
    }
  }

  const totalCandidates = allCandidates.length;

  logger.info("Built self-eval candidate list", {
    totalCandidates,
    ionoffVariants: synthesisCandidates.length,
    hasHumanResponse: plusHumanEnabled,
    candidates: allCandidates.map((c) => ({
      modelId: c.modelId,
      isIonoff: c.isIonoff,
      isBattleWinner: c.isBattleWinner,
      isBaseline: c.isBaseline,
      isHumanResponse: (c as any).isHumanResponse || false,
    })),
  });

  // 🛡️ FINAL VALIDATION: Verify expected candidate count
  // Synthesis variants + battle winner + (optional: baseline, human)
  const expectedMinCandidates = synthesisCandidates.length + 1;
  const expectedMaxCandidates = synthesisCandidates.length + 1 +
    (baselineModel ? 1 : 0) + (plusHumanEnabled ? 1 : 0);

  if (totalCandidates < expectedMinCandidates ||
      totalCandidates > expectedMaxCandidates) {
    logger.error("❌ UNEXPECTED CANDIDATE COUNT - POSSIBLE CONTAMINATION", {
      context: "self-eval candidate validation",
      conversationId,
      totalCandidates,
      expectedRange: `${expectedMinCandidates}-${expectedMaxCandidates}`,
      synthesisCandidatesCount: synthesisCandidates.length,
      hasBaseline: !!baselineModel,
      hasPlusHuman: plusHumanEnabled,
      candidateBreakdown: allCandidates.map((c) => ({
        modelId: c.modelId,
        isIonoff: c.isIonoff,
        isBattleWinner: c.isBattleWinner,
        isBaseline: c.isBaseline,
        isHumanResponse: (c as any).isHumanResponse || false,
      })),
    });
  }

  // Fetch self-eval grading models from configurable Firestore document
  const selfEvalConfigDoc = await withTimeout(
    db.collection("system").doc("selfevalGradingModelTop").get(),
    30000,
    "Fetch self-eval grading config"
  ) as any;

  let intelligenceModels: string[] = [];

  if (selfEvalConfigDoc.exists) {
    const config = selfEvalConfigDoc.data();

    logger.info("Self-eval config loaded", {
      number: config.number,
    });

    // Extract grader models from config
    // (selfevalGrader1, selfevalGrader2, etc.)
    for (let i = 1; i <= config.number && i <= 10; i++) {
      const graderKey = `selfevalGrader${i}`;
      const graderModel = config[graderKey];

      if (graderModel && typeof graderModel === "string" &&
          graderModel.trim() !== "") {
        intelligenceModels.push(graderModel.trim());
      }
    }

    logger.info(
      "Selected intelligence models for self-eval (from config)",
      {
        models: intelligenceModels,
        count: intelligenceModels.length,
      }
    );
  } else {
    // FALLBACK: Use old method (top 3 from modelLists by intelligence index)
    logger.warn("Self-eval config not found, falling back to modelLists");

    const modelListsDoc = await withTimeout(
      db.collection("system").doc("modelLists").get(),
      30000,
      "Fetch modelLists for self-eval intelligence models (fallback)"
    ) as any;

    if (!modelListsDoc.exists) {
      logger.warn("modelLists document not found for self-evaluation");
      return;
    }

    const modelListsData = modelListsDoc.data();
    const allModels = modelListsData?.top?.models || [];

    // Sort by intelligence index (descending) and take top 3
    intelligenceModels = allModels
      .slice() // Create a copy
      .sort((a: any, b: any) =>
        (b.intelligenceIndex || 0) - (a.intelligenceIndex || 0))
      .slice(0, 3)
      .map((m: any) => m.openrouterId)
      .filter((id: string) => id);

    logger.info("Selected intelligence models for self-eval (fallback)", {
      models: intelligenceModels,
      count: intelligenceModels.length,
    });
  }

  if (intelligenceModels.length === 0) {
    logger.warn("No intelligence models available for self-evaluation");
    return;
  }

  // Shuffle candidates for grading (randomize order to avoid bias)
  const shuffledIndices = Array.from(
    {length: totalCandidates},
    (_, i) => i
  ).sort(() => Math.random() - 0.5);

  // Build candidates array for grading prompt
  // Trim and validate content (should be clean from preprocessing)
  const candidates: Array<{id: number; candidate: string}> =
    shuffledIndices.map((shuffledIdx, position) => {
      const content = allCandidates[shuffledIdx].content;
      const trimmedContent = (content || "").trim();
      if (!trimmedContent) {
        logger.warn("Empty self-eval candidate content detected", {
          shuffledIdx,
          position,
          modelId: allCandidates[shuffledIdx].modelId,
        });
      }
      return {
        id: position + 1,
        candidate: trimmedContent || "[Empty response]",
      };
    });

  const candidatesJson =
    JSON.stringify({candidates: candidates}, null, 2);
  const candidateCount = candidates.length;

  // 🛡️ LOG PROMPT FOR VERIFICATION
  // This helps detect if wrong messageData was passed to this function
  logger.info("🔍 Self-eval grading context", {
    conversationId,
    promptPreview: messageData.content?.substring(0, 100),
    promptLength: messageData.content?.length || 0,
    candidateCount,
    userPromptMessageId,
  });

  // Build context block (matching peer grading format)
  let contextBlock = "<context>\n";
  contextBlock +=
    `<current prompt>\n${messageData.content}\n</current prompt>\n`;
  contextBlock += "<response>\ncandidate\n</response>\n";
  contextBlock += "</context>\n\n";

  // Fetch grading prompt template (same as peer grading)
  const templateResult = await fetchOrchestrationPrompt(db, "grading");
  const selfEvalPromptTemplate = typeof templateResult === "string" ?
    templateResult : templateResult[0].template;

  const selfEvalPrompt = selfEvalPromptTemplate
    .replace("{contextBlock}", contextBlock)
    .replace("{candidatesJson}", candidatesJson);

  // Execute 3 parallel self-eval grading calls
  const selfEvalGradingCalls = intelligenceModels.map(
    async (modelId: string, index: number) => {
      // Build request body
      const requestBody = {
        model: modelId, // Use base model ID without suffixes
        messages: [{role: "user", content: selfEvalPrompt}],
        // Capture reasoning tokens (we pay for them!)
        // Request usage accounting for authoritative cost.
        usage: {include: true},
      };

      // Save grading API call message with JSON body
      // (matching peer grading format)
      const candidatesDesc = baselineModel ?
        "(ionoff, AI battle winner, baseline)" :
        "(ionoff, AI battle winner)";

      await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: "**Grading API Call** → `" +
              `${modelId}\` [OpenRouter] ${candidatesDesc}\n\n` +
              "```json\n" +
              JSON.stringify(requestBody, null, 2) +
              "\n```",
            timestamp: new Date(),
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
            isSelfEvalCall: true,
            debug: {
              apiCallType: "self-eval-grading",
              openrouterRequest: requestBody,
              provider: "OpenRouter",
              includesBaseline: !!baselineModel,
            },
          }),
        30000, // 30 second timeout
        `Save self-eval API call for ${modelId}`
      );

      // Call OpenRouter for grading with timeout
      try {
        const response = await withTimeout(
          fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${openRouterApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(requestBody),
          }),
          120000, // 2 minute timeout for API call
          `OpenRouter self-eval call for ${modelId}`
        );

        const data = await response.json();
        const gradingResponse = data.choices?.[0]?.message?.content || "";

        logger.info("✅ Self-eval grading response received", {
          modelId,
          responseLength: gradingResponse.length,
        });

        return {
          modelId: normalizeModelId(modelId),
          modelIndex: index,
          gradingResponse,
          usage: data.usage || {},
          costUSD: parseFloat(
            (data.usage?.cost ?? data.usage?.total_cost ?? 0).toString()
          ) || 0,
          apiRequestBody: requestBody,
        };
      } catch (error) {
        logger.error("❌ Self-eval grading call failed", {
          modelId,
          error: error instanceof Error ? error.message : String(error),
        });
        // Return minimal result to avoid breaking Promise.all
        return {
          modelId: normalizeModelId(modelId),
          modelIndex: index,
          gradingResponse: "",
          usage: {},
          costUSD: 0,
          apiRequestBody: requestBody,
        };
      }
    }
  );

  logger.info("⏳ Waiting for Promise.all to resolve...", {
    callCount: selfEvalGradingCalls.length,
  });

  const selfEvalResults = await Promise.all(selfEvalGradingCalls);

  // Ledger entries for the self-eval grading calls (analytics; non-blocking).
  for (const result of selfEvalResults) {
    if (!result?.usage || !result.usage.prompt_tokens) continue;
    logApiCost({
      conversationId,
      modelId: result.modelId,
      userId: userId || "unknown",
      costUSD: result.costUSD || 0,
      promptTokens: result.usage.prompt_tokens || 0,
      completionTokens: result.usage.completion_tokens || 0,
      totalTokens: result.usage.total_tokens || 0,
      openRouterModel: result.modelId,
      success: true,
      callType: "selfEval",
      provider: "OpenRouter",
      ...extractCacheUsage(result.usage),
    }).catch((error) => {
      logger.error("Failed to log self-eval cost:", error);
    });
  }

  logger.info("✅ Promise.all resolved!", {
    resultCount: selfEvalResults.length,
  });

  // Build candidate mapping for UI display
  // (shows which candidate # = which model)
  const candidateMapping = shuffledIndices.map(
    (originalIdx: number, candidateNum: number) => ({
      candidateNum: candidateNum + 1,
      modelIdx: originalIdx,
      modelId: allCandidates[originalIdx].modelId,
      isIonoff: allCandidates[originalIdx].isIonoff,
      isBattleWinner: allCandidates[originalIdx].isBattleWinner,
      isBaseline: allCandidates[originalIdx].isBaseline,
    })
  );

  // Extract grades using Gemini (same as peer grading)
  logger.info("🔍 Extracting self-eval grades with Gemini...", {
    count: selfEvalResults.length,
  });

  const extractedGrades = await Promise.all(
    selfEvalResults.map(async (result, index) => {
      const grades = await extractGradesWithGemini(
        result.gradingResponse,
        candidateCount,
        index, // graderIdx
        result.modelId, // graderModel
        conversationId,
        db,
        openRouterApiKey,
        true // isSelfEval flag
      );
      return {modelId: result.modelId, graderIdx: index, grades};
    })
  );

  logger.info("✅ Self-eval grades extracted", {
    count: extractedGrades.length,
  });

  // Save self-eval grading response messages with raw extraction data
  // (like peer grading)
  logger.info("💾 Saving self-eval grading responses with raw extraction...", {
    count: selfEvalResults.length,
  });
  for (let i = 0; i < selfEvalResults.length; i++) {
    const result = selfEvalResults[i];
    const extracted = extractedGrades[i];
    const progress = `${i + 1}/${selfEvalResults.length}`;
    logger.info(`📝 Processing self-eval response ${progress}`, {
      modelId: result.modelId,
      hasResponse: !!result.gradingResponse,
      hasExtractedGrades: !!extracted.grades,
    });

    try {
      // Build candidate model IDs array (SHUFFLED order matches grading call)
      const candidateModelIdsArray = shuffledIndices.map(
        (idx) => allCandidates[idx].modelId
      );

      // Build candidateIonoffEquals array (SHUFFLED order matches grading call)
      const candidateIonoffEqualsArray = shuffledIndices.map(
        (idx) => allCandidates[idx].ionoffEquals || false
      );

      // Build raw grading data to pass to frontend
      // (same format as peer grading)
      // Backend extracts with Gemini, frontend validates/normalizes/processes
      const rawGradingData = {
        // Raw Gemini extraction (same as peer grading)
        extractedGrades: extracted.grades.grades,

        // Context needed for frontend processing
        graderModelId: result.modelId,
        graderIdx: i,
        candidateIndices: Array.from({length: candidateCount}, (_, i) => i),
        candidateModelIds: candidateModelIdsArray,

        // Metadata for grade construction
        conversationId: conversationId,
        userId: userId,
        userPromptMessageId: userPromptMessageId,
        prioritySetting: prioritySetting,
        aisNumber: aisNumber,
        reasoningEffort: reasoningEffort,
        webGroundingSetting: messageData.webEnabled ?? true,
        selfevalPrehocSetting: true, // This is self-eval
        promptWordCount: promptWordCount,
        responseWordCount: shuffledIndices.map((idx) =>
          countWords(allCandidates[idx].content)
        ),
        gradingPromptVersion: gradingPromptVersion,
        synthesisPromptVersion: synthesisPromptVersion,
        synthesisPromptVariant: synthesisPromptVariant,
        ionoffVersion: ionoffVersion,

        // Self-eval specific: ionoffEquals flag per candidate (SHUFFLED order)
        candidateIonoffEquals: candidateIonoffEqualsArray,

        // Self-eval specific flag
        isSelfEval: true,

        // Store actual modelId for "best" (peer-review winner)
        // Used for tie-breaking in majority judgment
        bestActualModelId: battleWinnerModelId,
      };

      logger.info(`⏳ Starting Firestore write for ${result.modelId}...`);
      await withTimeout(
        db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `${result.modelId} (Self-Eval Grading)\n\n` +
              `${result.gradingResponse}`,
            timestamp: new Date(),
            isSynthesized: false,
            modelUsed: normalizeModelId(result.modelId),
            isGradingResponse: true, // Enable UI subtitle display
            isSelfEvalGrading: true,
            userPromptMessageId, // 🎯 Link to prompt for grade grouping
            candidateMapping, // Add mapping for UI arrow display
            rawGradingData, // ✨ Pass raw Gemini extraction to frontend
            debug: {
              openrouterRequest: result.apiRequestBody,
            },
          }),
        30000, // 30 second timeout
        `Save self-eval grading response for ${result.modelId}`
      );
      logger.info("✅ Saved self-eval grading response with raw extraction", {
        modelId: result.modelId,
        iteration: i + 1,
        gradesExtracted: Object.keys(extracted.grades.grades).length,
      });
    } catch (error) {
      logger.error("❌ Failed to save self-eval grading response", {
        error: error instanceof Error ? error.message : String(error),
        modelId: result.modelId,
        iteration: i + 1,
        stack: error instanceof Error ? error.stack : undefined,
      });
      // Continue with next iteration even if this one fails
    }
  }

  logger.info("✅ Self-eval grading response loop completed", {
    totalProcessed: selfEvalResults.length,
  });

  logger.info("✅ All self-eval grading responses saved with raw extraction");

  // 📊 BUILD GRADING MATRIX (like peer grading)
  const gradingMatrix = new Map<number, Map<number, string[]>>();

  // Populate matrix: graderIdx → candidateIdx → grades
  extractedGrades.forEach(({graderIdx, grades}) => {
    const graderMap = new Map<number, string[]>();

    // Map shuffled candidate numbers back to original indices
    shuffledIndices.forEach((originalIdx, shuffledPosition) => {
      const candidateNum = shuffledPosition + 1;
      const gradeKey = `candidate${candidateNum}_grade`;
      const grade = grades.grades[gradeKey];

      if (grade) {
        graderMap.set(originalIdx, [grade]);
        logger.info("Self-eval grade mapped", {
          graderIdx,
          candidateNum,
          originalIdx,
          candidateModelId: allCandidates[originalIdx].modelId,
          grade,
        });
      }
    });

    gradingMatrix.set(graderIdx, graderMap);
  });

  logger.info("Self-eval grading matrix built", {
    graders: gradingMatrix.size,
    totalGrades: Array.from(gradingMatrix.values())
      .reduce((sum, m) => sum + m.size, 0),
  });

  logger.info("🔄 Starting to rank self-eval candidates...", {
    candidateCount: allCandidates.length,
    graderCount: intelligenceModels.length,
  });

  // 🏆 RANK ALL CANDIDATES using Balinski method (same as peer grading)
  const candidatesWithGrades = allCandidates.map((candidate, idx) => {
    const gradesReceived: Array<{
      grade: string;
      graderModelId: string;
      isTestRetest: boolean;
    }> = [];

    // Collect all grades received from grader models
    const numGraders = intelligenceModels.length;
    for (let graderIdx = 0; graderIdx < numGraders; graderIdx++) {
      const graderMap = gradingMatrix.get(graderIdx);
      if (graderMap && graderMap.has(idx)) {
        const gradesArray = graderMap.get(idx);
        if (gradesArray && gradesArray.length > 0) {
          gradesReceived.push({
            grade: gradesArray[0],
            graderModelId: intelligenceModels[graderIdx],
            isTestRetest: false,
          });
        }
      }
    }

    const gradeStrings = gradesReceived.map((g) => g.grade);
    const medianGrade = calculateMedianFromGrades(gradeStrings);
    const gradeCounts = buildGradeCounts(gradeStrings);

    return {
      ...candidate,
      gradesReceived,
      medianGrade,
      gradeCounts,
    };
  });

  logger.info("✅ Finished mapping candidates, starting sort...", {
    candidateCount: candidatesWithGrades.length,
  });

  // Validate candidates have required grade data before sorting
  const invalidCandidates = candidatesWithGrades.filter(
    (c) => !c.medianGrade || !c.gradeCounts || !c.gradesReceived
  );
  if (invalidCandidates.length > 0) {
    logger.error("❌ Cannot sort: some candidates have invalid grade data", {
      invalidCount: invalidCandidates.length,
      invalidCandidates: invalidCandidates.map((c) => ({
        modelId: c.modelId,
        hasMedianGrade: !!c.medianGrade,
        hasGradeCounts: !!c.gradeCounts,
        gradesReceivedCount: c.gradesReceived?.length || 0,
      })),
    });
    throw new Error(
      `Cannot sort self-eval candidates: ${invalidCandidates.length} ` +
      "candidates have invalid grade data"
    );
  }

  // Sort using Balinski method with timestamp tie-breaking
  candidatesWithGrades.sort((a, b) => {
    const comparison = compareResponsesByGrades(a, b, gradeRankings);
    if (comparison !== 0) {
      return -comparison; // Negate for descending (best first)
    }
    // After-Balinski tie-breaker: earlier timestamp = better (lower value wins)
    return a.timestamp.getTime() - b.timestamp.getTime();
  });

  logger.info("✅ Finished sorting, adding ranks...");

  // Add ranks
  candidatesWithGrades.forEach((cand, idx) => {
    (cand as any).rank = idx + 1;
  });

  logger.info("Self-eval candidates ranked", {
    rankings: candidatesWithGrades.map((c) => ({
      rank: (c as any).rank,
      modelId: c.modelId,
      medianGrade: c.medianGrade,
      isIonoff: c.isIonoff,
      isBattleWinner: c.isBattleWinner,
    })),
  });

  // Calculate total cost and time (for logging only)
  const totalCost = selfEvalResults.reduce((sum, r) => sum + r.costUSD, 0);
  const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);

  // 📊 SELF-EVAL MATRIX GENERATION MOVED TO FRONTEND
  // Frontend generates matrix from local grade state when grade count matches
  // expected = configuredGraderCount × (1 + synthesisVariantCount)
  // No cost message needed - grade count is the EOP signal
  logger.info(
    "Self-eval grading complete - matrix will be generated on frontend",
    {
      candidateCount: allCandidates.length,
      graderCount: intelligenceModels.length,
      totalGrades: Array.from(gradingMatrix.values())
        .reduce((sum, m) => sum + m.size, 0),
      totalCost: totalCost.toFixed(6),
      elapsedSeconds,
    }
  );

  // ✨ Write self-eval grades to grades collection for ALL candidates
  // Use userId from parameter (already fetched in parent scope)
  if (userId) {
    logger.info("Writing self-eval grades for all candidates", {
      totalCandidates: candidatesWithGrades.length,
      ionoffCount: candidatesWithGrades.filter((c) => c.isIonoff).length,
      hasBattleWinner: candidatesWithGrades.some((c) => c.isBattleWinner),
      hasBaseline: candidatesWithGrades.some((c) => c.isBaseline),
    });

    // Write grades for EACH candidate
    // (synthesis variants + battle winner + baseline)
    for (const candidate of candidatesWithGrades) {
      const responseWordCount = countWords(candidate.content);

      // Determine if this candidate should be excluded from leaderboards
      const isSpecial = candidate.isBaseline; // Only baseline is special
      const isBaselineModel = candidate.isBaseline;

      logger.info("Writing grades for candidate", {
        modelId: candidate.modelId,
        isIonoff: candidate.isIonoff,
        isBattleWinner: candidate.isBattleWinner,
        isBaseline: candidate.isBaseline,
        gradeCount: candidate.gradesReceived.length,
      });

      // Build grade data and embed in grading response messages
      for (const gradeInfo of candidate.gradesReceived) {
        if (["A", "B", "C", "D", "F"].includes(gradeInfo.grade)) {
          try {
            const gradeData = await withTimeout(
              buildGradeData(
                db,
                gradeInfo.grade,
                conversationId,
                userId,
                candidate.modelId, // Use the full ionoff version or model ID
                candidate.isBattleWinner ? "" : ionoffMessageId,
                gradeInfo.graderModelId,
                userPromptMessageId,
                prioritySetting || "speed", // Use conversation priority
                aisNumber || 3, // Use conversation aisNumber
                reasoningEffort || "default", // Use conversation value
                messageData.webEnabled ?? true,
                messageData.selfEvalEnabled ?? false,
                promptWordCount,
                responseWordCount,
                false, // isRetest
                null, // originalGradeId
                null, // retestType
                null, // retestReason
                true, // isSelfEval
                gradingPromptVersion,
                synthesisPromptVersion,
                synthesisPromptVariant,
                candidate.ionoffVersion || candidate.modelId,
                isSpecial, // Only baseline is special (excluded)
                isBaselineModel,
                isBaselineModel ? candidate.modelId : null,
                isBaselineModel ? baselineModel?.metadata : null,
                false, // fallbackGrader
                (candidate as any).isHumanResponse || false, // isHumanResponse
                (candidate as any).humanUserId || null, // humanResponseAuthor
                (candidate as any).excludeFromGlobalLeaderboard || false,
                plusHumanEnabled || false, // plusHumanOn
                (candidate as any).ionoffEquals || false // ionoffEquals
              ),
              30000, // 30 second timeout
              `Build self-eval grade data for ${candidate.modelId}`
            );

            // Embed grade data in a grading response message
            if (gradeData) {
              logger.info("📝 About to embed self-eval grade in message", {
                candidateModel: candidate.modelId,
                grader: gradeInfo.graderModelId,
                grade: gradeInfo.grade,
                hasGradeData: !!gradeData,
                gradeDataModelId: gradeData?.modelId,
                gradeDataIsSelfEval: gradeData?.isSelfEval,
              });


              await db.collection("conversations")
                .doc(conversationId)
                .collection("messages")
                .add({
                  role: "assistant",
                  content: `${gradeInfo.graderModelId} graded ` +
                    `${candidate.modelId}: ${gradeInfo.grade} (self-eval)`,
                  timestamp: new Date(),
                  // CRITICAL FIX: Frontend needs modelUsed to process grades
                  modelUsed: gradeInfo.graderModelId,
                  isGradingResponse: true,
                  isSelfEval: true,
                  userPromptMessageId, // 🎯 Link to prompt for grade grouping
                  gradeData, // Embed the full grade data
                  graderModelId: gradeInfo.graderModelId,
                  candidateModelId: candidate.modelId,
                  grade: gradeInfo.grade,
                });

              logger.info("✅ Self-eval grade embedded in message", {
                candidateModel: candidate.modelId,
                grader: gradeInfo.graderModelId,
                grade: gradeInfo.grade,
              });
            } else {
              logger.error("❌ gradeData is null/undefined for self-eval", {
                candidateModel: candidate.modelId,
                grader: gradeInfo.graderModelId,
                grade: gradeInfo.grade,
              });
            }
          } catch (error) {
            logger.error("❌ Failed to build/embed self-eval grade", {
              error: error instanceof Error ? error.message : String(error),
              candidateModel: candidate.modelId,
              grader: gradeInfo.graderModelId,
              grade: gradeInfo.grade,
            });
          }
        }
      }
    }

    logger.info("✅ Finished writing all self-eval grades");

    // NOTE: Self-eval aggregation now handled by batch Cloud Function
    // Frontend will write self-eval grades to Firestore, then call batch
    // aggregation. This makes self-eval consistent with peer grading
    // (local-first architecture)
  }

  logger.info("✅ Self-evaluation complete", {
    totalCandidates: candidatesWithGrades.length,
    topRank: candidatesWithGrades[0]?.modelId,
    totalCost,
    elapsedSeconds,
  });
}

/**
 * Build synthesis prompt from template
 * @param {string} template - The synthesis prompt template
 * @param {Array} conversationHistory - Full conversation history
 * @param {string} currentPrompt - The current user prompt
 * @param {Array} rankedCandidates - All T candidates: 1 (winner), 2, 3, ...
 * @return {string} Formatted synthesis prompt
 */
function buildSynthesisPromptFromTemplate(
  template: string,
  conversationHistory: Array<{role: string; content: string}>,
  currentPrompt: string,
  rankedCandidates: Array<{ id: string; response: string }>
): string {
  // Context block: prior history (current prompt excluded) + current prompt.
  const contextBlock = buildContextBlock(
    conversationHistory.slice(0, -1),
    currentPrompt
  );

  const structuredData = {
    ranked_candidates: rankedCandidates,
  };

  const rankedCandidatesJson = JSON.stringify(structuredData, null, 2);

  // Replace template placeholders
  return template
    .replace("{contextBlock}", contextBlock)
    .replace("{rankedCandidatesJson}", rankedCandidatesJson);
}
/**
 * Call the master editor model with a synthesis prompt
 * @param {string} modelId - Master editor model ID
 * @param {string} synthesisPrompt - Consolidated synthesis prompt with context
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} callType - Type of call for logging
 * @param {string} conversationId - Conversation ID for debug messages
 * @param {any} db - Firestore database instance
 * @param {boolean} useWebSearch - Web search/grounding enabled
 * @param {string} thinkingLevel - Force specific thinking level for synthesis
 * @param {AbortSignal} signal - Optional abort signal for cancellation
 * @return {Promise<any>} API response with content, usage, and cost
 */
async function callMasterEditor(
  modelId: string,
  synthesisPrompt: string,
  openRouterApiKey: string,
  reasoningEffort: "default" | "low" | "high",
  callType?: string,
  conversationId?: string,
  db?: any,
  useWebSearch = true,
  thinkingLevel?: "low" | "high", // Force specific thinking level for synthesis
  signal?: AbortSignal // Optional abort signal for timeout racing
): Promise<any> {
  // Messages array only contains the synthesis task
  // (conversation history is now embedded in the prompt via XML tags)
  const messages = [
    {
      role: "user",
      content: synthesisPrompt, // Synthesis task with full context
    },
  ];

  try {
    // 🔀 ROUTING: Google models with web grounding → Direct Gemini API
    // All other models → OpenRouter
    const isGoogleModel = modelId.startsWith("google/");
    const googleApiKey = process.env.GOOGLE_API_KEY;

    let content: string;
    let reasoning: any = null;
    let usage: any;
    let costUSD: number;
    let actualModel: string;
    let requestBody: any; // Store request body for debug dropdown
    let arrivalTime: Date; // Capture actual API response arrival time

    if (isGoogleModel && useWebSearch && googleApiKey) {
      // Use centralized fallback for user-selected Gemini model
      logger.info(
        "Routing synthesis to Gemini with centralized fallback",
        {
          modelId,
          callType: callType || "synthesis",
        }
      );

      // Build requestBody for debug logging
      // (Gemini uses different format internally)
      requestBody = {
        model: modelId,
        messages: messages,
        temperature: 0.3,
        maxOutputTokens: 8000,
        tools: [{googleSearch: {}}],
      };

      // 🔍 SAVE RAW SYNTHESIS API REQUEST (Gemini)
      if (conversationId && db) {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `**Synthesis API Call** → \`${modelId}\` ` +
              "[Gemini API] (" + (callType || "synthesis") + ")\n\n" +
              "```json\n" +
              JSON.stringify(requestBody, null, 2) +
              "\n```",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
            debug: {
              apiCallType: "synthesis",
              requestBody: requestBody,
              provider: "Gemini",
            },
          });
      }

      const result = await callGeminiWithFallback({
        messages,
        temperature: 0.3,
        maxOutputTokens: 8000,
        tools: useWebSearch ? [{googleSearch: {}}] : undefined, // Apply web grounding based on param
        isCollabogradeRelated: true,
        userSelectedModel: modelId,
        conversationId,
        db,
        debugLabel: `Collabograde Synthesis (${callType || "synthesis"})`,
        thinkingLevel, // Pass thinking level for Gemini 3+ models
        validationFn: (response) => {
          if (!response.content || response.content.trim().length === 0) {
            return {valid: false, error: "Empty synthesis response"};
          }
          return {valid: true};
        },
      });
      arrivalTime = new Date(); // Capture actual API response arrival time

      if (!result.success || !result.content) {
        throw new Error(
          result.errorSummary ||
          "Gemini synthesis failed after all attempts"
        );
      }

      content = result.content;
      usage = result.usage || {};
      costUSD = result.costUSD || 0;
      actualModel = result.modelUsed || modelId;
      reasoning = null;

      logger.info("Gemini synthesis succeeded with fallback", {
        modelId,
        actualModel: result.modelUsed,
        provider: result.provider,
        callType: callType || "synthesis",
        responseLength: content.length,
        costUSD,
        attempts: result.attemptHistory.length,
      });
    } else {
      // Route to OpenRouter (non-Google or web grounding off)
      logger.info("Routing synthesis to OpenRouter", {
        modelId,
        isGoogleModel,
        useWebSearch,
        callType: callType || "synthesis",
      });

      // Append :online for non-Google models with web grounding
      // Note: modelId should be actualModelId (no display suffixes)
      let targetModelId = modelId;
      if (useWebSearch && !isGoogleModel) {
        targetModelId = `${modelId}:online`;
        logger.info("Appending :online suffix for synthesis web grounding", {
          modelId,
          targetModelId,
        });
      }

      requestBody = {
        model: targetModelId,
        messages: messages,
        stream: false,
        // Capture reasoning tokens (we pay for them!)
        // Request usage accounting for authoritative cost.
        usage: {include: true},
      };

      // 🔍 SAVE RAW SYNTHESIS API REQUEST (OpenRouter)
      if (conversationId && db) {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `**Synthesis API Call** → \`${targetModelId}\` ` +
              "[OpenRouter] (" + (callType || "synthesis") + ")\n\n" +
              "```json\n" +
              JSON.stringify(requestBody, null, 2) +
              "\n```",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-debug",
            isDebugInfo: true,
            debug: {
              apiCallType: "synthesis",
              requestBody: requestBody,
              provider: "OpenRouter",
            },
          });
      }

      const response = await axios.post(
        "https://openrouter.ai/api/v1/chat/completions",
        requestBody,
        {
          headers: {
            "Authorization": `Bearer ${openRouterApiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://ionoff.app",
            "X-Title": "ionoff",
          },
          timeout: 600000, // 10 minute timeout
          signal: signal, // Optional abort signal for racing fallback
        }
      );
      arrivalTime = new Date(); // Capture actual API response arrival time

      const message = response.data?.choices?.[0]?.message;
      if (!message) {
        throw new Error("No message in master editor response");
      }

      const extracted = extractReasoning(message);
      content = extracted.content;
      reasoning = extracted.reasoning;

      if (!content) {
        throw new Error("No content in master editor response");
      }

      usage = response.data?.usage || {};
      actualModel = response.data?.model || modelId;

      // Use OpenRouter's reported cost directly (authoritative)
      costUSD = usage?.cost || 0;

      logger.info("OpenRouter synthesis succeeded", {
        modelId,
        targetModelId,
        actualModel,
        callType: callType || "synthesis",
        responseLength: content.length,
        costUSD,
        promptTokens: usage?.prompt_tokens,
        completionTokens: usage?.completion_tokens,
      });
    }

    // Common return for both paths
    return {
      content,
      reasoning,
      usage,
      costUSD,
      actualModel,
      provider: isGoogleModel && useWebSearch ? "Gemini" : "OpenRouter",
      requestBody, // Include for UI dropdown display
      arrivalTime, // Include actual API response arrival time
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    const errorStatus = (error as any)?.response?.status;
    const errorData = (error as any)?.response?.data;

    logger.error("Master editor call failed", {
      modelId,
      callType: callType || "synthesis",
      error: errorMsg,
      status: errorStatus,
      errorData,
    });

    // 💾 SAVE ERROR TO FIRESTORE for debugging (if conversationId provided)
    if (conversationId && db) {
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .add({
            role: "assistant",
            content: `❌ **Synthesis API Call Failed** → \`${modelId}\`\n\n` +
              `**Call Type**: ${callType || "synthesis"}\n` +
              `**Error**: ${errorMsg}\n` +
              (errorStatus ? `**Status Code**: ${errorStatus}\n` : "") +
              (errorData ?
                // eslint-disable-next-line max-len
                `**Details**: \`\`\`json\n${JSON.stringify(errorData, null, 2)}\n\`\`\`\n` :
                "") +
              "\n*Synthesis failed for this API call.*",
            timestamp: new Date(),
            costUSD: 0,
            isSynthesized: false,
            modelUsed: "ionoff-error",
            failedModelId: modelId,
            debug: {
              apiCallType: "synthesis_error",
              callType: callType || "synthesis",
              error: errorMsg,
              errorStatus,
              errorData,
            },
          });
      } catch (saveError) {
        logger.error("Failed to save synthesis error to Firestore", {
          modelId,
          saveError,
        });
      }
    }

    throw error;
  }
}

/**
 * Class to track progressive grading state
 * Tracks which pairs each grader has already graded
 */
class ProgressiveGradingState {
  private graderToGradedPeers: Map<number, Set<number>>;

  /**
   * Constructor for ProgressiveGradingState
   */
  constructor() {
    this.graderToGradedPeers = new Map();
  }

  /**
   * Get peers that this grader has NOT yet graded
   * @param {number} graderIdx - Index of the grader
   * @param {number[]} availablePeerIndices - Available peer indices
   * @return {number[]} Array of ungraded peer indices
   */
  getUngradedPeers(
    graderIdx: number,
    availablePeerIndices: number[]
  ): number[] {
    if (!this.graderToGradedPeers.has(graderIdx)) {
      this.graderToGradedPeers.set(graderIdx, new Set());
    }

    const gradedSet = this.graderToGradedPeers.get(graderIdx);
    if (!gradedSet) return availablePeerIndices;
    return availablePeerIndices.filter((peerIdx) =>
      !gradedSet.has(peerIdx)
    );
  }

  /**
   * Mark a peer as graded by this grader
   * @param {number} graderIdx - Index of the grader
   * @param {number} peerIdx - Index of peer being marked as graded
   */
  markAsGraded(graderIdx: number, peerIdx: number) {
    if (!this.graderToGradedPeers.has(graderIdx)) {
      this.graderToGradedPeers.set(graderIdx, new Set());
    }
    const gradedSet = this.graderToGradedPeers.get(graderIdx);
    if (gradedSet) {
      gradedSet.add(peerIdx);
    }
  }

  /**
   * Get all peers graded by this grader (for test-retest selection)
   * @param {number} graderIdx - Index of the grader
   * @return {number[]} Array of graded peer indices
   */
  getGradedPeers(graderIdx: number): number[] {
    if (!this.graderToGradedPeers.has(graderIdx)) {
      return [];
    }
    const gradedSet = this.graderToGradedPeers.get(graderIdx);
    return gradedSet ? Array.from(gradedSet) : [];
  }
}

/**
 * Dispatch progressive grading tasks as responses arrive
 * Grades ALL available peers at once (not pairs) for efficiency
 * @param {any[]} arrivedResponses - Responses that have arrived so far
 * @param {ProgressiveGradingState} state - Grading state tracker
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {any} messageData - Original user message
 * @param {Map<string, any>} modelCapabilities - Model capabilities
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID for debug messages
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history array
 * @param {boolean} webEnabled - Web grounding enabled
 * @param {boolean} txtEnabled - Full round-robin tournament grading
 * @param {string[]} fallbackPool - Pool of fallback models for grading
 * @param {boolean} selfgradeEnabled - Whether self-grading is enabled
 * @return {Promise<any>[]} Array of new grading task promises
 */
function dispatchProgressiveGrading(
  arrivedResponses: any[],
  state: ProgressiveGradingState,
  openRouterApiKey: string,
  messageData: any,
  modelCapabilities: Map<string, any>,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  conversationHistory: Array<{role: string; content: string}> = [],
  webEnabled = true,
  txtEnabled = false,
  fallbackPool: string[] = [],
  selfgradeEnabled = true
): Promise<any>[] {
  const newTasks: Promise<any>[] = [];
  const currentCount = arrivedResponses.length;

  logger.info("Dispatching progressive grading", {
    arrivedCount: currentCount,
  });

  // For each grader that has arrived
  for (let graderIdx = 0; graderIdx < currentCount; graderIdx++) {
    const grader = arrivedResponses[graderIdx];

    // Get all available peer indices (all arrived except grader itself)
    const availablePeerIndices = Array.from(
      {length: currentCount},
      (_, i) => i
    ).filter((i) => i !== graderIdx);

    // Get ungraded peers
    const ungradedPeers = state.getUngradedPeers(
      graderIdx,
      availablePeerIndices
    );

    if (ungradedPeers.length === 0) {
      continue; // This grader has graded all available peers
    }

    // Scientific integrity: Need at least 2 responses to grade
    // EXCEPT in TxT mode, where we allow grading single peers
    // for full round-robin
    if (ungradedPeers.length === 1 && !txtEnabled) {
      logger.info("Waiting for more peers (need ≥2 for grading)", {
        graderIdx,
        graderModel: grader.modelId,
        ungradedCount: 1,
      });
      continue; // Wait for more responses
    }

    // Grade ALL available ungraded peers in ONE API call
    // 🎯 DISTINCT GRADERS: Filter fallback pool to exclude all current graders
    // This ensures the identity of all graders whose grading is aggregated
    // is distinct (no same model grading as both primary and fallback)
    const currentGraderModelIds = arrivedResponses.map((r) => r.modelId);
    const gradingFallbackPool = fallbackPool.filter(
      (modelId) => !currentGraderModelIds.includes(modelId)
    );

    logger.info("Creating batch grading task", {
      graderIdx,
      graderModel: grader.modelId,
      peerIndices: ungradedPeers,
      peerCount: ungradedPeers.length,
      currentGraders: currentGraderModelIds,
      gradingFallbackPoolSize: gradingFallbackPool.length,
    });

    // Create and launch batch grading task
    const task = executeBatchGradingTask(
      graderIdx,
      grader,
      ungradedPeers.map((idx) => arrivedResponses[idx]),
      ungradedPeers,
      openRouterApiKey,
      messageData,
      modelCapabilities,
      reasoningEffort,
      conversationId,
      db,
      conversationHistory,
      webEnabled,
      gradingFallbackPool, // Use filtered pool
      selfgradeEnabled
    );

    newTasks.push(task);

    // Mark all these peers as graded
    ungradedPeers.forEach((peerIdx) => {
      state.markAsGraded(graderIdx, peerIdx);
    });
  }

  logger.info("Progressive grading tasks dispatched", {
    newTaskCount: newTasks.length,
  });

  return newTasks;
}

/**
 * Final cleanup phase: Handle remaining single ungraded peers with test-retest
 * Called after all responses have arrived
 * @param {any[]} arrivedResponses - All responses
 * @param {ProgressiveGradingState} state - Grading state tracker
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {any} messageData - Original user message
 * @param {Map<string, any>} modelCapabilities - Model capabilities
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID for debug messages
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history array
 * @param {boolean} webEnabled - Web grounding enabled
 * @param {boolean} txtEnabled - Full round-robin tournament grading
 * @param {string[]} fallbackPool - Pool of fallback models for grading
 * @param {boolean} selfgradeEnabled - Whether self-grading is enabled
 * @return {Promise<any>[]} Array of cleanup grading task promises
 */
function dispatchFinalCleanup(
  arrivedResponses: any[],
  state: ProgressiveGradingState,
  openRouterApiKey: string,
  messageData: any,
  modelCapabilities: Map<string, any>,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  conversationHistory: Array<{role: string; content: string}> = [],
  webEnabled = true,
  txtEnabled = false,
  fallbackPool: string[] = [],
  selfgradeEnabled = true
): Promise<any>[] {
  const cleanupTasks: Promise<any>[] = [];
  const T = arrivedResponses.length;

  // In TxT mode, progressive grading already handles all pairs
  // So we can skip the final cleanup
  if (txtEnabled) {
    logger.info("TxT mode: Skipping final cleanup (all pairs already graded)");
    return cleanupTasks;
  }

  logger.info("Final cleanup: checking for remaining ungraded peers");

  for (let graderIdx = 0; graderIdx < T; graderIdx++) {
    const grader = arrivedResponses[graderIdx];

    // Get all peer indices
    const allPeerIndices = Array.from({length: T}, (_, i) => i)
      .filter((i) => i !== graderIdx);

    // Get ungraded peers
    const ungradedPeers = state.getUngradedPeers(graderIdx, allPeerIndices);

    if (ungradedPeers.length === 0) {
      continue; // All peers graded
    }

    if (ungradedPeers.length === 1) {
      // One ungraded peer left - create test-retest pair
      const ungradedPeerIdx = ungradedPeers[0];
      const gradedPeers = state.getGradedPeers(graderIdx);

      if (gradedPeers.length > 0) {
        // Select random previously-graded peer for test-retest
        const retestPeerIdx =
          gradedPeers[Math.floor(Math.random() * gradedPeers.length)];

        // 🎯 DISTINCT GRADERS: Filter fallback pool to exclude all current graders
        const currentGraderModelIds = arrivedResponses.map((r) => r.modelId);
        const gradingFallbackPool = fallbackPool.filter(
          (modelId) => !currentGraderModelIds.includes(modelId)
        );

        logger.info("Final cleanup: test-retest pair", {
          graderIdx,
          graderModel: grader.modelId,
          ungradedPeer: ungradedPeerIdx,
          retestPeer: retestPeerIdx,
          gradingFallbackPoolSize: gradingFallbackPool.length,
        });

        // Create grading task for this pair
        const task = executeBatchGradingTask(
          graderIdx,
          grader,
          [arrivedResponses[ungradedPeerIdx], arrivedResponses[retestPeerIdx]],
          [ungradedPeerIdx, retestPeerIdx],
          openRouterApiKey,
          messageData,
          modelCapabilities,
          reasoningEffort,
          conversationId,
          db,
          conversationHistory,
          webEnabled,
          gradingFallbackPool, // Use filtered pool
          selfgradeEnabled
        );

        cleanupTasks.push(task);

        // Mark the ungraded peer as graded (retest peer already marked)
        state.markAsGraded(graderIdx, ungradedPeerIdx);
      } else {
        logger.warn("Cannot create test-retest pair: no graded peers", {
          graderIdx,
          graderModel: grader.modelId,
        });
      }
    } else if (ungradedPeers.length >= 2) {
      // Multiple ungraded peers - grade them all
      // 🎯 DISTINCT GRADERS: Filter fallback pool to exclude all current graders
      const currentGraderModelIds = arrivedResponses.map((r) => r.modelId);
      const batchGradingFallbackPool = fallbackPool.filter(
        (modelId) => !currentGraderModelIds.includes(modelId)
      );

      logger.info("Final cleanup: batch grading remaining peers", {
        graderIdx,
        graderModel: grader.modelId,
        ungradedCount: ungradedPeers.length,
        gradingFallbackPoolSize: batchGradingFallbackPool.length,
      });

      const task = executeBatchGradingTask(
        graderIdx,
        grader,
        ungradedPeers.map((idx) => arrivedResponses[idx]),
        ungradedPeers,
        openRouterApiKey,
        messageData,
        modelCapabilities,
        reasoningEffort,
        conversationId,
        db,
        conversationHistory,
        webEnabled,
        batchGradingFallbackPool, // Use filtered pool
        selfgradeEnabled
      );

      cleanupTasks.push(task);

      // Mark all as graded
      ungradedPeers.forEach((peerIdx) => {
        state.markAsGraded(graderIdx, peerIdx);
      });
    }
  }

  logger.info("Final cleanup tasks created", {
    cleanupTaskCount: cleanupTasks.length,
  });

  return cleanupTasks;
}

/**
 * Connection pool for grading calls: no keep-alive (a fresh TLS connection per
 * call) and no agent idle timeout. The request timeout is set per call.
 */
const gradingHttpsAgent = new https.Agent({keepAlive: false});

/**
 * Whether an axios error is a dropped connection with no HTTP response
 * (socket hang up, ECONNRESET, ETIMEDOUT), as opposed to an HTTP error,
 * a cancellation, or our own request timeout.
 * @param {unknown} error - Error thrown by axios
 * @return {boolean} True when retrying the same request is reasonable
 */
function isTransientNetworkError(error: unknown): boolean {
  const e = error as {response?: unknown; code?: string; message?: string};
  if (!e || e.response) return false;
  if (e.code === "ERR_CANCELED" || e.code === "ECONNABORTED") return false;
  return ["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"]
    .includes(e.code || "") || /socket hang up/i.test(e.message || "");
}

/**
 * Make a single OpenRouter grading API call
 * @param {string} modelId - Model ID to call
 * @param {any[]} messages - Messages for grading
 * @param {string} openRouterApiKey - API key
 * @param {boolean} webEnabled - Whether to use web grounding
 * @param {string} reasoningEffort - Reasoning level
 * @param {AbortSignal} signal - Optional abort signal
 * @return {Promise<object>} API response with parsed content
 */
async function makeGradingApiCall(
  modelId: string,
  messages: any[],
  openRouterApiKey: string,
  webEnabled: boolean,
  reasoningEffort: "default" | "low" | "high",
  signal?: AbortSignal
): Promise<{
  success: boolean;
  content?: string;
  modelUsed: string;
  costUSD: number;
  usage: any;
  error?: string;
}> {
  // Append :online for web grounding
  let targetModelId = modelId;
  if (webEnabled && !modelId.startsWith("google/")) {
    targetModelId = `${modelId}:online`;
  }

  // Build request body with reasoning settings
  const requestBody: any = {
    model: targetModelId,
    messages: messages,
    stream: false,
    // Request usage accounting for authoritative cost (see buildRequestBody).
    usage: {include: true},
  };
  if (reasoningEffort === "high") {
    requestBody.reasoning = {effort: "high"};
  } else if (reasoningEffort === "low") {
    requestBody.reasoning = {effort: "low"};
  }

  try {
    // Since 2026-11-06 grading calls (only these) intermittently died with
    // "socket hang up" exactly 5 s after starting: OpenRouter's :online web
    // search keeps the connection silent for 4-8 s on long grading prompts,
    // and this was the one OpenRouter call with no axios timeout, so the
    // socket kept the default agent's 5 s idle timeout. Same 10-minute
    // timeout as response/synthesis calls, a fresh connection per call, and
    // one retry when the connection drops before any HTTP response.
    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          requestBody,
          {
            headers: {
              "Authorization": `Bearer ${openRouterApiKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://ionoff.app",
              "X-Title": "ionoff",
            },
            signal: signal,
            timeout: 600000,
            httpsAgent: gradingHttpsAgent,
          }
        );
        break;
      } catch (error) {
        if (attempt >= 2 || signal?.aborted || !isTransientNetworkError(error)) {
          throw error;
        }
        logger.warn("Grading call dropped before a response; retrying once", {
          modelId: targetModelId,
          error: error instanceof Error ? error.message : String(error),
        });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (signal?.aborted) throw error;
      }
    }

    const content = response.data?.choices?.[0]?.message?.content;
    if (!content || content.trim().length === 0) {
      return {
        success: false,
        modelUsed: targetModelId,
        costUSD: 0,
        usage: {},
        error: "Empty grading response",
      };
    }

    // Calculate cost — prefer OpenRouter's authoritative usage.cost
    // (populated because we send usage:{include:true}). Fall back to the
    // legacy total_cost field, then to a rough per-token estimate as a last
    // resort (logged so gaps are visible in analytics).
    const usage = response.data?.usage || {};
    let costUSD = 0;
    const reportedCost = usage.cost ?? usage.total_cost;
    if (reportedCost !== undefined && reportedCost !== null) {
      costUSD = typeof reportedCost === "number" ?
        reportedCost : parseFloat(reportedCost) || 0;
    } else {
      const promptTokens = usage.prompt_tokens || 0;
      const completionTokens = usage.completion_tokens || 0;
      costUSD = promptTokens * 0.000002 + completionTokens * 0.000006;
      logger.warn("Grading call missing usage.cost; using estimate", {
        modelId: targetModelId,
        promptTokens,
        completionTokens,
        estimatedCostUSD: costUSD,
      });
    }

    return {
      success: true,
      content,
      modelUsed: response.data?.model || targetModelId,
      costUSD,
      usage,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      modelUsed: targetModelId,
      costUSD: 0,
      usage: {},
      error: errorMsg,
    };
  }
}

/**
 * Call OpenRouter for grading with parallel fallback racing
 * Uses responseTime + 20s timeout, then races primary against fallback
 * @param {string} primaryModelId - Primary grader model ID
 * @param {number} baselineSeconds - Grader's initial response time in seconds
 * @param {any[]} messages - Messages array for grading
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {string[]} fallbackPool - Pool of fallback models (distinct from graders)
 * @param {string} conversationId - Conversation ID for logging
 * @param {any} db - Firestore database instance
 * @param {boolean} webEnabled - Web grounding enabled
 * @param {string} reasoningEffort - Reasoning effort level for grading
 * @return {Promise<object>} Grading result with content and metadata
 */
async function callOpenRouterGradingWithFallback(
  primaryModelId: string,
  baselineSeconds: number,
  messages: any[],
  openRouterApiKey: string,
  fallbackPool: string[],
  conversationId: string,
  db: any,
  webEnabled: boolean,
  reasoningEffort: "default" | "low" | "high" = "default"
): Promise<{
  success: boolean;
  content?: string;
  modelUsed: string;
  costUSD: number;
  usage: any;
  elapsedSeconds: number;
  attemptHistory: any[];
  usedFallback: boolean;
  errorSummary?: string;
}> {
  // 🎯 Timeout = grader's response time + 20 seconds
  const timeoutMs = (baselineSeconds + 20) * 1000;
  const attemptHistory: any[] = [];
  const startTime = Date.now();

  // Get first fallback model (distinct from current graders)
  const fallbackModelId = fallbackPool.length > 0 ? fallbackPool[0] : null;

  logger.info("🎯 Starting OpenRouter grading with parallel fallback racing", {
    primaryModel: primaryModelId,
    baselineSeconds,
    timeoutMs,
    fallbackModel: fallbackModelId,
    webEnabled,
    reasoningEffort,
  });

  // Create abort controllers for both requests
  const primaryController = new AbortController();
  const fallbackController = new AbortController();
  let fallbackStarted = false;
  let timeoutTriggered = false;

  // Start primary request immediately
  const primaryPromise = makeGradingApiCall(
    primaryModelId,
    messages,
    openRouterApiKey,
    webEnabled,
    reasoningEffort,
    primaryController.signal
  ).then((result) => ({...result, source: "primary" as const}));

  // If we have a fallback available, set up timeout-triggered parallel request
  let fallbackPromise: Promise<any> | null = null;
  let timeoutId: NodeJS.Timeout | null = null;

  if (fallbackModelId) {
    timeoutId = setTimeout(() => {
      timeoutTriggered = true;
      fallbackStarted = true;
      logger.info("⏱️ Grading timeout reached, starting parallel fallback", {
        primaryModel: primaryModelId,
        fallbackModel: fallbackModelId,
        elapsedMs: Date.now() - startTime,
        timeoutMs,
      });

      // Start fallback request (don't abort primary - race them)
      fallbackPromise = makeGradingApiCall(
        fallbackModelId,
        messages,
        openRouterApiKey,
        webEnabled,
        reasoningEffort,
        fallbackController.signal
      ).then((result) => ({...result, source: "fallback" as const}));
    }, timeoutMs);
  }

  try {
    // Wait for primary to complete or timeout to fire
    const primaryResult = await primaryPromise;
    const primaryElapsed = Math.round((Date.now() - startTime) / 1000);

    if (primaryResult.success) {
      // Primary succeeded - clear timeout, abort any fallback
      if (timeoutId) clearTimeout(timeoutId);
      if (fallbackStarted) fallbackController.abort();

      attemptHistory.push({
        model: primaryModelId,
        source: "primary",
        success: true,
        elapsedSeconds: primaryElapsed,
        costUSD: primaryResult.costUSD,
        fallbackRaced: fallbackStarted,
      });

      logger.info("✅ Primary grading succeeded", {
        modelId: primaryModelId,
        elapsedSeconds: primaryElapsed,
        fallbackWasRacing: fallbackStarted,
      });

      return {
        success: true,
        content: primaryResult.content,
        modelUsed: primaryResult.modelUsed,
        costUSD: primaryResult.costUSD,
        usage: primaryResult.usage,
        elapsedSeconds: primaryElapsed,
        attemptHistory,
        usedFallback: false,
      };
    }

    // Primary failed - if fallback is racing, wait for it
    attemptHistory.push({
      model: primaryModelId,
      source: "primary",
      success: false,
      error: primaryResult.error,
      elapsedSeconds: primaryElapsed,
    });

    if (fallbackStarted && fallbackPromise) {
      logger.info("Primary failed, waiting for racing fallback", {
        primaryModel: primaryModelId,
        primaryError: primaryResult.error,
        fallbackModel: fallbackModelId,
      });

      // eslint-disable-next-line max-len
      const fallbackResult: Awaited<ReturnType<typeof makeGradingApiCall>> & {source: string} =
        await fallbackPromise;
      const fallbackElapsed = Math.round((Date.now() - startTime) / 1000);

      attemptHistory.push({
        model: fallbackModelId,
        source: "fallback",
        success: fallbackResult.success,
        elapsedSeconds: fallbackElapsed,
        costUSD: fallbackResult.costUSD,
        error: fallbackResult.error,
      });

      if (fallbackResult.success) {
        logger.info("✅ Fallback grading succeeded after primary failed", {
          primaryModel: primaryModelId,
          fallbackModel: fallbackModelId,
          elapsedSeconds: fallbackElapsed,
        });

        return {
          success: true,
          content: fallbackResult.content,
          modelUsed: fallbackResult.modelUsed,
          costUSD: fallbackResult.costUSD,
          usage: fallbackResult.usage,
          elapsedSeconds: fallbackElapsed,
          attemptHistory,
          usedFallback: true,
        };
      }
    } else if (!timeoutTriggered && fallbackModelId) {
      // Primary failed before timeout - try fallback sequentially
      if (timeoutId) clearTimeout(timeoutId);

      logger.info("Primary failed before timeout, trying fallback", {
        primaryModel: primaryModelId,
        fallbackModel: fallbackModelId,
      });

      const fallbackResult = await makeGradingApiCall(
        fallbackModelId,
        messages,
        openRouterApiKey,
        webEnabled,
        reasoningEffort
      );
      const fallbackElapsed = Math.round((Date.now() - startTime) / 1000);

      attemptHistory.push({
        model: fallbackModelId,
        source: "fallback_sequential",
        success: fallbackResult.success,
        elapsedSeconds: fallbackElapsed,
        costUSD: fallbackResult.costUSD,
        error: fallbackResult.error,
      });

      if (fallbackResult.success) {
        return {
          success: true,
          content: fallbackResult.content,
          modelUsed: fallbackResult.modelUsed,
          costUSD: fallbackResult.costUSD,
          usage: fallbackResult.usage,
          elapsedSeconds: fallbackElapsed,
          attemptHistory,
          usedFallback: true,
        };
      }
    }

    // All attempts failed
    const totalElapsed = Math.round((Date.now() - startTime) / 1000);
    logger.error("❌ All grading attempts failed", {
      primaryModel: primaryModelId,
      fallbackModel: fallbackModelId,
      attemptHistory,
    });

    return {
      success: false,
      modelUsed: primaryModelId,
      costUSD: 0,
      usage: {},
      elapsedSeconds: totalElapsed,
      attemptHistory,
      usedFallback: false,
      errorSummary: `Grading failed. Primary: ${primaryResult.error}`,
    };
  } catch (error) {
    // Cleanup
    if (timeoutId) clearTimeout(timeoutId);
    primaryController.abort();
    fallbackController.abort();

    const errorMsg = error instanceof Error ? error.message : String(error);
    const totalElapsed = Math.round((Date.now() - startTime) / 1000);

    return {
      success: false,
      modelUsed: primaryModelId,
      costUSD: 0,
      usage: {},
      elapsedSeconds: totalElapsed,
      attemptHistory,
      usedFallback: false,
      errorSummary: `Unexpected error: ${errorMsg}`,
    };
  }
}

/**
 * Execute a batch grading task for N candidates
 * @param {number} graderIdx - Index of the grader
 * @param {any} grader - Grader response object
 * @param {any[]} peerResponses - Array of peer responses to grade
 * @param {number[]} peerIndices - Indices of peers being graded
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {any} messageData - Original user message
 * @param {Map<string, any>} modelCapabilities - Model capabilities
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID for debug messages
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history array
 * @param {boolean} webEnabled - Web grounding enabled
 * @param {string[]} fallbackPool - Pool of fallback models
 * @param {boolean} selfgradeEnabled - Whether self-grading is enabled
 * @return {Promise<any>} Grading result with grades for all candidates
 */
async function executeBatchGradingTask(
  graderIdx: number,
  grader: any,
  peerResponses: any[],
  peerIndices: number[],
  openRouterApiKey: string,
  messageData: any,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  modelCapabilities: Map<string, any>,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  conversationHistory: Array<{role: string; content: string}> = [],
  webEnabled = true,
  fallbackPool: string[] = [],
  selfgradeEnabled = true
) {
  // 🎯 PEER REVIEW PARITY: Use the grader's own settings from initial response
  // This ensures grading uses same reasoning/web grounding as the model used
  // to generate its response, maintaining fairness in peer review
  const graderReasoning = grader.effectiveReasoning || reasoningEffort;
  const graderWebEnabled = grader.webEnabled ?? webEnabled;

  // Convert reasoning to thinking level for Gemini 3+ models
  const thinkingLevel: "low" | "high" | undefined =
      graderReasoning === "low" ? "low" :
        graderReasoning === "high" ? "high" :
          undefined; // "default" means no override

  logger.info("Executing batch grading task", {
    graderIdx,
    graderModel: grader.modelId,
    peerCount: peerResponses.length,
    peerIndices,
    selfgradeEnabled,
    graderReasoning, // Model-specific reasoning
    graderWebEnabled, // Model-specific web grounding
    thinkingLevel,
  });

  // Include self in grading when:
  // - T=2 (always, since 2 is minimum candidates)
  // - selfgradeEnabled is true (system setting)
  const T = peerResponses.length + 1; // Total number of models
  const allResponses = [...peerResponses];
  const allIndices = [...peerIndices];
  const includeSelf = T === 2 || selfgradeEnabled;

  if (includeSelf) {
    // Include grader's own response at a random position
    const selfInsertPosition = Math.floor(
      Math.random() * (allResponses.length + 1)
    );
    allResponses.splice(selfInsertPosition, 0, grader);
    allIndices.splice(selfInsertPosition, 0, graderIdx);
    logger.info("Including self in grading candidates", {
      graderIdx,
      T,
      selfgradeEnabled,
      includeSelf,
    });
  } else {
    logger.info("Excluding self from grading candidates", {
      graderIdx,
      T,
      selfgradeEnabled,
    });
  }

  // Randomize order of candidates (includes self only for T=2)
  const shuffledIndices = [...Array(allResponses.length).keys()];
  for (let i = shuffledIndices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledIndices[i], shuffledIndices[j]] =
      [shuffledIndices[j], shuffledIndices[i]];
  }

  const shuffledCandidates = shuffledIndices.map((i) => allResponses[i]);
  const shuffledCandidateIndices = shuffledIndices.map((i) => allIndices[i]);

  // Find which candidate number corresponds to self (for tracking)
  // For T>2, this will be 0 (not found) since self is not in candidates
  const selfCandidateNum = shuffledCandidateIndices.indexOf(graderIdx) + 1;

  // Build grading prompt with conversation history, current prompt,
  // and candidates
  const gradingPrompt = await buildBatchGradingPrompt(
    db, // Firestore database instance
    conversationHistory, // Full conversation history for context
    messageData.content, // Current prompt
    shuffledCandidates.map((c) => c.content)
  );

  // Messages array only contains the grading task
  // (conversation history is now embedded in the prompt via XML tags)
  const messages = [
    {
      role: "user",
      content: gradingPrompt, // Grading task with full context
    },
  ];

  try {
    logger.info("Preparing grading request", {
      graderIdx,
      graderModel: grader.modelId,
      candidateCount: allResponses.length,
      selfCandidateNum: selfCandidateNum,
      graderWebEnabled, // Use grader's web setting
      graderReasoning, // Use grader's reasoning setting
    });

    // 🔀 ROUTING: Google models with web grounding → Direct Gemini API
    // All other models → OpenRouter
    const isGoogleModel = grader.modelId.startsWith("google/");
    const googleApiKey = process.env.GOOGLE_API_KEY;

    let gradingResponse: string;
    let requestElapsedTime: number;
    let usage: any;
    let gradingCostUSD: number;
    let requestBody: any;
    let actualModel: string;
    let usedFallback = false;
    let provider = "OpenRouter";

    if (isGoogleModel && graderWebEnabled && googleApiKey) {
      // Use centralized fallback for user-selected Gemini model
      logger.info(
        "Routing grading to Gemini with centralized fallback",
        {
          graderIdx,
          graderModel: grader.modelId,
        }
      );

      // Build requestBody for debug logging
      // (Gemini uses different format internally)
      // 🎯 Web grounding and thinking level match grader's initial response settings
      requestBody = {
        model: grader.modelId,
        messages: messages,
        temperature: 0.3,
        maxOutputTokens: 8000,
        ...(graderWebEnabled && {tools: [{googleSearch: {}}]}),
        ...(thinkingLevel && {thinkingLevel}),
      };

      // 🔍 SAVE RAW GRADING API REQUEST (matching OpenRouter format)
      const candidateList = shuffledCandidateIndices
        .map((idx) => `#${idx}`)
        .join(", ");
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: `**Grading API Call** → \`${grader.modelId}\` ` +
            `[Gemini API] (candidates ${candidateList})\n\n` +
            "```json\n" +
            JSON.stringify(requestBody, null, 2) +
            "\n```",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isDebugInfo: true,
          debug: {
            apiCallType: "grading",
            requestBody: requestBody,
            selfCandidateNum: selfCandidateNum,
            provider: "Gemini",
            graderIdx: graderIdx,
            graderWebEnabled,
            graderReasoning,
            ...(thinkingLevel && {thinkingLevel}),
          },
        });

      const requestStartTime = Date.now();

      // 🎯 Grading uses same web grounding and thinking settings as grader used
      const result = await callGeminiWithFallback({
        messages,
        temperature: 0.3,
        maxOutputTokens: 8000,
        tools: graderWebEnabled ? [{googleSearch: {}}] : undefined,
        isCollabogradeRelated: true,
        userSelectedModel: grader.modelId,
        conversationId,
        db,
        debugLabel: "Collabograde Grading",
        thinkingLevel, // Match grader's reasoning setting
        validationFn: (response) => {
          if (!response.content || response.content.trim().length === 0) {
            return {valid: false, error: "Empty grading response"};
          }
          return {valid: true};
        },
      });

      if (!result.success || !result.content) {
        throw new Error(
          result.errorSummary ||
          "Gemini grading failed after all attempts"
        );
      }

      gradingResponse = result.content;
      usage = result.usage || {};
      gradingCostUSD = result.costUSD || 0;
      requestElapsedTime = Math.round((Date.now() - requestStartTime) / 1000);
      actualModel = result.modelUsed || grader.modelId;
      provider = result.provider || "Gemini";
      // Gemini fallback doesn't track usedFallback flag yet
      usedFallback = false;

      logger.info("Gemini grading succeeded with fallback", {
        graderIdx,
        graderModel: grader.modelId,
        actualModel: result.modelUsed,
        provider: result.provider,
        elapsedSeconds: requestElapsedTime,
        costUSD: gradingCostUSD,
        attempts: result.attemptHistory.length,
      });
    } else {
      // Route to OpenRouter with fallback (non-Google or web grounding off)
      logger.info("Routing grading to OpenRouter with fallback", {
        graderIdx,
        graderModel: grader.modelId,
        isGoogleModel,
        graderWebEnabled,
        graderReasoning,
      });

      // Get grader's baseline timing for timeout calculation
      // Default to 30s if not available
      const graderBaseline = grader.elapsedTime || 30;

      // 🔍 SAVE RAW GRADING API REQUEST (for first attempt)
      const candidateList = shuffledCandidateIndices
        .map((idx) => `#${idx}`)
        .join(", ");

      // 🎯 Build requestBody for logging - include grader's settings
      // Add :online suffix for web grounding on OpenRouter
      const targetModelId = graderWebEnabled ?
        `${grader.modelId}:online` : grader.modelId;
      requestBody = {
        model: targetModelId,
        messages: messages,
        stream: false,
        // 🎯 Include reasoning for OpenRouter if grader used it
        ...(graderReasoning === "high" && {reasoning: {effort: "high"}}),
        ...(graderReasoning === "low" && {reasoning: {effort: "low"}}),
      };

      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: `**Grading API Call** → \`${grader.modelId}\` ` +
            "[OpenRouter with Fallback] " +
            `(candidates ${candidateList})\n\n` +
            `**Baseline:** ${graderBaseline}s, ` +
            `**Timeout:** ${graderBaseline + 20}s\n\n` +
            `**Web Grounding:** ${graderWebEnabled ? "✓" : "✗"}\n` +
            `**Reasoning:** ${graderReasoning}\n\n` +
            "```json\n" +
            JSON.stringify(requestBody, null, 2) +
            "\n```",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isDebugInfo: true,
          debug: {
            apiCallType: "grading_with_fallback",
            requestBody: requestBody,
            selfCandidateNum: selfCandidateNum,
            provider: "OpenRouter",
            baselineSeconds: graderBaseline,
            fallbackPoolSize: fallbackPool.length,
            graderWebEnabled,
            graderReasoning,
          },
        });

      // 🎯 Call OpenRouter with fallback using grader's settings
      const result = await callOpenRouterGradingWithFallback(
        grader.modelId,
        graderBaseline,
        messages,
        openRouterApiKey,
        fallbackPool,
        conversationId,
        db,
        graderWebEnabled,
        graderReasoning
      );

      if (!result.success || !result.content) {
        throw new Error(
          result.errorSummary ||
            "OpenRouter grading failed after all attempts"
        );
      }

      gradingResponse = result.content;
      usage = result.usage;
      gradingCostUSD = result.costUSD;
      requestElapsedTime = result.elapsedSeconds;
      actualModel = result.modelUsed;
      usedFallback = result.usedFallback || false;

      logger.info("OpenRouter grading succeeded with fallback", {
        graderIdx,
        graderModel: grader.modelId,
        actualModel: result.modelUsed,
        elapsedSeconds: requestElapsedTime,
        costUSD: gradingCostUSD,
        usedFallback: result.usedFallback,
        attempts: result.attemptHistory.length,
      });
    }

    // Common processing for both Gemini direct and OpenRouter responses
    // Log raw grading response (will be extracted by Gemini)
    logger.info("📝 Raw grading response received", {
      graderIdx,
      graderModel: grader.modelId,
      responseLength: gradingResponse.length,
      preview: gradingResponse.substring(0, 200),
    });

    logger.info("✨ Grading response received (pending extraction)", {
      graderIdx,
      graderModel: grader.modelId,
      candidateIndices: shuffledCandidateIndices,
      selfCandidateNum: selfCandidateNum,
      peerIndices: peerIndices,
      elapsedSeconds: requestElapsedTime,
      usage: usage,
      costUSD: gradingCostUSD,
    });


    const gradingMetadata = {
      graderIdx,
      graderModel: grader.modelId,
      timestamp: new Date(),
      model: actualModel,
      elapsedSeconds: requestElapsedTime,
      usage: {
        prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0,
        total_tokens: usage.total_tokens || 0,
        cached_tokens: extractCacheUsage(usage).cachedTokens,
      },
      costUSD: gradingCostUSD,
      provider,
      candidateIndices: allIndices, // Peers only (T>2) or peers+self (T=2)
      selfCandidateNum: selfCandidateNum, // 0 for T>2, 1-2 for T=2
    };

    return {
      graderIdx,
      candidateIndices: shuffledCandidateIndices, // Shuffled candidates
      originalCandidateIndices: allIndices, // Original order
      selfCandidateNum: selfCandidateNum, // 0 for T>2, 1-N for T=2
      candidateCount: allResponses.length, // Total candidates
      peerIndices: peerIndices, // Backwards compatibility
      metadata: gradingMetadata,
      gradingContent: gradingResponse,
      apiRequestBody: requestBody,
      // Track if fallback grader was used (set in if/else blocks above)
      usedFallback,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    const errorStatus = (error as any)?.response?.status;
    const errorData = (error as any)?.response?.data;

    logger.error("❌ Batch grading task failed", {
      graderIdx,
      graderModel: grader.modelId,
      peerIndices,
      error: errorMsg,
      status: errorStatus,
      errorData,
      stack: error instanceof Error ? error.stack : undefined,
    });

    // 💾 SAVE ERROR TO FIRESTORE for debugging
    try {
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: `❌ **Grading API Call Failed** → \`${grader.modelId}\`\n\n` +
            `**Grader Index**: ${graderIdx}\n` +
            `**Peers Evaluated**: ${peerIndices.join(", ")}\n` +
              `**Error**: ${errorMsg}\n` +
              (errorStatus ? `**Status Code**: ${errorStatus}\n` : "") +
              (errorData ?
                // eslint-disable-next-line max-len
                `**Details**: \`\`\`json\n${JSON.stringify(errorData, null, 2)}\n\`\`\`\n` :
                "") +
              "\n*This grading task failed and was excluded.*",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-error",
          failedModelId: grader.modelId,
          debug: {
            apiCallType: "grading_error",
            graderIdx,
            graderModel: grader.modelId,
            peerIndices,
            error: errorMsg,
            errorStatus,
            errorData,
          },
        });
    } catch (saveError) {
      logger.error("Failed to save grading error to Firestore", {
        graderModel: grader.modelId,
        saveError,
      });
    }

    // Let the caller's fallback-grader logic know what this task was
    if (error && typeof error === "object") {
      (error as any).gradingTaskContext = {graderIdx, peerIndices};
    }
    throw error;
  }
}

/**
 * Extract grades from raw grading response with robust fallback
 * Uses direct Gemini API first, then OpenRouter fallback
 * @param {string} gradingResponse - Raw grading response text
 * @param {number} candidateCount - Number of candidates graded
 * @param {number} graderIdx - Index of the grader model
 * @param {string} graderModel - Model ID of the grader
 * @param {string} conversationId - Conversation ID for saving debug messages
 * @param {any} db - Firestore database instance
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {boolean} isSelfEval - Whether this is self-evaluation extraction
 * @return {Promise<any>} Extracted grades and metadata
 */
async function extractGradesWithGemini(
  gradingResponse: string,
  candidateCount: number,
  graderIdx: number,
  graderModel: string,
  conversationId: string,
  db: any,
  openRouterApiKey: string,
  isSelfEval?: boolean
): Promise<any> {
  // Build extraction prompt
  const extractionPrompt =
    "Extract the grades from this grading response and return ONLY " +
    "a JSON object with no additional text.\n\n" +
    "Required format:\n" +
    "{\"candidate1_grade\": \"A/B/C/D/F\", " +
    "\"candidate2_grade\": \"A/B/C/D/F\", ...}\n\n" +
    `Number of candidates: ${candidateCount}\n\n` +
    `Grading response text:\n${gradingResponse}`;

  // Custom validation function to check for required grade fields
  const validateExtraction = (response: any) => {
    if (!response.content) {
      return {valid: false, error: "No content in response"};
    }

    try {
      // Strip markdown code fences if present (e.g., ```json\n{...}\n```)
      let content = response.content.trim();
      const codeBlockMatch =
        content.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
      if (codeBlockMatch) {
        content = codeBlockMatch[1].trim();
      }

      let gradesObj = JSON.parse(content);
      if (Array.isArray(gradesObj) && gradesObj.length > 0) {
        gradesObj = gradesObj[0];
      }

      // Check for all expected candidate grades
      const expectedGrades = [];
      for (let i = 1; i <= candidateCount; i++) {
        expectedGrades.push(`candidate${i}_grade`);
      }

      const missingGrades = expectedGrades.filter((key) => !gradesObj[key]);
      if (missingGrades.length > 0) {
        return {
          valid: false,
          error: `Missing grades: ${missingGrades.join(", ")}`,
        };
      }

      // Normalize and validate each grade value
      const validGrades = ["A", "B", "C", "D", "F"];
      for (const key of expectedGrades) {
        const rawGrade = gradesObj[key];
        if (typeof rawGrade !== "string") {
          return {
            valid: false,
            error: `Grade ${key} is not a string: ${typeof rawGrade}`,
          };
        }

        // Normalize: trim whitespace, uppercase, and clean modifiers.
        // Models sometimes return "B-", "A+", "B/C" etc. despite the
        // grading prompt requesting only A/B/C/D/F. Strip +/- suffixes
        // and slash-grade suffixes to recover the base letter rather
        // than rejecting an otherwise valid grading response.
        const normalizedGrade = rawGrade.trim().toUpperCase()
          .replace(/[+-]$/, "")
          .replace(/\/[A-F]$/, "");

        // Validate against allowed set
        if (!validGrades.includes(normalizedGrade)) {
          return {
            valid: false,
            error: `Grade ${key} has invalid value: "${rawGrade}" ` +
              `(normalized: "${normalizedGrade}")`,
          };
        }

        // Store normalized value back
        gradesObj[key] = normalizedGrade;
      }

      return {valid: true};
    } catch (parseError) {
      return {
        valid: false,
        error: `JSON parse failed: ${parseError instanceof Error ?
          parseError.message : String(parseError)}`,
      };
    }
  };

  // Use centralized Gemini call service (OTHERS path - housekeeping)
  const result = await callGeminiWithFallback({
    prompt: extractionPrompt,
    temperature: 0,
    responseMimeType: "application/json",
    isCollabogradeRelated: false,
    conversationId,
    db,
    debugLabel: `Grade Extraction${isSelfEval ? " (Self-Eval)" : ""}`,
    validationFn: validateExtraction,
  });

  if (!result.success || !result.content) {
    logger.error("❌ Grade extraction failed after all attempts", {
      graderIdx,
      graderModel,
      errorSummary: result.errorSummary,
    });

    // Save error to conversation
    try {
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: result.errorSummary || "Grade extraction failed",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-error",
          failedModelId: "grade-extraction",
        });
    } catch (saveError) {
      logger.error("Failed to save extraction error", {saveError});
    }

    throw new Error("All grade extraction attempts failed");
  }

  // Parse the successfully validated JSON
  // Strip markdown code fences if present
  // (validation already checked, but content may still have fences)
  let cleanContent = result.content.trim();
  const codeBlockMatch =
    cleanContent.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
  if (codeBlockMatch) {
    cleanContent = codeBlockMatch[1].trim();
  }

  let gradesObj = JSON.parse(cleanContent);
  if (Array.isArray(gradesObj) && gradesObj.length > 0) {
    gradesObj = gradesObj[0];
  }

  logger.info("✅ Grade extraction successful", {
    graderIdx,
    graderModel,
    modelUsed: result.modelUsed,
    provider: result.provider,
    grades: Object.keys(gradesObj),
  });

  return {
    grades: gradesObj,
    extractionContent: result.content,
    metadata: {
      model: result.modelUsed,
      provider: result.provider,
      attemptNumber: result.attemptHistory.length,
      timestamp: new Date(),
      usage: result.usage || {},
      costUSD: result.costUSD || 0,
      elapsedSeconds: 0, // Tracked internally by service
    },
    apiRequestBody: {
      prompt: extractionPrompt,
      temperature: 0,
      responseMimeType: "application/json",
    },
  };
}

/**
 * Generate a conversation title using Gemini based on conversation content
 * Saves API request and response to chat for debugging
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @return {Promise<void>} Promise that resolves when title is updated
 */
async function generateConversationTitleWithGemini(
  conversationId: string,
  db: any
): Promise<void> {
  try {
    logger.info("📝 Generating conversation title", {conversationId});

    // Fetch all messages from the conversation
    const messagesSnapshot = await db
      .collection("conversations")
      .doc(conversationId)
      .collection("messages")
      .orderBy("timestamp", "asc")
      .get();

    // Filter out overwritten messages (edited prompts and their responses)
    const messages = messagesSnapshot.docs
      .map((doc: any) => ({
        id: doc.id,
        ...doc.data(),
      }))
      .filter((msg: any) => !msg.overwritten);

    // Build context from user messages and ionoff responses only
    const contextMessages: Array<{role: string; content: string}> = [];
    for (const message of messages) {
      if (message.role === "user") {
        contextMessages.push({
          role: "user",
          content: message.content,
        });
      } else if (message.isSynthesized === true) {
        contextMessages.push({
          role: "assistant",
          content: message.content,
        });
      }
    }

    // If no messages yet, skip title generation
    if (contextMessages.length === 0) {
      logger.info("No messages yet, skipping title generation");
      return;
    }

    // Build the conversation context string
    let conversationContext = "";
    for (let i = 0; i < contextMessages.length; i++) {
      const msg = contextMessages[i];
      if (msg.role === "user") {
        conversationContext += `User: ${msg.content}\n\n`;
      } else {
        conversationContext += `Assistant: ${msg.content}\n\n`;
      }
    }

    // Build title generation prompt
    const structuredContext = {
      conversation: conversationContext.trim(),
    };

    const titlePrompt =
      "Role: You are a title generator for an AI chatbot interface. Your " +
      "task is to create concise, descriptive titles that will be displayed " +
      "in a sidebar conversation list, helping users quickly identify and " +
      "navigate between different chat sessions.\n\n" +
      "Task: Generate a short, descriptive title (maximum 50 characters) " +
      "that captures the main topic, question, or theme of the conversation " +
      "provided below. The title should be:\n" +
      "• Informative: Clearly convey what the conversation is about\n" +
      "• Concise: Stay within 50 characters\n" +
      "• Natural: Use plain language without technical jargon\n" +
      "• Specific: Avoid generic titles like 'Chat' or 'Conversation'\n\n" +
      "Important: Return ONLY the title text. Do not include quotes, " +
      "formatting, explanations, or any additional text.\n\n" +
      JSON.stringify(structuredContext, null, 2);

    // Use centralized Gemini call service (OTHERS path - housekeeping)
    const result = await callGeminiWithFallback({
      prompt: titlePrompt,
      temperature: 0.3,
      maxOutputTokens: 100,
      isCollabogradeRelated: false,
      conversationId,
      db,
      debugLabel: "Title Generation",
      validationFn: (response) => {
        if (!response.content || response.content.trim().length === 0) {
          return {valid: false, error: "Empty title generated"};
        }
        return {valid: true};
      },
    });

    if (!result.success || !result.content) {
      logger.error("❌ Title generation failed after all attempts", {
        conversationId,
        errorSummary: result.errorSummary,
      });
      return;
    }

    // Clean up the title: remove quotes, truncate to 50 chars
    let cleanTitle = result.content.replace(/^["']|["']$/g, "").trim();
    if (cleanTitle.length > 50) {
      cleanTitle = cleanTitle.substring(0, 47) + "...";
    }

    // Update conversation document with new title
    await db.collection("conversations")
      .doc(conversationId)
      .update({
        title: cleanTitle,
        lastUpdatedAt: new Date(),
      });

    logger.info("✅ Conversation title generated", {
      conversationId,
      title: cleanTitle,
      modelUsed: result.modelUsed,
      provider: result.provider,
    });
  } catch (error) {
    logger.error("❌ Failed to generate conversation title", {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    // Don't throw - title generation is non-critical
  }
}

/**
 * Build unified grading prompt for all T values (T >= 2)
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Full conversation history
 * @param {string} currentPrompt - The current user prompt being evaluated
 * @param {string[]} candidateContents - Array of all candidate responses
 * @return {Promise<string>} Unified grading prompt
 */
async function buildBatchGradingPrompt(
  db: any,
  conversationHistory: Array<{role: string; content: string}>,
  currentPrompt: string,
  candidateContents: string[]
): Promise<string> {
  // Context block: prior history (current prompt excluded) + current prompt.
  const contextBlock = buildContextBlock(
    conversationHistory.slice(0, -1),
    currentPrompt
  );

  // Build candidates array for JSON (only this stays as JSON)
  // Trim whitespace and validate content to prevent empty candidates
  const candidates = candidateContents.map((content, idx) => {
    const trimmedContent = (content || "").trim();
    if (!trimmedContent) {
      logger.warn("Empty candidate content detected in grading", {
        candidateIndex: idx,
        originalContent: JSON.stringify(content),
      });
    }
    return {
      id: idx + 1,
      candidate: trimmedContent || "[Empty response]",
    };
  });

  const candidatesJson = JSON.stringify({candidates}, null, 2);

  // Fetch prompt template from Firestore (v3 - consistent structure)
  const templateResult = await fetchOrchestrationPrompt(db, "grading");
  const template = typeof templateResult === "string" ?
    templateResult : templateResult[0].template;

  // Replace template placeholders
  return template
    .replace("{contextBlock}", contextBlock)
    .replace("{candidatesJson}", candidatesJson);
}

// All T=1 specific functions removed - now using unified parallel workflow
// buildT2SelfGradingPrompt removed - now using unified buildBatchGradingPrompt

/**
 * Execute T=2 self-grading task where each model grades itself + peer
 * @param {number} graderIdx - Index of the grading model
 * @param {any} grader - Grader response object
 * @param {any} peerResponse - Peer response object
 * @param {number} peerIdx - Index of the peer
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {any} messageData - Original user message data
 * @param {any} modelCapabilities - Model capabilities map
 * @param {string} reasoningEffort - Reasoning effort level
 * @param {string} conversationId - Conversation ID
 * @param {any} db - Firestore database instance
 * @param {Array} conversationHistory - Conversation history array
 * @param {boolean} webEnabled - Web grounding enabled
 * @return {Promise<any>} Grading task result
 */
async function executeT2SelfGradingTask(
  graderIdx: number,
  grader: any,
  peerResponse: any,
  peerIdx: number,
  openRouterApiKey: string,
  messageData: any,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  modelCapabilities: Map<string, any>,
  reasoningEffort: "default" | "low" | "high",
  conversationId: string,
  db: any,
  conversationHistory: Array<{role: string; content: string}> = [],
  webEnabled = true
) {
  // Convert reasoningEffort to thinking level for Gemini 3+ models
  // This matches the user's initial prompt settings exactly
  const thinkingLevel: "low" | "high" | undefined =
      reasoningEffort === "low" ? "low" :
        reasoningEffort === "high" ? "high" :
          undefined; // "default" means no override
  logger.info("Executing T=2 self-grading task", {
    graderIdx,
    graderModel: grader.modelId,
    peerIdx,
    peerModel: peerResponse.modelId,
  });

  // Randomize order: grader's own response appears as Candidate 1 or 2
  const randomOrder = Math.random() < 0.5;
  const candidates = randomOrder ?
    [grader.content, peerResponse.content] :
    [peerResponse.content, grader.content];

  // Track candidate indices in randomized order
  const candidateIndices = randomOrder ?
    [graderIdx, peerIdx] :
    [peerIdx, graderIdx];

  // Track which candidate is self vs peer
  const selfCandidateNum = randomOrder ? 1 : 2;
  const peerCandidateNum = randomOrder ? 2 : 1;

  // Build T=2 grading prompt using unified function
  const gradingPrompt = await buildBatchGradingPrompt(
    db, // Firestore database instance
    conversationHistory, // Full conversation history for context
    messageData.content, // Current prompt
    candidates
  );

  // Messages array only contains the grading task
  // (conversation history is now embedded in the prompt via XML tags)
  const messages = [
    {
      role: "user",
      content: gradingPrompt, // Grading task with full context
    },
  ];

  try {
    logger.info("Preparing T=2 self-grading request", {
      graderIdx,
      graderModel: grader.modelId,
      selfCandidateNum,
      peerCandidateNum,
      webEnabled,
    });

    // 🔀 ROUTING: Google models with web grounding → Direct Gemini API
    // All other models → OpenRouter
    const isGoogleModel = grader.modelId.startsWith("google/");
    const googleApiKey = process.env.GOOGLE_API_KEY;

    let gradingContent: string;
    let usage: any;
    let costUSD: number;
    let elapsedSeconds: number;
    let apiRequestBody: any;

    if (isGoogleModel && webEnabled && googleApiKey) {
      // Route to direct Gemini API with native grounding
      logger.info(
        "Routing T=2 self-grading to direct Gemini API with native grounding",
        {
          graderIdx,
          graderModel: grader.modelId,
        }
      );

      const requestStartTime = Date.now();

      // For consistency, create a request body representation
      // Web grounding matches user's initial prompt settings
      apiRequestBody = {
        model: grader.modelId,
        messages: messages,
        ...(webEnabled && {tools: [{googleSearch: {}}]}),
        ...(thinkingLevel && {thinkingLevel}), // Include for logging
      };

      // Save debug message for direct API call
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: `**T=2 Self-Grading API Call** → \`${grader.modelId}\` ` +
            "[Direct Gemini API] (self as Candidate " +
            `${selfCandidateNum}, peer as Candidate ${peerCandidateNum})\n\n` +
            "```json\n" +
            JSON.stringify(apiRequestBody, null, 2) +
            "\n```",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isDebugInfo: true,
          debug: {
            apiCallType: "t2_self_grading_gemini_direct",
            selfCandidateNum: selfCandidateNum,
            peerCandidateNum: peerCandidateNum,
            provider: "Gemini",
            webEnabled, // Track web grounding setting
            ...(thinkingLevel && {thinkingLevel}), // Track thinking level setting
          },
        });

      // 🎯 FIX: Use callGeminiWithFallback for proper same-model OpenRouter
      // retry before falling back to a different model
      // Web grounding and thinking level match user's initial prompt settings
      const geminiResult = await callGeminiWithFallback({
        messages: messages,
        tools: webEnabled ? [{googleSearch: {}}] : undefined, // Match initial prompt setting
        isCollabogradeRelated: true,
        userSelectedModel: grader.modelId,
        conversationId,
        db,
        debugLabel: `T=2 Self-Grading (grader ${graderIdx})`,
        googleApiKey,
        openRouterApiKey,
        skipFirestoreLogging: true, // Already logged above
        thinkingLevel, // Match initial prompt reasoning setting
        validationFn: (response) => {
          if (!response.content || response.content.trim().length === 0) {
            return {valid: false, error: "Empty grading response"};
          }
          return {valid: true};
        },
      });

      if (!geminiResult.success || !geminiResult.content) {
        throw new Error(
          geminiResult.errorSummary ||
          "All Gemini fallback attempts failed for T=2 self-grading"
        );
      }

      gradingContent = geminiResult.content;
      usage = geminiResult.usage;
      costUSD = geminiResult.costUSD || 0;
      elapsedSeconds = Math.round((Date.now() - requestStartTime) / 1000);

      logger.info("T=2 self-grading succeeded", {
        graderIdx,
        graderModel: grader.modelId,
        provider: geminiResult.provider,
        elapsedSeconds,
        costUSD,
        usedFallback: geminiResult.attemptHistory.length > 1,
      });
    } else {
      // Route to OpenRouter (non-Google or web grounding off)
      logger.info("Routing T=2 self-grading to OpenRouter", {
        graderIdx,
        graderModel: grader.modelId,
        isGoogleModel,
        webEnabled,
      });

      // Append :online for non-Google models with web grounding
      let targetModelId = grader.modelId;
      if (webEnabled && !isGoogleModel) {
        targetModelId = `${grader.modelId}:online`;
        logger.info("Appending :online suffix for T=2 self-grading", {
          graderModel: grader.modelId,
          targetModelId,
        });
      }

      apiRequestBody = {
        model: targetModelId,
        messages: messages,
        stream: false,
        // Capture reasoning tokens (we pay for them!)
        // Request usage accounting for authoritative cost.
        usage: {include: true},
      };

      // 🔍 SAVE RAW T=2 GRADING API REQUEST
      await db.collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: `**T=2 Self-Grading API Call** → \`${targetModelId}\` ` +
            `[OpenRouter] (self as Candidate ${selfCandidateNum}, peer as ` +
            `Candidate ${peerCandidateNum})\n\n` +
            "```json\n" +
            JSON.stringify(apiRequestBody, null, 2) +
            "\n```",
          timestamp: new Date(),
          costUSD: 0,
          isSynthesized: false,
          modelUsed: "ionoff-debug",
          isDebugInfo: true,
          debug: {
            apiCallType: "t2_self_grading",
            requestBody: apiRequestBody,
            provider: "OpenRouter",
          },
        });

      const requestStartTime = Date.now();
      const response = await axios.post(
        "https://openrouter.ai/api/v1/chat/completions",
        apiRequestBody,
        {
          headers: {
            "Authorization": `Bearer ${openRouterApiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://ionoff.app",
            "X-Title": "ionoff",
          },
          timeout: 180000, // 3 minute timeout
        }
      );

      elapsedSeconds = Math.round((Date.now() - requestStartTime) / 1000);

      if (
        !response.data?.choices ||
        response.data.choices.length === 0 ||
        !response.data.choices[0].message?.content
      ) {
        throw new Error("Invalid T=2 grading response from OpenRouter");
      }

      gradingContent = response.data.choices[0].message.content;
      usage = response.data.usage;

      // Use OpenRouter's reported cost directly (authoritative)
      costUSD = usage?.cost || 0;

      logger.info("OpenRouter T=2 self-grading succeeded", {
        graderIdx,
        graderModel: grader.modelId,
        targetModelId,
        elapsedSeconds,
        costUSD,
        promptTokens: usage?.prompt_tokens,
        completionTokens: usage?.completion_tokens,
      });
    }

    // Common processing for both Gemini direct and OpenRouter responses
    logger.info("T=2 self-grading completed", {
      graderIdx,
      graderModel: grader.modelId,
      elapsedSeconds,
      costUSD,
    });

    // Map candidate numbers back to response indices
    const extractedGrades: any = {};
    extractedGrades[graderIdx] = `candidate${selfCandidateNum}_grade`;
    extractedGrades[peerIdx] = `candidate${peerCandidateNum}_grade`;

    return {
      graderIdx,
      candidateIndices: candidateIndices, // Shuffled order (self + peer)
      originalCandidateIndices: [graderIdx, peerIdx], // Original order
      selfCandidateNum: selfCandidateNum,
      candidateCount: 2, // Always 2 for T=2
      peerIndices: [peerIdx], // Keep for backwards compatibility
      extractedGrades,
      gradingContent,
      peerCandidateNum,
      apiRequestBody: apiRequestBody,
      metadata: {
        model: grader.modelId,
        graderIdx: graderIdx,
        graderModel: grader.modelId,
        usage,
        costUSD,
        elapsedSeconds,
        candidateIndices: candidateIndices, // Match executeBatchGradingTask
        selfCandidateNum: selfCandidateNum,
        timestamp: new Date(),
      },
    };
  } catch (error) {
    logger.error("T=2 self-grading task failed", {
      graderIdx,
      graderModel: grader.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Collect grading results into a matrix and metadata (batch grading format)
 * @param {PromiseSettledResult<any>[]} results - Grading task results
 * @param {number} responseCount - Total number of responses
 * @return {object} Object containing gradingMatrix and gradingApiCalls
 */
function collectGradingResults(
  results: PromiseSettledResult<any>[],
  responseCount: number
): {
  gradingMatrix: Map<number, Map<number, string[]>>;
  gradingApiCalls: Array<any>;
} {
  // Store grades as arrays to handle test-retest (multiple grades per peer)
  const gradingMatrix: Map<number, Map<number, string[]>> = new Map();
  const gradingApiCalls: Array<any> = [];

  // Initialize matrix
  for (let i = 0; i < responseCount; i++) {
    gradingMatrix.set(i, new Map());
  }

  // Collect grades from batch results
  let successfulGrades = 0;
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled" && result.value) {
      const {
        graderIdx,
        peerIndices,
        extractedGrades,
        metadata,
      } = result.value;
      const graderMap = gradingMatrix.get(graderIdx);
      if (!graderMap) continue;

      // Store all grades from this batch (extracted by Gemini)
      if (Array.isArray(peerIndices) && extractedGrades) {
        logger.info("Storing grades in matrix", {
          graderIdx,
          peerIndices,
          extractedGrades,
          taskIndex: i,
        });
        for (const peerIdx of peerIndices) {
          if (extractedGrades[peerIdx]) {
            // Append to array to handle test-retest (same peer graded twice)
            const existingGrades = graderMap.get(peerIdx) || [];
            existingGrades.push(extractedGrades[peerIdx]);
            graderMap.set(peerIdx, existingGrades);
            successfulGrades++;
            logger.info("Grade stored", {
              graderIdx,
              peerIdx,
              grade: extractedGrades[peerIdx],
              isTestRetest: existingGrades.length > 1,
              allGrades: existingGrades,
            });
          } else {
            logger.warn("Grade missing for peer", {
              graderIdx,
              peerIdx,
              availableKeys: Object.keys(extractedGrades),
            });
          }
        }
      } else {
        logger.warn("Skipping grade storage", {
          graderIdx,
          hasPeerIndices: Array.isArray(peerIndices),
          hasExtractedGrades: !!extractedGrades,
          peerIndices,
          taskIndex: i,
        });
      }

      // Store API call metadata
      if (metadata) {
        gradingApiCalls.push({
          graderIdx,
          ...metadata,
        });
      }
    } else {
      logger.warn("Grading task failed", {
        taskIndex: i,
        error: result.status === "rejected" ? result.reason : "Unknown error",
      });
    }
  }

  logger.info("Grading results collected", {
    totalTasks: results.length,
    successfulGrades,
    expectedGrades: responseCount * (responseCount - 1),
    apiCallsCollected: gradingApiCalls.length,
  });

  return {gradingMatrix, gradingApiCalls};
}

// NOTE: No longer used in main flow (local-first architecture)
// but kept for potential future use or debugging
/**
 * Calculate median grades and rank responses
 * Uses shared grading algorithms (alphabetical ordering, no numeric conversion)
 * @param {any[]} responses - Original responses
 * @param {Map<number, Map<number, string[]>>} gradingMatrix - Grading matrix
 * @param {any[]} gradingResults - Grading task results (for usedFallback)
 * @return {any[]} Ranked responses with median grades
 */
export async function calculateMedianGradesAndRank(
  responses: any[],
  gradingMatrix: Map<number, Map<number, string[]>>,
  gradingResults: any[] = []
): Promise<any[]> {
  // Load K3 rankings for comparison
  const gradeRankings = await getGradeRankings();

  // Calculate median grade for each response
  const responsesWithGrades = responses.map((resp, idx) => {
    const gradesReceived: Array<{
      grade: string;
      graderModelId: string;
      isTestRetest: boolean;
      usedFallback?: boolean;
    }> = [];

    // Collect all grades received from other models
    for (let graderIdx = 0; graderIdx < responses.length; graderIdx++) {
      if (graderIdx === idx) continue; // Skip self

      const graderMap = gradingMatrix.get(graderIdx);
      if (graderMap && graderMap.has(idx)) {
        const gradesArray = graderMap.get(idx);
        if (gradesArray && gradesArray.length > 0) {
          const graderModelId = responses[graderIdx]?.modelId ||
            `model_${graderIdx}`;

          // Get usedFallback flag from grading result
          // Note: gradingResults array may not align with graderIdx
          // so we default to false if not found
          const usedFallback = gradingResults[graderIdx]?.usedFallback || false;

          // If test-retest, calculate median using shared algorithm
          if (gradesArray.length > 1) {
            const testRetestGrade = calculateMedianFromGrades(gradesArray);
            gradesReceived.push({
              grade: testRetestGrade,
              graderModelId,
              isTestRetest: true,
              usedFallback,
            });
            logger.info("Test-retest median calculated", {
              graderIdx,
              peerIdx: idx,
              testRetestGrades: gradesArray,
              resolvedGrade: testRetestGrade,
            });
          } else {
            // Single grade, use as-is
            gradesReceived.push({
              grade: gradesArray[0],
              graderModelId,
              isTestRetest: false,
              usedFallback,
            });
          }
        }
      }
    }

    // Extract just the grade strings for median calculation
    const gradeStrings = gradesReceived.map((g) => g.grade);

    // Calculate median using shared algorithm (alphabetical ordering)
    const medianGrade = calculateMedianFromGrades(gradeStrings);

    // Build grade counts for Balinski gauge tie-breaking
    const gradeCounts = buildGradeCounts(gradeStrings);

    return {
      ...resp,
      originalIndex: idx,
      gradesReceived,
      medianGrade,
      gradeCounts, // For Balinski gauge tie-breaking
    };
  });

  // Sort using Balinski gauge cascade: median → gauge → original index
  responsesWithGrades.sort((a, b) => {
    const comparison = compareResponsesByGrades(a, b, gradeRankings);
    if (comparison !== 0) {
      return -comparison; // Negate for descending (best first)
    }
    // Final tie-breaker: original index (arrival order)
    return a.originalIndex - b.originalIndex;
  });

  // Add rank
  responsesWithGrades.forEach((resp, idx) => {
    resp.rank = idx + 1;
  });

  logger.info("Ranking completed", {
    rankings: responsesWithGrades.map((r) => ({
      rank: r.rank,
      modelId: r.modelId,
      medianGrade: r.medianGrade,
      gradeCounts: r.gradeCounts,
      gradesReceived: r.gradesReceived,
    })),
  });

  return responsesWithGrades;
}

/**
 * Build request body with reasoning configuration
 * Note: Web grounding is now controlled via prompt content, not :online suffix
 * @param {string} modelId - Model ID to query
 * @param {Map<string, any>} modelCapabilities - Model capabilities map
 * @param {any} messageData - User message data
 * @param {string} reasoningEffort - Reasoning effort level from conversation
 * @param {Array} conversationHistory - Conversation history array
 * @param {boolean} webEnabled - Legacy parameter (not used)
 * @return {Promise<any>} Request body for OpenRouter API
 */
async function buildRequestBody(
  modelId: string,
  modelCapabilities: Map<string, any>,
  messageData: any,
  reasoningEffort: "default" | "low" | "high" = "default",
  conversationHistory: Array<{role: string; content: string}> = [],
  webEnabled = true
): Promise<any> {
  // Capture ALL tokens including reasoning (we pay for them!)
  // Reasoning will be stored separately and stripped from UI display

  // Get model-specific reasoning requirement from capabilities
  const modelCap = modelCapabilities.get(modelId);
  const modelReasoningEffort = modelCap?.defaultReasoningEffort;

  logger.info("Model configuration", {
    modelId,
    webEnabled,
    captureReasoning: true,
    userReasoningEffort: reasoningEffort,
    modelReasoningEffort,
  });

  // Web grounding via :online suffix for non-Google models
  // Google models will be routed to direct API with native grounding
  const isGoogleModel = modelId.startsWith("google/");
  let targetModelId = modelId;

  if (webEnabled && !isGoogleModel) {
    // Append :online for OpenAI, Anthropic, and other non-Google models
    targetModelId = `${modelId}:online`;
    logger.info("Appending :online suffix for web grounding", {
      modelId,
      targetModelId,
    });
  }

  // Use conversation history directly (current message already included)
  // fetchConversationHistory is called AFTER current message is saved
  const requestBody: any = {
    model: targetModelId, // May include :online suffix for web grounding
    messages: toChatMessages(conversationHistory),
    stream: false,
    // NOT excluding reasoning - capture all tokens we pay for
    // Request usage accounting so OpenRouter returns the authoritative
    // usage.cost (includes :online web surcharges) instead of omitting it.
    usage: {include: true},
  };

  // Add reasoning_effort parameter based on frontend-parsed value
  // Frontend extracts "(high)" or "(low)" from AA model names
  // and combines with user slider setting before sending to backend
  if (reasoningEffort === "high") {
    requestBody.reasoning_effort = "high";
    logger.info("Setting reasoning_effort to high", {
      modelId,
      source: "frontend_effective_reasoning",
    });
  } else if (reasoningEffort === "low") {
    requestBody.reasoning_effort = "low";
    logger.info("Setting reasoning_effort to low", {
      modelId,
      source: "frontend_effective_reasoning",
    });
  }
  // If reasoningEffort is "default", don't add reasoning_effort parameter

  return requestBody;
}
// T=1 workflow has been removed - all T values now use unified parallel queries

// Cloud Function to get top models from Artificial Analysis
export const getTopModels = onHttpRequest(async (req, res) => {
  // Set CORS headers
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

  // Handle preflight requests
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }

  if (req.method !== "GET") {
    res.status(405).send("Method Not Allowed");
    return;
  }

  try {
    const targetCount = parseInt(req.query.targetCount as string) || 2;
    const db = getFirestore();

    logger.info("Fetching top models from Firestore", {
      targetCount,
    });

    // Query Firestore for stored top models from consolidated structure
    const modelListsDoc = await db.collection("system")
      .doc("modelLists")
      .get();

    if (!modelListsDoc.exists) {
      logger.warn("Model lists not found in Firestore");
      throw new Error(
        "Top models not yet initialized. Please run updateTopModels first."
      );
    }

    const modelListsData = modelListsDoc.data();
    const topModelsData = modelListsData?.top;
    const allModels = topModelsData?.models || [];

    // Filter out unhealthy models (>= 3 failures in last hour)
    const healthyModels = await filterHealthyModels(allModels);

    // Select top N models based on targetCount from healthy models
    const selectedModels = healthyModels.slice(0, targetCount);

    const filteredCount = allModels.length - healthyModels.length;
    logger.info("Retrieved top models from Firestore", {
      requestedCount: targetCount,
      selectedCount: selectedModels.length,
      totalAvailable: allModels.length,
      healthyModels: healthyModels.length,
      filteredUnhealthy: filteredCount,
      models: selectedModels.map((m: any) => ({
        name: m.name,
        creator: m.modelCreator,
        intelligenceIndex: m.intelligenceIndex,
      })),
    });

    res.status(200).json({
      success: true,
      models: selectedModels,
      targetCount,
      totalAvailable: allModels.length,
      healthyModels: healthyModels.length,
      filteredUnhealthy: filteredCount,
    });
  } catch (error) {
    logger.error("Error fetching top models", {
      error: error instanceof Error ? error.message : String(error),
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to fetch models",
    });
  }
});

/**
 * Test if an OpenRouter model actually works with a minimal test prompt
 * @param {string} modelId - OpenRouter model ID to test
 * @param {string} apiKey - OpenRouter API key
 * @param {any} aaModel - Artificial Analysis model data (optional)
 * @param {any} db - Firestore database instance (optional)
 * @return {Promise<boolean>} True if model works, false otherwise
 */
/**
 * Fetch every model from the Artificial Analysis V2 language-model API.
 *
 * The legacy /api/v2/data/llms/models endpoint was retired on 2026-11-04
 * (it now returns 410), which silently froze the intelligence, balanced and
 * speed rosters. The replacement free-tier endpoint is paginated (200 per
 * page) and moves speed into performance_v3, so this helper walks every page
 * and flattens each model back into the legacy shape the roster code reads:
 * top-level median_output_tokens_per_second / median_time_to_first_token_seconds
 * and pricing.price_1m_blended_3_to_1. The deprecated `performance` block goes
 * null on 2026-12-10, so performance_v3 is preferred and `performance` is
 * only a fallback. Free tier: 100 requests per 24 h; each call here uses one
 * request per page (about 4 today).
 * @param {string} aaKey - Artificial Analysis API key
 * @return {Promise<any[]>} All models, normalized to the legacy field names
 */
async function fetchAllAAModels(aaKey: string): Promise<any[]> {
  const MAX_PAGES = 20;
  const models: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await axios.get(
      "https://artificialanalysis.ai/api/v2/language/models/free",
      {
        headers: {"x-api-key": aaKey},
        params: {page},
        timeout: 60000,
      }
    );
    const pageData = Array.isArray(response.data?.data) ?
      response.data.data : [];
    models.push(...pageData);
    if (!response.data?.pagination?.has_more || pageData.length === 0) break;
  }

  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;

  return models.map((m: any) => {
    const v3 = m.performance_v3 || {};
    const legacy = m.performance || {};
    const pricing = {...(m.pricing || {})};
    const input = num(pricing.price_1m_input_tokens);
    const output = num(pricing.price_1m_output_tokens);
    if (num(pricing.price_1m_blended_3_to_1) === null &&
        input !== null && output !== null) {
      pricing.price_1m_blended_3_to_1 = (3 * input + output) / 4;
    }
    return {
      ...m,
      model_creator: m.model_creator || {name: "Unknown"},
      evaluations: m.evaluations || {},
      pricing,
      median_output_tokens_per_second:
        num(v3.mean_output_tokens_per_second) ??
        num(legacy.median_output_tokens_per_second),
      median_time_to_first_token_seconds:
        num(v3.mean_time_to_first_token_seconds) ??
        num(legacy.median_time_to_first_token_seconds),
    };
  });
}

/**
 * Check cache for existing AA -> OpenRouter match
 * @param {any} db - Firestore database instance
 * @param {string} aaModelId - Artificial Analysis model ID
 * @param {string} aaModelName - Artificial Analysis model name
 * @return {Promise<string | null>} OpenRouter ID if found, null otherwise
 */
async function getCachedMatch(
  db: any,
  aaModelId: string,
  aaModelName: string
): Promise<string | null> {
  try {
    // Normalize model name for cache key (remove special chars, lowercase)
    const cacheKey = aaModelId || aaModelName.toLowerCase()
      .replace(/[^a-z0-9]/g, "_")
      .substring(0, 100);

    const matchDoc = await db.collection("system")
      .doc("modelMatches")
      .collection("aaToOpenrouter")
      .doc(cacheKey)
      .get();

    if (matchDoc.exists) {
      const data = matchDoc.data();
      // Match relationships are stable - no expiration needed
      // We'll validate availability separately if needed
      logger.info("✅ Found cached match", {
        aaModelName,
        openrouterId: data.openrouterId,
      });
      return data.openrouterId;
    }

    return null;
  } catch (error) {
    logger.warn("Error checking cache", {
      aaModelName,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Extract release date from AA model data
 * @param {any} aaModel - AA model object
 * @return {string | null} ISO date string or null
 */
function getReleaseDateFromAA(aaModel: any): string | null {
  // Check various possible date fields
  if (aaModel.release_date) {
    return new Date(aaModel.release_date).toISOString();
  }
  if (aaModel.published_at) {
    return new Date(aaModel.published_at).toISOString();
  }
  if (aaModel.created_at) {
    return new Date(aaModel.created_at).toISOString();
  }
  if (aaModel.date_published) {
    return new Date(aaModel.date_published).toISOString();
  }
  return null;
}

/**
 * Extract release date from OpenRouter model data
 * @param {any} orModel - OpenRouter model object
 * @return {string | null} ISO date string or null
 */
function getReleaseDateFromOpenRouter(orModel: any): string | null {
  // Check the 'created' field (OpenRouter uses Unix timestamp in seconds)
  if (orModel.created) {
    // OpenRouter 'created' is a Unix timestamp in seconds
    // Convert to milliseconds for JavaScript Date
    return new Date(orModel.created * 1000).toISOString();
  }
  // Check other possible date fields
  if (orModel.created_at) {
    // If created_at exists, check if it's a timestamp or a date string
    if (typeof orModel.created_at === "number") {
      // Unix timestamp - check if seconds or milliseconds
      return new Date(
        orModel.created_at < 1e10 ?
          orModel.created_at * 1000 :
          orModel.created_at
      ).toISOString();
    }
    return new Date(orModel.created_at).toISOString();
  }
  if (orModel.release_date) {
    return new Date(orModel.release_date).toISOString();
  }
  if (orModel.published_at) {
    return new Date(orModel.published_at).toISOString();
  }
  // Some models have dates in their names (e.g., "gpt-4o-2024-05-13")
  const dateMatch = orModel.name?.match(/(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    return new Date(dateMatch[1]).toISOString();
  }
  // Also check in id
  const idDateMatch = orModel.id?.match(/(\d{4}-\d{2}-\d{2})/);
  if (idDateMatch) {
    return new Date(idDateMatch[1]).toISOString();
  }
  return null;
}

/**
 * Store a match between AA and OpenRouter models
 * @param {any} db - Firestore database instance
 * @param {any} aaModel - AA model data
 * @param {string} openrouterId - OpenRouter model ID
 * @param {string} matchMethod - Method used to match (gemini or name-based)
 * @param {any} orModelData - OpenRouter model data (optional)
 * @return {Promise<void>} Promise that resolves when complete
 */
async function storeMatch(
  db: any,
  aaModel: any,
  openrouterId: string,
  matchMethod: "gemini" | "name-based",
  orModelData?: any
): Promise<void> {
  try {
    const cacheKey = aaModel.id || aaModel.name.toLowerCase()
      .replace(/[^a-z0-9]/g, "_")
      .substring(0, 100);

    // Try to get release date from AA first, then OpenRouter
    let modelReleaseDate: string | null = getReleaseDateFromAA(aaModel);
    let releaseDateSource: string | null = modelReleaseDate ? "aa" : null;

    if (!modelReleaseDate && orModelData) {
      modelReleaseDate = getReleaseDateFromOpenRouter(orModelData);
      releaseDateSource = modelReleaseDate ? "openrouter" : null;
    }

    const matchData = {
      aaModelId: aaModel.id,
      aaModelName: aaModel.name,
      aaCreator: aaModel.model_creator?.name,
      openrouterId: openrouterId.toLowerCase(),
      matchedAt: new Date(),
      matchedBy: matchMethod,
      intelligenceIndex: aaModel.evaluations
        ?.artificial_analysis_intelligence_index || null,
      speedTokensPerSec: aaModel.median_output_tokens_per_second || null,
      modelReleaseDate: modelReleaseDate || null,
      releaseDateSource: releaseDateSource || null,
    };

    // Store forward mapping (AA -> OpenRouter)
    await db.collection("system")
      .doc("modelMatches")
      .collection("aaToOpenrouter")
      .doc(cacheKey)
      .set(matchData);

    // Store reverse mapping (OpenRouter -> AA)
    const openrouterKey = openrouterId.toLowerCase()
      .replace(/[^a-z0-9]/g, "_");
    await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .doc(openrouterKey)
      .set({
        openrouterId: openrouterId.toLowerCase(),
        aaModelId: aaModel.id,
        aaModelName: aaModel.name,
        aaCreator: aaModel.model_creator?.name,
        intelligenceIndex: aaModel.evaluations
          ?.artificial_analysis_intelligence_index || null,
        speedTokensPerSec: aaModel.median_output_tokens_per_second || null,
        matchedAt: new Date(),
        matchedBy: matchMethod,
        modelReleaseDate: modelReleaseDate || null,
        releaseDateSource: releaseDateSource || null,
      });

    logger.info("💾 Stored match in cache", {
      aaModelName: aaModel.name,
      openrouterId,
      matchMethod,
      modelReleaseDate,
      releaseDateSource,
    });
  } catch (error) {
    logger.warn("Error storing match in cache", {
      aaModelName: aaModel.name,
      openrouterId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Store a "no match" result for an AA model in Firestore
 * This allows tracking which models explicitly returned "no reasonable match"
 * @param {any} db - Firestore database instance
 * @param {any} aaModel - Artificial Analysis model object
 * @param {string} responseText - The exact response text from Gemini
 * @return {Promise<void>}
 */
async function storeNoMatch(
  db: any,
  aaModel: any,
  responseText: string
): Promise<void> {
  try {
    const cacheKey = aaModel.id || aaModel.name.toLowerCase()
      .replace(/[^a-z0-9]/g, "_")
      .substring(0, 100);

    const noMatchData = {
      aaModelId: aaModel.id,
      aaModelName: aaModel.name,
      aaCreator: aaModel.model_creator?.name,
      responseText: responseText,
      checkedAt: new Date(),
      intelligenceIndex: aaModel.evaluations
        ?.artificial_analysis_intelligence_index || null,
    };

    // Store in noMatch collection
    await db.collection("system")
      .doc("modelMatches")
      .collection("noMatch")
      .doc(cacheKey)
      .set(noMatchData);

    logger.info("💾 Stored no match in cache", {
      aaModelName: aaModel.name,
      aaModelId: aaModel.id,
      responseText,
    });
  } catch (error) {
    logger.warn("Error storing no match in cache", {
      aaModelName: aaModel.name,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Get cached AA model info from OpenRouter ID (reverse lookup)
 * @param {any} db - Firestore database instance
 * @param {string} openrouterId - OpenRouter model ID
 * @return {Promise<any | null>} AA model info if found, null otherwise
 */
async function getCachedReverseMatch(
  db: any,
  openrouterId: string
): Promise<any | null> {
  try {
    const openrouterKey = openrouterId.toLowerCase()
      .replace(/[^a-z0-9]/g, "_");

    const matchDoc = await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .doc(openrouterKey)
      .get();

    if (matchDoc.exists) {
      const data = matchDoc.data();
      // Match relationships are stable - no expiration needed
      logger.info("✅ Found cached reverse match", {
        openrouterId,
        aaModelName: data.aaModelName,
        intelligenceIndex: data.intelligenceIndex,
      });
      return data;
    }

    return null;
  } catch (error) {
    logger.warn("Error checking reverse cache", {
      openrouterId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Validate that an OpenRouter model actually works
 * @param {string} modelId - OpenRouter model ID
 * @param {string} apiKey - OpenRouter API key
 * @param {any} aaModel - Artificial Analysis model object (optional)
 * @param {any} db - Firestore database instance (optional)
 * @return {Promise<boolean>} True if model works, false otherwise
 */
async function validateOpenRouterModel(
  modelId: string,
  apiKey: string,
  aaModel?: any,
  db?: any
): Promise<boolean> {
  try {
    logger.info("Testing OpenRouter model", {modelId});

    // Build request body based on model's reasoning requirements
    const requestBody: any = {
      model: modelId, // Use base model ID without suffixes
      messages: [
        {
          role: "user",
          content: "Output one word, nothing more, nothing less.",
        },
      ],
      // No max_tokens limit - let model complete naturally
      stream: false,
      // NOT excluding reasoning - capture all tokens we pay for
    };

    // Add reasoning_effort if model has high reasoning in AA name
    // This validation logic mirrors what frontend now does for production
    if (aaModel?.name && /\(high\)/i.test(aaModel.name)) {
      requestBody.reasoning_effort = "high";
      logger.info("Setting reasoning_effort to high for validation", {
        modelId,
        aaModelName: aaModel?.name,
        source: "aa_name_parse",
      });
    }

    // IMPORTANT: Test with exact production configuration
    // - Capture reasoning tokens (we pay for them!)
    // - Use simple, cheap test prompt
    const response = await axios.post(
      "https://openrouter.ai/api/v1/chat/completions",
      requestBody,
      {
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://ionoff.app",
          "X-Title": "ionoff",
        },
        timeout: 30000, // 30 second timeout
      }
    );

    // Check if we got a valid response
    // Accept responses with either content OR reasoning (for reasoning models)
    const choice = response.data?.choices?.[0];
    const message = choice?.message;
    const hasContent = message?.content && message.content.length > 0;
    const hasReasoning = message?.reasoning ||
      (message?.reasoning_details && message.reasoning_details.length > 0);

    if (
      response.data?.choices &&
      response.data.choices.length > 0 &&
      (hasContent || hasReasoning)
    ) {
      logger.info("✅ Model validation passed", {
        modelId,
        hasContent,
        hasReasoning,
        contentLength: message?.content?.length || 0,
        reasoningPresent: !!hasReasoning,
      });
      return true;
    }

    // Log invalid response structure to failedModels
    logger.warn("❌ Model validation failed: invalid response structure", {
      modelId,
    });

    if (db && aaModel) {
      await db.collection("system").doc("failedModels").collection("models")
        .add({
          openrouterId: modelId,
          aaModelId: aaModel.id,
          aaModelName: aaModel.name,
          aaCreator: aaModel.model_creator?.name,
          failureReason: "Invalid response structure",
          openrouterResponse: response.data,
          timestamp: new Date().toISOString(),
        });
    }

    return false;
  } catch (error) {
    const status = (error as any).response?.status;
    const errorMsg = error instanceof Error ? error.message : String(error);
    const errorData = (error as any).response?.data;

    logger.warn("❌ Model validation failed", {
      modelId,
      error: errorMsg,
      httpStatus: status,
    });

    // Log failure to failedModels collection
    if (db && aaModel) {
      await db.collection("system").doc("failedModels").collection("models")
        .add({
          openrouterId: modelId,
          aaModelId: aaModel.id,
          aaModelName: aaModel.name,
          aaCreator: aaModel.model_creator?.name,
          failureReason: errorMsg,
          httpStatus: status,
          openrouterResponse: errorData || {error: errorMsg},
          timestamp: new Date().toISOString(),
        });
    }

    return false;
  }
}
/**
 * Populate match cache with AA models
 * @param {boolean} resetMode - If true, clears existing matches and
 *   re-matches everything. If false, only matches new/unmatched models.
 * This function can be run manually (reset mode) or scheduled (incremental)
 */
async function populateAllMatchesLogic(resetMode = false) {
  logger.info("Starting AA-OpenRouter match population", {resetMode});

  try {
    const db = getFirestore();

    // Get API keys
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
    const googleApiKey = process.env.GOOGLE_API_KEY;

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");

    if (!aaKey || !googleApiKey) {
      throw new Error("API keys not configured");
    }

    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 populateAllMatchesLogic using daily-lists system key");

    // Reset mode: Clear all existing matches before re-matching
    if (resetMode) {
      logger.warn("RESET MODE: Clearing all existing matches");

      const collections = [
        "aaToOpenrouter",
        "openrouterToAa",
        "noMatch",
      ];

      for (const collectionName of collections) {
        const snapshot = await db.collection("system")
          .doc("modelMatches")
          .collection(collectionName)
          .get();

        if (!snapshot.empty) {
          logger.info(`Deleting ${snapshot.size} docs from ${collectionName}`);
          const batch = db.batch();
          snapshot.docs.forEach((doc: any) => {
            batch.delete(doc.ref);
          });
          await batch.commit();
        }
      }

      logger.info("All existing matches cleared");
    }

    // Fetch ALL models from Artificial Analysis
    logger.info("Fetching all models from Artificial Analysis API");
    const allAAModels = await fetchAllAAModels(aaKey);
    logger.info(
      `Retrieved ${allAAModels.length} models from Artificial Analysis`
    );

    // Fetch all models from OpenRouter
    logger.info("Fetching all models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );

    const orModels = orResponse.data.data || [];
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Fetch already-matched OpenRouter IDs to exclude from matching
    logger.info("Fetching already-matched OpenRouter IDs");
    const matchedORSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .get();

    const alreadyMatchedORIds = new Set<string>();
    matchedORSnapshot.forEach((doc: any) => {
      const orId = doc.data().openrouterId;
      if (orId) {
        alreadyMatchedORIds.add(orId.toLowerCase());
      }
    });

    logger.info(
      `Found ${alreadyMatchedORIds.size} already-matched OpenRouter IDs`
    );

    // Create OpenRouter model lookup
    const orModelMap = new Map();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });

    // Build list of AVAILABLE (unmatched) OpenRouter model IDs for Gemini
    const availableORModels = orModels.filter((m: any) =>
      !alreadyMatchedORIds.has(m.id.toLowerCase())
    );

    const orModelList = availableORModels.map((m: any) => ({
      id: m.id,
      name: m.name,
    }));
    const orModelIds = orModelList.map((m: any) => m.id).join("\n");

    logger.info("OpenRouter model filtering complete", {
      totalORModels: orModels.length,
      alreadyMatched: alreadyMatchedORIds.size,
      availableForMatching: availableORModels.length,
    });

    logger.info("Starting to match all AA models", {
      totalAAModels: allAAModels.length,
      totalORModels: orModels.length,
    });

    let matchedCount = 0;
    let cachedCount = 0;
    let failedCount = 0;
    let rateLimitedCount = 0;
    let noMatchCount = 0;
    const rateLimitedModels: any[] = [];

    // Filter out already cached models first
    logger.info("Filtering out cached models");
    const uncachedModels: any[] = [];
    for (const aaModel of allAAModels) {
      const cachedMatch = await getCachedMatch(db, aaModel.id, aaModel.name);
      if (cachedMatch) {
        cachedCount++;
      } else {
        uncachedModels.push(aaModel);
      }
    }

    logger.info("Cached check complete", {
      totalModels: allAAModels.length,
      alreadyCached: cachedCount,
      needsMatching: uncachedModels.length,
    });

    // Process uncached models in parallel batches
    const BATCH_SIZE = 20; // 20 parallel calls at a time
    const batches: any[][] = [];
    for (let i = 0; i < uncachedModels.length; i += BATCH_SIZE) {
      batches.push(uncachedModels.slice(i, i + BATCH_SIZE));
    }

    logger.info(`Processing ${batches.length} batches of ${BATCH_SIZE} models`);
    // Process each batch
    for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
      const batch = batches[batchIdx];

      // Create matching tasks for this batch with cascading delays
      const matchingTasks = batch.map(async (aaModel, idx) => {
        // Cascade delays: 0ms, 50ms, 100ms, 150ms, etc. within batch
        const cascadeDelay = idx * 50;
        await new Promise((resolve) => setTimeout(resolve, cascadeDelay));

        const creator = aaModel.model_creator?.name || "Unknown";

        // Extract reasoning mode from model name
        const reasoningModeMatch = aaModel.name.match(
          /\((high|medium|low)\)/i
        );
        let defaultReasoningEffort = null;
        let baseModelName = aaModel.name;

        if (reasoningModeMatch) {
          defaultReasoningEffort = reasoningModeMatch[1].toLowerCase();
          baseModelName = aaModel.name.replace(
            /\s*\((high|medium|low)\)/i,
            ""
          );
        }

        // Create Gemini prompt
        const prompt =
          "You are an AI model matching expert.\n\n" +
          "**Task:** Find the BEST OpenRouter model ID for this model:\n" +
          `- Model Name: ${baseModelName}\n` +
          `- Creator: ${creator}\n` +
          (defaultReasoningEffort ?
            `- Note: This is the ${defaultReasoningEffort} ` +
              "reasoning variant\n" :
            "") +
          "\n**All Available OpenRouter Model IDs:**\n" +
          orModelIds +
          "\n\n" +
          "**Instructions:**\n" +
          "1. Find the single best matching model ID from the list above\n" +
          "2. Creator/company MUST match exactly\n" +
          "3. Match to the BASE model\n" +
          "4. For reasoning variants, match to the base model\n\n" +
          "**Response format (plain text, NO JSON, NO markdown):**\n" +
          "If match found: Return ONLY the model ID\n" +
          "If no match: Return exactly: no reasonable match found";

        try {
          const geminiResponse = await callGeminiWithRetry(
            prompt,
            googleApiKey
          );

          if (
            !geminiResponse.data?.candidates ||
            geminiResponse.data.candidates.length === 0
          ) {
            return {status: "failed", aaModel};
          }

          const candidate = geminiResponse.data.candidates[0];
          if (
            !candidate.content?.parts ||
            candidate.content.parts.length === 0
          ) {
            return {status: "failed", aaModel};
          }

          const responseText = candidate.content.parts[0].text.trim();
          const hasMatch =
            responseText !== "no reasonable match found" &&
            !responseText.toLowerCase().includes("no reasonable match") &&
            !responseText.toLowerCase().includes("no match");

          if (hasMatch) {
            const openrouterId = responseText;

            // Verify match exists in OpenRouter
            const orModelData = orModelMap.get(openrouterId.toLowerCase());
            if (orModelData) {
              // Store match in cache
              await storeMatch(
                db,
                aaModel,
                openrouterId,
                "gemini",
                orModelData
              );
              return {status: "matched", aaModel, openrouterId};
            } else {
              return {status: "failed", aaModel};
            }
          } else {
            // No reasonable match found
            await storeNoMatch(db, aaModel, responseText);
            return {status: "no_match", aaModel};
          }
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);
          const isRateLimited =
            errorMsg.includes("429") ||
            (error as any)?.response?.status === 429;

          if (isRateLimited) {
            return {status: "rate_limited", aaModel};
          } else {
            return {status: "failed", aaModel, error: errorMsg};
          }
        }
      });

      // Wait for all tasks in this batch to complete
      const results = await Promise.all(matchingTasks);

      // Tally results
      for (const result of results) {
        if (result.status === "matched") {
          matchedCount++;
        } else if (result.status === "no_match") {
          noMatchCount++;
        } else if (result.status === "rate_limited") {
          rateLimitedCount++;
          rateLimitedModels.push(result.aaModel);
        } else {
          failedCount++;
        }
      }

      // Log progress after each batch
      logger.info(
        `Batch ${batchIdx + 1}/${batches.length} complete - ` +
          `Total: matched=${matchedCount}, noMatch=${noMatchCount}, ` +
          `failed=${failedCount}, rateLimited=${rateLimitedCount}`
      );
    }

    logger.info("Completed full match population", {
      totalAAModels: allAAModels.length,
      cachedCount,
      matchedCount,
      failedCount,
      noMatchCount,
      rateLimitedCount,
    });

    // Store completion status in Firestore
    await db.collection("system").doc("matchCacheStatus").set({
      populated: true,
      populatedAt: new Date().toISOString(),
      totalAAModels: allAAModels.length,
      cachedCount,
      matchedCount,
      failedCount,
      noMatchCount,
      rateLimitedCount,
      rateLimitedModels: rateLimitedModels.map((m) => ({
        id: m.id,
        name: m.name,
        creator: m.model_creator?.name,
      })),
      totalORModels: orModels.length,
    });
  } catch (error) {
    logger.error("Error populating match cache", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Save rank snapshot to historical tracking
 * @param {any} db - Firestore database instance
 * @param {string} modelId - OpenRouter model ID
 * @param {string} rankType - Type of ranking (top/balanced/free)
 * @param {any} rankData - Rank data to store
 */
async function saveRankSnapshot(
  db: any,
  modelId: string,
  rankType: string,
  rankData: {
    intelligenceRank?: {numerator: number; denominator: number};
    speedRank?: {numerator: number; denominator: number};
    costRank?: {numerator: number; denominator: number};
    balancedRank?: {numerator: number; denominator: number};
  }
): Promise<void> {
  try {
    // Sanitize modelId for Firestore document ID
    const sanitizedModelId = modelId.toLowerCase().replace(/[^a-z0-9]/g, "_");
    const timestamp = new Date();
    const dateStr = timestamp.toISOString().split("T")[0]; // YYYY-MM-DD
    const snapshotId = `${dateStr}-${rankType}`;

    await db.collection("rankingHistory")
      .doc(sanitizedModelId)
      .collection("snapshots")
      .doc(snapshotId)
      .set({
        modelId, // Store original ID
        rankType,
        timestamp,
        ...rankData,
      }, {merge: true}); // Merge to allow multiple rank types per day
  } catch (error) {
    logger.warn("Failed to save rank snapshot", {
      modelId,
      rankType,
      error: error instanceof Error ? error.message : String(error),
    });
    // Don't throw - rank tracking is non-critical
  }
}

/**
 * Save rank snapshots for a list of models
 * @param {any} db - Firestore database instance
 * @param {any[]} models - Array of models with rank data
 * @param {string} rankType - Type of ranking
 */
async function saveRankSnapshotsForList(
  db: any,
  models: any[],
  rankType: string
): Promise<void> {
  logger.info(`Saving rank snapshots for ${rankType}`, {
    modelCount: models.length,
  });

  const snapshotPromises = models.map((model, index) => {
    const rankData: any = {};

    // Extract rank data based on what's available
    if (model.intelligenceRank !== undefined) {
      rankData.intelligenceRank = {
        numerator: index + 1, // Position in list
        denominator: models.length,
      };
    }
    if (model.speedRank !== undefined) {
      rankData.speedRank = {
        numerator: model.speedRank,
        denominator: models.length,
      };
    }
    if (model.costRank !== undefined) {
      rankData.costRank = {
        numerator: model.costRank,
        denominator: models.length,
      };
    }
    // 🎯 Check for combinedRank (new rank-based algorithm)
    if (model.combinedRank !== undefined) {
      rankData.balancedRank = {
        numerator: index + 1, // Position in final list
        denominator: models.length,
      };
    }

    return saveRankSnapshot(
      db,
      model.openrouterId || model.displayedModelId,
      rankType,
      rankData
    );
  });

  await Promise.all(snapshotPromises);
  logger.info(
    `Saved ${snapshotPromises.length} rank snapshots for ${rankType}`
  );
}

/**
 * Clean up old rank snapshots (keep last 90 days)
 * @param {any} db - Firestore database instance
 */
async function cleanupOldRankSnapshots(db: any): Promise<void> {
  try {
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    logger.info("Cleaning up rank snapshots older than 90 days");

    // Get all model docs
    const historySnapshot = await db.collection("rankingHistory").get();

    let totalDeleted = 0;
    for (const modelDoc of historySnapshot.docs) {
      const snapshotsRef = modelDoc.ref.collection("snapshots");
      const oldSnapshots = await snapshotsRef
        .where("timestamp", "<", ninetyDaysAgo)
        .get();

      if (oldSnapshots.size > 0) {
        const batch = db.batch();
        oldSnapshots.docs.forEach((doc: any) => {
          batch.delete(doc.ref);
        });
        await batch.commit();
        totalDeleted += oldSnapshots.size;
      }
    }

    if (totalDeleted > 0) {
      logger.info(`Cleaned up ${totalDeleted} old rank snapshots`);
    }
  } catch (error) {
    logger.error("Failed to cleanup old rank snapshots", {
      error: error instanceof Error ? error.message : String(error),
    });
    // Don't throw - cleanup is non-critical
  }
}

/**
 * Update existing cache entries with cost data from AA API
 * This is a simple update that doesn't require rebuilding the entire cache
 */
async function updateCacheWithCostData() {
  logger.info("Starting cache update with cost data");

  try {
    const db = getFirestore();
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;

    if (!aaKey) {
      throw new Error("Artificial Analysis API key not configured");
    }

    // Fetch all AA models with pricing
    logger.info("Fetching all models from Artificial Analysis API");
    const allAAModels = await fetchAllAAModels(aaKey);
    logger.info(`Retrieved ${allAAModels.length} models from AA`);

    // Create lookup map: aaModelId -> pricing data
    const aaPricingMap = new Map();
    allAAModels.forEach((m: any) => {
      if (m.id && m.pricing) {
        aaPricingMap.set(m.id, {
          price1mBlended: m.pricing.price_1m_blended_3_to_1,
          price1mInput: m.pricing.price_1m_input_tokens,
          price1mOutput: m.pricing.price_1m_output_tokens,
        });
      }
    });

    logger.info(`Built pricing map for ${aaPricingMap.size} models`);

    // Get all cache entries
    const openrouterToAaRef = db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa");

    const snapshot = await openrouterToAaRef.get();
    logger.info(`Found ${snapshot.size} cached entries to update`);

    let updatedCount = 0;
    let skippedCount = 0;
    let batch = db.batch();
    let batchCount = 0;

    for (const doc of snapshot.docs) {
      const data = doc.data();
      const aaModelId = data.aaModelId;

      if (!aaModelId) {
        skippedCount++;
        continue;
      }

      const pricing = aaPricingMap.get(aaModelId);
      if (pricing) {
        batch.update(doc.ref, {
          price1mBlended: pricing.price1mBlended || null,
          price1mInput: pricing.price1mInput || null,
          price1mOutput: pricing.price1mOutput || null,
          costUpdatedAt: new Date(),
        });
        updatedCount++;
        batchCount++;

        // Commit batch every 500 operations (Firestore limit)
        if (batchCount >= 500) {
          await batch.commit();
          logger.info(`Committed batch (${updatedCount} updates so far)`);
          batch = db.batch(); // Create new batch
          batchCount = 0;
        }
      } else {
        skippedCount++;
      }
    }

    // Commit remaining updates
    if (batchCount > 0) {
      await batch.commit();
    }

    logger.info("Cache cost update complete", {
      totalEntries: snapshot.size,
      updated: updatedCount,
      skipped: skippedCount,
    });

    return {
      success: true,
      totalEntries: snapshot.size,
      updated: updatedCount,
      skipped: skippedCount,
    };
  } catch (error) {
    logger.error("Error updating cache with cost data", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Export trigger for manual execution
export const triggerUpdateCacheCost = onHttpRequest(
  {
    timeoutSeconds: 300,
    memory: "512MiB",
    secrets: ["ARTIFICIAL_ANALYSIS_API_KEY"],
  },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const result = await updateCacheWithCostData();
      res.status(200).json(result);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Query ranking history for a model
 * GET /getRankingHistory?modelId=openai/gpt-4&days=30
 */
export const getRankingHistory = onHttpRequest(
  {timeoutSeconds: 60, memory: "256MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const modelId = req.query.modelId as string;
      const days = parseInt(req.query.days as string || "30", 10);

      if (!modelId) {
        res.status(400).json({
          success: false,
          error: "modelId parameter required",
        });
        return;
      }

      const db = getFirestore();
      const sanitizedModelId = modelId.toLowerCase().replace(/[^a-z0-9]/g, "_");

      // Calculate date threshold
      const dateThreshold = new Date();
      dateThreshold.setDate(dateThreshold.getDate() - days);

      // Query snapshots
      const snapshotsRef = db.collection("rankingHistory")
        .doc(sanitizedModelId)
        .collection("snapshots")
        .where("timestamp", ">=", dateThreshold)
        .orderBy("timestamp", "desc");

      const snapshot = await snapshotsRef.get();

      const history = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));

      res.status(200).json({
        success: true,
        modelId,
        days,
        snapshotCount: history.length,
        history,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Query failed",
      });
    }
  }
);
/**
 * Process all unmatched AA models by attempting to match them with
 * OpenRouter models. Finds all AA models that haven't been matched (in
 * aaToOpenrouter) or marked as no-match, and attempts to match them
 * using Gemini AI matching
 */
async function retryRateLimitedMatchesLogic() {
  logger.info("Starting processing of all unmatched AA models");

  try {
    const db = getFirestore();

    // Get API keys
    const googleApiKey = process.env.GOOGLE_API_KEY;
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");

    if (!googleApiKey) {
      throw new Error("Google API key not configured");
    }

    if (!aaKey) {
      throw new Error("Artificial Analysis API key not configured");
    }

    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 retryRateLimitedMatchesLogic using daily-lists system key");

    logger.info("Fetching all AA models");
    const allAAModels = await fetchAllAAModels(aaKey);
    logger.info(`Retrieved ${allAAModels.length} models from AA`);

    // Helper function to normalize cache key (same logic as getCachedMatch)
    const getCacheKey = (aaModelId: string, aaModelName: string): string => {
      return aaModelId || aaModelName.toLowerCase()
        .replace(/[^a-z0-9]/g, "_")
        .substring(0, 100);
    };

    // Fetch all matched models from Firestore
    logger.info("Fetching matched models from Firestore");
    const matchedSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("aaToOpenrouter")
      .get();

    // Fetch all no-match models from Firestore
    logger.info("Fetching no-match models from Firestore");
    const noMatchSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("noMatch")
      .get();

    // Create sets of already-processed model IDs
    const matchedCacheKeys = new Set<string>();
    matchedSnapshot.forEach((doc: any) => {
      matchedCacheKeys.add(doc.id);
    });

    const noMatchCacheKeys = new Set<string>();
    noMatchSnapshot.forEach((doc: any) => {
      noMatchCacheKeys.add(doc.id);
    });

    logger.info("Found processed models", {
      matched: matchedCacheKeys.size,
      noMatch: noMatchCacheKeys.size,
    });

    // Find all unmatched AA models (not in matched or noMatch)
    const unmatchedModels: any[] = [];
    for (const aaModel of allAAModels) {
      const cacheKey = getCacheKey(aaModel.id, aaModel.name);
      if (!matchedCacheKeys.has(cacheKey) && !noMatchCacheKeys.has(cacheKey)) {
        unmatchedModels.push(aaModel);
      }
    }

    logger.info("Found unmatched models", {
      unmatched: unmatchedModels.length,
      total: allAAModels.length,
      alreadyMatched: matchedCacheKeys.size,
      alreadyNoMatch: noMatchCacheKeys.size,
    });

    // Fetch status from Firestore to also get rate-limited models
    const statusDoc = await db.collection("system")
      .doc("matchCacheStatus")
      .get();

    const status = statusDoc.exists ? statusDoc.data() : {};
    const rateLimitedModels = status?.rateLimitedModels || [];

    // Combine unmatched models with rate-limited models
    // Create a map to avoid duplicates
    const modelsToRetryMap = new Map<string, any>();

    // Add rate-limited models
    for (const rateLimitedModel of rateLimitedModels) {
      const cacheKey = getCacheKey(rateLimitedModel.id, rateLimitedModel.name);
      // Find the full AA model data
      const fullModel = allAAModels.find((m: any) =>
        m.id === rateLimitedModel.id ||
        getCacheKey(m.id, m.name) === cacheKey
      );
      if (fullModel) {
        modelsToRetryMap.set(cacheKey, fullModel);
      }
    }

    // Add unmatched models
    for (const unmatchedModel of unmatchedModels) {
      const cacheKey = getCacheKey(unmatchedModel.id, unmatchedModel.name);
      modelsToRetryMap.set(cacheKey, unmatchedModel);
    }

    const modelsToRetry = Array.from(modelsToRetryMap.values());

    if (modelsToRetry.length === 0) {
      logger.info("No unmatched models to process");
      return {
        success: true,
        message: "No unmatched models to process",
        retriedCount: 0,
        successfullyMatched: 0,
        stillFailed: 0,
        unmatchedCount: 0,
      };
    }

    logger.info(
      `Found ${modelsToRetry.length} unmatched models to process`
    );

    // Fetch all OpenRouter models
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );

    const orModels = orResponse.data.data || [];

    // Fetch already-matched OpenRouter IDs to exclude from matching
    logger.info("Fetching already-matched OpenRouter IDs");
    const matchedORSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .get();

    const alreadyMatchedORIds = new Set<string>();
    matchedORSnapshot.forEach((doc: any) => {
      const orId = doc.data().openrouterId;
      if (orId) {
        alreadyMatchedORIds.add(orId.toLowerCase());
      }
    });

    logger.info(
      `Found ${alreadyMatchedORIds.size} already-matched OpenRouter IDs`
    );

    const orModelMap = new Map();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });

    // Build list of AVAILABLE (unmatched) OpenRouter model IDs for Gemini
    const availableORModels = orModels.filter((m: any) =>
      !alreadyMatchedORIds.has(m.id.toLowerCase())
    );

    const orModelList = availableORModels.map((m: any) => ({
      id: m.id,
      name: m.name,
    }));
    const orModelIds = orModelList.map((m: any) => m.id).join("\n");

    logger.info("OpenRouter model filtering complete", {
      totalORModels: orModels.length,
      alreadyMatched: alreadyMatchedORIds.size,
      availableForMatching: availableORModels.length,
    });

    let retriedCount = 0;
    let successfullyMatched = 0;
    let stillFailed = 0;

    // Process each unmatched model
    for (const aaModel of modelsToRetry) {
      // Double-check that model is still unmatched
      // (might have been matched by another process)
      const cacheKey = getCacheKey(aaModel.id, aaModel.name);
      if (matchedCacheKeys.has(cacheKey) || noMatchCacheKeys.has(cacheKey)) {
        logger.info("Model already processed, skipping", {
          aaModelName: aaModel.name,
        });
        continue;
      }
      const creator = aaModel.model_creator?.name || "Unknown";

      // Extract reasoning mode from model name
      const reasoningModeMatch = aaModel.name.match(
        /\((high|medium|low)\)/i
      );
      let defaultReasoningEffort = null;
      let baseModelName = aaModel.name;

      if (reasoningModeMatch) {
        defaultReasoningEffort = reasoningModeMatch[1].toLowerCase();
        baseModelName = aaModel.name.replace(/\s*\((high|medium|low)\)/i, "");
      }

      // Create Gemini prompt
      const prompt = "You are an AI model matching expert.\n\n" +
        "**Task:** Find the BEST OpenRouter model ID for this model:\n" +
        `- Model Name: ${baseModelName}\n` +
        `- Creator: ${creator}\n` +
        (defaultReasoningEffort ?
          `- Note: This is the ${defaultReasoningEffort} reasoning variant\n` :
          "") +
        "\n**All Available OpenRouter Model IDs:**\n" +
        orModelIds + "\n\n" +
        "**Instructions:**\n" +
        "1. Find the single best matching model ID from the list above\n" +
        "2. Creator/company MUST match exactly\n" +
        "3. Match to the BASE model\n" +
        "4. For reasoning variants, match to the base model\n\n" +
        "**Response format (plain text, NO JSON, NO markdown):**\n" +
        "If match found: Return ONLY the model ID\n" +
        "If no match: Return exactly: no reasonable match found";

      try {
        // Longer delay for retries (5 seconds)
        await new Promise((resolve) => setTimeout(resolve, 5000));

        const geminiResponse = await callGeminiWithRetry(prompt, googleApiKey);

        if (
          !geminiResponse.data?.candidates ||
          geminiResponse.data.candidates.length === 0
        ) {
          stillFailed++;
          continue;
        }

        const candidate = geminiResponse.data.candidates[0];
        if (!candidate.content?.parts || candidate.content.parts.length === 0) {
          stillFailed++;
          continue;
        }

        const responseText = candidate.content.parts[0].text.trim();
        const hasMatch =
          responseText !== "no reasonable match found" &&
          !responseText.toLowerCase().includes("no reasonable match") &&
          !responseText.toLowerCase().includes("no match");

        if (hasMatch) {
          const openrouterId = responseText;

          // Verify match exists in OpenRouter
          const orModelData = orModelMap.get(openrouterId.toLowerCase());
          if (orModelData) {
            // Store match in cache
            await storeMatch(db, aaModel, openrouterId, "gemini", orModelData);
            successfullyMatched++;
            logger.info("✅ Successfully matched model", {
              aaModelName: aaModel.name,
              openrouterId,
            });
          } else {
            stillFailed++;
          }
        } else {
          // Store no match in Firestore for future reference
          await storeNoMatch(db, aaModel, responseText);
          stillFailed++;
        }

        retriedCount++;

        // Log progress every 50 models
        if (retriedCount % 50 === 0) {
          logger.info(
            `Progress: ${retriedCount}/${modelsToRetry.length} ` +
            `(matched: ${successfullyMatched}, failed: ${stillFailed})`
          );
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger.warn("Error processing model", {
          aaModelName: aaModel.name,
          error: errorMsg,
        });
        stillFailed++;
        retriedCount++;

        // Log progress even on errors
        if (retriedCount % 50 === 0) {
          logger.info(
            `Progress: ${retriedCount}/${modelsToRetry.length} ` +
            `(matched: ${successfullyMatched}, failed: ${stillFailed})`
          );
        }
      }

      // Delay to avoid rate limiting (5 seconds between Gemini calls)
      if (retriedCount < modelsToRetry.length) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }

    logger.info("Completed processing unmatched AA models", {
      totalProcessed: retriedCount,
      successfullyMatched,
      stillFailed,
      unmatchedCount: unmatchedModels.length,
      rateLimitedCount: rateLimitedModels.length,
    });

    // Update status in Firestore (using statusDoc from earlier)
    const currentStatus = statusDoc.exists ? statusDoc.data() : {};
    await db.collection("system").doc("matchCacheStatus").set({
      ...currentStatus,
      retriedAt: new Date().toISOString(),
      retriedCount: (currentStatus?.retriedCount || 0) + retriedCount,
      successfullyRetried: (currentStatus?.successfullyRetried || 0) +
        successfullyMatched,
      remainingRateLimited: stillFailed,
      // Clear rate-limited models since we've now processed them
      rateLimitedModels: [],
    });

    return {
      success: true,
      retriedCount,
      successfullyMatched,
      stillFailed,
      unmatchedCount: unmatchedModels.length,
      rateLimitedCount: rateLimitedModels.length,
    };
  } catch (error) {
    logger.error("Error processing unmatched AA models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Manual trigger for retrying rate-limited matches
export const triggerRetryRateLimitedMatches = onHttpRequest(
  {
    timeoutSeconds: 600,
    memory: "512MiB",
    secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"],
  },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const result = await retryRateLimitedMatchesLogic();
      res.status(200).json(result);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Retry failed",
      });
    }
  }
);

// Manual trigger for match population (supports reset mode)
export const triggerPopulateAllMatches = onHttpRequest(
  {timeoutSeconds: 600, memory: "512MiB", secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"]}, // Longer timeout for bulk operation
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      // Check for reset parameter (?reset=true)
      const resetMode = req.query.reset === "true";

      await populateAllMatchesLogic(resetMode);
      res.status(200).json({
        success: true,
        message: resetMode ?
          "Match cache reset and repopulated successfully" :
          "New matches populated successfully",
        resetMode,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Population failed",
      });
    }
  }
);

// Scheduled function to match new AA models daily (incremental mode)
export const matchNewAAModelsDaily = onSchedule(
  {
    schedule: "every day 02:00",
    timeoutSeconds: 600,
    memory: "512MiB",
    secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"],
  },
  async () => {
    logger.info("Running scheduled AA-OpenRouter matching (incremental mode)");
    try {
      await populateAllMatchesLogic(false); // Incremental mode
      logger.info("Scheduled AA-OpenRouter matching completed successfully");
    } catch (error) {
      logger.error("Scheduled AA-OpenRouter matching failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// Scheduled function to log daily-lists usage (runs after all daily tasks complete)
// Stores usage history at system/accounting/shared-functionalities/daily-lists/usage-history/{date}
export const logDailyListsUsageDaily = onSchedule(
  {
    schedule: "every day 02:30",
    timeoutSeconds: 60,
    memory: "256MiB",
  },
  async () => {
    logger.info("📊 Logging daily-lists system key usage");
    try {
      const result = await logDailySystemUsage("daily-lists");
      if (result) {
        logger.info("📊 Daily-lists usage logged successfully", {
          date: result.date,
          usage: `$${result.usage.toFixed(4)}`,
          delta: `$${result.delta.toFixed(4)}`,
        });

        // Coopital: Sync cumulative system overhead to system/accounting
        // The usage field from OpenRouter is the cumulative total for the
        // daily-lists key, so we set (not increment) totalSystemOverheadCost
        const db = getFirestore();
        await db.doc("system/accounting").set({
          totalSystemOverheadCost: result.usage,
        }, {merge: true});
        logger.info(
          "📊 Coopital: totalSystemOverheadCost synced",
          {totalSystemOverheadCost: result.usage.toFixed(4)}
        );
      } else {
        logger.warn("📊 No daily-lists key found to log usage");
      }
    } catch (error) {
      logger.error("📊 Failed to log daily-lists usage", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/**
 * Batch match AA models to OpenRouter using Gemini.
 * @param {any[]} aaModels AA models
 * @param {any[]} orModels OpenRouter models
 * @param {string} googleApiKey API key
 * @param {string} [openRouterKey] Optional OpenRouter key for fallback
 * @return {Promise<any>} Result
 */
async function batchMatchModels(
  aaModels: any[],
  orModels: Array<{id: string; name: string}>,
  googleApiKey: string,
  openRouterKey?: string
): Promise<{
  matches: Array<{aaModel: any; openrouterId: string}>;
  noMatches: any[];
}> {
  logger.info("Starting batch model matching", {
    aaModelsCount: aaModels.length,
    orModelsCount: orModels.length,
    hasOpenRouterFallback: !!openRouterKey,
  });

  // Format AA models list
  const aaList = aaModels
    .map((m) => {
      // Strip reasoning suffix for matching
      const baseName = m.name.replace(/\s*\((high|medium|low)\)/i, "");
      return `${m.model_creator.name} | ${baseName}`;
    })
    .join("\n");

  // Format OpenRouter models list
  const orList = orModels.map((m) => m.id).join("\n");

  // Create batch matching prompt with JSON response format
  const prompt = `You are an AI model matching expert.

**TASK:** Match AI models from Artificial Analysis (AA) to their OpenRouter \
equivalents.

**CRITICAL INSTRUCTION:**
You MUST process every single item in "List A: AA Models".
Do not skip any entries.
Your output must contain a decision (match or noMatch) for every item in List A.

**CRITICAL RULES:**
1. Creator/company MUST match (ignore case, spacing, e.g. "Meta" == \
"Meta Llama")
2. SPECIALIZED models (OCR, Vision-only, Code-only, Math-only) have NO \
general-purpose equivalent → Mark as "no match"
3. GENERAL-PURPOSE models → Match to their base OpenRouter equivalent
4. Size must be close (0.6B ≠ 8B ≠ 480B)
5. For reasoning variants (high/low), match to base model without suffix
6. Minor version differences OK (1.6 vs 1.7), major differences NOT OK
7. **IGNORE DATES AND PREVIEW LABELS** in names if the core model identity \
matches.
   - If AA lists a model as "Future" or has a date (e.g. "Sep '25"), but \
OpenRouter has a model with matching version/name, MATCH IT.
   - Example: "Gemini 2.0 Flash (Feb '25)" matches \
"google/gemini-2.0-flash-001"

**SPECIFIC EXAMPLES OF VALID MATCHES:**
- "GPT-4o" (AA) matches "openai/gpt-4o" (OR)
- "Llama 3.3 70B" (AA) matches "meta-llama/llama-3.3-70b-instruct" (OR)
- "Claude 3.5 Sonnet" (AA) matches "anthropic/claude-3.5-sonnet" (OR)
- "Gemini 2.5 Flash-Lite (Sep '25)" (AA) matches \
"google/gemini-2.0-flash-lite-preview-02-05:free" (OR)

**SPECIFIC EXAMPLES OF NO MATCH:**
- "DeepSeek-OCR" is SPECIALIZED OCR → No general equivalent → NO MATCH
- "IBM Granite" ≠ "Meta Llama" → Different creators → NO MATCH
- "Qwen3 0.6B" ≠ "Qwen3 480B" → Huge size difference → NO MATCH
- "GPT-5 Codex" is SPECIALIZED code → Different from general GPT-5 → NO MATCH

**List A: AA Models (Creator | Model Name)**
${aaList}

**List B: OpenRouter Model IDs**
${orList}

**RESPONSE FORMAT (Valid JSON ONLY):**
{
  "matches": [
    {
      "aaCreator": "Creator Name",
      "aaModelName": "Model Name",
      "openrouterId": "openrouter/id"
    }
  ],
  "noMatches": [
    {
      "aaCreator": "Creator Name",
      "aaModelName": "Model Name",
      "reason": "Brief explanation why no match"
    }
  ]
}

Return ONLY valid JSON. No markdown, no code blocks, no explanations.`;

  // 1. Define Interleaved Fallback Sequence (User-Mandated)
  const attempts = [
    {provider: "google", modelId: "gemini-3-pro-preview"},
    {provider: "openrouter", modelId: "google/gemini-3-pro-preview"},
    {provider: "google", modelId: "gemini-2.5-pro"},
    {provider: "openrouter", modelId: "google/gemini-2.5-pro"},
    {provider: "google", modelId: "gemini-2.5-flash"},
    {provider: "openrouter", modelId: "google/gemini-2.5-flash"},
  ];

  let response: any;
  let lastError: Error | null = null;
  let usedProvider = "";

  // Execute fallback loop
  for (const attempt of attempts) {
    // Skip OpenRouter if no key provided
    if (attempt.provider === "openrouter" && !openRouterKey) {
      continue;
    }

    const logPrefix = attempt.provider === "google" ?
      "Google Direct" :
      "OpenRouter";

    logger.info(`Trying ${logPrefix}: ${attempt.modelId}`, {
      promptLength: prompt.length,
      estimatedTokens: Math.round(prompt.length / 4),
    });

    try {
      if (attempt.provider === "google") {
        response = await axios.post(
          "https://generativelanguage.googleapis.com/v1beta/models/" +
          `${attempt.modelId}:generateContent`,
          {
            contents: [{parts: [{text: prompt}]}],
            generationConfig: {
              temperature: 0.0,
              maxOutputTokens: 32768, // Increased for large batch matching
              responseMimeType: "application/json",
            },
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": googleApiKey,
            },
            timeout: 90000, // 90 second timeout for larger responses
          }
        );

        if (
          !response.data?.candidates ||
          response.data.candidates.length === 0
        ) {
          throw new Error(`No candidates in ${attempt.modelId} response`);
        }

        const candidate = response.data.candidates[0];
        if (!candidate.content?.parts || candidate.content.parts.length === 0) {
          throw new Error(
            `No content parts in ${attempt.modelId} response (finishReason: ` +
            `${candidate.finishReason})`
          );
        }
      } else {
        // OpenRouter Call
        response = await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          {
            model: attempt.modelId,
            messages: [{role: "user", content: prompt}],
            temperature: 0.0,
            max_tokens: 32768, // Increased for large batch matching
            response_format: {type: "json_object"},
          },
          {
            headers: {
              "Authorization": `Bearer ${openRouterKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://ionoff.ai",
              "X-Title": "IonOff Model Matcher",
            },
            timeout: 180000, // 180 second timeout for OpenRouter batch matching
          }
        );

        if (!response.data?.choices || response.data.choices.length === 0) {
          throw new Error(`No choices in ${attempt.modelId} response`);
        }

        const choice = response.data.choices[0];
        if (!choice.message?.content) {
          throw new Error(
            `No content in ${attempt.modelId} response (finishReason: ` +
            `${choice.finish_reason})`
          );
        }
      }

      logger.info(`✅ Successfully used ${logPrefix}: ${attempt.modelId}`);
      usedProvider = attempt.provider;
      break; // Success, exit loop
    } catch (error) {
      lastError = error instanceof Error ?
        error :
        new Error(String(error));

      const is404 = axios.isAxiosError(error) && error.response?.status === 404;
      const errorMsg = is404 ? "Model not found (404)" : lastError.message;

      logger.warn(`${logPrefix} ${attempt.modelId} failed, trying next`, {
        error: errorMsg,
      });
      // Continue to next attempt
    }
  }

  // If all failed, throw last error
  if (!response) {
    logger.error("All models (Google & OpenRouter) failed for batch matching");
    throw lastError || new Error("All models failed");
  }

  try {
    let responseText = "";

    if (usedProvider === "google") {
      const candidate = response.data.candidates[0];
      if (!candidate.content?.parts || candidate.content.parts.length === 0) {
        throw new Error("No content parts in Gemini response");
      }
      responseText = candidate.content.parts[0].text.trim();
    } else {
      // OpenRouter / OpenAI format
      responseText = response.data.choices[0].message.content.trim();
    }

    logger.info("Received matching response", {
      provider: usedProvider,
      responseLength: responseText.length,
    });

    // Parse JSON response with robust error handling using jsonrepair library
    let parsedResponse: {
      matches: Array<{
        aaCreator: string;
        aaModelName: string;
        openrouterId: string;
      }>;
      noMatches: Array<{
        aaCreator: string;
        aaModelName: string;
        reason?: string;
      }>;
    };

    try {
      // Try direct JSON parse first
      parsedResponse = JSON.parse(responseText);
    } catch (parseError) {
      const errMsg = parseError instanceof Error ?
        parseError.message : String(parseError);
      logger.warn("Direct JSON parse failed, attempting repair", {
        error: errMsg,
        responsePreview: responseText.substring(0, 200),
      });

      try {
        // Use jsonrepair library for robust JSON fixing
        const repairedJson = jsonrepair(responseText);
        parsedResponse = JSON.parse(repairedJson);
        logger.info("✅ Successfully parsed JSON after jsonrepair");
      } catch (repairError) {
        // If jsonrepair fails, try extracting from markdown code blocks
        const jsonMatch = responseText.match(/```json?\s*\n?([\s\S]*?)\n?```/);
        if (jsonMatch) {
          try {
            const extracted = jsonMatch[1].trim();
            const repairedExtracted = jsonrepair(extracted);
            parsedResponse = JSON.parse(repairedExtracted);
            logger.info("✅ Extracted and repaired JSON from markdown block");
          } catch (extractError) {
            logger.error("Failed to extract JSON from markdown", {
              error: extractError instanceof Error ?
                extractError.message : String(extractError),
            });
            throw extractError;
          }
        } else {
          // Try to find JSON object anywhere in text
          const objectMatch = responseText.match(/\{[\s\S]*\}/);
          if (objectMatch) {
            try {
              const extracted = objectMatch[0];
              const repairedObject = jsonrepair(extracted);
              parsedResponse = JSON.parse(repairedObject);
              logger.info("✅ Extracted and repaired JSON object from text");
            } catch (objError) {
              logger.error("Failed to extract JSON object", {
                error: objError instanceof Error ?
                  objError.message : String(objError),
              });
              throw objError;
            }
          } else {
            logger.error("No JSON structure found in response", {
              responsePreview: responseText.substring(0, 500),
            });
            throw new Error(
              `Failed to parse JSON response: ${responseText.substring(0, 500)}`
            );
          }
        }
      }
    }

    // Validate response structure
    if (!parsedResponse.matches || !Array.isArray(parsedResponse.matches)) {
      throw new Error("Invalid response: missing or invalid 'matches' array");
    }
    if (
      !parsedResponse.noMatches ||
      !Array.isArray(parsedResponse.noMatches)
    ) {
      parsedResponse.noMatches = []; // Allow empty noMatches
    }

    logger.info("Successfully parsed batch matching response", {
      matchesCount: parsedResponse.matches.length,
      noMatchesCount: parsedResponse.noMatches.length,
    });

    // Log no-match cases for visibility
    if (parsedResponse.noMatches.length > 0) {
      logger.info("Models with no OpenRouter match:", {
        noMatches: parsedResponse.noMatches.map(
          (m) => `${m.aaCreator} | ${m.aaModelName}: ${m.reason || "N/A"}`
        ),
      });
    }

    // Convert parsed response to return format
    const matches: Array<{aaModel: any; openrouterId: string}> = [];
    const noMatches: any[] = [];

    // Build lookup map for AA models
    const aaModelMap = new Map<string, any>();
    for (const model of aaModels) {
      const baseName = model.name.replace(/\s*\((high|medium|low)\)/i, "");
      const key = `${model.model_creator.name}|${baseName}`.toLowerCase();
      aaModelMap.set(key, model);
    }

    // Process matches
    for (const match of parsedResponse.matches) {
      const key =
        `${match.aaCreator}|${match.aaModelName}`.toLowerCase();
      const aaModel = aaModelMap.get(key);

      if (aaModel) {
        matches.push({
          aaModel,
          openrouterId: match.openrouterId,
        });
      } else {
        logger.warn("Could not find AA model for match", {
          aaCreator: match.aaCreator,
          aaModelName: match.aaModelName,
          openrouterId: match.openrouterId,
        });
      }
    }

    // Process no-matches
    for (const noMatch of parsedResponse.noMatches) {
      const key =
        `${noMatch.aaCreator}|${noMatch.aaModelName}`.toLowerCase();
      const aaModel = aaModelMap.get(key);

      if (aaModel) {
        noMatches.push(aaModel);
      }
    }

    logger.info("Batch matching completed", {
      successfulMatches: matches.length,
      noMatches: noMatches.length,
    });

    return {matches, noMatches};
  } catch (error) {
    logger.error("Batch matching failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Helper function to update top models from Artificial Analysis
 * Fetches models, matches with OpenRouter, and stores in Firestore
 */
async function updateTopModelsLogic() {
  logger.info("Starting top models update");

  try {
    const db = getFirestore();

    // Get API keys
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");

    if (!aaKey) {
      throw new Error("Artificial Analysis API key not configured");
    }

    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 updateTopModelsLogic using daily-lists system key");

    // Fetch models from Artificial Analysis
    logger.info("Fetching models from Artificial Analysis API");
    const models = await fetchAllAAModels(aaKey);
    logger.info(`Retrieved ${models.length} models from Artificial Analysis`);

    // Fetch available models from OpenRouter
    logger.info("Fetching available models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );

    const orModels = orResponse.data.data;
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Create OpenRouter model lookup
    const orModelMap = new Map();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });

    // Sort by intelligence index
    const sortedModels = models
      .filter((m: any) => m.evaluations.artificial_analysis_intelligence_index)
      .sort((a: any, b: any) => {
        const aIdx = a.evaluations.artificial_analysis_intelligence_index;
        const bIdx = b.evaluations.artificial_analysis_intelligence_index;
        return bIdx - aIdx;
      });

    // Deduplicate by creator, keeping highest ranked
    const deduplicatedModels: any[] = [];
    const seenCreators = new Set<string>();

    for (const model of sortedModels) {
      const creator = model.model_creator.name;
      if (!seenCreators.has(creator)) {
        deduplicatedModels.push(model);
        seenCreators.add(creator);
        if (deduplicatedModels.length >= 10) break;
      }
    }

    logger.info(`Selected ${deduplicatedModels.length} top models`);

    // Use Gemini 2.5 Pro for BATCH model matching
    const googleApiKey = process.env.GOOGLE_API_KEY;
    if (!googleApiKey) {
      throw new Error("Google API key not configured");
    }

    logger.info("Using Gemini 2.0 Flash Exp for BATCH model matching");

    // Get ALL OpenRouter models (no filtering)
    const orModelList = Array.from(orModelMap.keys()).map((id) => ({
      id,
      name: orModelMap.get(id).name,
    }));

    const topModels: any[] = [];
    const usedCreators = new Set<string>();
    const allNoMatches: any[] = []; // Track all unmatched models
    const CHUNK_SIZE = 50;
    const MAX_MODELS_TO_SCAN = 300;

    // Loop through sorted models in chunks until we have 10 valid matches
    const MAX_CHUNK_RETRIES = 3;
    const failedChunks: number[] = []; // Track which chunks failed all retries

    for (
      let i = 0;
      i < sortedModels.length &&
      i < MAX_MODELS_TO_SCAN &&
      topModels.length < 10;
      i += CHUNK_SIZE
    ) {
      const chunk = sortedModels.slice(i, i + CHUNK_SIZE);
      const chunkNumber = i / CHUNK_SIZE + 1;
      logger.info(`Processing chunk ${chunkNumber}`, {
        startIndex: i,
        chunkSize: chunk.length,
        currentTopModelsCount: topModels.length,
      });

      let chunkSuccess = false;
      let lastChunkError: Error | null = null;

      // Retry loop for this chunk
      for (
        let retryAttempt = 0;
        retryAttempt < MAX_CHUNK_RETRIES;
        retryAttempt++
      ) {
        if (retryAttempt > 0) {
          // Exponential backoff: 2s, 4s, 8s
          const delayMs = Math.pow(2, retryAttempt) * 1000;
          logger.info(
            `🔄 Retrying chunk ${chunkNumber} ` +
            `(attempt ${retryAttempt + 1}/${MAX_CHUNK_RETRIES}) ` +
            `after ${delayMs}ms delay`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        try {
          // Call batch matching for this chunk
          const {matches, noMatches} = await batchMatchModels(
            chunk,
            orModelList,
            googleApiKey,
            orKey
          );

          // Track unmatched models
          allNoMatches.push(...noMatches);
          chunkSuccess = true;

          // Process matches for this chunk
          for (const {aaModel, openrouterId} of matches) {
            if (topModels.length >= 10) break;

            const creator = aaModel.model_creator.name;

            // Skip if we already matched a model from this creator
            if (usedCreators.has(creator)) {
              logger.info("⏭️  Skipping - creator already used", {
                name: aaModel.name,
                creator,
              });
              continue;
            }

            // Extract reasoning mode from model name (e.g., "GPT-5 (high)")
            const reasoningModeMatch =
              aaModel.name.match(/\((high|medium|low)\)/i);
            const defaultReasoningEffort = reasoningModeMatch ?
              reasoningModeMatch[1].toLowerCase() :
              null;

            logger.info(
              `Processing batch match ${topModels.length + 1}/10 (Chunk ${
                i / CHUNK_SIZE + 1
              })`,
              {
                name: aaModel.name,
                creator,
                openrouterId,
                reasoningMode: defaultReasoningEffort,
              }
            );

            // openrouterId already provided by batch matching
            // Just validate it exists and has required fields
            const orModelData = orModelMap.get(openrouterId.toLowerCase());

            if (!orModelData) {
              logger.warn("OpenRouter model not found", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            if (!orModelData.pricing || !orModelData.context_length) {
              logger.warn("OpenRouter model missing pricing/context", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Validate model works (API call test)
            const isValid = await validateOpenRouterModel(
              openrouterId,
              orKey,
              aaModel,
              db
            );

            if (!isValid) {
              logger.info("⏭️  Skipping - validation failed", {
                name: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Store match in cache for future use
            await storeMatch(db, aaModel, openrouterId, "gemini", orModelData);

            // Add model to top models list
            topModels.push({
              id: aaModel.id,
              name: aaModel.name,
              modelCreator: creator,
              intelligenceIndex:
                aaModel.evaluations.artificial_analysis_intelligence_index,
              openrouterId,
              ...(defaultReasoningEffort && {
                defaultReasoningEffort,
              }),
              lastUpdated: new Date().toISOString(),
            });

            logger.info(`✅ Added model ${topModels.length}/10`, {
              name: aaModel.name,
              openrouterId,
              defaultReasoning: defaultReasoningEffort || "none",
            });

            usedCreators.add(creator);
          }

          // Chunk processed successfully, break out of retry loop
          break;
        } catch (error) {
          lastChunkError =
            error instanceof Error ? error : new Error(String(error));
          logger.error(
            `Error processing chunk ${chunkNumber} ` +
            `(attempt ${retryAttempt + 1}/${MAX_CHUNK_RETRIES})`,
            {error: lastChunkError.message}
          );
          // Continue to next retry attempt
        }
      } // End of retry loop

      // If all retries failed for this chunk, log critical warning
      if (!chunkSuccess) {
        failedChunks.push(chunkNumber);
        logger.error(
          "❌ CRITICAL: Chunk " + chunkNumber + " failed " +
          "after " + MAX_CHUNK_RETRIES + " retries",
          {
            startIndex: i,
            endIndex: i + CHUNK_SIZE,
            lastError: lastChunkError?.message,
            // Log first 5 model names
            modelsInChunk: chunk.slice(0, 5).map((m: any) => m.name),
          }
        );
      }
    }

    // Log if we didn't get 10 models
    if (topModels.length < 10) {
      logger.warn(`Only found ${topModels.length}/10 valid models`, {
        noMatchesCount: allNoMatches.length,
      });
    }

    // 🚨 CRITICAL: Warn if early chunks failed
    // (they contain highest-ranked models)
    if (failedChunks.length > 0) {
      logger.error(
        `⚠️ WARNING: ${failedChunks.length} chunk(s) failed`,
        {
          failedChunks,
          criticalChunk1Failed: failedChunks.includes(1),
        }
      );

      // If chunk 1 failed, validate intelligence scores
      if (failedChunks.includes(1) && topModels.length > 0) {
        const maxIntelligence = Math.max(
          ...topModels.map((m) => m.intelligenceIndex)
        );
        // Top models should have 60+ intelligence
        const MIN_EXPECTED_TOP_INTELLIGENCE = 55;

        if (maxIntelligence < MIN_EXPECTED_TOP_INTELLIGENCE) {
          logger.error(
            "❌ QUALITY CHECK FAILED: Highest intelligence " +
            "score is " + maxIntelligence + ", expected at least " +
            MIN_EXPECTED_TOP_INTELLIGENCE + ". Chunk 1 failure " +
            "likely caused low-quality list. ABORTING SAVE.",
            {
              maxIntelligence,
              threshold: MIN_EXPECTED_TOP_INTELLIGENCE,
              topModelIntelligences: topModels.map((m) => ({
                name: m.name,
                intelligence: m.intelligenceIndex,
              })),
            }
          );
          // ABORT: Don't save low-quality data to Firestore
          throw new Error(
            `Quality check failed: max intelligence ${maxIntelligence} ` +
            `< threshold ${MIN_EXPECTED_TOP_INTELLIGENCE}`
          );
        }
      }
    }

    // Batch matching complete!

    // 📊 SAVE RANK SNAPSHOTS before storing to Firestore
    await saveRankSnapshotsForList(db, topModels, "top");

    // Store in Firestore using new consolidated structure
    await db.collection("system").doc("modelLists").set({
      top: {
        models: topModels,
        lastUpdated: new Date().toISOString(),
        count: topModels.length,
      },
    }, {merge: true});

    logger.info("Successfully updated top models in Firestore", {
      count: topModels.length,
      models: topModels.map((m) => ({
        name: m.name,
        creator: m.modelCreator,
        openrouterId: m.openrouterId,
      })),
    });

    // 🔄 RESET MODEL HEALTH for all models in the top list
    // This clears failure history from previous validation cycle
    logger.info("Resetting model health for top models", {
      modelCount: topModels.length,
    });
    await Promise.all(
      topModels.map((model) => resetModelHealth(model.openrouterId))
    );

    // 🧹 CLEANUP old failures (> 2 hours)
    await cleanupOldFailures();

    // 🧹 CLEANUP old rank snapshots (keep last 90 days)
    await cleanupOldRankSnapshots(db);

    logger.info("Model health reset complete for top models");
  } catch (error) {
    logger.error("Error updating top models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update top models daily
export const updateTopModelsDaily = onSchedule(
  {
    schedule: "every day 00:00",
    secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"], // OPENROUTER from Firestore daily-lists key
    timeoutSeconds: 900,
  },
  async () => {
    await updateTopModelsLogic();
  }
);

// Manual trigger for updating top models (for testing/initialization)
export const triggerUpdateTopModels = onHttpRequest(
  {timeoutSeconds: 900, memory: "512MiB", secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"]}, // 15 min for batch matching
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateTopModelsLogic();
      res.status(200).json({
        success: true,
        message: "Top models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  });

/**
 * Helper function to update top model twins (streamlined equivalents)
 * Uses top intelligence models with web grounding to identify faster twins
 * for each model in system/modelLists.top
 *
 * Purpose: Provide faster synthesis models under prioritize=intelligence
 * when level 1 peer review (speed-focused) is enabled
 */
async function updateTopTwinsLogic() {
  logger.info("Starting top twins update");

  try {
    const db = getFirestore();

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");
    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }
    logger.info("🔐 updateTopTwinsLogic using daily-lists system key");

    // Step 1: Read current top models list
    const modelListsDoc = await db.collection("system").doc("modelLists").get();
    const modelListsData = modelListsDoc.data();

    if (!modelListsData?.top?.models || !Array.isArray(modelListsData.top.models)) {
      throw new Error("system/modelLists.top.models not found - run updateTopModelsLogic first");
    }

    const topModels = modelListsData.top.models;
    logger.info(`Found ${topModels.length} top models to find twins for`);

    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );
    const orModels = orResponse.data.data;
    const orModelMap = new Map<string, any>();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });
    logger.info(`Retrieved ${orModels.length} OpenRouter models for twin validation`);

    // Step 3: Use top intelligence models for twin matching (with fallback)
    // Take first 3 from the top list itself as matching models
    const matchingModels = topModels.slice(0, 3).map((m: any) => ({
      openrouterId: m.openrouterId,
      name: m.name,
      creator: m.modelCreator,
    }));

    logger.info("Using top intelligence models for twin matching", {
      models: matchingModels.map((m: any) => m.openrouterId),
    });

    // Build the twin matching prompt with web grounding context
    const topModelsList = topModels.map((m: any) =>
      `${m.modelCreator} | ${m.name} | ${m.openrouterId}`
    ).join("\n");

    const orModelsList = orModels
      .map((m: any) => m.id)
      .join("\n");

    const twinMatchingPrompt = `You are an AI model expert identifying "streamlined twins" - faster, lighter versions of flagship AI models.

**TASK:** For each flagship model in List A, identify its streamlined twin from List B (OpenRouter).

**WHAT IS A STREAMLINED TWIN?**
A streamlined twin is a faster, cheaper variant from the SAME provider/creator that:
- Maintains similar capabilities but optimizes for speed/cost
- Often has "flash", "lite", "turbo", "mini", "nano", or similar suffixes
- Is from the SAME provider (creator MUST match)

**CANONICAL EXAMPLES:**
- gemini-3-pro-preview → gemini-3-flash-preview (Google)
- claude-opus-4.5 → claude-sonnet-4.5 (Anthropic)  
- gpt-5.2 → gpt-5-mini (OpenAI) - use base model mini when version-specific mini doesn't exist
- deepseek-v3.2-base → deepseek-v3.2-lite (DeepSeek)
- grok-4-pro → grok-4-flash (xAI)

**CRITICAL RULES:**
1. Creator/provider MUST be the same (anthropic → anthropic, NOT anthropic → google)
2. The twin should be a known LIGHTER variant, not just a different model
3. **VERSION FLEXIBILITY**: For versioned models (e.g., gpt-5.2, claude-4.5), if no version-specific \
mini/flash exists, use the base model's mini/flash from the same family (e.g., gpt-5-mini for gpt-5.2)
4. If no clear streamlined twin exists at all, mark as "NO_TWIN"
5. Use your world knowledge and web grounding to verify these are real model pairs
6. Check that the twin OpenRouter ID actually exists in List B

**List A: Top Intelligence Models (Creator | Name | OpenRouter ID)**
${topModelsList}

**List B: Available OpenRouter Model IDs**
${orModelsList}

**RESPONSE FORMAT (Valid JSON ONLY):**
{
  "twins": [
    {
      "originalOpenrouterId": "google/gemini-3-pro-preview",
      "twinOpenrouterId": "google/gemini-3-flash-preview",
      "confidence": "high",
      "reason": "Gemini 3 Flash is the official streamlined version of Gemini 3 Pro"
    },
    {
      "originalOpenrouterId": "openai/gpt-5.2",
      "twinOpenrouterId": "openai/gpt-5-mini",
      "confidence": "high",
      "reason": "GPT-5-mini is OpenAI's streamlined model in the GPT-5 family"
    },
    {
      "originalOpenrouterId": "some-model/with-no-twin",
      "twinOpenrouterId": "NO_TWIN",
      "confidence": "high",
      "reason": "No known streamlined variant exists for this model"
    }
  ]
}

**CONFIDENCE LEVELS:**
- "high": Well-known, verified twin pair (use this to include)
- "low": Uncertain match (will fall back to original)

Return ONLY valid JSON. No markdown, no code blocks.`;

    // Step 4: Call top intelligence models for twin matching (coaching fallback hierarchy)
    // Twin matching requires nuanced judgment, so we use the best models available
    const googleApiKey = process.env.GOOGLE_API_KEY;
    // orKey already retrieved above (daily-lists system key)
    if (!googleApiKey) {
      throw new Error("Google API key not configured for twin matching");
    }

    // Use top intelligence models from the list itself (coaching fallback approach)
    // Extract Google models for direct API, others via OpenRouter
    const intelligenceModelChain: Array<{model: string; provider: "google" | "openrouter"}> = [];
    for (const topModel of topModels.slice(0, 3)) {
      const orId = topModel.openrouterId;
      if (orId.toLowerCase().startsWith("google/")) {
        // Google model - use direct Gemini API
        intelligenceModelChain.push({
          model: orId.replace("google/", ""),
          provider: "google",
        });
      } else if (orKey) {
        // Non-Google model - use via OpenRouter (using daily-lists system key)
        intelligenceModelChain.push({
          model: orId,
          provider: "openrouter",
        });
      }
    }

    // Add gemini-2.5-flash as final fallback
    intelligenceModelChain.push({model: "gemini-2.5-flash", provider: "google"});

    logger.info("Using top intelligence models for twin matching (coaching hierarchy)", {
      chain: intelligenceModelChain.map((m) => `${m.provider}:${m.model}`),
    });

    let twinMatchResult: any = null;
    let usedModel = "";

    for (const {model, provider} of intelligenceModelChain) {
      try {
        logger.info(`Attempting twin matching with ${provider}:${model}`);

        let responseText: string;

        if (provider === "google") {
          // Direct Gemini API call
          const response = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              contents: [{parts: [{text: twinMatchingPrompt}]}],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 8192,
              },
              tools: [{googleSearch: {}}], // Web grounding for verification
            },
            {
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": googleApiKey,
              },
              timeout: 180000, // 3 minute timeout for complex reasoning
            }
          );

          const candidate = response.data?.candidates?.[0];
          if (!candidate?.content?.parts?.[0]?.text) {
            const finishReason = candidate?.finishReason || "unknown";
            throw new Error(
              `No content in ${model} response (finishReason: ${finishReason})`
            );
          }
          responseText = candidate.content.parts[0].text;
        } else {
          // OpenRouter API call (using daily-lists system key)
          const response = await axios.post(
            "https://openrouter.ai/api/v1/chat/completions",
            {
              model: model,
              messages: [{role: "user", content: twinMatchingPrompt}],
              temperature: 0.1,
              max_tokens: 8192,
            },
            {
              headers: {
                "Authorization": `Bearer ${orKey}`,
                "Content-Type": "application/json",
                "HTTP-Referer": "https://ionoff.app",
                "X-Title": "ionoff Twin Matcher",
              },
              timeout: 180000, // 3 minute timeout
            }
          );

          const choice = response.data?.choices?.[0];
          if (!choice?.message?.content) {
            throw new Error(`No content in ${model} OpenRouter response`);
          }
          responseText = choice.message.content;
        }

        // Extract JSON from markdown code blocks if present
        let jsonText = responseText;
        const jsonMatch = jsonText.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (jsonMatch) {
          jsonText = jsonMatch[1].trim();
        }

        // Try to repair and parse JSON
        try {
          twinMatchResult = JSON.parse(jsonText);
        } catch {
          // Use jsonrepair for malformed JSON
          const repaired = jsonrepair(jsonText);
          twinMatchResult = JSON.parse(repaired);
        }

        usedModel = `${provider}:${model}`;

        logger.info(`✅ Twin matching succeeded with ${provider}:${model}`, {
          twinsFound: twinMatchResult.twins?.length || 0,
        });
        break; // Success, exit fallback loop
      } catch (error) {
        logger.warn(`Twin matching failed with ${provider}:${model}`, {
          error: error instanceof Error ? error.message : String(error),
        });
        // Continue to next fallback model
      }
    }

    if (!twinMatchResult?.twins || !Array.isArray(twinMatchResult.twins)) {
      throw new Error("All twin matching attempts failed");
    }

    // Step 5: Build twin map and validate
    const twinMap = new Map<string, string>();
    for (const twin of twinMatchResult.twins) {
      // Skip entries with missing required fields
      if (!twin.originalOpenrouterId) {
        logger.warn("Skipping twin entry with missing originalOpenrouterId");
        continue;
      }

      // No twin, low confidence, or null twinOpenrouterId - use original
      if (!twin.twinOpenrouterId ||
          twin.twinOpenrouterId === "NO_TWIN" ||
          twin.confidence === "low") {
        twinMap.set(twin.originalOpenrouterId, twin.originalOpenrouterId);
        logger.info(`No twin for ${twin.originalOpenrouterId}: ${twin.reason || "no match"}`);
      } else {
        // Check if twin exists in OpenRouter
        const twinExists = orModelMap.has(twin.twinOpenrouterId.toLowerCase());
        if (twinExists) {
          twinMap.set(twin.originalOpenrouterId, twin.twinOpenrouterId);
          logger.info(`✅ Twin pair: ${twin.originalOpenrouterId} → ${twin.twinOpenrouterId}`);
        } else {
          // Twin doesn't exist on OpenRouter - use original
          twinMap.set(twin.originalOpenrouterId, twin.originalOpenrouterId);
          logger.warn(`Twin ${twin.twinOpenrouterId} not found on OpenRouter, using original`);
        }
      }
    }

    // Step 6: Validate twin models with API calls
    const topTwins: any[] = [];
    for (const topModel of topModels) {
      const originalId = topModel.openrouterId;
      const twinId = twinMap.get(originalId) || originalId;
      const isTwin = twinId !== originalId;

      // Validate twin if it's different from original
      let validatedTwinId = twinId;
      if (isTwin) {
        logger.info(`Validating twin ${twinId} for ${originalId}`);
        const isValid = await validateOpenRouterModel(twinId, orKey);
        if (!isValid) {
          logger.warn(`Twin ${twinId} validation failed, falling back to original`);
          validatedTwinId = originalId;
        }
      }

      const twinModelData = orModelMap.get(validatedTwinId.toLowerCase());

      topTwins.push({
        // Original model info
        originalOpenrouterId: originalId,
        originalName: topModel.name,
        originalCreator: topModel.modelCreator,
        intelligenceIndex: topModel.intelligenceIndex,
        // Twin info
        twinOpenrouterId: validatedTwinId,
        twinName: twinModelData?.name || validatedTwinId,
        isTwin: validatedTwinId !== originalId,
        // Metadata
        lastUpdated: new Date().toISOString(),
      });

      logger.info(`Added twin entry: ${originalId} → ${validatedTwinId}`, {
        isTwin: validatedTwinId !== originalId,
      });
    }

    // Step 7: Write to Firestore
    await db.collection("system").doc("modelLists").set({
      topTwins: {
        models: topTwins,
        lastUpdated: new Date().toISOString(),
        count: topTwins.length,
        matchingModelUsed: usedModel,
        actualTwinsCount: topTwins.filter((t) => t.isTwin).length,
      },
    }, {merge: true});

    logger.info("✅ Top twins update complete", {
      totalModels: topTwins.length,
      actualTwins: topTwins.filter((t) => t.isTwin).length,
      fallbacksToOriginal: topTwins.filter((t) => !t.isTwin).length,
    });
  } catch (error) {
    logger.error("Error updating top twins", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update top twins daily (runs after top models update)
export const updateTopTwinsDaily = onSchedule(
  {
    schedule: "every day 00:10",
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from Firestore daily-lists key
    timeoutSeconds: 300,
  },
  async () => {
    await updateTopTwinsLogic();
  }
);

// Manual trigger for updating top twins
export const triggerUpdateTopTwins = onHttpRequest(
  {
    timeoutSeconds: 300,
    memory: "512MiB",
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from Firestore daily-lists key
  },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateTopTwinsLogic();
      res.status(200).json({
        success: true,
        message: "Top twins updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Helper function to update speedy models from Artificial Analysis
 * Fetches models sorted by speed, matches with OpenRouter, stores in Firestore
 */
async function updateSpeedyModelsLogic() {
  logger.info("Starting speedy models update");

  try {
    const db = getFirestore();

    // Get API keys
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");

    if (!aaKey) {
      throw new Error("Artificial Analysis API key not configured");
    }

    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 updateSpeedyModelsLogic using daily-lists system key");

    // Fetch models from Artificial Analysis
    logger.info("Fetching models from Artificial Analysis API");
    const models = await fetchAllAAModels(aaKey);
    logger.info(`Retrieved ${models.length} models from Artificial Analysis`);

    // Fetch available models from OpenRouter
    logger.info("Fetching available models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );

    const orModels = orResponse.data.data;
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Create OpenRouter model lookup
    const orModelMap = new Map();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });

    // Sort by speed (output tokens per second)
    const sortedModels = models
      .filter((m: any) => m.median_output_tokens_per_second)
      .sort((a: any, b: any) => {
        const aSpeed = a.median_output_tokens_per_second;
        const bSpeed = b.median_output_tokens_per_second;
        return bSpeed - aSpeed; // Descending (faster first)
      });

    logger.info(`Found ${sortedModels.length} models with speed data`);
    logger.info(
      "Sample of fastest AA models",
      sortedModels.slice(0, 5).map((m: any) => ({
        name: m.name,
        creator: m.model_creator?.name,
        speed: m.median_output_tokens_per_second,
      })),
    );

    // Use Gemini for BATCH model matching
    const googleApiKey = process.env.GOOGLE_API_KEY;

    if (!googleApiKey) {
      throw new Error("Google API key not configured");
    }

    logger.info("Using Gemini for BATCH model matching");

    // Get ALL OpenRouter models
    const orModelList = Array.from(orModelMap.keys()).map((id) => ({
      id,
      name: orModelMap.get(id).name,
    }));

    const speedyModels: any[] = [];
    const usedCreators = new Set<string>();
    const candidateSummary: any[] = [];
    const allNoMatches: any[] = [];
    const CHUNK_SIZE = 50;
    const MAX_MODELS_TO_SCAN = 300;

    // Loop through sorted models in chunks until we have 10 valid matches
    const MAX_CHUNK_RETRIES = 3;
    const failedChunks: number[] = [];

    for (
      let i = 0;
      i < sortedModels.length &&
      i < MAX_MODELS_TO_SCAN &&
      speedyModels.length < 10;
      i += CHUNK_SIZE
    ) {
      const chunk = sortedModels.slice(i, i + CHUNK_SIZE);
      const chunkNumber = i / CHUNK_SIZE + 1;
      logger.info(`Processing speedy chunk ${chunkNumber}`, {
        startIndex: i,
        chunkSize: chunk.length,
        currentSpeedyModelsCount: speedyModels.length,
      });

      let chunkSuccess = false;
      let lastChunkError: Error | null = null;

      // Retry loop for this chunk
      for (
        let retryAttempt = 0;
        retryAttempt < MAX_CHUNK_RETRIES;
        retryAttempt++
      ) {
        if (retryAttempt > 0) {
          const delayMs = Math.pow(2, retryAttempt) * 1000;
          logger.info(
            "🔄 Retrying speedy chunk " + chunkNumber +
            " (attempt " + (retryAttempt + 1) + "/" + MAX_CHUNK_RETRIES +
            ") after " + delayMs + "ms delay"
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        try {
          // Call batch matching for this chunk
          const {matches, noMatches} = await batchMatchModels(
            chunk,
            orModelList,
            googleApiKey,
            orKey
          );

          allNoMatches.push(...noMatches);
          chunkSuccess = true;

          logger.info(`Batch results for speedy chunk ${chunkNumber}`, {
            potentialMatches: matches.length,
            noMatches: noMatches.length,
          });

          for (const {aaModel, openrouterId} of matches) {
            if (speedyModels.length >= 10) break;

            const creator = aaModel.model_creator.name;

            // Skip if we already matched a model from this creator
            if (usedCreators.has(creator)) {
              logger.info("⏭️  Skipping - creator already used", {
                name: aaModel.name,
                creator,
              });
              continue;
            }

            // Extract reasoning mode from model name
            const reasoningModeMatch =
              aaModel.name.match(/\((high|medium|low)\)/i);
            const defaultReasoningEffort = reasoningModeMatch ?
              reasoningModeMatch[1].toLowerCase() :
              null;

            candidateSummary.push({
              name: aaModel.name,
              creator,
              speed: aaModel.median_output_tokens_per_second,
              openrouterId,
            });

            logger.info(
              `Processing speedy match ${speedyModels.length + 1}/10 ` +
              `(Chunk ${chunkNumber})`,
              {
                name: aaModel.name,
                creator,
                openrouterId,
                reasoningMode: defaultReasoningEffort,
              }
            );

            // openrouterId already provided by batch matching
            // Just validate it exists and has required fields
            const orModelData = orModelMap.get(openrouterId.toLowerCase());

            if (!orModelData) {
              logger.warn("OpenRouter model not found", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            if (!orModelData.pricing || !orModelData.context_length) {
              logger.warn("OpenRouter model missing pricing/context", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Validate model works (API call test)
            const isValid = await validateOpenRouterModel(
              openrouterId,
              orKey,
              aaModel,
              db
            );

            if (!isValid) {
              logger.info("⏭️  Skipping - validation failed", {
                name: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Store match in cache for future use
            await storeMatch(db, aaModel, openrouterId, "gemini", orModelData);

            // Add model to speedy models list
            speedyModels.push({
              id: aaModel.id,
              name: aaModel.name,
              modelCreator: creator,
              speed: aaModel.median_output_tokens_per_second,
              openrouterId,
              ...(defaultReasoningEffort && {
                defaultReasoningEffort,
              }),
              lastUpdated: new Date().toISOString(),
            });

            logger.info(`✅ Added speedy model ${speedyModels.length}/10`, {
              name: aaModel.name,
              openrouterId,
              speed: aaModel.median_output_tokens_per_second,
              defaultReasoning: defaultReasoningEffort || "none",
            });

            usedCreators.add(creator);
          }

          // Chunk processed successfully, break out of retry loop
          break;
        } catch (error) {
          lastChunkError =
            error instanceof Error ? error : new Error(String(error));
          logger.error(
            "Error processing speedy chunk " + chunkNumber +
            " (attempt " + (retryAttempt + 1) + "/" + MAX_CHUNK_RETRIES + ")",
            {error: lastChunkError.message}
          );
        }
      } // End of retry loop

      // If all retries failed for this chunk, log critical warning
      if (!chunkSuccess) {
        failedChunks.push(chunkNumber);
        logger.error(
          "❌ CRITICAL: Speedy chunk " + chunkNumber +
          " failed after " + MAX_CHUNK_RETRIES + " retries",
          {
            startIndex: i,
            endIndex: i + CHUNK_SIZE,
            lastError: lastChunkError?.message,
            // Log first 5 model names
            modelsInChunk: chunk.slice(0, 5).map((m: any) => m.name),
          }
        );
      }
    }

    // Use accumulated noMatches for final logging if needed
    const noMatches = allNoMatches;

    // Log if we didn't get 10 models
    if (speedyModels.length < 10) {
      logger.warn(`Only found ${speedyModels.length}/10 valid speedy models`, {
        noMatchesCount: noMatches.length,
      });
    }

    // 🚨 CRITICAL: Warn if early chunks failed
    if (failedChunks.length > 0) {
      logger.error(
        "⚠️ WARNING: " + failedChunks.length + " speedy chunk(s) failed",
        {
          failedChunks,
          criticalChunk1Failed: failedChunks.includes(1),
        }
      );

      // If chunk 1 failed, validate speed scores
      if (failedChunks.includes(1) && speedyModels.length > 0) {
        const maxSpeed = Math.max(...speedyModels.map((m) => m.speed));
        // Top speedy models should have 200+ tokens/sec
        const MIN_EXPECTED_SPEED = 150;

        if (maxSpeed < MIN_EXPECTED_SPEED) {
          logger.error(
            "❌ QUALITY CHECK FAILED: Highest speed is " + maxSpeed +
            " tokens/sec, expected at least " + MIN_EXPECTED_SPEED +
            ". Chunk 1 failure likely caused low-quality list. ABORTING.",
            {
              maxSpeed,
              threshold: MIN_EXPECTED_SPEED,
              topModelSpeeds: speedyModels.map((m) => ({
                name: m.name,
                speed: m.speed,
              })),
            }
          );
          // ABORT: Don't save low-quality data to Firestore
          throw new Error(
            `Quality check failed: max speed ${maxSpeed} ` +
            `< threshold ${MIN_EXPECTED_SPEED}`
          );
        }
      }
    }

    // Batch matching complete for speedy models!

    // Store in Firestore using new consolidated structure
    await db.collection("system").doc("modelLists").set({
      speedy: {
        models: speedyModels,
        lastUpdated: new Date().toISOString(),
        count: speedyModels.length,
      },
    }, {merge: true});

    logger.info("Successfully updated speedy models in Firestore", {
      count: speedyModels.length,
      models: speedyModels.map((m) => ({
        name: m.name,
        creator: m.modelCreator,
        openrouterId: m.openrouterId,
        speed: m.speed,
      })),
      initialCandidates: candidateSummary.slice(0, 15),
    });
  } catch (error) {
    logger.error("Error updating speedy models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update speedy models daily
export const updateSpeedyModelsDaily = onSchedule(
  {
    schedule: "every day 00:30",
    secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"], // OPENROUTER from Firestore daily-lists key
    timeoutSeconds: 540,
  },
  async () => {
    await updateSpeedyModelsLogic();
  }
);
// Manual trigger for updating speedy models
export const triggerUpdateSpeedyModels = onHttpRequest(
  {timeoutSeconds: 540, memory: "512MiB", secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"]},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateSpeedyModelsLogic();
      res.status(200).json({
        success: true,
        message: "Speedy models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  });

/**
 * Helper function to update balanced models from Artificial Analysis
 * Balances intelligence and speed
 */
async function updateBalancedModelsLogic() {
  logger.info("Starting balanced models update");

  try {
    const db = getFirestore();

    // Get API keys
    const aaKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const orKey = await getSystemFunctionalityKey("daily-lists");

    if (!aaKey) {
      throw new Error("Artificial Analysis API key not configured");
    }

    if (!orKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 updateBalancedModelsLogic using daily-lists system key");

    // Fetch models from Artificial Analysis
    logger.info("Fetching models from Artificial Analysis API");
    const models = await fetchAllAAModels(aaKey);
    logger.info(`Retrieved ${models.length} models from Artificial Analysis`);

    // Fetch available models from OpenRouter
    logger.info("Fetching available models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {headers: {"Authorization": `Bearer ${orKey}`}}
    );

    const orModels = orResponse.data.data;
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Create OpenRouter model lookup
    const orModelMap = new Map();
    orModels.forEach((m: any) => {
      orModelMap.set(m.id.toLowerCase(), m);
    });

    // 🎯 RANK-BASED BALANCED SCORING
    // Step 1: Filter models with both intelligence and speed data
    const modelsWithData = models.filter((m: any) =>
      m.evaluations?.artificial_analysis_intelligence_index &&
      m.median_output_tokens_per_second
    );

    // Step 2: Sort by intelligence (descending) and assign ranks
    const byIntelligence = [...modelsWithData].sort((a: any, b: any) =>
      b.evaluations.artificial_analysis_intelligence_index -
      a.evaluations.artificial_analysis_intelligence_index
    );
    const intelligenceRankMap = new Map<string, number>();
    byIntelligence.forEach((m: any, idx: number) => {
      intelligenceRankMap.set(m.id, idx + 1); // 1-indexed rank
    });

    // Step 3: Sort by speed (descending) and assign ranks
    const bySpeed = [...modelsWithData].sort((a: any, b: any) =>
      b.median_output_tokens_per_second - a.median_output_tokens_per_second
    );
    const speedRankMap = new Map<string, number>();
    bySpeed.forEach((m: any, idx: number) => {
      speedRankMap.set(m.id, idx + 1); // 1-indexed rank
    });

    // Step 4: Calculate combined rank score (lower = better)
    const sortedModels = modelsWithData
      .map((m: any) => {
        const intRank = intelligenceRankMap.get(m.id) || 999;
        const spdRank = speedRankMap.get(m.id) || 999;
        return {
          ...m,
          intelligenceRank: intRank,
          speedRank: spdRank,
          // Combined rank: sum of ranks (lower = better balanced)
          combinedRank: intRank + spdRank,
        };
      })
      .sort((a: any, b: any) => a.combinedRank - b.combinedRank);

    logger.info(`Found ${sortedModels.length} models with balanced data`);
    logger.info(
      "Sample of top balanced AA models (by combined rank)",
      sortedModels.slice(0, 5).map((m: any) => ({
        name: m.name,
        creator: m.model_creator?.name,
        intelligence: m.evaluations.artificial_analysis_intelligence_index,
        speed: m.median_output_tokens_per_second,
        intelligenceRank: m.intelligenceRank,
        speedRank: m.speedRank,
        combinedRank: m.combinedRank,
      })),
    );

    // Use Gemini for BATCH model matching
    const googleApiKey = process.env.GOOGLE_API_KEY;

    if (!googleApiKey) {
      throw new Error("Google API key not configured");
    }

    logger.info("Using Gemini for BATCH model matching");

    // Get ALL OpenRouter models
    const orModelList = Array.from(orModelMap.keys()).map((id) => ({
      id,
      name: orModelMap.get(id).name,
    }));

    const balancedModels: any[] = [];
    const usedCreators = new Set<string>();
    const candidateSummary: any[] = [];
    const allNoMatches: any[] = [];
    const CHUNK_SIZE = 50;
    const MAX_MODELS_TO_SCAN = 300;

    // Loop through sorted models in chunks until we have 10 valid matches
    const MAX_CHUNK_RETRIES = 3;
    const failedChunks: number[] = [];

    for (
      let i = 0;
      i < sortedModels.length &&
      i < MAX_MODELS_TO_SCAN &&
      balancedModels.length < 10;
      i += CHUNK_SIZE
    ) {
      const chunk = sortedModels.slice(i, i + CHUNK_SIZE);
      const chunkNumber = i / CHUNK_SIZE + 1;
      logger.info(`Processing balanced chunk ${chunkNumber}`, {
        startIndex: i,
        chunkSize: chunk.length,
        currentBalancedModelsCount: balancedModels.length,
      });

      let chunkSuccess = false;
      let lastChunkError: Error | null = null;

      // Retry loop for this chunk
      for (
        let retryAttempt = 0;
        retryAttempt < MAX_CHUNK_RETRIES;
        retryAttempt++
      ) {
        if (retryAttempt > 0) {
          const delayMs = Math.pow(2, retryAttempt) * 1000;
          logger.info(
            "🔄 Retrying balanced chunk " + chunkNumber +
            " (attempt " + (retryAttempt + 1) + "/" + MAX_CHUNK_RETRIES +
            ") after " + delayMs + "ms delay"
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        try {
          // Call batch matching for this chunk
          const {matches, noMatches} = await batchMatchModels(
            chunk,
            orModelList,
            googleApiKey,
            orKey
          );

          allNoMatches.push(...noMatches);
          chunkSuccess = true;

          logger.info(`Batch results for balanced chunk ${chunkNumber}`, {
            potentialMatches: matches.length,
            noMatches: noMatches.length,
          });

          for (const {aaModel, openrouterId} of matches) {
            if (balancedModels.length >= 10) break;

            const creator = aaModel.model_creator.name;

            // Skip if we already matched a model from this creator
            if (usedCreators.has(creator)) {
              logger.info("⏭️  Skipping - creator already used", {
                name: aaModel.name,
                creator,
              });
              continue;
            }

            // Extract reasoning mode from model name
            const reasoningModeMatch =
              aaModel.name.match(/\((high|medium|low)\)/i);
            const defaultReasoningEffort = reasoningModeMatch ?
              reasoningModeMatch[1].toLowerCase() :
              null;

            candidateSummary.push({
              name: aaModel.name,
              creator,
              intelligence:
                aaModel.evaluations.artificial_analysis_intelligence_index,
              speed: aaModel.median_output_tokens_per_second,
              intelligenceRank: aaModel.intelligenceRank,
              speedRank: aaModel.speedRank,
              combinedRank: aaModel.combinedRank,
              openrouterId,
            });

            logger.info(
              `Processing balanced match ${balancedModels.length + 1}/10 ` +
              `(Chunk ${chunkNumber})`,
              {
                name: aaModel.name,
                creator,
                openrouterId,
                reasoningMode: defaultReasoningEffort,
              }
            );

            // openrouterId already provided by batch matching
            // Just validate it exists and has required fields
            const orModelData = orModelMap.get(openrouterId.toLowerCase());

            if (!orModelData) {
              logger.warn("OpenRouter model not found", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            if (!orModelData.pricing || !orModelData.context_length) {
              logger.warn("OpenRouter model missing pricing/context", {
                aaModel: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Validate model works (API call test)
            const isValid = await validateOpenRouterModel(
              openrouterId,
              orKey,
              aaModel,
              db
            );

            if (!isValid) {
              logger.info("⏭️  Skipping - validation failed", {
                name: aaModel.name,
                openrouterId,
              });
              continue;
            }

            // Store match in cache for future use
            await storeMatch(db, aaModel, openrouterId, "gemini", orModelData);

            // Add model to balanced models list
            balancedModels.push({
              id: aaModel.id,
              name: aaModel.name,
              modelCreator: creator,
              intelligenceIndex:
                aaModel.evaluations.artificial_analysis_intelligence_index,
              speed: aaModel.median_output_tokens_per_second,
              // 🎯 Rank-based scoring (lower = better)
              intelligenceRank: aaModel.intelligenceRank,
              speedRank: aaModel.speedRank,
              combinedRank: aaModel.combinedRank,
              openrouterId,
              ...(defaultReasoningEffort && {
                defaultReasoningEffort,
              }),
              lastUpdated: new Date().toISOString(),
            });

            logger.info(`✅ Added balanced model ${balancedModels.length}/10`, {
              name: aaModel.name,
              openrouterId,
              intelligenceRank: aaModel.intelligenceRank,
              speedRank: aaModel.speedRank,
              combinedRank: aaModel.combinedRank,
              defaultReasoning: defaultReasoningEffort || "none",
            });

            usedCreators.add(creator);
          }

          // Chunk processed successfully, break out of retry loop
          break;
        } catch (error) {
          lastChunkError =
            error instanceof Error ? error : new Error(String(error));
          logger.error(
            "Error processing balanced chunk " + chunkNumber +
            " (attempt " + (retryAttempt + 1) + "/" + MAX_CHUNK_RETRIES + ")",
            {error: lastChunkError.message}
          );
        }
      } // End of retry loop

      // If all retries failed for this chunk, log critical warning
      if (!chunkSuccess) {
        failedChunks.push(chunkNumber);
        logger.error(
          "❌ CRITICAL: Balanced chunk " + chunkNumber +
          " failed after " + MAX_CHUNK_RETRIES + " retries",
          {
            startIndex: i,
            endIndex: i + CHUNK_SIZE,
            lastError: lastChunkError?.message,
            // Log first 5 model names
            modelsInChunk: chunk.slice(0, 5).map((m: any) => m.name),
          }
        );
      }
    }

    // Use accumulated noMatches for final logging if needed
    const noMatches = allNoMatches;

    // Log if we didn't get 10 models
    if (balancedModels.length < 10) {
      logger.warn(
        `Only found ${balancedModels.length}/10 valid balanced models`,
        {
          noMatchesCount: noMatches.length,
        }
      );
    }

    // 🚨 CRITICAL: Warn if early chunks failed
    if (failedChunks.length > 0) {
      logger.error(
        "⚠️ WARNING: " + failedChunks.length + " balanced chunk(s) failed",
        {
          failedChunks,
          criticalChunk1Failed: failedChunks.includes(1),
        }
      );

      // If chunk 1 failed, validate combined ranks
      // Lower combinedRank = better, top models should have rank < 20
      if (failedChunks.includes(1) && balancedModels.length > 0) {
        const bestRank = Math.min(
          ...balancedModels.map((m) => m.combinedRank)
        );
        // Top balanced models should have combinedRank < 20
        // (e.g., #5 intelligence + #5 speed = 10)
        const MAX_EXPECTED_RANK = 50;

        if (bestRank > MAX_EXPECTED_RANK) {
          logger.error(
            "❌ QUALITY CHECK FAILED: Best combined rank is " +
            bestRank + ", expected at most " + MAX_EXPECTED_RANK +
            ". Chunk 1 failure likely caused low-quality list. ABORTING.",
            {
              bestRank,
              threshold: MAX_EXPECTED_RANK,
              topModelRanks: balancedModels.map((m) => ({
                name: m.name,
                intelligenceRank: m.intelligenceRank,
                speedRank: m.speedRank,
                combinedRank: m.combinedRank,
              })),
            }
          );
          // ABORT: Don't save low-quality data to Firestore
          throw new Error(
            `Quality check failed: best rank ${bestRank} ` +
            `> threshold ${MAX_EXPECTED_RANK}`
          );
        }
      }
    }

    // Batch matching complete for balanced models!

    // 📊 SAVE RANK SNAPSHOTS before storing to Firestore
    await saveRankSnapshotsForList(db, balancedModels, "balanced");

    // Store in Firestore using new consolidated structure
    await db.collection("system").doc("modelLists").set({
      balanced: {
        models: balancedModels,
        lastUpdated: new Date().toISOString(),
        count: balancedModels.length,
      },
    }, {merge: true});

    logger.info("Successfully updated balanced models in Firestore", {
      count: balancedModels.length,
      models: balancedModels.map((m) => ({
        name: m.name,
        creator: m.modelCreator,
        openrouterId: m.openrouterId,
        combinedRank: m.combinedRank,
      })),
      initialCandidates: candidateSummary.slice(0, 15),
    });

    // 🔄 RESET MODEL HEALTH for all models in the balanced list
    // This clears failure history from previous validation cycle
    logger.info("Resetting model health for balanced models", {
      modelCount: balancedModels.length,
    });
    await Promise.all(
      balancedModels.map((model) => resetModelHealth(model.openrouterId))
    );

    // 🧹 CLEANUP old failures (> 2 hours)
    await cleanupOldFailures();

    // 🧹 CLEANUP old rank snapshots (keep last 90 days)
    await cleanupOldRankSnapshots(db);

    logger.info("Model health reset complete for balanced models");
  } catch (error) {
    logger.error("Error updating balanced models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update balanced models daily
export const updateBalancedModelsDaily = onSchedule(
  {
    schedule: "every day 00:15",
    secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"], // OPENROUTER from Firestore daily-lists key
    timeoutSeconds: 540,
  },
  async () => {
    await updateBalancedModelsLogic();
  }
);

// Manual trigger for updating balanced models
export const triggerUpdateBalancedModels = onHttpRequest(
  {timeoutSeconds: 900, memory: "512MiB", secrets: ["GOOGLE_API_KEY", "ARTIFICIAL_ANALYSIS_API_KEY"]}, // 15 min for batch matching
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateBalancedModelsLogic();
      res.status(200).json({
        success: true,
        message: "Balanced models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Helper function to update value (IQ/$ balance) models.
 * Takes the existing top 10 IQ models from the intelligence list,
 * fetches current OR pricing, ranks by IQ position + cost rank
 * among the 10, and re-sorts by combined rank (lowest = best value).
 */
async function updateValueModelsLogic() {
  logger.info("Starting value (IQ/$ balance) models update");

  try {
    const db = getFirestore();

    // Step 1: Read the existing intelligence (top) list from Firestore
    const modelListsDoc = await db.collection("system")
      .doc("modelLists").get();
    const topList = modelListsDoc.data()?.top;

    if (!topList || !topList.models || topList.models.length === 0) {
      throw new Error(
        "Intelligence (top) list not found or empty — " +
        "run updateTopModelsDaily first"
      );
    }

    const topModels = topList.models;
    logger.info(`Read ${topModels.length} models from intelligence list`);

    // Step 2: Fetch current OR pricing
    logger.info("Fetching current OpenRouter pricing");
    const orResponse = await axios.get("https://openrouter.ai/api/v1/models");
    const orModels = orResponse.data.data;
    const orCostMap = new Map<string, number>();
    orModels.forEach((m: any) => {
      const cost = calculateCostPerMillion(m.pricing);
      if (cost !== null) {
        orCostMap.set(m.id.toLowerCase(), cost);
      }
    });

    // Step 3: IQ rank = position in the intelligence list (1-indexed)
    const withData = topModels.map((m: any, idx: number) => {
      const cost = orCostMap.get(m.openrouterId.toLowerCase()) ?? null;
      return {...m, iqRank: idx + 1, costPerMillion: cost};
    });

    // Step 4: Cost rank among these models (cheapest = rank 1)
    // Models with unknown cost go to the end
    const byCost = [...withData].sort((a: any, b: any) =>
      (a.costPerMillion ?? 999999) - (b.costPerMillion ?? 999999)
    );
    byCost.forEach((m: any, idx: number) => {
      m.costRank = idx + 1;
    });

    // Step 5: Combined rank (IQ rank + cost rank), sort ascending
    withData.forEach((m: any) => {
      m.combinedRank = m.iqRank + m.costRank;
    });
    const valueModels = [...withData].sort(
      (a: any, b: any) => a.combinedRank - b.combinedRank
    );

    logger.info("Value models ranked by IQ + cost within top 10", {
      models: valueModels.map((m: any) => ({
        name: m.name,
        creator: m.modelCreator,
        openrouterId: m.openrouterId,
        iq: m.intelligenceIndex,
        iqRank: m.iqRank,
        costPerMillion: m.costPerMillion,
        costRank: m.costRank,
        combinedRank: m.combinedRank,
      })),
    });

    // Step 6: Update the rank fields on each model for storage
    const modelsToStore = valueModels.map((m: any) => ({
      id: m.id,
      name: m.name,
      modelCreator: m.modelCreator,
      intelligenceIndex: m.intelligenceIndex,
      costPerMillion: m.costPerMillion,
      intelligenceRank: m.iqRank,
      costRank: m.costRank,
      combinedRank: m.combinedRank,
      openrouterId: m.openrouterId,
      ...(m.defaultReasoningEffort && {
        defaultReasoningEffort: m.defaultReasoningEffort,
      }),
      lastUpdated: new Date().toISOString(),
    }));

    // 📊 SAVE RANK SNAPSHOTS
    await saveRankSnapshotsForList(db, modelsToStore, "value");

    // Store in Firestore
    await db.collection("system").doc("modelLists").set({
      value: {
        models: modelsToStore,
        lastUpdated: new Date().toISOString(),
        count: modelsToStore.length,
      },
    }, {merge: true});

    logger.info("Successfully updated value models in Firestore", {
      count: modelsToStore.length,
    });
  } catch (error) {
    logger.error("Error updating value models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update value (IQ/$ balance) models daily
// Runs after the intelligence list update (00:05) so the top list is fresh
export const updateValueModelsDaily = onSchedule(
  {
    schedule: "every day 00:20",
    timeoutSeconds: 120,
  },
  async () => {
    await updateValueModelsLogic();
  }
);

// Manual trigger for updating value models
export const triggerUpdateValueModels = onHttpRequest(
  {timeoutSeconds: 120},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateValueModelsLogic();
      res.status(200).json({
        success: true,
        message: "Value models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Calculate average cost per million tokens from pricing object
 * @param {any} pricing - Pricing object with prompt and completion costs
 * @return {number | null} Average cost per million tokens or null if invalid
 */
function calculateCostPerMillion(pricing: any): number | null {
  if (!pricing) return null;

  const promptCost = parseFloat(pricing.prompt);
  const completionCost = parseFloat(pricing.completion);

  if (isNaN(promptCost) || isNaN(completionCost)) {
    return null;
  }

  // Average of prompt and completion costs (already per million tokens)
  return (promptCost + completionCost) / 2;
}

/**
 * Update all OpenRouter models in Firestore with pricing and cost ranks
 * This creates a comprehensive collection of all OR models for cost ranking
 */
async function updateOpenRouterModelsLogic() {
  logger.info("Starting OpenRouter models collection update");

  try {
    const db = getFirestore();

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const openRouterApiKey = await getSystemFunctionalityKey("daily-lists");

    if (!openRouterApiKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 updateOpenRouterModelsLogic using daily-lists system key");

    // Fetch all available models from OpenRouter
    logger.info("Fetching all models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {
        headers: {"Authorization": `Bearer ${openRouterApiKey}`},
        timeout: 30000,
      }
    );

    const orModels = orResponse.data?.data || [];
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Calculate cost per million for each model and build array
    const modelsWithCosts: Array<{
      id: string;
      name: string;
      costPerMillion: number;
      pricing: any;
      context_length?: number;
      top_provider?: any;
      architecture?: any;
    }> = [];

    for (const model of orModels) {
      if (!model.pricing) {
        continue;
      }

      const costPerMillion = calculateCostPerMillion(model.pricing);

      if (costPerMillion !== null) {
        modelsWithCosts.push({
          id: model.id,
          name: model.name,
          costPerMillion: costPerMillion,
          pricing: model.pricing,
          context_length: model.context_length,
          top_provider: model.top_provider,
          architecture: model.architecture,
        });
      }
    }

    logger.info(`Calculated costs for ${modelsWithCosts.length} models`);

    if (modelsWithCosts.length === 0) {
      throw new Error("No models with valid pricing found");
    }

    // Sort by cost to assign cost ranks (lower cost = lower rank = better)
    modelsWithCosts.sort((a, b) => a.costPerMillion - b.costPerMillion);

    // Assign cost ranks
    modelsWithCosts.forEach((model, idx) => {
      (model as any).costRank = idx + 1; // 1 = cheapest
    });

    logger.info("Assigned cost ranks", {
      totalModels: modelsWithCosts.length,
      cheapestModel: modelsWithCosts[0]?.name,
      cheapestCost: modelsWithCosts[0]?.costPerMillion,
      mostExpensiveModel: modelsWithCosts[modelsWithCosts.length - 1]?.name,
      mostExpensiveCost:
        modelsWithCosts[modelsWithCosts.length - 1]?.costPerMillion,
    });

    // Batch write to Firestore (500 per batch to stay under limits)
    const batch = db.batch();
    const collectionRef = db.collection("openrouterModels");
    let batchCount = 0;

    for (const model of modelsWithCosts) {
      const docRef = collectionRef.doc(model.id.replace(/\//g, "_"));
      batch.set(docRef, {
        openrouterId: model.id,
        name: model.name,
        pricing: model.pricing,
        costPerMillion: model.costPerMillion,
        costRank: (model as any).costRank,
        isFree: model.costPerMillion === 0,
        context_length: model.context_length || null,
        top_provider: model.top_provider || null,
        architecture: model.architecture || null,
        lastUpdated: new Date().toISOString(),
      });

      batchCount++;

      // Commit every 500 writes (Firestore limit)
      if (batchCount % 500 === 0) {
        await batch.commit();
        logger.info(`Committed batch of 500 models (${batchCount} total)`);
      }
    }

    // Commit remaining
    if (batchCount % 500 !== 0) {
      await batch.commit();
      logger.info(`Committed final batch (${batchCount} total models)`);
    }

    // Store summary metadata
    const freeModelsCount =
      modelsWithCosts.filter((m) => m.costPerMillion === 0).length;
    const paidModelsCount = modelsWithCosts.length - freeModelsCount;

    await db.collection("system").doc("openrouterModelsMetadata").set({
      totalModels: modelsWithCosts.length,
      freeModelsCount,
      paidModelsCount,
      lastUpdated: new Date().toISOString(),
      cheapestModel: modelsWithCosts[0]?.name,
      cheapestCost: modelsWithCosts[0]?.costPerMillion,
      mostExpensiveModel: modelsWithCosts[modelsWithCosts.length - 1]?.name,
      mostExpensiveCost:
        modelsWithCosts[modelsWithCosts.length - 1]?.costPerMillion,
    });

    logger.info("Successfully updated OpenRouter models collection", {
      totalModels: modelsWithCosts.length,
      freeModelsCount,
      paidModelsCount,
    });
  } catch (error) {
    logger.error("Error updating OpenRouter models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Calculate cost tiers ($, $$, $$$) based on percentiles of all OpenRouter
 * models. Also identifies free models ($0)
 * Now uses openrouterModels collection as source
 */
async function calculateCostTiersLogic() {
  logger.info("Starting cost tiers calculation");

  try {
    const db = getFirestore();

    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const openRouterApiKey = await getSystemFunctionalityKey("daily-lists");

    if (!openRouterApiKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 calculateCostTiersLogic using daily-lists system key");

    // Fetch all available models from OpenRouter
    logger.info("Fetching all models from OpenRouter");
    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {
        headers: {"Authorization": `Bearer ${openRouterApiKey}`},
        timeout: 30000,
      }
    );

    const orModels = orResponse.data?.data || [];
    logger.info(`Retrieved ${orModels.length} models from OpenRouter`);

    // Calculate cost per million tokens for each model
    const modelsWithCosts: Array<{id: string; costPerMillion: number}> = [];

    for (const model of orModels) {
      if (!model.pricing) {
        continue;
      }

      const costPerMillion = calculateCostPerMillion(model.pricing);

      if (costPerMillion !== null) {
        modelsWithCosts.push({
          id: model.id,
          costPerMillion: costPerMillion,
        });
      }
    }

    logger.info(`Calculated costs for ${modelsWithCosts.length} models`);

    if (modelsWithCosts.length === 0) {
      throw new Error("No models with valid pricing found");
    }

    // Separate free models (cost = 0)
    const freeModels = modelsWithCosts.filter((m) => m.costPerMillion === 0);
    const paidModels = modelsWithCosts.filter((m) => m.costPerMillion > 0);

    logger.info(`Found ${freeModels.length} free models, ` +
      `${paidModels.length} paid models`);

    // For free models, try to get intelligence scores from cache
    const freeModelsWithIntelligence = [];
    for (const freeModel of freeModels) {
      const cachedAaMatch = await getCachedReverseMatch(db, freeModel.id);
      if (cachedAaMatch && cachedAaMatch.intelligenceIndex !== null) {
        freeModelsWithIntelligence.push({
          openrouterId: freeModel.id,
          intelligenceIndex: cachedAaMatch.intelligenceIndex,
          aaModelName: cachedAaMatch.aaModelName,
          aaCreator: cachedAaMatch.aaCreator,
        });
      } else {
        // No cached match - will need to match later
        freeModelsWithIntelligence.push({
          openrouterId: freeModel.id,
          intelligenceIndex: null,
          aaModelName: null,
          aaCreator: null,
        });
      }
    }

    // Sort free models by intelligence index (highest first)
    freeModelsWithIntelligence.sort((a, b) => {
      if (a.intelligenceIndex === null) return 1; // No score goes to end
      if (b.intelligenceIndex === null) return -1;
      return b.intelligenceIndex - a.intelligenceIndex;
    });

    logger.info("Ranked free models by intelligence", {
      totalFreeModels: freeModelsWithIntelligence.length,
      withIntelligenceScore: freeModelsWithIntelligence.filter(
        (m) => m.intelligenceIndex !== null).length,
      withoutIntelligenceScore: freeModelsWithIntelligence.filter(
        (m) => m.intelligenceIndex === null).length,
    });

    // Sort paid models by cost
    const sortedCosts = paidModels
      .map((m) => m.costPerMillion)
      .sort((a, b) => a - b);

    // Calculate percentiles (33rd and 66th for backward compatibility)
    const bottomThirdIdx = Math.floor(sortedCosts.length * 0.333);
    const topThirdIdx = Math.floor(sortedCosts.length * 0.667);

    const bottomThirdCutoff = sortedCosts[bottomThirdIdx] || 0;
    const topThirdCutoff = sortedCosts[topThirdIdx] || 0;

    // Calculate percentiles 1-99 for detailed cost ranking
    const percentiles: {[key: number]: number} = {};
    for (let p = 1; p <= 99; p++) {
      const idx = Math.floor(sortedCosts.length * (p / 100));
      percentiles[p] = sortedCosts[idx] || 0;
    }

    logger.info("Calculated cost tier cutoffs", {
      totalModels: modelsWithCosts.length,
      freeModels: freeModels.length,
      paidModels: paidModels.length,
      bottomThirdCutoff,
      topThirdCutoff,
      minCost: sortedCosts[0],
      maxCost: sortedCosts[sortedCosts.length - 1],
    });

    // Store in Firestore using new consolidated config structure
    await db.collection("system").doc("config").set({
      costTiers: {
        bottomThirdCutoff,
        topThirdCutoff,
        percentiles,
        hasFreeModels: freeModels.length > 0,
        freeModelIds: freeModels.map((m) => m.id),
        freeModelsRanked: freeModelsWithIntelligence,
        lastUpdated: new Date().toISOString(),
        totalModels: modelsWithCosts.length,
        paidModelsCount: paidModels.length,
        freeModelsCount: freeModels.length,
      },
    }, {merge: true});

    logger.info("Successfully updated cost tiers in Firestore", {
      bottomThirdCutoff,
      topThirdCutoff,
      freeModelsCount: freeModels.length,
    });
  } catch (error) {
    logger.error("Error calculating cost tiers", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update OpenRouter models collection daily (00:30)
export const updateOpenRouterModelsDaily = onSchedule(
  "every day 00:30",
  async () => {
    await updateOpenRouterModelsLogic();
  }
);

// Manual trigger for updating OpenRouter models
export const triggerUpdateOpenRouterModels = onHttpRequest(
  {timeoutSeconds: 120, memory: "512MiB"}, // Higher limits for batch writes
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateOpenRouterModelsLogic();
      res.status(200).json({
        success: true,
        message: "OpenRouter models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Fetch HuggingFace popularity metrics (downloads + likes)
 * @param {string} hfId - HuggingFace model ID (e.g., "meta-llama/Llama-3.2-3B")
 * @return {Promise} - {downloads: number, likes: number}
 */
async function fetchHuggingFaceMetrics(
  hfId: string
): Promise<{downloads: number; likes: number} | null> {
  try {
    const response = await axios.get(
      `https://huggingface.co/api/models/${hfId}`,
      {timeout: 10000}
    );

    const downloads = response.data?.downloads || 0;
    const likes = response.data?.likes || 0;

    return {downloads, likes};
  } catch (error) {
    logger.warn(`Failed to fetch HF metrics for ${hfId}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
/**
 * Update balanced free models list (without AA data)
 * Formula: popularity_rank + context_length_rank
 */
async function updateBalancedFreeModelsLogic() {
  logger.info("Starting balanced free models update (no AA data)");

  try {
    const db = getFirestore();

    // 1. Get all free models from openrouterModels
    const freeModelsSnapshot = await db.collection("openrouterModels")
      .where("isFree", "==", true)
      .get();

    logger.info(`Found ${freeModelsSnapshot.size} free models`);

    // 2. Check which have AA matches
    const modelMatchesSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .get();

    const aaMatchMap = new Map<string, boolean>();
    modelMatchesSnapshot.forEach((doc) => {
      const data = doc.data();
      if (data.openrouterId && data.aaModelName) {
        const hasIntel = data.intelligenceIndex != null;
        const hasSpeed = data.speedTokensPerSec != null;
        aaMatchMap.set(
          data.openrouterId.toLowerCase(),
          hasIntel && hasSpeed
        );
      }
    });

    // 3. Fetch fresh data from OpenRouter for hugging_face_id
    // 🔐 EUMPWU: Use daily-lists system key for scheduled operations
    const openRouterApiKey = await getSystemFunctionalityKey("daily-lists");

    if (!openRouterApiKey) {
      throw new Error("daily-lists system OR key not configured");
    }

    logger.info("🔐 updateBalancedFreeModelsLogic using daily-lists system key");

    const orResponse = await axios.get(
      "https://openrouter.ai/api/v1/models",
      {
        headers: {"Authorization": `Bearer ${openRouterApiKey}`},
        timeout: 30000,
      }
    );

    const orModels = orResponse.data?.data || [];
    const orModelMap = new Map<string, any>();
    orModels.forEach((model: any) => {
      if (model.id) {
        orModelMap.set(model.id.toLowerCase(), model);
      }
    });

    // 4. Filter to free models WITHOUT AA matches
    const freeModelsWithoutAA: Array<{
      openrouterId: string;
      name: string;
      contextLength: number;
      hfId: string | null;
    }> = [];

    freeModelsSnapshot.forEach((doc) => {
      const fsData = doc.data();
      const orId = fsData.openrouterId.toLowerCase();
      const hasAAMatch = aaMatchMap.get(orId) || false;

      if (!hasAAMatch) {
        const orData = orModelMap.get(orId);
        freeModelsWithoutAA.push({
          openrouterId: fsData.openrouterId,
          name: fsData.name,
          contextLength: fsData.context_length || 0,
          hfId: orData?.hugging_face_id || null,
        });
      }
    });

    logger.info(
      `Filtered to ${freeModelsWithoutAA.length} free models without AA`
    );

    if (freeModelsWithoutAA.length === 0) {
      logger.info("No free models without AA matches. Skipping update.");
      return;
    }

    // 5. Fetch HuggingFace metrics for models with HF IDs
    const modelsWithMetrics: Array<{
      openrouterId: string;
      name: string;
      contextLength: number;
      hfId: string | null;
      downloads: number;
      likes: number;
      popularityScore: number;
    }> = [];

    for (const model of freeModelsWithoutAA) {
      let downloads = 0;
      let likes = 0;

      if (model.hfId) {
        const metrics = await fetchHuggingFaceMetrics(model.hfId);
        if (metrics) {
          downloads = metrics.downloads;
          likes = metrics.likes;
        }
      }

      // Popularity score: downloads + (likes * 100) to weight likes more
      const popularityScore = downloads + (likes * 100);

      modelsWithMetrics.push({
        ...model,
        downloads,
        likes,
        popularityScore,
      });
    }

    // 6. Rank by popularity (higher = better, so rank 1 = highest)
    const sortedByPopularity = [...modelsWithMetrics].sort(
      (a, b) => b.popularityScore - a.popularityScore
    );
    const popularityRankMap = new Map<string, number>();
    sortedByPopularity.forEach((model, index) => {
      popularityRankMap.set(model.openrouterId.toLowerCase(), index + 1);
    });

    // 7. Rank by context length (higher = better, so rank 1 = highest)
    const sortedByContext = [...modelsWithMetrics].sort(
      (a, b) => b.contextLength - a.contextLength
    );
    const contextRankMap = new Map<string, number>();
    sortedByContext.forEach((model, index) => {
      contextRankMap.set(model.openrouterId.toLowerCase(), index + 1);
    });

    // 8. Calculate balanced scores and rank
    const modelsWithBalancedScores = modelsWithMetrics.map((model) => {
      const orIdLower = model.openrouterId.toLowerCase();
      const popRank = popularityRankMap.get(orIdLower) || 999;
      const ctxRank = contextRankMap.get(orIdLower) || 999;
      const balancedScore = popRank + ctxRank;

      return {
        openrouterId: model.openrouterId,
        name: model.name,
        contextLength: model.contextLength,
        hfId: model.hfId,
        downloads: model.downloads,
        likes: model.likes,
        popularityScore: model.popularityScore,
        popularityRank: popRank,
        contextRank: ctxRank,
        balancedScore,
      };
    });

    // Sort by balanced score (lower = better)
    modelsWithBalancedScores.sort((a, b) => a.balancedScore - b.balancedScore);

    // 9. Store in Firestore
    await db.collection("system").doc("modelLists").set({
      balancedFree: {
        models: modelsWithBalancedScores,
        lastUpdated: new Date().toISOString(),
        description:
          "Free models without AA data, ranked by " +
          "HF popularity + context length",
        count: modelsWithBalancedScores.length,
        withHfIds: modelsWithBalancedScores.filter((m) => m.hfId).length,
        withoutHfIds: modelsWithBalancedScores.filter((m) => !m.hfId).length,
      },
    }, {merge: true});

    logger.info("Successfully updated balanced free models list", {
      totalModels: modelsWithBalancedScores.length,
      withHfIds: modelsWithBalancedScores.filter((m) => m.hfId).length,
      withoutHfIds: modelsWithBalancedScores.filter((m) => !m.hfId).length,
      topModel: modelsWithBalancedScores[0]?.name,
    });
  } catch (error) {
    logger.error("Error updating balanced free models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update balanced free models daily (01:30)
export const updateBalancedFreeModelsDaily = onSchedule(
  "every day 01:30",
  async () => {
    await updateBalancedFreeModelsLogic();
  }
);

// Manual trigger for updating balanced free models
export const triggerUpdateBalancedFreeModels = onHttpRequest(
  {timeoutSeconds: 540, memory: "512MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateBalancedFreeModelsLogic();
      res.status(200).json({
        success: true,
        message: "Balanced free models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

/**
 * Amalgamate free models: AA-ranked free at top, then balanced free,
 * with deduplication by model creator
 */
async function updateUnifiedFreeModelsLogic() {
  logger.info("Starting unified free models amalgamation");

  try {
    const db = getFirestore();

    // 1. Fetch ALL models with AA matches (BEFORE deduplication)
    const modelMatchesSnapshot = await db.collection("system")
      .doc("modelMatches")
      .collection("openrouterToAa")
      .get();

    logger.info(`Fetched ${modelMatchesSnapshot.size} model matches`);

    // 2. Fetch OpenRouter models to get cost data
    const orModelsSnapshot = await db.collection("openrouterModels").get();
    const orCostMap = new Map<string, number>();
    orModelsSnapshot.forEach((doc) => {
      const data = doc.data();
      orCostMap.set(
        data.openrouterId.toLowerCase(),
        data.costPerMillion || 0
      );
    });

    logger.info(`Loaded ${orCostMap.size} OR models with cost data`);

    // 3. Build list of ALL models with AA data that are free
    const allModelsWithAAData: any[] = [];
    modelMatchesSnapshot.forEach((doc) => {
      const matchData = doc.data();
      if (matchData.openrouterId &&
          matchData.aaModelName &&
          matchData.intelligenceIndex != null &&
          matchData.speedTokensPerSec != null) {
        const orIdLower = matchData.openrouterId.toLowerCase();
        const cost = orCostMap.get(orIdLower);

        if (cost === 0) {
          // This is a free model with AA data
          // Store intelligence and speed for sorting (lower = better for speed)
          allModelsWithAAData.push({
            openrouterId: matchData.openrouterId,
            name: matchData.aaModelName,
            modelCreator: matchData.aaCreator || "Unknown",
            intelligenceIndex: matchData.intelligenceIndex,
            speedTokensPerSec: matchData.speedTokensPerSec,
            // Composite score: higher intelligence & higher speed = better
            // Negate to sort ascending (lower score = better)
            compositeScore: -(matchData.intelligenceIndex +
                            (matchData.speedTokensPerSec / 10)),
          });
        }
      }
    });

    logger.info(`Found ${allModelsWithAAData.length} free models with AA data`);

    // 4. Fetch balanced free models (no AA)
    const modelListsDoc = await db.collection("system").doc("modelLists").get();
    const balancedFreeModels =
      modelListsDoc.data()?.balancedFree?.models || [];

    logger.info(`Fetched ${balancedFreeModels.length} balanced free models`);

    // 5. Sort free AA models by composite score (intelligence + speed)
    const sortedFreeWithAA = allModelsWithAAData.sort((a: any, b: any) =>
      a.compositeScore - b.compositeScore
    );

    // 6. Build unified list with deduplication by creator
    const unifiedList: any[] = [];
    const usedCreators = new Set<string>();

    // First, add AA-ranked free models (deduplicate as we go)
    for (const model of sortedFreeWithAA) {
      const creator = model.modelCreator;
      if (!usedCreators.has(creator)) {
        unifiedList.push({
          ...model,
          rankingSource: "aa", // Tag for tracking
          rankingMethod:
            "AA intelligence + speed + OR cost",
        });
        usedCreators.add(creator);
      }
    }

    logger.info(
      `Added ${unifiedList.length} AA-ranked free models ` +
      `(from ${sortedFreeWithAA.length} total)`
    );

    // 7. Then, add balanced free models (no AA), skipping used creators
    let addedFromBalancedFree = 0;
    for (const model of balancedFreeModels) {
      // Extract creator from name (format: "Creator: Model Name")
      const creator = model.name.split(":")[0]?.trim() || "Unknown";

      if (!usedCreators.has(creator)) {
        unifiedList.push({
          ...model,
          modelCreator: creator, // Ensure field exists
          rankingSource: "hf_context", // Tag for tracking
          rankingMethod: "HF popularity + context length",
        });
        usedCreators.add(creator);
        addedFromBalancedFree++;
      }
    }

    logger.info(
      `Added ${addedFromBalancedFree} models from balanced free list`
    );

    // 8. Store unified list
    await db.collection("system").doc("modelLists").set({
      freeUnified: {
        models: unifiedList,
        lastUpdated: new Date().toISOString(),
        description:
          "Unified free models: AA-ranked at top, " +
          "then HF+context ranked, deduplicated by creator",
        totalModels: unifiedList.length,
        aaRankedCount: unifiedList.filter(
          (m) => m.rankingSource === "aa"
        ).length,
        hfContextRankedCount: unifiedList.filter(
          (m) => m.rankingSource === "hf_context"
        ).length,
        uniqueCreators: usedCreators.size,
      },
    }, {merge: true});

    logger.info("Successfully created unified free models list", {
      totalModels: unifiedList.length,
      aaRanked: unifiedList.filter((m) => m.rankingSource === "aa").length,
      hfContextRanked:
        unifiedList.filter((m) => m.rankingSource === "hf_context").length,
      uniqueCreators: usedCreators.size,
      topFive: unifiedList.slice(0, 5).map((m) => ({
        name: m.name,
        creator: m.modelCreator,
        source: m.rankingSource,
      })),
    });
  } catch (error) {
    logger.error("Error updating unified free models", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Scheduled function to update unified free models daily (01:45)
export const updateUnifiedFreeModelsDaily = onSchedule(
  "every day 01:45",
  async () => {
    await updateUnifiedFreeModelsLogic();
  }
);
// Manual trigger for updating unified free models
export const triggerUpdateUnifiedFreeModels = onHttpRequest(
  {timeoutSeconds: 540, memory: "256MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await updateUnifiedFreeModelsLogic();
      res.status(200).json({
        success: true,
        message: "Unified free models updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

// Scheduled function to update cost tiers daily (01:00, after OR models update)
export const updateCostTiersDaily = onSchedule(
  "every day 01:00",
  async () => {
    await calculateCostTiersLogic();
  }
);
export const triggerUpdateCostTiers = onHttpRequest(
  {timeoutSeconds: 540, memory: "256MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      await calculateCostTiersLogic();
      res.status(200).json({
        success: true,
        message: "Cost tiers updated successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);
// =============================================================================
// PASSWORD GATE - Protect API usage with system-wide passwords
// =============================================================================

// Legacy password system removed - EUMPWU now enforces payment
// Use jubileeMode (system/config/jubileeMode: true) for demos

/**
 * Cache all OpenRouter models to Firestore with balanced scores
 * @return {Promise<void>} Promise that resolves when caching is complete
 */
export const batchAggregateGrades = onCall(
  {
    region: "us-central1",
    timeoutSeconds: 300, // 5 minutes for large batches
  },
  async (request) => {
    const {conversationId, userId} = request.data;

    if (!conversationId || !userId) {
      throw new HttpsError(
        "invalid-argument",
        "conversationId and userId are required"
      );
    }

    logger.info("Starting batch grade aggregation", {
      conversationId,
      userId,
    });

    try {
      const db = getFirestore();

      // 1. Fetch all active grades for this conversation
      const gradesSnapshot = await withTimeout(
        db.collection("grades")
          .where("conversationId", "==", conversationId)
          .where("active", "==", true)
          .get(),
        30000,
        "Fetch grades for batch aggregation"
      ) as any;

      // Level 0 decision-judge grades never feed an aggregate. Filtered here
      // rather than in the query so no new index is needed.
      const grades = gradesSnapshot.docs.map((doc: any) => ({
        id: doc.id,
        ...doc.data(),
      })).filter((g: any) => g.judgeType !== "decision");

      logger.info("Fetched grades for aggregation", {
        conversationId,
        totalGrades: grades.length,
      });

      if (grades.length === 0) {
        logger.warn("No grades found for conversation", {conversationId});
        return {success: true, gradesProcessed: 0};
      }

      // 2. Separate peer review, self-eval, and human response grades
      const peerGrades = grades.filter(
        (g: any) => !g.isSelfEval && !g.isHumanResponse
      );
      const selfEvalGrades = grades.filter((g: any) => g.isSelfEval);
      const humanResponseGrades = grades.filter(
        (g: any) => g.isHumanResponse
      );

      logger.info("Grade breakdown", {
        peerGrades: peerGrades.length,
        selfEvalGrades: selfEvalGrades.length,
        humanResponseGrades: humanResponseGrades.length,
      });

      // 3. Aggregate peer review grades by model and creator
      const modelIncrements = new Map<string, any>();
      const creatorIncrements = new Map<string, any>();

      peerGrades.forEach((grade: any) => {
        const {modelId, creator, grade: gradeValue, prioritySetting} = grade;

        // Model-level increments
        if (!modelIncrements.has(modelId)) {
          modelIncrements.set(modelId, {
            modelId,
            creator,
            gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            prioritySetting, // Include for aggregation
          });
        }
        const modelAgg = modelIncrements.get(modelId);
        modelAgg.gradeCounts[gradeValue]++;

        // Creator-level increments
        if (!creatorIncrements.has(creator)) {
          creatorIncrements.set(creator, {
            creator,
            gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            prioritySetting, // Include for aggregation
          });
        }
        const creatorAgg = creatorIncrements.get(creator);
        creatorAgg.gradeCounts[gradeValue]++;
      });

      // 4. Aggregate self-eval grades by model
      const selfEvalIncrements = new Map<string, any>();

      selfEvalGrades.forEach((grade: any) => {
        const {modelId, grade: gradeValue, prioritySetting} = grade;

        if (!selfEvalIncrements.has(modelId)) {
          selfEvalIncrements.set(modelId, {
            modelId,
            gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            prioritySetting, // Include for aggregation
          });
        }
        const modelAgg = selfEvalIncrements.get(modelId);
        modelAgg.gradeCounts[gradeValue]++;
      });

      // 5. Update user-level peer review aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles user-level
      // aggregation via updateUserLevelAggregates(). Calling this again
      // causes double-counting.
      const userModelUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting at user level
      const userModelUpdates = Array.from(modelIncrements.values()).map(
        async (increment) => {
          const docId = increment.modelId.replace(/\//g, "_");
          const docRef = db
            .collection("users")
            .doc(userId)
            .collection("modelGrades")
            .doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment promptsNumber by 1 for this new conversation/prompt
            const newPromptsCount = (
              existing.majorityJudgment?.promptsNumber ||
              existing.majorityJudgment?.M ||
              0
            ) + 1;

            transaction.set(
              docRef,
              {
                modelId: increment.modelId,
                creator: increment.creator,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  judgmentsNumber: total,
                  promptsNumber: newPromptsCount,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 6. Update global-level peer review aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles global aggregation
      // Calling this again causes double-counting (4|1 instead of 2|1)
      const globalModelUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting
      const globalModelUpdates = Array.from(modelIncrements.values()).map(
        async (increment) => {
          const docId = increment.modelId.replace(/\//g, "_");
          const docRef = db.collection("globalModelGrades").doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment promptsNumber by 1 for this new conversation/prompt
            const newPromptsCount = (
              existing.majorityJudgment?.promptsNumber ||
              existing.majorityJudgment?.M ||
              0
            ) + 1;

            transaction.set(
              docRef,
              {
                modelId: increment.modelId,
                creator: increment.creator,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  judgmentsNumber: total,
                  promptsNumber: newPromptsCount,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 7. Update user-level self-eval aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles user-level
      // aggregation via updateUserLevelAggregates()
      const userSelfEvalUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting at user level
      const userSelfEvalUpdates = Array.from(selfEvalIncrements.values()).map(
        async (increment) => {
          const docId = increment.modelId.replace(/\//g, "_");
          const docRef = db
            .collection("users")
            .doc(userId)
            .collection("selfEvalGrades")
            .doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment promptsNumber by 1 for this new conversation/prompt
            const newPromptsCount = (
              existing.majorityJudgment?.promptsNumber ||
              0
            ) + 1;

            transaction.set(
              docRef,
              {
                modelId: increment.modelId,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  judgmentsNumber: total,
                  promptsNumber: newPromptsCount,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 8. Update global-level self-eval aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles global aggregation
      // Calling this again causes double-counting
      const globalSelfEvalUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting
      const globalSelfEvalUpdates = Array.from(selfEvalIncrements.values()).map(
        async (increment) => {
          const docId = increment.modelId.replace(/\//g, "_");
          const docRef = db.collection("globalSelfEvalGrades").doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment promptsNumber by 1 for this new conversation/prompt
            const newPromptsCount = (
              existing.majorityJudgment?.promptsNumber ||
              0
            ) + 1;

            transaction.set(
              docRef,
              {
                modelId: increment.modelId,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  judgmentsNumber: total,
                  promptsNumber: newPromptsCount,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 9. Update user-level creator aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles user-level
      // aggregation via updateUserLevelAggregates()
      const userCreatorUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting at user level
      const userCreatorUpdates = Array.from(creatorIncrements.values()).map(
        async (increment) => {
          const docId = increment.creator.replace(/\//g, "_");
          const docRef = db
            .collection("users")
            .doc(userId)
            .collection("creatorGrades")
            .doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment M by 1 for this new conversation/prompt
            const newM = (existing.majorityJudgment?.M || 0) + 1;

            transaction.set(
              docRef,
              {
                creatorPrefix: increment.creator,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  N: total,
                  M: newM,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 10. Update global-level creator aggregates
      // ⚠️ DISABLED: onGradeCreated trigger already handles global aggregation
      // Calling this again causes double-counting (4|1 instead of 2|1)
      // If onGradeCreated is disabled in the future, re-enable this code
      const globalCreatorUpdates: Promise<void>[] = [];

      /* DISABLED - causes double counting
      const globalCreatorUpdates = Array.from(creatorIncrements.values()).map(
        async (increment) => {
          const docId = increment.creator.replace(/\//g, "_");
          const docRef = db.collection("globalCreatorGrades").doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment M by 1 for this new conversation/prompt
            const newM = (existing.majorityJudgment?.M || 0) + 1;

            transaction.set(
              docRef,
              {
                creatorPrefix: increment.creator,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  N: total,
                  M: newM,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );
      */

      // 🧑 9. Aggregate human response grades
      // Create user-level and global-level +human aggregates
      const humanResponseIncrements = new Map<string, any>();
      const humanResponseGlobalIncrements = new Map<string, any>();

      humanResponseGrades.forEach((grade: any) => {
        const {
          humanResponseAuthor,
          grade: gradeValue,
          prioritySetting,
          excludeFromGlobalLeaderboard,
        } = grade;

        // User-level aggregate (always created)
        const userKey = `${humanResponseAuthor}_plusHuman`;
        if (!humanResponseIncrements.has(userKey)) {
          humanResponseIncrements.set(userKey, {
            userId: humanResponseAuthor,
            gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            prioritySetting,
          });
        }
        const userAgg = humanResponseIncrements.get(userKey);
        userAgg.gradeCounts[gradeValue]++;

        // Global aggregate (only if not excluded)
        if (!excludeFromGlobalLeaderboard) {
          if (!humanResponseGlobalIncrements.has("_plusHuman")) {
            humanResponseGlobalIncrements.set("_plusHuman", {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
              prioritySetting,
            });
          }
          const globalAgg = humanResponseGlobalIncrements.get("_plusHuman");
          globalAgg.gradeCounts[gradeValue]++;
        }
      });

      // 10. Update user-level +human aggregates
      const userHumanUpdates = Array.from(humanResponseIncrements.values()).map(
        async (increment) => {
          const docId = `${increment.userId}_plusHuman`;
          const docRef = db
            .collection("users")
            .doc(increment.userId)
            .collection("modelGrades")
            .doc(docId);

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment M by 1 for this new conversation/prompt
            const newM = (existing.majorityJudgment?.M || 0) + 1;

            transaction.set(
              docRef,
              {
                modelId: increment.userId,
                isHumanAggregate: true,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  N: total,
                  M: newM,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );

      // 11. Update global-level +human aggregate
      const globalHumanUpdates = Array.from(
        humanResponseGlobalIncrements.values()
      ).map(
        async (increment) => {
          const docRef = db.collection("globalModelGrades").doc("_plusHuman");

          await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(docRef);
            const existing = doc.data() || {
              gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
            };

            const newCounts = {
              A: (existing.gradeCounts.A || 0) + increment.gradeCounts.A,
              B: (existing.gradeCounts.B || 0) + increment.gradeCounts.B,
              C: (existing.gradeCounts.C || 0) + increment.gradeCounts.C,
              D: (existing.gradeCounts.D || 0) + increment.gradeCounts.D,
              F: (existing.gradeCounts.F || 0) + increment.gradeCounts.F,
            };

            const total = Object.values(newCounts).reduce(
              (sum, count) => sum + count,
              0
            );
            const medianGrade = calculateMedianFromCounts(newCounts, total);

            // Increment M by 1 for this new conversation/prompt
            const newM = (existing.majorityJudgment?.M || 0) + 1;

            transaction.set(
              docRef,
              {
                modelId: "_plusHuman",
                isHumanAggregate: true,
                gradeCounts: newCounts,
                majorityJudgment: {
                  medianGrade,
                  N: total,
                  M: newM,
                },
                prioritySetting: increment.prioritySetting,
                lastUpdated: FieldValue.serverTimestamp(),
                source: "fromClient",
              },
              {merge: true}
            );
          });
        }
      );

      // 12. Execute all updates in parallel
      await Promise.all([
        ...userModelUpdates,
        ...globalModelUpdates,
        ...userSelfEvalUpdates,
        ...globalSelfEvalUpdates,
        ...userCreatorUpdates,
        ...globalCreatorUpdates,
        ...userHumanUpdates,
        ...globalHumanUpdates,
      ]);

      logger.info("Batch aggregation complete", {
        conversationId,
        userId,
        modelsUpdated: modelIncrements.size,
        creatorsUpdated: creatorIncrements.size,
        selfEvalModelsUpdated: selfEvalIncrements.size,
      });

      return {
        success: true,
        gradesProcessed: grades.length,
        peerGrades: peerGrades.length,
        selfEvalGrades: selfEvalGrades.length,
        modelsUpdated: modelIncrements.size,
        creatorsUpdated: creatorIncrements.size,
        selfEvalModelsUpdated: selfEvalIncrements.size,
      };
    } catch (error) {
      logger.error("Batch aggregation failed", {
        error: error instanceof Error ? error.message : String(error),
        conversationId,
        userId,
      });
      throw new HttpsError(
        "internal",
        "Failed to aggregate grades",
        error instanceof Error ? error.message : String(error)
      );
    }
  }
);

/**
 * Debug endpoint to check what self-eval data exists in Firestore
 * Usage: GET https://.../debugSelfEvalData?conversationId=xxx
 */
export const debugSelfEvalData = onHttpRequest(
  {timeoutSeconds: 60, memory: "256MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const db = getFirestore();
      const conversationId = req.query.conversationId as string;

      if (!conversationId) {
        res.status(400).json({error: "conversationId required"});
        return;
      }

      // Check grades collection
      const gradesSnapshot = await db.collection("grades")
        .where("conversationId", "==", conversationId)
        .where("isSelfEval", "==", true)
        .where("active", "==", true)
        .get();

      // Check aggregated data
      const selfEvalGradesSnapshot = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("selfEvalGrades")
        .get();

      const gradesData = gradesSnapshot.docs.map((doc: any) => ({
        id: doc.id,
        ...doc.data(),
      }));

      const aggregatedData = selfEvalGradesSnapshot.docs.map((doc: any) => ({
        id: doc.id,
        ...doc.data(),
      }));

      res.status(200).json({
        conversationId,
        rawGrades: {
          count: gradesSnapshot.size,
          modelIds: [...new Set(gradesData.map((g: any) => g.modelId))],
          sampleGrades: gradesData.slice(0, 5),
        },
        aggregatedData: {
          count: selfEvalGradesSnapshot.size,
          docIds: aggregatedData.map((d: any) => d.id),
          fullData: aggregatedData,
        },
      });
    } catch (error) {
      logger.error("Debug self-eval data failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: "Failed to fetch debug data",
      });
    }
  }
);

/**
 * Manual trigger to re-aggregate self-eval grades for all users
 * Useful when indexes were missing during initial writes
 * Usage: POST https://.../triggerReaggregateSelfEval?prioritySetting=speed
 */
export const triggerReaggregateSelfEval = onHttpRequest(
  {timeoutSeconds: 300, memory: "512MiB"},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const db = getFirestore();
      const prioritySetting = (req.query.prioritySetting as string) || "speed";

      logger.info("Starting self-eval re-aggregation", {prioritySetting});

      // Get all unique userIds from grades with isSelfEval=true
      const selfEvalGradesSnapshot = await db.collection("grades")
        .where("isSelfEval", "==", true)
        .where("active", "==", true)
        .get();

      const userIds = new Set<string>();
      const conversationIds = new Set<string>();

      selfEvalGradesSnapshot.forEach((doc: any) => {
        const data = doc.data();
        if (data.userId) userIds.add(data.userId);
        if (data.conversationId) conversationIds.add(data.conversationId);
      });

      logger.info("Found self-eval grades", {
        totalGrades: selfEvalGradesSnapshot.size,
        uniqueUsers: userIds.size,
        uniqueConversations: conversationIds.size,
      });

      // Re-aggregate for each user
      const userUpdates: Promise<void>[] = [];
      for (const userId of userIds) {
        userUpdates.push(
          updateSelfEvalMajorityJudgment(db, userId, prioritySetting)
            .catch((error) => {
              logger.error("Failed to update user self-eval judgment", {
                userId,
                error: error instanceof Error ? error.message : String(error),
              });
            })
        );
      }

      // Re-aggregate for each conversation
      const conversationUpdates: Promise<void>[] = [];
      for (const conversationId of conversationIds) {
        conversationUpdates.push(
          updateConversationSelfEvalMajorityJudgment(
            db,
            conversationId,
            prioritySetting
          ).catch((error) => {
            logger.error(
              "Failed to update conversation self-eval judgment",
              {
                conversationId,
                error: error instanceof Error ? error.message : String(error),
              }
            );
          })
        );
      }

      // Re-aggregate global
      const globalUpdate = updateGlobalSelfEvalMajorityJudgment(
        db,
        prioritySetting
      ).catch((error) => {
        logger.error("Failed to update global self-eval judgment", {
          error: error instanceof Error ? error.message : String(error),
        });
      });

      // Wait for all updates
      await Promise.all([
        ...userUpdates,
        ...conversationUpdates,
        globalUpdate,
      ]);

      logger.info("Self-eval re-aggregation complete", {
        usersUpdated: userIds.size,
        conversationsUpdated: conversationIds.size,
        prioritySetting,
      });

      res.status(200).json({
        success: true,
        message: "Self-eval grades re-aggregated successfully",
        usersUpdated: userIds.size,
        conversationsUpdated: conversationIds.size,
        prioritySetting,
      });
    } catch (error) {
      logger.error("Self-eval re-aggregation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        success: false,
        error: "Failed to re-aggregate self-eval grades",
      });
    }
  }
);

// Export backfill function
export {backfillCreatorPriority} from "./backfillCreatorPriority";
export {cleanupEmptyConversations} from "./cleanupEmptyConversations";

/**
 * Trigger Synthesis (Phase 2 of Two-Phase Flow)
 *
 * Called by frontend after all peer grades are received.
 * Performs synthesis using ranked candidates provided by frontend.
 *
 * @param {object} request - Request data
 * @param {string} request.data.conversationId - Conversation ID
 * @param {string} request.data.userId - User ID
 * @param {Array<object>} request.data.rankedCandidates - Ranked candidates
 * @return {Promise<object>} Synthesis result
 */
/**
 * TWO-PHASE FLOW: Phase 2 - Synthesis (Firestore-free)
 * Frontend provides everything needed: responses, history, user prompt
 * Backend just calls OpenRouter and saves the result
 */
export const triggerSynthesis = onCall(
  {
    maxInstances: 10,
    timeoutSeconds: 540,
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from user's Firestore key
  },
  async (request) => {
    const {
      conversationId,
      userId,
      aiResponses, // Array of {modelId, displayedModelId, content, costUSD}
      conversationHistory, // Array of {role, content} for context
      userPrompt, // String: the user's question
      userPromptMessageId, // String: ID of the user prompt message
      reasoningEffort, // String: 'default' | 'low' | 'medium' | 'high'
      webEnabled, // Boolean
      selfEvalEnabled, // Boolean: whether to run self-eval after synthesis
      gradingPromptVersion, // String: for ionoff version
      txtEnabled, // Boolean: TxT mode enabled
      plusHumanEnabled, // Boolean: +human feature enabled
      skipTxtPause, // Boolean: resume from TxT pause and skip pause logic
      prioritize, // String: 'intelligence' | 'balance' | 'speed' | etc.
    } = request.data;

    // Validate inputs
    if (!conversationId || !userId) {
      throw new HttpsError(
        "invalid-argument",
        "conversationId and userId are required"
      );
    }

    const db = getFirestore();

    // 🛡️ PHASE 1 CHECK: Verify Phase 1 is complete before proceeding
    // This prevents acquiring the lock while Phase 1 is still running
    const conversationRef = db.collection("conversations").doc(conversationId);
    const conversationDoc = await conversationRef.get();
    const conversationData = conversationDoc.data();

    if (conversationData?.processing === true) {
      logger.warn("⏳ Phase 1 still in progress, synthesis delayed", {
        conversationId,
        userPromptMessageId,
        processing: conversationData.processing,
        phase1Complete: conversationData.phase1Complete,
      });
      return {
        success: false,
        message: "Phase 1 still in progress",
        retryable: true,
      };
    }

    // 🛡️ CRITICAL: Check if synthesis already in progress or completed
    // Use a lock document to prevent duplicate synthesis execution
    const lockRef = db
      .collection("conversations")
      .doc(conversationId)
      .collection("_locks")
      .doc(`synthesis-${userPromptMessageId}`);

    try {
      // Check and claim in ONE transaction. A separate get() then set() let
      // two devices that both saw the last grade arrive each read "no lock"
      // and both synthesize (2026-11-10, 23 ms apart after a cold start).
      // A "failed" lock is claimable at once so a failed synthesis can retry.
      const lockDecision = await db.runTransaction(async (tx) => {
        const lockDoc = await tx.get(lockRef);
        if (lockDoc.exists) {
          const lockData = lockDoc.data();
          const lockTime = lockData?.timestamp?.toDate() || new Date(0);
          const timeSinceLock = Date.now() - lockTime.getTime();
          const lockStatus = lockData?.status;
          if (lockStatus === "completed") {
            return {action: "completed" as const, timeSinceLock, lockStatus};
          }
          // In progress and less than 10 minutes old: block
          if (lockStatus !== "failed" && timeSinceLock < 600000) {
            return {action: "in-progress" as const, timeSinceLock, lockStatus};
          }
        }
        tx.set(lockRef, {
          timestamp: new Date(),
          status: "in-progress",
          userId,
        });
        return {action: "acquired" as const};
      });

      if (lockDecision.action === "completed") {
        logger.info(
          "⏭️ Synthesis already completed, skipping duplicate call",
          {
            conversationId,
            userPromptMessageId,
            timeSinceLockMs: lockDecision.timeSinceLock,
          }
        );
        return {
          success: true,
          message: "Synthesis already completed",
          existing: true,
        };
      }

      if (lockDecision.action === "in-progress") {
        logger.warn(
          "⏭️ Synthesis in progress, skipping duplicate call",
          {
            conversationId,
            userPromptMessageId,
            lockStatus: lockDecision.lockStatus,
            timeSinceLockMs: lockDecision.timeSinceLock,
          }
        );
        return {
          success: false,
          message: "Synthesis already in progress",
          existing: true,
        };
      }

      logger.info("🔒 Synthesis lock acquired", {
        conversationId,
        userPromptMessageId,
      });
    } catch (error) {
      logger.error("❌ Failed to check/create synthesis lock", {
        error: error instanceof Error ? error.message : String(error),
        conversationId,
      });
      // Continue anyway - don't let lock failures block synthesis
    }

    if (!aiResponses || !Array.isArray(aiResponses) ||
        aiResponses.length < 2) {
      throw new HttpsError(
        "invalid-argument",
        "aiResponses must be an array with at least 2 responses"
      );
    }

    if (!userPrompt || typeof userPrompt !== "string") {
      throw new HttpsError(
        "invalid-argument",
        "userPrompt is required"
      );
    }

    logger.info("🎯 Triggering synthesis (Phase 2 - Firestore-free)", {
      conversationId,
      userId,
      responseCount: aiResponses.length,
      reasoningEffort: reasoningEffort || "default",
      selfEvalEnabled,
      webEnabled,
    });

    try {
      // Fetch conversation parameters (including priority setting)
      const conversationDoc = await withTimeout(
        db.collection("conversations").doc(conversationId).get(),
        30000,
        "Fetch conversation parameters for self-eval"
      ) as any;
      const conversationData = conversationDoc.data();
      const prioritySetting =
        conversationData?.modelParameters?.prioritize || "intelligence";

      logger.info("Fetched conversation parameters for self-eval", {
        conversationId,
        prioritySetting,
      });

      // 🔐 EUMPWU: Get user's personal OpenRouter API key
      // 🎉 JubileeMode: Use global key for demos
      // 🤝 Coopital: Fall back to try-before-pay key for anonymous users
      let openRouterApiKey = await getUserApiKey(userId);
      openRouterApiKey = await getEffectiveApiKey(openRouterApiKey);

      if (!openRouterApiKey) {
        // Try the try-before-pay system key as fallback
        const tbpKey = await getSystemFunctionalityKey("try-before-pay");
        if (tbpKey) {
          openRouterApiKey = tbpKey;
          logger.info("🤝 triggerSynthesis: Using try-before-pay key", {userId});
        }
      }

      if (!openRouterApiKey) {
        throw new HttpsError(
          "failed-precondition",
          "User has no OpenRouter key - please add funds"
        );
      }

      logger.info("🔐 triggerSynthesis using OR key", {userId});

      const skipPause = skipTxtPause === true;

      if (skipPause) {
        if (!selfEvalEnabled) {
          throw new HttpsError(
            "failed-precondition",
            "Cannot skip TxT pause when self-eval is disabled"
          );
        }

        logger.info("🔄 Resuming TxT pause, skipping synthesis", {
          conversationId,
          userId,
        });

        // Query for synthesized messages
        // (can't filter on synthesisVariant == null in Firestore)
        // We'll filter in code instead
        const existingIonoffQuery = await db
          .collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .where("isSynthesized", "==", true)
          .orderBy("timestamp", "desc")
          .limit(10) // Get multiple to filter in code
          .get();

        if (existingIonoffQuery.empty) {
          throw new HttpsError(
            "failed-precondition",
            "No synthesized ionoff response found to resume from"
          );
        }

        // Filter to find the main ionoff response (no synthesisVariant)
        const ionoffMessageRef = existingIonoffQuery.docs.find((doc) => {
          const data = doc.data();
          return !data.synthesisVariant || data.synthesisVariant === null;
        });

        if (!ionoffMessageRef) {
          throw new HttpsError(
            "failed-precondition",
            "No synthesized ionoff response found (only variants)"
          );
        }

        const ionoffData = ionoffMessageRef.data();

        const ionoffVersion = ionoffData.ionoffVersion || "unknown";
        const synthesisPromptVersion =
          ionoffData.debug?.synthesisPromptVersion || "unknown";
        const synthesisPromptVariant =
          ionoffData.debug?.synthesisPromptVariant || "unknown";

        const synthesisVariantMessages = await db
          .collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .where("synthesisVariant", "!=", null)
          .get();

        logger.info("✅ Collected synthesis variants for self-eval", {
          variantCount: synthesisVariantMessages.size,
        });

        const synthesisCandidates: Array<{
          content: string;
          variant: string;
          version: string;
          ionoffVersion: string;
          ionoffEquals: boolean;
          timestamp: Date;
        }> = [];

        synthesisVariantMessages.docs.forEach((doc: any) => {
          const data = doc.data();
          const content = data.content || "";

          const variantVersion = buildIonoffVersion(
            gradingPromptVersion || "unknown",
            data.debug?.synthesisPromptVersion || "unknown",
            data.debug?.synthesisPromptVariant
          );

          synthesisCandidates.push({
            content,
            variant: data.synthesisVariant,
            version: data.debug?.synthesisPromptVersion || "unknown",
            ionoffVersion: variantVersion,
            ionoffEquals: data.debug?.ionoffEquals || false,
            timestamp: data.timestamp?.toDate() || new Date(),
          });
        });

        const messageData = {
          content: userPrompt,
          webEnabled: webEnabled ?? true,
        };

        await performSelfEvaluation(
          synthesisCandidates,
          aiResponses[0]?.content || "",
          aiResponses[0]?.modelId || "",
          new Date(), // aiResponses timestamp not available in this context
          messageData,
          openRouterApiKey,
          conversationId,
          db,
          [],
          userPromptMessageId,
          userPrompt.split(/\s+/).length,
          ionoffMessageRef.id,
          gradingPromptVersion,
          synthesisPromptVersion,
          synthesisPromptVariant,
          ionoffVersion,
          null,
          userId,
          prioritySetting || "speed", // Use conversation priority
          aiResponses.length,
          reasoningEffort || "default",
          plusHumanEnabled || false
        );

        logger.info("✅ Self-evaluation completed after resume");

        // 🔓 Mark lock as completed
        try {
          await lockRef.update({
            status: "completed",
            completedAt: new Date(),
          });
        } catch (error) {
          logger.warn("Failed to update synthesis lock (resume path)", {error});
        }

        return {
          success: true,
          synthesisMessageId: ionoffMessageRef.id,
          modelUsed: aiResponses[0]?.displayedModelId,
          cost: 0,
        };
      }

      const existingIonoffQuery = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("isSynthesized", "==", true)
        .where("synthesisVariant", "==", null)
        .orderBy("timestamp", "desc")
        .limit(1)
        .get();

      if (!skipPause && !existingIonoffQuery.empty && selfEvalEnabled) {
        // Synthesis already exists, skip straight to self-eval
        logger.info(
          "🔄 Synthesis already exists, skipping to self-eval",
          {conversationId}
        );

        const ionoffMessageRef = existingIonoffQuery.docs[0];
        const ionoffData = ionoffMessageRef.data();
        const ionoffMessageId = ionoffMessageRef.id;

        // Extract metadata from existing ionoff message
        const ionoffVersion = ionoffData.ionoffVersion || "unknown";
        const synthesisPromptVersion =
          ionoffData.debug?.synthesisPromptVersion || "unknown";
        const synthesisPromptVariant =
          ionoffData.debug?.synthesisPromptVariant || "unknown";

        // Jump to self-eval section
        // (code continues below to self-eval block)
        logger.info("Proceeding directly to self-eval", {ionoffMessageId});

        // We'll use a goto-style approach by setting a flag
        // and skipping the synthesis block
        const skipSynthesis = true;

        if (skipSynthesis) {
          // Skip synthesis, go directly to self-eval
          // Fetch synthesis variant messages from Firestore
          const synthesisVariantMessages = await db
            .collection("conversations")
            .doc(conversationId)
            .collection("messages")
            .where("synthesisVariant", "!=", null)
            .get();

          logger.info("📋 Fetched synthesis variants for self-eval", {
            size: synthesisVariantMessages.size,
            docIds: synthesisVariantMessages.docs.map((d: any) => d.id),
          });

          // Build array of synthesis candidates
          const synthesisCandidates: Array<{
            content: string;
            variant: string;
            version: string;
            ionoffVersion: string;
            ionoffEquals: boolean;
            timestamp: Date;
          }> = [];

          synthesisVariantMessages.docs.forEach((doc: any) => {
            const data = doc.data();
            const content = data.content || "";

            // Build ionoff version from debug metadata
            const variantVersion = buildIonoffVersion(
              gradingPromptVersion || "unknown",
              data.debug?.synthesisPromptVersion || "unknown",
              data.debug?.synthesisPromptVariant
            );

            synthesisCandidates.push({
              content, // Clean content (no title headers)
              variant: data.synthesisVariant, // Variant name from field
              version: data.debug?.synthesisPromptVersion || "unknown",
              ionoffVersion: variantVersion,
              ionoffEquals: data.debug?.ionoffEquals || false,
              timestamp: data.timestamp?.toDate() || new Date(),
            });
          });

          logger.info("✅ Collected synthesis variants for self-eval", {
            variantCount: synthesisCandidates.length,
          });

          // Build messageData for self-eval
          const messageData = {
            content: userPrompt,
            webEnabled: webEnabled ?? true,
          };

          // Perform self-evaluation
          await performSelfEvaluation(
            synthesisCandidates,
            aiResponses[0]?.content || "", // Battle winner
            aiResponses[0]?.modelId || "",
            new Date(), // aiResponses timestamp not available in this context
            messageData,
            openRouterApiKey,
            conversationId,
            db,
            [], // conversationHistory
            userPromptMessageId,
            userPrompt.split(/\s+/).length, // promptWordCount
            ionoffMessageId, // ionoffMessageId
            gradingPromptVersion,
            synthesisPromptVersion,
            synthesisPromptVariant,
            ionoffVersion,
            null, // baselineModel
            userId,
            prioritySetting || "speed", // Use conversation priority
            aiResponses.length, // aisNumber
            reasoningEffort || "default",
            plusHumanEnabled || false // plusHumanEnabled
          );

          logger.info("✅ Self-evaluation completed");

          // 🔓 Mark lock as completed
          try {
            await lockRef.update({
              status: "completed",
              completedAt: new Date(),
            });
          } catch (error) {
            logger.warn("Failed to update synthesis lock (skip path)", {error});
          }

          return {
            success: true,
            synthesisMessageId: ionoffMessageId,
            modelUsed: aiResponses[0]?.displayedModelId,
            cost: 0, // No synthesis cost since we skipped it
          };
        }
      }

      // Build messageData object for synthesis function
      // Include sendConfig for twin model lookup (prioritize + level 1 check)
      const messageData = {
        content: userPrompt,
        webEnabled: webEnabled ?? true,
        sendConfig: {
          prioritize: prioritize || "balance",
          selfEvalEnabled: selfEvalEnabled ?? false,
          txtEnabled: txtEnabled ?? false,
          plusHumanEnabled: plusHumanEnabled ?? false,
        },
      };

      // 🎯 TWO-PHASE IONOFF MESSAGE: Create placeholder immediately
      // This shows the ionoff header (logo + synthesizer chip) right away
      // while synthesis is still in progress, providing better user feedback
      const synthesizingTimestamp = new Date();
      const ionoffMessageRef = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .add({
          role: "assistant",
          content: "", // Empty - will be filled when synthesis completes
          timestamp: synthesizingTimestamp,
          costUSD: 0,
          isSynthesized: true,
          synthesizing: true, // Flag: content not yet available
          modelUsed: aiResponses[0]?.displayedModelId,
          actualModelId: aiResponses[0]?.modelId,
          // CRITICAL: Link to prompt for parallel processing
          ...(userPromptMessageId && {userPromptMessageId}),
        });

      logger.info("📋 Ionoff placeholder created (synthesizing)", {
        messageId: ionoffMessageRef.id,
        modelUsed: aiResponses[0]?.displayedModelId,
      });

      // History comes from the server-side builder so synthesis sees the
      // same pinned, compacted prefix the response and grading calls saw.
      // The client copy is only a fallback.
      let synthesisHistory: Array<{role: string; content: string}> =
        conversationHistory || [];
      try {
        synthesisHistory = await fetchConversationHistory(conversationId, db, {
          currentUserPromptId: userPromptMessageId,
          compaction: "read",
          userId,
        });
      } catch (historyError) {
        logger.warn("Synthesis: server history failed, using client copy", {
          conversationId,
          error: historyError instanceof Error ?
            historyError.message : String(historyError),
        });
      }
      logger.info("Starting synthesis", {
        clientHistoryLength: (conversationHistory || []).length,
        serverHistoryLength: synthesisHistory.length,
      });
      const synthesisResult = await performResponseSynthesis(
        aiResponses, // Already ranked by client
        messageData,
        openRouterApiKey,
        reasoningEffort || "default",
        conversationId,
        db,
        synthesisHistory,
        gradingPromptVersion,
        userPromptMessageId // 🎯 Pass for linking synthesis messages to prompts
      );

      // Build ionoff version
      const synthesisPromptVersion = synthesisResult.synthesisPromptVersion;
      const synthesisPromptVariant = synthesisResult.synthesisPromptVariant;
      const ionoffVersion = buildIonoffVersion(
        gradingPromptVersion || "unknown",
        synthesisPromptVersion || "unknown",
        synthesisPromptVariant || undefined
      );

      // 🎯 TWO-PHASE IONOFF MESSAGE: Update placeholder with actual content
      // Now the full ionoff message content appears
      await ionoffMessageRef.update({
        content: synthesisResult.finalResponse,
        timestamp: new Date(), // Update to final timestamp
        costUSD: synthesisResult.totalCost,
        synthesizing: false, // Synthesis complete
        ionoffVersion,
        debug: {
          responseTokens: synthesisResult.totalUsage.completion_tokens,
          promptTokens: synthesisResult.totalUsage.prompt_tokens,
          totalTokens: synthesisResult.totalUsage.total_tokens,
          costUSD: synthesisResult.totalCost,
          modelUsed: aiResponses[0]?.displayedModelId,
          actualModelId: aiResponses[0]?.modelId,
          numAlternatives: synthesisResult.numAlternatives,
          elapsedSeconds: synthesisResult.elapsedSeconds,
          synthesisMethods: ["synthesis-new-plain"],
          synthesisApiCall: synthesisResult.synthesisApiCall,
        },
      });

      logger.info("✅ Synthesis complete (placeholder updated)", {
        messageId: ionoffMessageRef.id,
        cost: synthesisResult.totalCost,
      });

      // Log API cost for synthesis (async, non-blocking)
      logApiCost({
        conversationId,
        modelId: "ionoff",
        userId: userId,
        costUSD: synthesisResult.totalCost || 0,
        promptTokens: synthesisResult.totalUsage.prompt_tokens || 0,
        completionTokens: synthesisResult.totalUsage.completion_tokens || 0,
        totalTokens: synthesisResult.totalUsage.total_tokens || 0,
        openRouterModel: "synthesis",

        success: true,
        callType: "synthesis",
        cachedTokens: synthesisResult.totalUsage.cached_tokens || 0,
      }).catch((error) => {
        logger.error("Failed to log synthesis cost:", error);
      });

      // 🧑 TXT + HUMAN PAUSE LOGIC (Pause 2: Awaiting Ionoff Grade)
      // If TxT mode is ON and +human is enabled, pause here to wait for human
      // to assign a grade to the ionoff response before continuing to self-eval
      if (txtEnabled && plusHumanEnabled && selfEvalEnabled) {
        try {
          await db.collection("conversations")
            .doc(conversationId)
            .update({
              txtPaused: true,
              txtPausePhase: "awaiting-ionoff-grade",
              txtIonoffGradeRequired: 1,
              txtIonoffGradeReceived: 0,
              txtIonoffResumeMessageId: ionoffMessageRef.id,
            });

          logger.info(
            "🧑 TxT Pause 2: Awaiting human grade on ionoff response",
            {
              ionoffMessageId: ionoffMessageRef.id,
              requiredGrades: 1,
            });

          // Return early - self-eval will be triggered after human
          // grades ionoff and clicks resume

          // 🔓 Mark lock as paused (not completed)
          try {
            await lockRef.update({
              status: "paused",
              pausedAt: new Date(),
            });
          } catch (lockError) {
            logger.warn("Failed to update synthesis lock (pause path)", {
              lockError,
            });
          }

          return {
            success: true,
            messageId: ionoffMessageRef.id,
            ionoffVersion,
            paused: true,
            pausePhase: "awaiting-ionoff-grade",
          };
        } catch (error) {
          logger.error("❌ Failed to set TxT pause state (pause 2)", {error});
        }
      }

      // Update conversation title if this is 2nd+ synthesized response
      const synthesizedCount = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("isSynthesized", "==", true)
        .get();

      if (synthesizedCount.size > 1) {
        await generateConversationTitleWithGemini(conversationId, db);
      }

      // 🔍 TRIGGER SELF-EVALUATION (if enabled)
      if (selfEvalEnabled) {
        logger.info("🎯 Self-eval enabled, triggering self-evaluation...");

        // Fetch synthesis variant messages from Firestore
        const synthesisVariantMessages = await db
          .collection("conversations")
          .doc(conversationId)
          .collection("messages")
          .where("synthesisVariant", "!=", null)
          .get();

        logger.info("📋 Fetched synthesis variants for self-eval", {
          size: synthesisVariantMessages.size,
          docIds: synthesisVariantMessages.docs.map((d: any) => d.id),
        });

        // Build array of synthesis candidates
        const synthesisCandidates: Array<{
          content: string;
          variant: string;
          version: string;
          ionoffVersion: string;
          ionoffEquals: boolean;
          timestamp: Date;
        }> = [];

        synthesisVariantMessages.docs.forEach((doc: any) => {
          const data = doc.data();
          const content = data.content || "";

          // Build ionoff version from debug metadata
          const variantVersion = buildIonoffVersion(
            gradingPromptVersion || "unknown",
            data.debug?.synthesisPromptVersion || "unknown",
            data.debug?.synthesisPromptVariant
          );

          synthesisCandidates.push({
            content, // Clean content (no title headers)
            variant: data.synthesisVariant, // Variant name from field
            version: data.debug?.synthesisPromptVersion || "unknown",
            ionoffVersion: variantVersion,
            ionoffEquals: data.debug?.ionoffEquals || false,
            timestamp: data.timestamp?.toDate() || new Date(),
          });
        });

        logger.info("✅ Collected synthesis variants for self-eval", {
          variantCount: synthesisCandidates.length,
        });

        // Build messageData for self-eval
        const messageData = {
          content: userPrompt,
          webEnabled: webEnabled ?? true,
        };

        // Perform self-evaluation
        await performSelfEvaluation(
          synthesisCandidates,
          aiResponses[0]?.content || "", // Battle winner
          aiResponses[0]?.modelId || "",
          new Date(), // aiResponses timestamp not available in this context
          messageData,
          openRouterApiKey,
          conversationId,
          db,
          conversationHistory,
          userPromptMessageId,
          userPrompt.split(/\s+/).length, // promptWordCount
          ionoffMessageRef.id, // ionoffMessageId
          gradingPromptVersion,
          synthesisResult.synthesisPromptVersion,
          synthesisResult.synthesisPromptVariant,
          ionoffVersion,
          null, // baselineModel
          userId,
          prioritySetting || "speed", // Use conversation priority
          aiResponses.length, // aisNumber
          reasoningEffort || "default",
          plusHumanEnabled || false // plusHumanEnabled
        );

        logger.info("✅ Self-evaluation completed");
      }

      // 🔓 Mark lock as completed
      try {
        await lockRef.update({
          status: "completed",
          completedAt: new Date(),
        });
        logger.info("🔓 Synthesis lock marked as completed", {
          conversationId,
          userPromptMessageId,
        });
      } catch (error) {
        logger.warn("Failed to update synthesis lock status", {error});
      }

      return {
        success: true,
        synthesisMessageId: ionoffMessageRef.id,
        modelUsed: aiResponses[0]?.displayedModelId,
        cost: synthesisResult.totalCost,
      };
    } catch (error: any) {
      logger.error("Synthesis failed", {
        error: error.message,
        conversationId,
      });

      // 🔓 Release lock on failure
      try {
        await lockRef.update({
          status: "failed",
          failedAt: new Date(),
          error: error.message,
        });
        logger.info("🔓 Synthesis lock released due to failure", {
          conversationId,
          userPromptMessageId,
        });
      } catch (lockError) {
        logger.warn("Failed to update synthesis lock on failure", {lockError});
      }

      throw new HttpsError("internal", `Synthesis failed: ${error.message}`);
    }
  }
);

/**
 * TWO-PHASE FLOW: Phase 3 - Self-Evaluation (TxT Resume)
 * Triggered by frontend after TxT Pause 2 when user has graded ionoff
 * Runs self-eval to compare ionoff synthesis variants against "best" response
 */
export const triggerSelfEval = onCall(
  {
    maxInstances: 10,
    timeoutSeconds: 540,
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from user's Firestore key
  },
  async (request) => {
    const {
      conversationId,
      userId,
      ionoffMessageId,
      aiResponses,
      conversationHistory,
      userPrompt,
      userPromptMessageId,
      reasoningEffort,
      webEnabled,
      gradingPromptVersion,
      synthesisPromptVersion,
      synthesisPromptVariant,
      ionoffVersion,
      prioritySetting,
      plusHumanEnabled,
    } = request.data;

    // Validate inputs
    if (!conversationId || !userId || !ionoffMessageId) {
      throw new HttpsError(
        "invalid-argument",
        "conversationId, userId, and ionoffMessageId are required"
      );
    }

    const db = getFirestore();

    // Lock mechanism to prevent duplicate self-eval execution
    const lockRef = db
      .collection("conversations")
      .doc(conversationId)
      .collection("_locks")
      .doc(`selfeval-${userPromptMessageId}`);

    try {
      const lockDoc = await lockRef.get();
      if (lockDoc.exists) {
        const lockData = lockDoc.data();
        const lockTime = lockData?.timestamp?.toDate() || new Date(0);
        const timeSinceLock = Date.now() - lockTime.getTime();
        const lockStatus = lockData?.status;

        // If lock is completed, allow the call (self-eval already done)
        if (lockStatus === "completed") {
          logger.info(
            "⏭️ Self-eval already completed, skipping duplicate call",
            {
              conversationId,
              userPromptMessageId,
              timeSinceLockMs: timeSinceLock,
            }
          );
          return {
            success: true,
            message: "Self-eval already completed",
            existing: true,
          };
        }

        // If lock is in-progress and less than 10 minutes old, block
        if (timeSinceLock < 600000) {
          logger.warn(
            "⏭️ Self-eval in progress, skipping duplicate call",
            {
              conversationId,
              userPromptMessageId,
              lockStatus,
              timeSinceLockMs: timeSinceLock,
            }
          );
          return {
            success: false,
            message: "Self-eval already in progress",
            existing: true,
          };
        }
      }

      // Create lock to prevent concurrent execution
      await lockRef.set({
        timestamp: new Date(),
        status: "in-progress",
        userId,
      });

      logger.info("🔒 Self-eval lock acquired", {
        conversationId,
        userPromptMessageId,
      });
    } catch (error) {
      logger.error("❌ Failed to check/create self-eval lock", {
        error: error instanceof Error ? error.message : String(error),
        conversationId,
      });
      // Continue anyway - don't let lock failures block self-eval
    }

    logger.info("🎯 Triggering self-evaluation (Phase 3 - TxT Resume)", {
      conversationId,
      userId,
      ionoffMessageId,
      prioritySetting: prioritySetting || "speed",
    });

    try {
      // 🔐 EUMPWU: Get user's personal OpenRouter API key
      // 🎉 JubileeMode: Use global key for demos
      // 🤝 Coopital: Fall back to try-before-pay key for anonymous users
      let openRouterApiKey = await getUserApiKey(userId);
      openRouterApiKey = await getEffectiveApiKey(openRouterApiKey);

      if (!openRouterApiKey) {
        // Try the try-before-pay system key as fallback
        const tbpKey = await getSystemFunctionalityKey("try-before-pay");
        if (tbpKey) {
          openRouterApiKey = tbpKey;
          logger.info("🤝 triggerSelfEval: Using try-before-pay key", {userId});
        }
      }

      if (!openRouterApiKey) {
        throw new HttpsError(
          "failed-precondition",
          "User has no OpenRouter key - please add funds"
        );
      }

      logger.info("🔐 triggerSelfEval using OR key", {userId});

      // Fetch synthesis variant messages from Firestore
      // 🎯 FIX: Filter by userPromptMessageId to only get THIS
      // prompt's variants. Uses in-code filtering since compound
      // query with != and == requires composite index
      const allSynthesisVariants = await db
        .collection("conversations")
        .doc(conversationId)
        .collection("messages")
        .where("synthesisVariant", "!=", null)
        .get();

      // Filter in code for userPromptMessageId match
      const synthesisVariantMessages = {
        docs: allSynthesisVariants.docs.filter((doc: any) => {
          const data = doc.data();
          return data.userPromptMessageId === userPromptMessageId;
        }),
        size: 0, // Will be set below
        empty: true, // Will be set below
      };
      synthesisVariantMessages.size = synthesisVariantMessages.docs.length;
      synthesisVariantMessages.empty =
        synthesisVariantMessages.docs.length === 0;

      logger.info("📋 Fetched synthesis variants for self-eval", {
        totalVariants: allSynthesisVariants.size,
        filteredSize: synthesisVariantMessages.size,
        userPromptMessageId,
        docIds: synthesisVariantMessages.docs.map(
          (d: any) => d.id
        ),
      });

      // Build array of synthesis candidates
      const synthesisCandidates: Array<{
        content: string;
        variant: string;
        version: string;
        ionoffVersion: string;
        ionoffEquals: boolean;
        timestamp: Date;
      }> = [];

      synthesisVariantMessages.docs.forEach((doc: any) => {
        const data = doc.data();
        const content = data.content || "";

        // Build ionoff version from debug metadata
        const variantVersion = buildIonoffVersion(
          gradingPromptVersion || "unknown",
          data.debug?.synthesisPromptVersion || "unknown",
          data.debug?.synthesisPromptVariant
        );

        synthesisCandidates.push({
          content,
          variant: data.synthesisVariant,
          version: data.debug?.synthesisPromptVersion || "unknown",
          ionoffVersion: variantVersion,
          ionoffEquals: data.debug?.ionoffEquals || false,
          timestamp: data.timestamp?.toDate() || new Date(),
        });
      });

      logger.info("✅ Collected synthesis variants for self-eval", {
        variantCount: synthesisCandidates.length,
      });

      // Build messageData for self-eval
      const messageData = {
        content: userPrompt,
        webEnabled: webEnabled ?? true,
      };

      // Perform self-evaluation
      await performSelfEvaluation(
        synthesisCandidates,
        aiResponses?.[0]?.content || "",
        aiResponses?.[0]?.modelId || "",
        new Date(),
        messageData,
        openRouterApiKey,
        conversationId,
        db,
        conversationHistory || [],
        userPromptMessageId,
        (userPrompt || "").split(/\s+/).length,
        ionoffMessageId,
        gradingPromptVersion || null,
        synthesisPromptVersion || null,
        synthesisPromptVariant || null,
        ionoffVersion || "ionoff",
        null,
        userId,
        prioritySetting || "speed",
        aiResponses?.length || 0,
        reasoningEffort || "default",
        plusHumanEnabled || false
      );

      logger.info("✅ Self-evaluation completed");

      // Clear TxT pause state
      try {
        await db.collection("conversations")
          .doc(conversationId)
          .update({
            txtPaused: false,
            txtPausePhase: null,
            processing: false,
          });

        logger.info("✅ Cleared TxT pause state after self-eval");
      } catch (error) {
        logger.warn("Failed to clear TxT pause state", {error});
      }

      // Mark lock as completed
      try {
        await lockRef.update({
          status: "completed",
          completedAt: new Date(),
        });
        logger.info("🔓 Self-eval lock marked as completed", {
          conversationId,
          userPromptMessageId,
        });
      } catch (error) {
        logger.warn("Failed to update self-eval lock status", {error});
      }

      return {
        success: true,
        message: "Self-evaluation completed",
      };
    } catch (error: any) {
      logger.error("Self-evaluation failed", {
        error: error.message,
        conversationId,
      });

      // Release lock on failure
      try {
        await lockRef.update({
          status: "failed",
          failedAt: new Date(),
          error: error.message,
        });
        logger.info("🔓 Self-eval lock released due to failure", {
          conversationId,
          userPromptMessageId,
        });
      } catch (lockError) {
        logger.warn("Failed to update self-eval lock on failure", {lockError});
      }

      throw new HttpsError(
        "internal",
        `Self-evaluation failed: ${error.message}`
      );
    }
  }
);

/**
 * Callable function to cleanup and setup ionoffVersions collection
 * This removes all obsolete documents and creates the proper structure
 *
 * Usage: Call from Firebase Console or CLI:
 *   firebase functions:call cleanupIonoffVersions
 */
export const cleanupIonoffVersions = onCall(
  async (request) => {
    logger.info("🧹 cleanupIonoffVersions called", {
      uid: request.auth?.uid,
    });

    try {
      const db = getFirestore();

      // STEP 1: Delete all existing documents
      logger.info("📋 STEP 1: Cleanup existing documents");

      const snapshot = await db.collection("ionoffVersions").get();

      logger.info("Found documents to delete", {
        count: snapshot.size,
      });

      if (snapshot.size > 0) {
        const batch = db.batch();
        let deleteCount = 0;

        snapshot.docs.forEach((doc: any) => {
          logger.info("Deleting document", {id: doc.id});
          batch.delete(doc.ref);
          deleteCount++;
        });

        await batch.commit();

        logger.info("✅ Deleted documents", {count: deleteCount});
      }

      // STEP 2: Create proper documents
      logger.info("📋 STEP 2: Creating proper ionoffVersion documents");

      const versions = [
        {
          versionId: "ionoff-grading-v1-synthesis-v1-new-plain",
          linkedSynthesisVariant: "new-plain",
          gradingPromptVersion: "v1",
          synthesisPromptVersion: "v1",
          current: true,
          activatedAt: FieldValue.serverTimestamp(),
          deactivatedAt: null,
          description:
            "Current production version using new-plain synthesis variant",
        },
        {
          versionId: "ionoff-grading-v1-synthesis-v1-a-final",
          linkedSynthesisVariant: "a-final",
          gradingPromptVersion: "v1",
          synthesisPromptVersion: "v1",
          current: false,
          activatedAt: null,
          deactivatedAt: null,
          description: "Alternative synthesis variant (a-final)",
        },
      ];

      for (const version of versions) {
        const {versionId, ...versionData} = version;

        await db
          .collection("ionoffVersions")
          .doc(versionId)
          .set(versionData, {merge: true});

        logger.info("✅ Created ionoffVersion", {
          versionId,
          current: version.current,
        });
      }

      logger.info("✅ Cleanup and setup complete", {
        versionsCreated: versions.length,
        currentVersion: versions.find((v) => v.current)?.versionId,
      });

      return {
        success: true,
        message: "ionoffVersions collection cleaned up successfully",
        versionsCreated: versions.length,
        currentVersion: versions.find((v) => v.current)?.versionId,
      };
    } catch (error: any) {
      logger.error("cleanupIonoffVersions failed", {
        error: error.message,
      });
      throw new HttpsError(
        "internal",
        `Cleanup failed: ${error.message}`
      );
    }
  }
);

// ============================================================================
// GRADE AGGREGATION TRIGGERS
// ============================================================================
export * from "./gradeAggregationTriggers";

// ============================================================================
// ACCOUNTING & COST TRACKING
// ============================================================================

import {
  checkSystemBalance,
  getBalanceHistory,
} from "./accounting/balanceChecker";
import {
  logApiCost,
  extractCostFromOpenRouterResponse,
} from "./accounting/costLogger";
import {
  handleStripeWebhook,
  createCheckoutSession,
  completePaymentSignIn,
} from "./accounting/stripeWebhook";
import {
  logOpenRouterRefill,
  getAccountingDashboard,
  manualAdjustment,
} from "./accounting/adminFunctions";
import {cleanupOldHistory} from "./accounting/historyCleanup";
import {
  linkAnonymousToEmailAccount,
} from "./accounting/accountLinking";

/**
 * Stripe Webhook Handler
 * Processes Stripe events (contributions, refunds)
 * PUBLIC endpoint - Stripe will call this
 */
export const stripeWebhook = onHttpRequest(
  {
    timeoutSeconds: 60,
    memory: "256MiB",
    cors: false, // Stripe doesn't need CORS
  },
  async (request, response) => {
    try {
      // Get raw body and signature
      const signatureHeader = request.headers["stripe-signature"];
      const signature = Array.isArray(signatureHeader) ?
        signatureHeader[0] : signatureHeader;

      if (!signature) {
        response.status(400).send("Missing Stripe signature");
        return;
      }

      // Get raw body (for signature verification)
      const rawBody = (request as any).rawBody ||
        JSON.stringify(request.body);

      // Process webhook
      const result = await handleStripeWebhook(rawBody, signature);

      logger.info("Stripe webhook processed", result);
      response.status(200).json(result);
    } catch (error: any) {
      logger.error("Stripe webhook error", {error: error.message});
      const errMsg = `Webhook Error: ${error.message}`;
      response.status(400).send(errMsg);
    }
  }
);

/**
 * Create Stripe Checkout Session
 * Callable function from frontend
 */
export const createContributeCheckout = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {amount, successUrl, cancelUrl} = request.data;
      const userId = request.auth?.uid || "anonymous";

      if (!amount || amount <= 0) {
        const errMsg = "Amount must be positive";
        throw new HttpsError("invalid-argument", errMsg);
      }

      // Create checkout session
      const session = await createCheckoutSession({
        amount: Math.round(amount * 100), // Convert to cents
        userId,
        successUrl,
        cancelUrl,
      });

      return {
        success: true,
        sessionId: session.sessionId,
        url: session.url,
      };
    } catch (error: any) {
      logger.error("Create checkout error", {error: error.message});
      const errMsg = `Failed to create checkout: ${error.message}`;
      throw new HttpsError("internal", errMsg);
    }
  }
);

/**
 * Complete Payment Sign-In
 * Called after Stripe payment redirect to auto-sign in the user
 * Returns a Firebase custom auth token
 */
export const completeStripeSignIn = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {sessionId} = request.data;

      if (!sessionId) {
        throw new HttpsError("invalid-argument", "Session ID required");
      }

      const result = await completePaymentSignIn(sessionId);

      if (!result.success) {
        throw new HttpsError("failed-precondition", result.message || "Sign-in failed");
      }

      return result;
    } catch (error: any) {
      logger.error("Complete stripe sign-in error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to complete sign-in");
    }
  }
);

/**
 * Record PayPal Pledge
 * Callable function from frontend
 * Records a pledge amount when user opens PayPal.me
 */
export const recordPaypalPledge = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {amount} = request.data;
      const userId = request.auth?.uid || "anonymous";

      if (!amount || amount <= 0) {
        throw new HttpsError("invalid-argument", "Amount must be positive");
      }

      if (amount > 1000) {
        throw new HttpsError("invalid-argument", "Maximum pledge is $1000");
      }

      const db = getFirestore();
      const timestamp = Timestamp.now();

      // 1. Update system accounting - increment paypalPledged
      const accountingRef = db.doc("system/accounting");
      const accountingDoc = await accountingRef.get();

      if (!accountingDoc.exists) {
        throw new HttpsError("failed-precondition", "System not initialized");
      }

      const accounting = accountingDoc.data();
      const newPledged = (accounting?.paypalPledged || 0) + amount;

      await accountingRef.update({
        paypalPledged: FieldValue.increment(amount),
        updatedAt: timestamp,
      });

      // 2. Calculate display balance for history
      const openRouterBalance = accounting?.openRouterBalance || 0;
      const virtualPool = accounting?.virtualStripePool || 0;
      const adjustment = accounting?.balanceAdjustment || 0;
      const displayBalance = openRouterBalance + virtualPool +
        adjustment + newPledged;

      // 3. Save history point for sparkline
      const historyId = timestamp.toDate().toISOString();
      await db.doc(`system/accounting/history/${historyId}`).set({
        timestamp,
        displayBalance,
        openRouterBalance,
        virtualStripePool: virtualPool,
        totalSpent: accounting?.totalSpent || 0,
        active: true,
      });

      // 4. Log the pledge for audit trail
      const pledgeId = `${Date.now()}-${userId.substring(0, 8)}`;
      await db.doc(`system/accounting/pledges/${pledgeId}`).set({
        pledgeId,
        amount,
        userId,
        timestamp,
        source: "paypal",
        status: "pledged",
      });

      // 5. Update user stats if logged in
      if (userId !== "anonymous") {
        const userStatsRef = db.doc(`users/${userId}/accounting/stats`);
        const userStatsDoc = await userStatsRef.get();

        if (userStatsDoc.exists) {
          const stats = userStatsDoc.data();
          const newContrib = (stats?.totalContributions || 0) + amount;
          await userStatsRef.update({
            totalContributions: FieldValue.increment(amount),
            contributionCount: FieldValue.increment(1),
            lastContributionAt: timestamp,
            impact: newContrib - (stats?.totalCosts || 0),
          });
        } else {
          await userStatsRef.set({
            totalContributions: amount,
            contributionCount: 1,
            lastContributionAt: timestamp,
            totalCosts: 0,
            impact: amount,
            lastCostUpdate: timestamp,
          });
        }
      }

      logger.info("PayPal pledge recorded", {
        amount,
        userId,
        newBalance: displayBalance,
      });

      return {
        success: true,
        newBalance: displayBalance,
      };
    } catch (error: any) {
      logger.error("Record pledge error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to record pledge");
    }
  }
);

/**
 * Check User Balance (EUMPWU - Each User Must Pay What They Use)
 * Callable function from frontend
 * Returns user's personal OpenRouter balance and whether they can send prompts
 * Also auto-redeems any available gift if balance is insufficient
 */
export const checkUserBalanceEndpoint = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      // 🎉 Check jubileeMode first - allows demos without auth
      const jubileeMode = await isJubileeModeEnabled();
      if (jubileeMode) {
        logger.info("🎉 JubileeMode: Allowing prompt without balance check");
        const dbJ = getFirestore();
        const sysJ = (await dbJ.doc("system/accounting").get()).data();
        const remJ = sysJ?.openRouterManagementRemaining;
        const delJ = sysJ?.openRouterManagementDelta;
        const tsJ = sysJ?.openRouterManagementUpdatedAt;
        return {
          success: true,
          canSend: true,
          balance: 999, // Synthetic high balance for demo mode
          limit: 999,
          usage: 0,
          hasKey: true,
          totalPaid: 0,
          totalStripeFees: 0,
          totalOpenRouterTax: 0,
          totalOpenRouterCosts: 0,
          message: "Demo mode - all prompts allowed",
          jubileeMode: true,
          openRouterManagementRemaining:
            typeof remJ === "number" ? remJ : null,
          openRouterManagementDelta:
            typeof delJ === "number" ? delJ : null,
          openRouterManagementUpdatedAt:
            tsJ?.toDate ? tsJ.toDate().toISOString() : null,
        };
      }

      const userId = request.auth?.uid;
      const userEmail = request.auth?.token?.email;

      if (!userId) {
        // Unauthenticated users cannot send prompts
        const db0 = getFirestore();
        const sys0 = (await db0.doc("system/accounting").get()).data();
        const rem0 = sys0?.openRouterManagementRemaining;
        const del0 = sys0?.openRouterManagementDelta;
        const ts0 = sys0?.openRouterManagementUpdatedAt;
        return {
          success: true,
          canSend: false,
          balance: 0,
          limit: 0,
          usage: 0,
          hasKey: false,
          totalPaid: 0,
          totalStripeFees: 0,
          totalOpenRouterTax: 0,
          totalOpenRouterCosts: 0,
          message: "Please sign in and add funds to use ionoff.",
          openRouterManagementRemaining:
            typeof rem0 === "number" ? rem0 : null,
          openRouterManagementDelta:
            typeof del0 === "number" ? del0 : null,
          openRouterManagementUpdatedAt:
            ts0?.toDate ? ts0.toDate().toISOString() : null,
        };
      }

      let result = await checkUserBalance(userId);
      const db = getFirestore();
      let giftRedeemed = false;
      let giftAmount = 0;

      // 🎁 Auto-redeem gift if balance is insufficient and user has email
      if (!result.canSend && userEmail) {
        const normalizedEmail = userEmail.toLowerCase().trim();
        const giftRef = db.doc(`system/accounting/gifts/${normalizedEmail}`);
        const giftDoc = await giftRef.get();

        if (giftDoc.exists) {
          const giftData = giftDoc.data();
          if (giftData && giftData.amount > 0) {
            giftAmount = giftData.amount;
            logger.info("🎁 Auto-redeeming gift during balance check", {
              userId,
              email: normalizedEmail,
              giftAmount,
            });

            // Check if user has existing key
            const existingKeyDoc = await db
              .doc(`users/${userId}/openRouter/keyInfo`)
              .get();

            if (existingKeyDoc.exists) {
              // Add to existing key
              await addFundsToUserKey(userId, giftAmount);
            } else {
              // Provision new key
              await provisionUserKey(userId, giftAmount);
            }

            // Zero out the gift (mark as claimed)
            await giftRef.update({
              amount: 0,
              claimedAt: admin.firestore.Timestamp.now(),
              claimedByUid: userId,
              originalAmount: giftAmount,
              autoRedeemed: true,
            });

            // Update user accounting stats
            const userStatsRef = db.doc(`users/${userId}/accounting/stats`);
            await userStatsRef.set({
              totalContributions: admin.firestore.FieldValue.increment(
                giftAmount
              ),
              totalContributionsGross: admin.firestore.FieldValue.increment(
                giftAmount
              ),
              lastContributionAt: admin.firestore.Timestamp.now(),
              lastGiftAt: admin.firestore.Timestamp.now(),
            }, {merge: true});

            giftRedeemed = true;

            // Re-check balance after gift redemption
            result = await checkUserBalance(userId);
            logger.info("🎁 Gift auto-redeemed, new balance", {
              userId,
              email: normalizedEmail,
              giftAmount,
              newBalance: result.balance,
              canSend: result.canSend,
            });
          }
        }
      }

      // Fetch user stats for fee transparency and coopital
      const userStatsDoc = await db.doc(`users/${userId}/accounting/stats`).get();
      const userStats = userStatsDoc.exists ? userStatsDoc.data() : null;

      // Fetch system accounting for coopital computation
      const systemDoc = await db.doc("system/accounting").get();
      const systemData = systemDoc.exists ? systemDoc.data() : null;

      // 🤝 Coopital try-before-pay: If user can't send (no key / no balance),
      // check if they still have free prompts remaining
      if (!result.canSend) {
        const tbpThreshold = systemData?.tryBeforePayThreshold || 0;
        const anonPromptCount = userStats?.anonymousPromptCount || 0;
        if (tbpThreshold > 0 && anonPromptCount < tbpThreshold) {
          logger.info("🤝 Coopital: Try-before-pay allows sending", {
            userId,
            anonPromptCount,
            tbpThreshold,
          });
          result = {
            ...result,
            canSend: true,
          };
        }
      }

      // Coopital computation
      const systemTotalAiUsage = systemData?.totalAiUsage || 0;
      const userAiUsage = userStats?.totalAiUsage || 0;
      const coopitalShare = systemTotalAiUsage > 0 ?
        userAiUsage / systemTotalAiUsage :
        0;

      // Margin and pool
      const coopitalMarginRate = systemData?.coopitalMarginRate || 0;
      const tryBeforePayThreshold = systemData?.tryBeforePayThreshold || 0;
      const coopitalPool = systemTotalAiUsage * (coopitalMarginRate / 100);
      const coopitalValue = coopitalShare * coopitalPool;

      // Cost sharing since user's firstPromptAt (snapshot-based:
      // currentTotal - baseline gives same result as summing daily deltas)
      const totalSystemOverhead = systemData?.totalSystemOverheadCost || 0;
      const totalAnonymousCost = systemData?.totalAnonymousUsageCost || 0;
      const overheadBaseline = userStats?.systemOverheadBaseline || 0;
      const anonBaseline = userStats?.anonymousCostBaseline || 0;
      const overheadSinceJoin = Math.max(0, totalSystemOverhead - overheadBaseline);
      const anonCostSinceJoin = Math.max(0, totalAnonymousCost - anonBaseline);
      const userShareOfSystemCosts = coopitalShare * overheadSinceJoin;
      const userShareOfTryBeforePayCosts = coopitalShare * anonCostSinceJoin;

      const orRem = systemData?.openRouterManagementRemaining;
      const orDel = systemData?.openRouterManagementDelta;
      const orUpd = systemData?.openRouterManagementUpdatedAt;

      // 🛡️ Cap AIs for anonymous try-before-pay users
      const hasKey = result.balance > 0 || result.limit > 0;
      const isTryBeforePay = !hasKey && result.canSend;
      const maxAis = isTryBeforePay ? 3 : null; // null = no cap

      return {
        success: true,
        hasKey: result.balance > 0 || result.limit > 0,
        ...result,
        // Anonymous user caps
        maxAis,
        // Fee transparency fields
        totalPaid: userStats?.totalContributionsGross || result.limit || 0,
        totalStripeFees: userStats?.totalStripeFees || 0,
        totalOpenRouterTax: userStats?.totalOpenRouterTax || 0,
        totalOpenRouterCosts: result.usage || 0,
        // Gift redemption info
        giftRedeemed,
        giftAmount: giftRedeemed ? giftAmount : undefined,
        // Coopital fields
        coopitalShare,
        coopitalValue,
        coopitalMarginRate,
        tryBeforePayThreshold,
        userShareOfSystemCosts,
        userShareOfTryBeforePayCosts,
        systemTotalAiUsage,
        userAiUsage,
        openRouterManagementRemaining:
          typeof orRem === "number" ? orRem : null,
        openRouterManagementDelta:
          typeof orDel === "number" ? orDel : null,
        openRouterManagementUpdatedAt:
          orUpd?.toDate ? orUpd.toDate().toISOString() : null,
      };
    } catch (error: any) {
      logger.error("Check user balance error", {error: error.message});
      return {
        success: false,
        canSend: false,
        balance: 0,
        limit: 0,
        usage: 0,
        hasKey: false,
        totalPaid: 0,
        totalStripeFees: 0,
        totalOpenRouterTax: 0,
        totalOpenRouterCosts: 0,
        // Coopital defaults
        coopitalShare: 0,
        coopitalValue: 0,
        coopitalMarginRate: 0,
        tryBeforePayThreshold: 0,
        userShareOfSystemCosts: 0,
        userShareOfTryBeforePayCosts: 0,
        systemTotalAiUsage: 0,
        userAiUsage: 0,
        openRouterManagementRemaining: null,
        openRouterManagementDelta: null,
        openRouterManagementUpdatedAt: null,
        message: "Unable to check balance. Please try again.",
      };
    }
  }
);

/**
 * Get User's OpenRouter API Key
 * Callable function for internal use (prompt sending)
 * Returns the user's personal API key if they have one
 */
export const getUserOpenRouterKey = onCall(
  {
    timeoutSeconds: 15,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const userId = request.auth?.uid;

      if (!userId) {
        throw new HttpsError("unauthenticated", "Must be authenticated");
      }

      const apiKey = await getUserApiKey(userId);

      if (!apiKey) {
        return {
          success: false,
          hasKey: false,
          message: "No API key found. Please add funds first.",
        };
      }

      return {
        success: true,
        hasKey: true,
        apiKey,
      };
    } catch (error: any) {
      logger.error("Get user API key error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to get API key");
    }
  }
);

/**
 * Get Current OR Usage
 * Callable function to get current OpenRouter sub-key usage for cost calculation
 * Frontend calls this after ionoff response arrives to calculate delta-based cost
 */
export const getCurrentOrUsage = onCall(
  {
    timeoutSeconds: 15,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const userId = request.auth?.uid;

      if (!userId) {
        throw new HttpsError("unauthenticated", "Must be authenticated");
      }

      const db = getFirestore();

      // Get user's key hash from Firestore
      const userKeyDoc = await db
        .doc(`users/${userId}/openRouter/keyInfo`)
        .get();

      if (!userKeyDoc.exists) {
        return {
          success: false,
          usage: null,
          message: "No OpenRouter key found",
        };
      }

      const keyInfo = userKeyDoc.data();
      if (!keyInfo?.keyHash) {
        return {
          success: false,
          usage: null,
          message: "Key hash not found",
        };
      }

      // Get current usage from OpenRouter
      const keyDetails = await getKeyDetails(keyInfo.keyHash);

      logger.info("💰 Got current OR usage", {
        userId,
        usage: keyDetails.usage,
      });

      return {
        success: true,
        usage: keyDetails.usage,
        limit: keyDetails.limit,
        limitRemaining: keyDetails.limit_remaining,
      };
    } catch (error: any) {
      logger.error("Get current OR usage error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to get OR usage");
    }
  }
);

/**
 * Link Anonymous Account to Email Account
 * Callable function to migrate data when user upgrades from anonymous to email auth
 * Called after user signs in with email link
 */
export const linkAnonymousAccount = onCall(
  {
    timeoutSeconds: 60,
    memory: "512MiB",
  },
  async (request) => {
    try {
      const userId = request.auth?.uid;
      const userEmail = request.auth?.token?.email;

      if (!userId || !userEmail) {
        throw new HttpsError(
          "unauthenticated",
          "Must be authenticated with email"
        );
      }

      const {anonymousUid} = request.data;

      if (!anonymousUid) {
        return {
          success: true,
          message: "No anonymous UID provided - nothing to link",
          migratedCollections: [],
        };
      }

      // Verify the anonymous UID is different from current
      if (anonymousUid === userId) {
        return {
          success: true,
          message: "Same UID - no migration needed",
          migratedCollections: [],
        };
      }

      logger.info("Linking anonymous account", {
        anonymousUid,
        emailUid: userId,
        email: userEmail,
      });

      const result = await linkAnonymousToEmailAccount(
        anonymousUid,
        userId,
        userEmail
      );

      return result;
    } catch (error: any) {
      logger.error("Link account error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to link accounts");
    }
  }
);

/**
 * Check if Email Can Receive Magic Link
 * Returns true if email is either:
 * 1. An existing user (has completed Stripe payment)
 * 2. In the gifts collection with amount > 0
 */
export const canSendMagicLink = onCall(
  {
    timeoutSeconds: 10,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {email} = request.data;

      if (!email || typeof email !== "string") {
        throw new HttpsError("invalid-argument", "Email is required");
      }

      const normalizedEmail = email.toLowerCase().trim();
      const db = getFirestore();

      // Check 1: Does this email have a Firebase Auth account? (existing user)
      try {
        await admin.auth().getUserByEmail(normalizedEmail);
        logger.info("canSendMagicLink: existing user found", {email: normalizedEmail});
        return {
          canSend: true,
          reason: "existing_user",
        };
      } catch (authError: any) {
        if (authError.code !== "auth/user-not-found") {
          throw authError;
        }
        // User not found - continue to check gifts
      }

      // Check 2: Is this email in the gifts collection?
      const giftDoc = await db.doc(`system/accounting/gifts/${normalizedEmail}`).get();
      if (giftDoc.exists) {
        const giftData = giftDoc.data();
        if (giftData && giftData.amount > 0) {
          logger.info("canSendMagicLink: gift found", {
            email: normalizedEmail,
            amount: giftData.amount,
          });
          return {
            canSend: true,
            reason: "gift",
            giftAmount: giftData.amount,
          };
        }
      }

      // Neither existing user nor gift
      logger.info("canSendMagicLink: not recognized", {email: normalizedEmail});
      return {
        canSend: false,
        reason: "not_recognized",
      };
    } catch (error: any) {
      logger.error("canSendMagicLink error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to check email eligibility");
    }
  }
);

/**
 * Redeem Gift If Exists
 * Called after magic link sign-in to check and redeem any gift
 * Creates OpenRouter sub-key with gift amount if gift exists
 * OR adds gift amount to existing key if user already has one
 */
export const redeemGiftIfExists = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const userId = request.auth?.uid;
      const userEmail = request.auth?.token?.email;

      if (!userId || !userEmail) {
        throw new HttpsError(
          "unauthenticated",
          "Must be authenticated with email"
        );
      }

      const normalizedEmail = userEmail.toLowerCase().trim();
      const db = getFirestore();

      // Check for gift first
      const giftRef = db.doc(`system/accounting/gifts/${normalizedEmail}`);
      const giftDoc = await giftRef.get();

      if (!giftDoc.exists) {
        logger.info("redeemGiftIfExists: no gift found", {
          email: normalizedEmail,
        });
        return {
          redeemed: false,
          reason: "no_gift",
        };
      }

      const giftData = giftDoc.data();
      if (!giftData || giftData.amount <= 0) {
        logger.info("redeemGiftIfExists: gift already claimed or zero", {
          email: normalizedEmail,
        });
        return {
          redeemed: false,
          reason: "gift_already_claimed",
        };
      }

      const giftAmount = giftData.amount;

      // Check if user already has an OpenRouter key
      const existingKeyDoc = await db
        .doc(`users/${userId}/openRouter/keyInfo`)
        .get();

      if (existingKeyDoc.exists) {
        // User has existing key - ADD gift amount to their existing balance
        logger.info("redeemGiftIfExists: adding gift to existing OR key", {
          userId,
          email: normalizedEmail,
          amount: giftAmount,
        });

        const result = await addFundsToUserKey(userId, giftAmount);

        // Zero out the gift (mark as claimed)
        await giftRef.update({
          amount: 0,
          claimedAt: admin.firestore.Timestamp.now(),
          claimedByUid: userId,
          originalAmount: giftAmount,
        });

        // Update user accounting stats
        const userStatsRef = db.doc(`users/${userId}/accounting/stats`);
        await userStatsRef.set({
          totalContributions: admin.firestore.FieldValue.increment(giftAmount),
          totalContributionsGross: admin.firestore.FieldValue.increment(
            giftAmount
          ),
          lastContributionAt: admin.firestore.Timestamp.now(),
          lastGiftAt: admin.firestore.Timestamp.now(),
        }, {merge: true});

        logger.info("redeemGiftIfExists: gift added to existing key", {
          userId,
          email: normalizedEmail,
          amount: giftAmount,
          newLimit: result.newLimit,
          newBalance: result.balance,
        });

        return {
          redeemed: true,
          amount: giftAmount,
          newBalance: result.balance,
          message: `Gift of $${giftAmount.toFixed(2)} added to your account!`,
        };
      }

      // User has no key - provision new one with gift amount
      logger.info("redeemGiftIfExists: provisioning OR key with gift", {
        userId,
        email: normalizedEmail,
        amount: giftAmount,
      });

      const keyInfo = await provisionUserKey(userId, giftAmount);

      // Zero out the gift (mark as claimed)
      await giftRef.update({
        amount: 0,
        claimedAt: admin.firestore.Timestamp.now(),
        claimedByUid: userId,
        originalAmount: giftAmount,
      });

      // Create user accounting stats
      const userStatsRef = db.doc(`users/${userId}/accounting/stats`);
      await userStatsRef.set({
        totalContributions: giftAmount,
        totalContributionsGross: giftAmount, // Gift has no fees
        totalStripeFees: 0,
        totalOpenRouterTax: 0,
        contributionCount: 1,
        lastContributionAt: admin.firestore.Timestamp.now(),
        totalCosts: 0,
        impact: giftAmount,
        lastCostUpdate: admin.firestore.Timestamp.now(),
        source: "gift",
      });

      logger.info("redeemGiftIfExists: gift redeemed successfully", {
        userId,
        email: normalizedEmail,
        amount: giftAmount,
        keyLabel: keyInfo.keyLabel,
      });

      return {
        redeemed: true,
        amount: giftAmount,
        message: `Gift of $${giftAmount.toFixed(2)} redeemed successfully!`,
      };
    } catch (error: any) {
      logger.error("redeemGiftIfExists error", {error: error.message});
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "Failed to redeem gift");
    }
  }
);

/**
 * Get System Balance
 * Callable function from frontend
 * Returns current display balance for status bar
 */
export const getSystemBalance = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
    /** Same Secret Manager key as processUserMessage; do not set OPENROUTER_API_KEY in functions/.env or deploy fails (overlap). */
    secrets: ["OPENROUTER_API_KEY"],
  },
  async (request) => {
    try {
      const forceRefresh = request.data?.forceRefresh || false;

      const balance = await checkSystemBalance(forceRefresh);

      // Also get balance history for sparkline
      const history = await getBalanceHistory(48); // Last 48 hours

      return {
        success: true,
        ...balance,
        history: history.map((h) => ({
          timestamp: h.timestamp.toMillis(),
          balance: h.displayBalance,
        })),
      };
    } catch (error: any) {
      logger.error("Get balance error", {error: error.message});
      const errMsg = `Failed to get balance: ${error.message}`;
      throw new HttpsError("internal", errMsg);
    }
  }
);

/**
 * Log Manual OpenRouter Refill (Admin Only)
 * Called after admin manually adds credits to OpenRouter
 */
export const logRefill = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {amount, notes} = request.data;
      const adminUserId = request.auth?.uid;

      if (!adminUserId) {
        throw new HttpsError("unauthenticated", "Must be authenticated");
      }

      const refillLog = await logOpenRouterRefill(
        {amount, notes: notes || "", adminUserId},
        adminUserId
      );

      return {
        success: true,
        refillLog,
      };
    } catch (error: any) {
      logger.error("Log refill error", {error: error.message});
      throw error; // Re-throw to preserve HttpsError
    }
  }
);

/**
 * Get Accounting Dashboard (Admin Only)
 * Returns comprehensive accounting data
 */
export const getAdminAccountingDashboard = onCall(
  {
    timeoutSeconds: 60,
    memory: "512MiB",
  },
  async (request) => {
    try {
      const adminUserId = request.auth?.uid;

      if (!adminUserId) {
        throw new HttpsError("unauthenticated", "Must be authenticated");
      }

      const dashboard = await getAccountingDashboard(adminUserId);

      return {
        success: true,
        ...dashboard,
      };
    } catch (error: any) {
      logger.error("Get dashboard error", {error: error.message});
      throw error;
    }
  }
);

/**
 * Manual Adjustment (Admin Only, Emergency Use)
 * For correcting accounting errors
 */
export const makeManualAdjustment = onCall(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    try {
      const {field, amount, reason} = request.data;
      const adminUserId = request.auth?.uid;

      if (!adminUserId) {
        throw new HttpsError("unauthenticated", "Must be authenticated");
      }

      const result = await manualAdjustment({
        field,
        amount,
        reason,
        adminUserId,
      });

      return result;
    } catch (error: any) {
      logger.error("Manual adjustment error", {error: error.message});
      throw error;
    }
  }
);

/**
 * Scheduled: Cleanup Old Balance History
 * Runs daily at 3 AM UTC
 */
export const scheduledHistoryCleanup = onSchedule(
  "0 3 * * *", // Daily at 3 AM UTC
  async () => {
    try {
      logger.info("Running scheduled history cleanup");

      const result = await cleanupOldHistory();

      logger.info("History cleanup complete", result);
    } catch (error: any) {
      logger.error("History cleanup error", {error: error.message});
      throw error;
    }
  }
);

/**
 * Update Active User Count
 * Counts unique users with at least one active conversation
 * Runs hourly to keep the count fresh
 */
export const updateActiveUserCountHourly = onSchedule(
  "0 * * * *", // Every hour at minute 0
  async () => {
    try {
      logger.info("Recalculating active user count");

      const db = getFirestore();

      // Query all active conversations
      const conversationsSnapshot = await db
        .collection("conversations")
        .where("active", "==", true)
        .select("userId") // Only fetch userId field for efficiency
        .get();

      // Extract unique userIds
      const userIds = new Set<string>();
      conversationsSnapshot.docs.forEach((doc) => {
        const userId = doc.data().userId;
        if (userId) {
          userIds.add(userId);
        }
      });

      const count = userIds.size;

      // Update system/accounting
      await db.doc("system/accounting").update({
        activeUserCount: count,
        updatedAt: Timestamp.now(),
      });

      logger.info("Active user count updated", {
        activeUserCount: count,
        totalActiveConversations: conversationsSnapshot.size,
      });
    } catch (error: any) {
      logger.error("Active user count update error", {error: error.message});
      throw error;
    }
  }
);

/**
 * Manual trigger for active user count update (for testing/initialization)
 */
export const triggerUpdateActiveUserCount = onHttpRequest(
  {timeoutSeconds: 60, memory: "256MiB"},
  async (req, res) => {
    try {
      const db = getFirestore();

      const conversationsSnapshot = await db
        .collection("conversations")
        .where("active", "==", true)
        .select("userId")
        .get();

      const userIds = new Set<string>();
      conversationsSnapshot.docs.forEach((doc) => {
        const userId = doc.data().userId;
        if (userId) {
          userIds.add(userId);
        }
      });

      const count = userIds.size;

      await db.doc("system/accounting").update({
        activeUserCount: count,
        updatedAt: Timestamp.now(),
      });

      res.json({
        success: true,
        activeUserCount: count,
        totalActiveConversations: conversationsSnapshot.size,
      });
    } catch (error: any) {
      logger.error("Manual user count update error", {error: error.message});
      res.status(500).json({error: error.message});
    }
  }
);

// ============================================================================
// CUSTOM RUBRIC GENERATION
// ============================================================================

/**
 * Generate custom rubric descriptions from user's excellence/failure definitions
 * Takes user's definition of excellence and/or failure and generates
 * 5 grade descriptions (A-F) using top intelligence AI
 */
export const generateCustomRubric = onCall(
  {
    timeoutSeconds: 120,
    memory: "512MiB",
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from user's Firestore key
  },
  async (request) => {
    // Validate authentication
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Must be logged in");
    }

    const {inputType, excellenceInput, failureInput} = request.data;

    // Validate input type
    if (!["excellence", "failure", "both"].includes(inputType)) {
      throw new HttpsError(
        "invalid-argument",
        "inputType must be excellence, failure, or both"
      );
    }

    // Validate required inputs based on type
    if (inputType === "excellence" && !excellenceInput?.trim()) {
      throw new HttpsError(
        "invalid-argument",
        "Excellence definition required"
      );
    }
    if (inputType === "failure" && !failureInput?.trim()) {
      throw new HttpsError(
        "invalid-argument",
        "Failure definition required"
      );
    }
    if (inputType === "both" &&
        (!excellenceInput?.trim() || !failureInput?.trim())) {
      throw new HttpsError(
        "invalid-argument",
        "Both excellence and failure definitions required"
      );
    }

    logger.info("Generating custom rubric", {
      userId: request.auth.uid,
      inputType,
    });

    try {
      const db = getFirestore();

      // Get API keys
      const googleApiKey = process.env.GOOGLE_API_KEY;

      // 🔐 EUMPWU: Get user's personal OpenRouter API key
      // 🎉 JubileeMode: Use global key for demos
      let openRouterApiKey = await getUserApiKey(request.auth.uid);
      openRouterApiKey = await getEffectiveApiKey(openRouterApiKey);

      if (!googleApiKey) {
        throw new HttpsError("internal", "Google API key not configured");
      }

      if (!openRouterApiKey) {
        throw new HttpsError(
          "failed-precondition",
          "User has no OpenRouter key - please add funds"
        );
      }

      logger.info("🔐 generateCustomRubric using OR key", {
        userId: request.auth.uid,
      });

      // Fetch the rubric generation prompt template from Firestore
      let promptTemplate: string;
      try {
        promptTemplate = await fetchOrchestrationPrompt(
          db,
          "rubric-generation"
        ) as string;
        logger.info("Fetched rubric-generation prompt from Firestore");
      } catch (fetchError) {
        // Fallback to hardcoded prompt if Firestore fetch fails
        logger.warn(
          "Failed to fetch rubric-generation prompt from Firestore, " +
          "using fallback",
          {error: (fetchError as Error).message}
        );
        promptTemplate = buildFallbackRubricPrompt();
      }

      // Build the user context section
      let userContext = "";
      if (inputType === "excellence" || inputType === "both") {
        userContext +=
          `USER'S DEFINITION OF EXCELLENCE:\n${excellenceInput}\n\n`;
      }
      if (inputType === "failure" || inputType === "both") {
        userContext +=
          `USER'S DEFINITION OF FAILURE:\n${failureInput}\n\n`;
      }

      // Build extrapolation instruction based on input type
      let extrapolationNote = "";
      if (inputType === "excellence") {
        extrapolationNote = "Since only excellence is defined, extrapolate " +
          "what failure and intermediate grades would look like based on " +
          "the inverse/absence of the excellence criteria.";
      } else if (inputType === "failure") {
        extrapolationNote = "Since only failure is defined, extrapolate " +
          "what excellence and intermediate grades would look like based " +
          "on the inverse/absence of the failure criteria.";
      } else {
        extrapolationNote = "Use both definitions to create a smooth " +
          "gradient between excellence and failure.";
      }

      // Replace placeholders in the prompt template
      const rubricGenerationPrompt = promptTemplate
        .replace("{{USER_CONTEXT}}", userContext)
        .replace("{{EXTRAPOLATION_NOTE}}", extrapolationNote);

      // Call Gemini with the rubric generation prompt
      const result = await callGeminiWithFallback({
        prompt: rubricGenerationPrompt,
        temperature: 0.3,
        maxOutputTokens: 2000,
        responseMimeType: "application/json",
        isCollabogradeRelated: false,
        debugLabel: "rubric-generation",
        googleApiKey,
        openRouterApiKey,
        validationFn: (response: any) => {
          try {
            // Response is an object with .content property
            let content = response?.content || "";
            // Strip markdown code blocks if present
            content = content
              .replace(/^```json\s*/i, "")
              .replace(/^```\s*/i, "")
              .replace(/\s*```$/i, "")
              .trim();
            const parsed = JSON.parse(content);
            const hasAllGrades = ["A", "B", "C", "D", "F"].every(
              (g) => parsed[g] && typeof parsed[g] === "string"
            );
            if (!hasAllGrades) {
              return {valid: false, error: "Missing grade descriptions"};
            }
            return {valid: true};
          } catch {
            return {valid: false, error: "Invalid JSON"};
          }
        },
      });

      if (!result.success || !result.content) {
        throw new HttpsError(
          "internal",
          result.errorSummary || "Failed to generate rubric"
        );
      }

      // Parse and return the descriptions (strip markdown if present)
      const cleanedContent = result.content
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();

      const descriptions = JSON.parse(cleanedContent);

      logger.info("Custom rubric generated successfully", {
        userId: request.auth.uid,
        modelUsed: result.modelUsed,
      });

      return {
        descriptions: {
          A: descriptions.A,
          B: descriptions.B,
          C: descriptions.C,
          D: descriptions.D,
          F: descriptions.F,
        },
      };
    } catch (error: any) {
      logger.error("Custom rubric generation failed", {
        userId: request.auth.uid,
        error: error.message,
      });

      if (error instanceof HttpsError) {
        throw error;
      }

      throw new HttpsError(
        "internal",
        error.message || "Generation failed"
      );
    }
  }
);

/**
 * Fallback prompt template if Firestore fetch fails
 * @return {string} Hardcoded rubric generation prompt
 */
function buildFallbackRubricPrompt(): string {
  return [
    "You are helping create a custom grading rubric for " +
      "evaluating AI chatbot responses.",
    "",
    "{{USER_CONTEXT}}",
    "TASK: Based on the user's definition(s) above, generate 5 " +
      "grade descriptions that form a coherent spectrum from " +
      "excellence (A) to failure (F). Each description should:",
    "1. Be specific and actionable for grading AI responses",
    "2. Clearly differentiate from adjacent grades",
    "3. Flow logically from A (best) through B, C, D to F (worst)",
    "4. Incorporate the user's specific criteria and language",
    "",
    "{{EXTRAPOLATION_NOTE}}",
    "",
    "IMPORTANT: Each description should be a complete, standalone " +
      "statement (not referencing other grades).",
    "",
    "OUTPUT FORMAT (JSON):",
    "{",
    "  \"A\": \"Description of grade A (Excellence)...\",",
    "  \"B\": \"Description of grade B...\",",
    "  \"C\": \"Description of grade C...\",",
    "  \"D\": \"Description of grade D...\",",
    "  \"F\": \"Description of grade F (Failure)...\"",
    "}",
    "",
    "Generate the JSON now:",
  ].join("\n");
}

// Export utility functions for use in other functions
export {
  logApiCost,
  extractCostFromOpenRouterResponse,
  checkSystemBalance,
};

// Export goal scripts for coaching system
export * from "./goalScripts";

// Import coaching orchestrator
import {generateCoaching, CoachingRequest} from "./coaching";

/**
 * Initialize Coaching Config
 *
 * One-time setup function to add coaching_pointer1 to system/config.
 * Can be called from Firebase console or admin UI.
 */
export const initCoachingConfig = onCall(
  {
    timeoutSeconds: 10,
    memory: "256MiB",
  },
  async () => {
    const db = getFirestore();
    const configRef = db.collection("system").doc("config");

    const DEFAULT_COACHING_POINTER =
      "press on any questionmark icon to learn more about how ionoff works";

    await configRef.set({
      coaching_pointer1: DEFAULT_COACHING_POINTER,
    }, {merge: true});

    logger.info("✅ Coaching config initialized", {
      coaching_pointer1: DEFAULT_COACHING_POINTER,
    });

    return {
      success: true,
      coaching_pointer1: DEFAULT_COACHING_POINTER,
    };
  }
);

/**
 * Generate Coaching Pointer
 *
 * Called from frontend in parallel with main prompt processing.
 * Generates a personalized coaching pointer based on user goals,
 * evergreen values, and conversation history.
 */
export const generateCoachingPointer = onCall(
  {
    timeoutSeconds: 30,
    memory: "512MiB",
    secrets: ["GOOGLE_API_KEY"], // OPENROUTER from user's Firestore key
  },
  async (request) => {
    const {userId, conversationId, triggerPromptId, currentPromptContent, deviceType} =
      request.data as CoachingRequest;

    // Validate required fields
    if (!userId || !conversationId || !triggerPromptId) {
      throw new HttpsError(
        "invalid-argument",
        "Missing required fields: userId, conversationId, triggerPromptId"
      );
    }

    logger.info("🎯 Generating coaching pointer", {
      userId,
      conversationId,
      deviceType,
    });

    try {
      const db = getFirestore();
      const googleApiKey = process.env.GOOGLE_API_KEY;

      // 🔐 EUMPWU: Get user's personal OpenRouter API key
      // 🎉 JubileeMode: Use global key for demos
      let openRouterApiKey = await getUserApiKey(userId);
      openRouterApiKey = await getEffectiveApiKey(openRouterApiKey);

      if (!googleApiKey) {
        throw new HttpsError(
          "failed-precondition",
          "Google API key not configured"
        );
      }

      if (!openRouterApiKey) {
        // User has no key - silently skip coaching (non-blocking)
        logger.warn("🔐 User has no OR key, skipping coaching", {userId});
        return {
          success: false,
          error: "User has no OpenRouter key",
        };
      }

      logger.info("🔐 generateCoachingPointer using OR key", {userId});

      const result = await generateCoaching(
        {
          userId,
          conversationId,
          triggerPromptId,
          currentPromptContent: currentPromptContent || "",
          deviceType: deviceType || "desktop",
        },
        db,
        googleApiKey,
        openRouterApiKey
      );

      if (!result.success) {
        logger.warn("⚠️ Coaching generation failed", {error: result.error});
        // Don't throw - coaching failure shouldn't block the user
        return {
          success: false,
          error: result.error,
        };
      }

      logger.info("✅ Coaching pointer generated", {
        coachingId: result.coachingId,
        modelUsed: result.modelUsed,
      });

      return {
        success: true,
        pointer: result.pointer,
        coachingId: result.coachingId,
        modelUsed: result.modelUsed,
        costUSD: result.costUSD,
      };
    } catch (error) {
      logger.error("❌ Error in generateCoachingPointer", {error});

      // Don't throw - coaching failure shouldn't block the user
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }
);

// ============================================================================
// COOPITAL VOTING ENDPOINTS
// ============================================================================

import {
  castVote,
  addWriteInOption,
  getBallotData,
  recomputeBallotMajorityJudgment,
} from "./coopitalVoting";

/**
 * Get ballot data for a coopital vote
 */
export const getCoopitalBallot = onCall(
  {timeoutSeconds: 15, memory: "256MiB"},
  async (request) => {
    const userId = request.auth?.uid;
    if (!userId) {
      throw new HttpsError("unauthenticated", "Must be authenticated");
    }

    const {ballotType} = request.data;
    if (!ballotType || !["tryBeforePay", "marginRate"].includes(ballotType)) {
      throw new HttpsError("invalid-argument", "Invalid ballot type");
    }

    try {
      const data = await getBallotData(userId, ballotType);
      return {success: true, ...data};
    } catch (error: any) {
      logger.error("Error fetching ballot", {error: error.message});
      return {success: false, error: error.message};
    }
  }
);

/**
 * Cast a vote on a coopital ballot (grade an option)
 */
export const castCoopitalVote = onCall(
  {timeoutSeconds: 30, memory: "256MiB"},
  async (request) => {
    const userId = request.auth?.uid;
    if (!userId) {
      throw new HttpsError("unauthenticated", "Must be authenticated");
    }

    const {ballotType, value, grade} = request.data;
    if (!ballotType || !["tryBeforePay", "marginRate"].includes(ballotType)) {
      throw new HttpsError("invalid-argument", "Invalid ballot type");
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new HttpsError(
        "invalid-argument",
        "Value must be a non-negative whole number"
      );
    }
    if (!["A", "B", "C", "D", "F"].includes(grade)) {
      throw new HttpsError("invalid-argument", "Invalid grade");
    }

    try {
      await castVote(userId, ballotType, value, grade);
      // Recompute majority judgment after vote
      const result = await recomputeBallotMajorityJudgment(ballotType);
      return {success: true, winningValue: result.winningValue};
    } catch (error: any) {
      logger.error("Error casting vote", {error: error.message});
      return {success: false, error: error.message};
    }
  }
);

/**
 * Add a write-in option and cast initial vote
 */
export const addCoopitalWriteIn = onCall(
  {timeoutSeconds: 30, memory: "256MiB"},
  async (request) => {
    const userId = request.auth?.uid;
    if (!userId) {
      throw new HttpsError("unauthenticated", "Must be authenticated");
    }

    const {ballotType, value, grade} = request.data;
    if (!ballotType || !["tryBeforePay", "marginRate"].includes(ballotType)) {
      throw new HttpsError("invalid-argument", "Invalid ballot type");
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new HttpsError(
        "invalid-argument",
        "Value must be a non-negative whole number"
      );
    }
    if (!["A", "B", "C", "D", "F"].includes(grade)) {
      throw new HttpsError("invalid-argument", "Invalid grade");
    }

    try {
      await addWriteInOption(userId, ballotType, value, grade);
      const result = await recomputeBallotMajorityJudgment(ballotType);
      return {success: true, winningValue: result.winningValue};
    } catch (error: any) {
      logger.error("Error adding write-in", {error: error.message});
      return {success: false, error: error.message};
    }
  }
);

// ============================================================================
// OPENROUTER OBSERVABILITY WEBHOOK
// Receives broadcast traces from OpenRouter and alerts on unauthorized app usage
// ============================================================================

const ALLOWED_KEY_PREFIXES = [
  "ionoff-",
  "ionoff",
  "IONOFF",
];

function extractOtelAttribute(
  attributes: Array<{key: string; value: Record<string, unknown>}>,
  key: string
): string | null {
  const attr = attributes?.find((a: {key: string}) => a.key === key);
  if (!attr) return null;
  const v = attr.value;
  return (v?.stringValue ?? v?.intValue ?? v?.doubleValue ?? null) as string | null;
}

function extractTraceInfo(payload: Record<string, unknown>): {
  appName: string | null;
  apiKeyName: string | null;
  model: string | null;
  cost: number | null;
} {
  const result = {appName: null as string | null, apiKeyName: null as string | null, model: null as string | null, cost: null as number | null};
  try {
    const resourceSpans = (payload?.resourceSpans ?? []) as Array<Record<string, unknown>>;
    for (const rs of resourceSpans) {
      const scopeSpans = (rs?.scopeSpans ?? []) as Array<Record<string, unknown>>;
      for (const ss of scopeSpans) {
        const spans = (ss?.spans ?? []) as Array<Record<string, unknown>>;
        for (const span of spans) {
          const attrs = (span?.attributes ?? []) as Array<{key: string; value: Record<string, unknown>}>;
          result.appName = result.appName ?? extractOtelAttribute(attrs, "trace.metadata.openrouter.app_name");
          result.apiKeyName = result.apiKeyName ?? extractOtelAttribute(attrs, "trace.metadata.openrouter.api_key_name");
          result.model = result.model ?? extractOtelAttribute(attrs, "gen_ai.request.model");
          const totalCost = extractOtelAttribute(attrs, "gen_ai.usage.total_cost");
          if (totalCost !== null) result.cost = Number(totalCost);
        }
      }
    }
  } catch {
    // Payload format unexpected — will be logged in sample
  }
  return result;
}

export const openRouterWebhook = onHttpRequest(
  {
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method not allowed");
      return;
    }

    try {
      const payload = req.body;
      const db = getFirestore();
      const now = new Date();
      const dateKey = now.toISOString().split("T")[0];

      const trace = extractTraceInfo(payload);
      const identifier = trace.appName ?? trace.apiKeyName;
      const isUnauthorized = identifier !== null &&
        !ALLOWED_KEY_PREFIXES.some((p) => identifier.startsWith(p));

      if (isUnauthorized) {
        await db
          .collection("system/security/unauthorizedAppAlerts")
          .add({
            detectedAt: FieldValue.serverTimestamp(),
            appName: trace.appName,
            apiKeyName: trace.apiKeyName,
            model: trace.model,
            cost: trace.cost,
            resolved: false,
          });

        logger.error("UNAUTHORIZED APP DETECTED on OpenRouter", {
          appName: trace.appName,
          apiKeyName: trace.apiKeyName,
          model: trace.model,
          cost: trace.cost,
        });

        // Rate-limit phone alerts to at most once per hour
        const lastAlertDoc = await db.doc("system/security/lastPhoneAlert").get();
        const lastAlertMs = lastAlertDoc.exists ? lastAlertDoc.data()?.timestamp?.toMillis?.() ?? 0 : 0;
        const oneHourAgo = Date.now() - 60 * 60 * 1000;

        if (lastAlertMs < oneHourAgo) {
          try {
            await axios.post(
              "https://maker.ifttt.com/trigger/openrouter_unauthorized/with/key/your-ifttt-key",
              {
                value1: identifier,
                value2: trace.model ?? "unknown",
                value3: trace.cost?.toFixed(4) ?? "unknown",
              }
            );
            await db.doc("system/security/lastPhoneAlert").set({
              timestamp: FieldValue.serverTimestamp(),
              triggeredBy: identifier,
            });
            logger.info("IFTTT phone alert triggered", {identifier});
          } catch (iftttErr: any) {
            logger.error("IFTTT webhook failed", {error: iftttErr.message});
          }
        }
      }

      // Store samples to verify extraction (capped at 100)
      const existingSamples = await db
        .collection("system/security/webhookSamples")
        .count()
        .get();
      if (existingSamples.data().count < 100) {
        await db.doc(`system/security/webhookSamples/${dateKey}-${Date.now()}`).set({
          receivedAt: FieldValue.serverTimestamp(),
          ...trace,
          isUnauthorized,
          payload: JSON.stringify(payload).slice(0, 10000),
        });
      }

      res.status(200).json({received: true});
    } catch (error: any) {
      logger.error("OpenRouter webhook error", {error: error.message});
      res.status(500).json({error: "Internal error"});
    }
  }
);

import * as logger from "firebase-functions/logger";
import axios from "axios";
import {onFreeModels} from "./accounting/payer";
import {googleKey, payer} from "./accounting/payer";

/**
 * Rate limit tracker for direct Gemini API
 * Tracks when we hit 429 errors to avoid hammering the API
 */
/**
 * Cheapest Google model that currently exists on both the direct API and
 * OpenRouter ($0.10/M in, $0.40/M out at 2026-09-15 list prices).
 */
export const DEFAULT_HOUSEKEEPING_MODEL = "gemini-2.5-flash-lite";

/**
 * Direct Gemini API list prices, USD per 1M tokens, text modality, ≤200k
 * context (ai.google.dev/gemini-api/docs/pricing, read 2026-09-15). Used
 * only when the OpenRouter model cache in Firestore has no entry for the
 * model; OpenRouter mirrors Google's list prices. Keys are matched as
 * prefixes against the model id, longest first.
 */
const GEMINI_LIST_PRICES: Array<{
  prefix: string; input: number; output: number; cacheRead: number;
}> = [
  {prefix: "gemini-2.5-flash-lite", input: 0.10, output: 0.40, cacheRead: 0.01},
  {prefix: "gemini-2.5-flash", input: 0.30, output: 2.50, cacheRead: 0.03},
  {prefix: "gemini-2.5-pro", input: 1.25, output: 10.00, cacheRead: 0.125},
  {prefix: "gemini-3.1-flash-lite", input: 0.25, output: 1.50, cacheRead: 0.025},
  {prefix: "gemini-3.1-pro", input: 2.00, output: 12.00, cacheRead: 0.20},
  {prefix: "gemini-3.5-flash-lite", input: 0.30, output: 2.50, cacheRead: 0.03},
  {prefix: "gemini-3.5-flash", input: 1.50, output: 9.00, cacheRead: 0.15},
  {prefix: "gemini-3.6-flash", input: 0.75, output: 3.75, cacheRead: 0.075},
  {prefix: "gemini-3.7-flash", input: 0.75, output: 3.75, cacheRead: 0.075},
  {prefix: "gemini-3.8-flash", input: 0.75, output: 3.75, cacheRead: 0.075},
  {prefix: "gemini-3-flash", input: 0.25, output: 1.50, cacheRead: 0.025},
];
const GEMINI_FALLBACK_PRICE = {input: 0.30, output: 2.50, cacheRead: 0.03};

const geminiPriceCache = new Map<string, {
  price: {input: number; output: number; cacheRead: number; source: string};
  at: number;
}>();
const PRICE_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * USD per 1M tokens for a direct-API Gemini model id (e.g. "gemini-2.5-flash").
 * Order: Firestore `openrouterModels/google_<id>` (refreshed daily by
 * updateOpenRouterModelsDaily), then the static list above, then a
 * flash-class fallback. Never throws.
 * @param {string} modelId - Direct Gemini model id
 * @param {any} db - Firestore (optional)
 * @return {Promise<object>} {input, output, cacheRead, source}
 */
export async function getGeminiPrice(
  modelId: string,
  db?: any
): Promise<{input: number; output: number; cacheRead: number; source: string}> {
  const cached = geminiPriceCache.get(modelId);
  if (cached && Date.now() - cached.at < PRICE_CACHE_TTL_MS) return cached.price;

  let price: {input: number; output: number; cacheRead: number; source: string} |
    null = null;
  if (db) {
    try {
      const doc = await db.collection("openrouterModels")
        .doc(`google_${modelId}`).get();
      const pricing = doc.exists ? doc.data()?.pricing : null;
      const input = parseFloat(pricing?.prompt);
      const output = parseFloat(pricing?.completion);
      if (isFinite(input) && isFinite(output) && input > 0) {
        const cacheRead = parseFloat(pricing?.input_cache_read);
        price = {
          input: input * 1e6,
          output: output * 1e6,
          cacheRead: isFinite(cacheRead) ? cacheRead * 1e6 : input * 1e6 * 0.1,
          source: "openrouterModels",
        };
      }
    } catch (error) {
      logger.warn("Gemini price lookup failed, using list price", {
        modelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!price) {
    const hit = GEMINI_LIST_PRICES
      .filter((p) => modelId.startsWith(p.prefix))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];
    price = hit ?
      {input: hit.input, output: hit.output, cacheRead: hit.cacheRead, source: "list"} :
      {...GEMINI_FALLBACK_PRICE, source: "fallback"};
    // Static answers are free to recompute; only cache Firestore lookups so a
    // db-less call never shadows a later db-backed one.
    return price;
  }
  geminiPriceCache.set(modelId, {price, at: Date.now()});
  return price;
}

/**
 * Cost of a direct Gemini call from its usageMetadata. Thinking tokens are
 * billed as output; cached prompt tokens at the cache-read rate. Google
 * Search grounding is NOT added: it is free up to 1,500 requests/day (2.x)
 * or 5,000/month (3.x), far above ionoff's volume; the `grounded` flag in
 * the returned usage lets that be revisited.
 * @param {any} usageMetadata - response.data.usageMetadata
 * @param {object} price - From getGeminiPrice
 * @return {number} USD
 */
export function geminiCostFromUsage(
  usageMetadata: any,
  price: {input: number; output: number; cacheRead: number}
): number {
  const prompt = usageMetadata?.promptTokenCount || 0;
  const cachedTokens = Math.min(usageMetadata?.cachedContentTokenCount || 0, prompt);
  const output = (usageMetadata?.candidatesTokenCount || 0) +
    (usageMetadata?.thoughtsTokenCount || 0);
  return ((prompt - cachedTokens) * price.input +
    cachedTokens * price.cacheRead +
    output * price.output) / 1e6;
}

const rateLimitTracker = {
  lastRateLimitTime: 0,
  rateLimitCooldownMs: 60000, // 1 minute cooldown after 429
  isRateLimited(): boolean {
    const now = Date.now();
    const timeSinceLastRateLimit = now - this.lastRateLimitTime;
    return timeSinceLastRateLimit < this.rateLimitCooldownMs;
  },
  recordRateLimit(): void {
    this.lastRateLimitTime = Date.now();
    logger.warn(
      "🚫 Rate limit detected - skipping direct Gemini API for 1 minute"
    );
  },
};

/**
 * Wrap a Firestore write operation with a timeout
 * @param {Promise} promise - Firestore write promise
 * @param {number} timeoutMs - Timeout in milliseconds
 * @param {string} operation - Operation name for logging
 * @return {Promise} Promise that rejects on timeout
 */
export async function withTimeout<T>(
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
 * Central Gemini API call service with hierarchical fallback logic
 *
 * Distinguishes between two call types:
 * 1. COLLABOGRADE-RELATED: User has selected a Gemini model
 * 2. OTHERS: Housekeeping calls (title generation, grade extraction, etc.)
 */

export interface GeminiCallOptions {
  prompt?: string;
  messages?: Array<{role: string; content: string}>;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: "text/plain" | "application/json";
  responseFormat?: {type: "json_object"};
  tools?: any[];
  isCollabogradeRelated: boolean;
  userSelectedModel?: string; // For collabograde calls
  isFreeModel?: boolean; // Skip direct Gemini API for free models
  conversationId?: string;
  db?: any;
  debugLabel?: string;
  validationFn?: (response: any) => {valid: boolean; error?: string};
  skipFirestoreLogging?: boolean; // Skip Firestore logs to reduce write load
  googleApiKey?: string; // Pass from secrets
  openRouterApiKey?: string; // Pass from secrets
  thinkingLevel?: "low" | "high"; // Thinking budget for Gemini 3+ models
}

export interface GeminiCallResult {
  success: boolean;
  content?: string;
  usage?: any;
  costUSD?: number;
  modelUsed?: string;
  provider?: string;
  attemptHistory: Array<{
    attempt: number;
    model: string;
    provider: string;
    error?: string;
    success: boolean;
  }>;
  errorSummary?: string;
}

/**
 * Call Gemini with hierarchical fallback logic
 * @param {GeminiCallOptions} options - Call options including prompt and
 *   validation function
 * @return {Promise<GeminiCallResult>} Result with content or error summary
 */
export async function callGeminiWithFallback(
  options: GeminiCallOptions
): Promise<GeminiCallResult> {
  // Use keys from options (passed from secrets) or fall back to env
  // When the visitor's own account or free AI pays, only that may be used
  const googleApiKey = googleKey() && (options.googleApiKey || googleKey());
  const openRouterApiKey = options.openRouterApiKey ||
    process.env.OPENROUTER_API_KEY || payer.getStore()?.key;

  const attemptHistory: Array<{
    attempt: number;
    model: string;
    provider: string;
    error?: string;
    success: boolean;
  }> = [];

  /**
   * Log attempt to conversation if provided
   * @param {number} attemptNum - Attempt number
   * @param {string} model - Model ID
   * @param {string} provider - Provider name
   * @param {string} status - Status of attempt
   * @param {string} error - Error message if failed
   * @return {Promise<void>} Promise that resolves when logged
   */
  async function logAttempt(
    attemptNum: number,
    model: string,
    provider: string,
    status: "start" | "success" | "fail",
    error?: string
  ) {
    // Skip Firestore logging if requested (reduces write contention)
    if (options.skipFirestoreLogging) {
      return;
    }

    if (options.conversationId && options.db) {
      try {
        let content = "";
        if (status === "start") {
          const label = options.debugLabel || "Gemini Call";
          content =
            `**${label} Attempt ${attemptNum}** ` +
            `→ \`${model}\` [${provider}]`;
        } else if (status === "success") {
          content =
            `✅ **${options.debugLabel || "Gemini Call"} Success** ` +
            `(Attempt ${attemptNum}) → \`${model}\` [${provider}]`;
        } else {
          content =
            `⚠️ **${options.debugLabel || "Gemini Call"} Failed** ` +
            `(Attempt ${attemptNum}) → \`${model}\` [${provider}]\n\n` +
            `**Error**: ${error}`;
        }

        await withTimeout(
          options.db.collection("conversations")
            .doc(options.conversationId)
            .collection("messages")
            .add({
              role: "assistant",
              content,
              timestamp: new Date(),
              costUSD: 0,
              isSynthesized: false,
              modelUsed: "ionoff-debug",
              isDebugInfo: true, // 🐛 FIX: Missing flag caused debug messages to slip through to prod users
            }),
          30000, // 30 second timeout
          `Save Gemini attempt log for ${options.debugLabel || "call"}`
        );
      } catch (logError) {
        logger.error("Failed to log attempt", {logError});
      }
    }
  }

  /**
   * Validate response using custom validation function
   * @param {any} response - Response to validate
   * @return {Object} Validation result
   */
  function validateResponse(response: any): {valid: boolean; error?: string} {
    // Check for empty/null response
    if (!response || !response.content) {
      return {valid: false, error: "Empty or null response"};
    }

    // Custom validation if provided
    if (options.validationFn) {
      return options.validationFn(response);
    }

    return {valid: true};
  }

  // COLLABOGRADE-RELATED PATH
  if (options.isCollabogradeRelated) {
    if (!options.userSelectedModel) {
      throw new Error(
        "userSelectedModel required for collabograde-related calls"
      );
    }

    // Extract base model ID (remove google/ prefix if present)
    const baseModelId = options.userSelectedModel.replace(/^google\//, "");

    // Check if this is a free model by querying Firestore freeModels list
    let isFreeModel = options.isFreeModel || false;

    if (!isFreeModel && options.db) {
      try {
        const modelListsDoc = await options.db.collection("system")
          .doc("modelLists")
          .get();

        if (modelListsDoc.exists) {
          const freeModels = modelListsDoc.data()?.freeModels?.models || [];
          isFreeModel = freeModels.some((m: any) =>
            m.openrouterId === options.userSelectedModel ||
            m.openrouterId === baseModelId ||
            m.openrouterId === `google/${baseModelId}`
          );

          if (isFreeModel) {
            logger.info("Detected free model from Firestore list", {
              model: baseModelId,
              debugLabel: options.debugLabel,
            });
          }
        }
      } catch (error) {
        logger.warn("Failed to check freeModels list, proceeding normally", {
          model: baseModelId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (isFreeModel) {
      logger.info("Skipping direct Gemini API (free model)", {
        model: baseModelId,
        debugLabel: options.debugLabel,
      });
    }

    // Attempt 1: User's selected Gemini model via direct Google API
    // (Skip for free models - they're not available via direct Gemini API)
    if (googleApiKey && !isFreeModel) {
      try {
        logger.info("Collabograde attempt 1: Direct Gemini API", {
          model: baseModelId,
          debugLabel: options.debugLabel,
        });

        await logAttempt(1, baseModelId, "Gemini API", "start");

        const promptOrMessages = options.prompt || options.messages || [];
        const result = await callGeminiDirect(
          baseModelId,
          promptOrMessages,
          googleApiKey,
          options
        );

        const validation = validateResponse(result);
        if (validation.valid) {
          attemptHistory.push({
            attempt: 1,
            model: baseModelId,
            provider: "Gemini API",
            success: true,
          });

          await logAttempt(1, baseModelId, "Gemini API", "success");

          return {
            success: true,
            content: result.content,
            usage: result.usage,
            costUSD: result.costUSD,
            modelUsed: `google/${baseModelId}`,
            provider: "Gemini API",
            attemptHistory,
          };
        } else {
          throw new Error(validation.error || "Validation failed");
        }
      } catch (error) {
        const errorMsg = error instanceof Error ?
          error.message : String(error);
        logger.warn("Collabograde attempt 1 failed", {error: errorMsg});

        attemptHistory.push({
          attempt: 1,
          model: baseModelId,
          provider: "Gemini API",
          error: errorMsg,
          success: false,
        });

        await logAttempt(1, baseModelId, "Gemini API", "fail", errorMsg);
      }
    }

    // Attempt 2 (or 1 if free model): Same model via OpenRouter
    const openRouterAttemptNum = isFreeModel ? 1 : 2;
    if (openRouterApiKey) {
      try {
        const openRouterModelId = `google/${baseModelId}`;
        const attemptLabel = isFreeModel ?
          "OpenRouter (free model)" :
          "OpenRouter fallback";
        logger.info(
          `Collabograde attempt ${openRouterAttemptNum}: ${attemptLabel}`,
          {
            model: openRouterModelId,
            debugLabel: options.debugLabel,
          }
        );

        await logAttempt(
          openRouterAttemptNum,
          openRouterModelId,
          "OpenRouter",
          "start"
        );

        const promptOrMessages = options.prompt || options.messages || [];
        const result = await callGeminiViaOpenRouter(
          openRouterModelId,
          promptOrMessages,
          openRouterApiKey,
          options
        );

        const validation = validateResponse(result);
        if (validation.valid) {
          attemptHistory.push({
            attempt: openRouterAttemptNum,
            model: openRouterModelId,
            provider: "OpenRouter",
            success: true,
          });

          await logAttempt(
            openRouterAttemptNum,
            openRouterModelId,
            "OpenRouter",
            "success"
          );

          return {
            success: true,
            content: result.content,
            usage: result.usage,
            costUSD: result.costUSD,
            modelUsed: result.answeredBy || openRouterModelId,
            provider: "OpenRouter",
            attemptHistory,
          };
        } else {
          throw new Error(validation.error || "Validation failed");
        }
      } catch (error) {
        const errorMsg = error instanceof Error ?
          error.message : String(error);
        logger.warn(
          `Collabograde attempt ${openRouterAttemptNum} failed`,
          {error: errorMsg}
        );

        attemptHistory.push({
          attempt: openRouterAttemptNum,
          model: `google/${baseModelId}`,
          provider: "OpenRouter",
          error: errorMsg,
          success: false,
        });

        await logAttempt(
          openRouterAttemptNum,
          `google/${baseModelId}`,
          "OpenRouter",
          "fail",
          errorMsg
        );
      }
    }

    // All attempts failed - return verbose error
    const errorSummary =
      `❌ All Gemini attempts failed for ${options.debugLabel}\n\n` +
      attemptHistory.map((a) =>
        `**Attempt ${a.attempt}**: ${a.model} [${a.provider}] → ` +
        `${a.success ? "✅ Success" : "❌ " + (a.error || "Failed")}`
      ).join("\n") +
      "\n\n*This will trigger existing fallback logic.*";

    return {
      success: false,
      attemptHistory,
      errorSummary,
    };
  }

  // OTHERS PATH (Housekeeping calls)
  // Use userSelectedModel if provided, otherwise the cheapest live Google
  // model (gemini-2.0-flash-lite was retired and returned 404 on both paths).
  const defaultHousekeepingModel = DEFAULT_HOUSEKEEPING_MODEL;
  const defaultHousekeepingOpenRouterModel =
    `google/${DEFAULT_HOUSEKEEPING_MODEL}`;

  // Determine which model to use
  let housekeepingModel = defaultHousekeepingModel;
  let housekeepingOpenRouterModel = defaultHousekeepingOpenRouterModel;
  const isCustomModel = !!options.userSelectedModel;

  if (options.userSelectedModel) {
    // Use the provided model
    // Extract base model ID for direct Gemini API (remove google/ prefix)
    housekeepingModel = options.userSelectedModel.replace(/^google\//, "");
    // Keep full ID for OpenRouter
    housekeepingOpenRouterModel = options.userSelectedModel.startsWith("google/") ?
      options.userSelectedModel :
      `google/${options.userSelectedModel}`;

    logger.info("Using custom model for housekeeping call", {
      userSelectedModel: options.userSelectedModel,
      directModel: housekeepingModel,
      openRouterModel: housekeepingOpenRouterModel,
      debugLabel: options.debugLabel,
    });
  }

  // Check if this is a Google model (can use direct API)
  const isGoogleModel = options.userSelectedModel ?
    options.userSelectedModel.toLowerCase().startsWith("google/") :
    true; // Default housekeeping model is Google

  // Attempt 1: Direct Gemini API (only for Google models)
  // Skip if we recently hit rate limit (429)
  if (isGoogleModel && googleApiKey && !rateLimitTracker.isRateLimited()) {
    try {
      logger.info("Housekeeping attempt 1: Direct Gemini API", {
        model: housekeepingModel,
        isCustomModel,
        debugLabel: options.debugLabel,
      });

      await logAttempt(1, housekeepingModel, "Gemini API", "start");

      const promptOrMessages = options.prompt || options.messages || [];
      const result = await callGeminiDirect(
        housekeepingModel,
        promptOrMessages,
        googleApiKey,
        options
      );

      const validation = validateResponse(result);
      if (validation.valid) {
        attemptHistory.push({
          attempt: 1,
          model: housekeepingModel,
          provider: "Gemini API",
          success: true,
        });

        await logAttempt(1, housekeepingModel, "Gemini API", "success");

        return {
          success: true,
          content: result.content,
          usage: result.usage,
          costUSD: result.costUSD,
          modelUsed: housekeepingOpenRouterModel, // Use full OpenRouter ID format
          provider: "Gemini API",
          attemptHistory,
        };
      } else {
        throw new Error(validation.error || "Validation failed");
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn("Housekeeping attempt 1 failed", {error: errorMsg});

      // Check if this is a rate limit error (429)
      if (errorMsg.includes("429") || errorMsg.includes("rate limit")) {
        rateLimitTracker.recordRateLimit();
      }

      attemptHistory.push({
        attempt: 1,
        model: housekeepingModel,
        provider: "Gemini API",
        error: errorMsg,
        success: false,
      });

      await logAttempt(1, housekeepingModel, "Gemini API", "fail", errorMsg);
    }
  } else if (isGoogleModel && googleApiKey && rateLimitTracker.isRateLimited()) {
    logger.info("Skipping direct Gemini API (rate limited)", {
      model: housekeepingModel,
      debugLabel: options.debugLabel,
      cooldownRemaining: Math.round(
        (rateLimitTracker.rateLimitCooldownMs -
          (Date.now() - rateLimitTracker.lastRateLimitTime)) / 1000
      ),
    });
  }

  // Attempt 2: OpenRouter (works for all models)
  if (openRouterApiKey) {
    try {
      logger.info("Housekeeping attempt 2: OpenRouter fallback", {
        model: housekeepingOpenRouterModel,
        isCustomModel,
        debugLabel: options.debugLabel,
      });

      await logAttempt(2, housekeepingOpenRouterModel, "OpenRouter", "start");

      const promptOrMessages = options.prompt || options.messages || [];
      const result = await callGeminiViaOpenRouter(
        housekeepingOpenRouterModel,
        promptOrMessages,
        openRouterApiKey,
        options
      );

      const validation = validateResponse(result);
      if (validation.valid) {
        attemptHistory.push({
          attempt: 2,
          model: housekeepingOpenRouterModel,
          provider: "OpenRouter",
          success: true,
        });

        await logAttempt(
          2,
          housekeepingOpenRouterModel,
          "OpenRouter",
          "success"
        );

        return {
          success: true,
          content: result.content,
          usage: result.usage,
          costUSD: result.costUSD,
          modelUsed: result.answeredBy || housekeepingOpenRouterModel,
          provider: "OpenRouter",
          attemptHistory,
        };
      } else {
        throw new Error(validation.error || "Validation failed");
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn("Housekeeping attempt 2 failed", {error: errorMsg});

      attemptHistory.push({
        attempt: 2,
        model: housekeepingOpenRouterModel,
        provider: "OpenRouter",
        error: errorMsg,
        success: false,
      });

      await logAttempt(
        2,
        housekeepingOpenRouterModel,
        "OpenRouter",
        "fail",
        errorMsg
      );
    }
  }

  // Attempt 3: Top model from fast10 list
  if (openRouterApiKey && options.db) {
    try {
      const topModel = await getTopFastModel(options.db, 0);
      if (topModel) {
        logger.info("Housekeeping attempt 3: Top fast10 model", {
          model: topModel,
          debugLabel: options.debugLabel,
        });

        await logAttempt(3, topModel, "OpenRouter", "start");

        const promptOrMessages = options.prompt || options.messages || [];
        const result = await callGeminiViaOpenRouter(
          topModel,
          promptOrMessages,
          openRouterApiKey,
          options
        );

        const validation = validateResponse(result);
        if (validation.valid) {
          attemptHistory.push({
            attempt: 3,
            model: topModel,
            provider: "OpenRouter",
            success: true,
          });

          await logAttempt(3, topModel, "OpenRouter", "success");

          return {
            success: true,
            content: result.content,
            usage: result.usage,
            costUSD: result.costUSD,
            modelUsed: result.answeredBy || topModel,
            provider: "OpenRouter",
            attemptHistory,
          };
        } else {
          throw new Error(validation.error || "Validation failed");
        }
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn("Housekeeping attempt 3 failed", {error: errorMsg});

      attemptHistory.push({
        attempt: 3,
        model: "top-fast10-model",
        provider: "OpenRouter",
        error: errorMsg,
        success: false,
      });
    }
  }

  // Attempt 4: Second-to-top model from fast10 list
  if (openRouterApiKey && options.db) {
    try {
      const secondModel = await getTopFastModel(options.db, 1);
      if (secondModel) {
        logger.info("Housekeeping attempt 4: Second fast10 model", {
          model: secondModel,
          debugLabel: options.debugLabel,
        });

        await logAttempt(4, secondModel, "OpenRouter", "start");

        const promptOrMessages = options.prompt || options.messages || [];
        const result = await callGeminiViaOpenRouter(
          secondModel,
          promptOrMessages,
          openRouterApiKey,
          options
        );

        const validation = validateResponse(result);
        if (validation.valid) {
          attemptHistory.push({
            attempt: 4,
            model: secondModel,
            provider: "OpenRouter",
            success: true,
          });

          await logAttempt(4, secondModel, "OpenRouter", "success");

          return {
            success: true,
            content: result.content,
            usage: result.usage,
            costUSD: result.costUSD,
            modelUsed: result.answeredBy || secondModel,
            provider: "OpenRouter",
            attemptHistory,
          };
        } else {
          throw new Error(validation.error || "Validation failed");
        }
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn("Housekeeping attempt 4 failed", {error: errorMsg});

      attemptHistory.push({
        attempt: 4,
        model: "second-fast10-model",
        provider: "OpenRouter",
        error: errorMsg,
        success: false,
      });
    }
  }

  // All attempts failed - return verbose error summary
  const errorSummary =
    `❌ All attempts failed for ${options.debugLabel}\n\n` +
    attemptHistory.map((a) =>
      `**Attempt ${a.attempt}**: ${a.model} [${a.provider}] → ` +
      `${a.success ? "✅ Success" : "❌ " + (a.error || "Failed")}`
    ).join("\n");

  logger.error("All Gemini fallback attempts failed", {
    debugLabel: options.debugLabel,
    attemptHistory,
  });

  return {
    success: false,
    attemptHistory,
    errorSummary,
  };
}

/**
 * Call Gemini directly via Google API
 * @param {string} modelId - Gemini model ID
 * @param {string} promptOrMessages - Prompt text or messages array
 * @param {string} googleApiKey - Google API key
 * @param {GeminiCallOptions} options - Call options
 * @return {Promise<any>} Response with content and metadata
 */
async function callGeminiDirect(
  modelId: string,
  promptOrMessages: string | Array<{role: string; content: string}>,
  googleApiKey: string,
  options: GeminiCallOptions
): Promise<any> {
  const requestBody: any = {
    generationConfig: {
      temperature: options.temperature ?? 0.3,
    },
  };

  // Build contents from either prompt or messages
  if (typeof promptOrMessages === "string") {
    requestBody.contents = [{parts: [{text: promptOrMessages}]}];
  } else {
    // Convert messages to Gemini format
    requestBody.contents = promptOrMessages.map((msg) => ({
      role: msg.role === "assistant" ? "model" : "user",
      parts: [{text: msg.content}],
    }));
  }

  if (options.maxOutputTokens) {
    requestBody.generationConfig.maxOutputTokens = options.maxOutputTokens;
  }

  if (options.responseMimeType) {
    requestBody.generationConfig.response_mime_type = options.responseMimeType;
  }

  if (options.tools) {
    requestBody.tools = options.tools;
  }

  // Apply thinking level for Gemini 3+ models
  // "low" = minimal thinking, faster responses
  // "high" = deep reasoning (default for collabograde tasks)
  // Only models that support thinking (gemini-3-*) will use this config
  if (options.thinkingLevel && modelId.includes("gemini-3")) {
    requestBody.generationConfig.thinkingConfig = {
      thinkingBudget: options.thinkingLevel === "low" ? 1024 : 8192,
    };
    logger.info("Applied thinking config to Gemini 3 model", {
      modelId,
      thinkingLevel: options.thinkingLevel,
      thinkingBudget: options.thinkingLevel === "low" ? 1024 : 8192,
    });
  }

  const startTime = Date.now();
  const endpoint = "https://generativelanguage.googleapis.com/" +
    `v1beta/models/${modelId}:generateContent`;

  // 🎯 FIX: Use longer timeout for complex models (gemini-3-pro, etc.)
  // These models need more time for complex grading tasks
  const isComplexModel = modelId.includes("gemini-3") ||
                         modelId.includes("pro-preview") ||
                         modelId.includes("ultra");
  const timeout = isComplexModel ? 60000 : 30000;

  if (isComplexModel) {
    logger.info("Using extended timeout for complex model", {
      modelId,
      timeoutMs: timeout,
    });
  }

  const response = await axios.post(
    endpoint,
    requestBody,
    {
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": googleApiKey,
      },
      timeout,
    }
  );

  const elapsedTime = Math.round((Date.now() - startTime) / 1000);
  const content = response.data?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!content) {
    // Log detailed diagnostics for empty responses
    const candidate = response.data?.candidates?.[0];
    const finishReason = candidate?.finishReason;
    const safetyRatings = candidate?.safetyRatings;
    const blockReason = response.data?.promptFeedback?.blockReason;

    logger.error("Gemini returned empty content - diagnostics", {
      modelId,
      finishReason,
      blockReason,
      safetyRatings: JSON.stringify(safetyRatings),
      candidatesCount: response.data?.candidates?.length || 0,
      hasContent: !!candidate?.content,
      hasParts: !!candidate?.content?.parts,
      partsLength: candidate?.content?.parts?.length || 0,
      rawResponse: JSON.stringify(response.data).slice(0, 1000),
    });

    throw new Error(
      "No content in Gemini response. " +
      "finishReason=" + finishReason + ", blockReason=" + blockReason
    );
  }

  const usage = response.data?.usageMetadata || {};
  const price = await getGeminiPrice(modelId, options.db);
  const costUSD = geminiCostFromUsage(usage, price);
  const grounded = Array.isArray(
    response.data?.candidates?.[0]?.groundingMetadata?.webSearchQueries
  ) && response.data.candidates[0].groundingMetadata.webSearchQueries.length > 0;

  logger.info("Direct Gemini call succeeded", {
    modelId,
    elapsedSeconds: elapsedTime,
    costUSD,
    priceSource: price.source,
    grounded,
  });

  return {
    content,
    usage: {
      prompt_tokens: usage.promptTokenCount || 0,
      // Thinking tokens are billed as output; keep them in the count.
      completion_tokens: (usage.candidatesTokenCount || 0) +
        (usage.thoughtsTokenCount || 0),
      total_tokens: usage.totalTokenCount || 0,
      // Implicit-cache hits (Gemini 2.5+); 0 when nothing was reused.
      cached_tokens: usage.cachedContentTokenCount || 0,
      reasoning_tokens: usage.thoughtsTokenCount || 0,
      grounded,
    },
    costUSD,
    elapsedSeconds: elapsedTime,
  };
}

/**
 * Call Gemini via OpenRouter
 * @param {string} modelId - Model ID
 * @param {string} promptOrMessages - Prompt text or messages array
 * @param {string} openRouterApiKey - OpenRouter API key
 * @param {GeminiCallOptions} options - Call options
 * @return {Promise<any>} Response with content and metadata
 */
async function callGeminiViaOpenRouter(
  modelId: string,
  promptOrMessages: string | Array<{role: string; content: string}>,
  openRouterApiKey: string,
  options: GeminiCallOptions
): Promise<any> {
  const requestBody: any = {
    model: modelId,
    temperature: options.temperature ?? 0.3,
    // Request usage accounting so OpenRouter returns the authoritative
    // usage.cost instead of omitting it (see index.ts buildRequestBody).
    usage: {include: true},
  };

  // Build messages from either prompt or messages array
  if (typeof promptOrMessages === "string") {
    requestBody.messages = [{role: "user", content: promptOrMessages}];
  } else {
    requestBody.messages = promptOrMessages;
  }

  if (options.responseFormat) {
    requestBody.response_format = options.responseFormat;
  }

  const startTime = Date.now();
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
      timeout: 30000,
    }
  );

  const elapsedTime = Math.round((Date.now() - startTime) / 1000);
  const content = response.data?.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error("No content in OpenRouter response");
  }

  const usage = response.data?.usage || {};
  // OpenRouter returns the authoritative charge in usage.cost (we send
  // usage:{include:true}); fall back to the legacy total_cost field.
  const costUSD = parseFloat(
    (usage.cost ?? usage.total_cost ?? 0).toString()
  ) || 0;

  logger.info("OpenRouter call succeeded", {
    modelId,
    elapsedSeconds: elapsedTime,
    costUSD,
  });

  return {
    content,
    usage: {
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0,
      cached_tokens: usage.prompt_tokens_details?.cached_tokens || 0,
      cache_write_tokens: usage.prompt_tokens_details?.cache_write_tokens || 0,
    },
    costUSD,
    elapsedSeconds: elapsedTime,
    // On free AI another model may have been sent for the one that was asked (accounting/payer.ts, fit)
    answeredBy: onFreeModels() ? response.data?.model as string | undefined : undefined,
  };
}

/**
 * Get top model from fast10 (speedy) list
 * @param {any} db - Firestore database instance
 * @param {number} index - 0 for top model, 1 for second, etc.
 * @return {Promise<string | null>} Model ID or null
 */
async function getTopFastModel(
  db: any,
  index: number
): Promise<string | null> {
  try {
    const modelListsDoc = await db.collection("system")
      .doc("modelLists")
      .get();

    if (!modelListsDoc.exists) {
      logger.warn("Model lists document not found");
      return null;
    }

    const data = modelListsDoc.data();
    const speedyModels = data?.speedy?.models || [];

    if (index >= speedyModels.length) {
      logger.warn("Not enough models in speedy list", {index});
      return null;
    }

    const model = speedyModels[index];
    return model.openrouterId || null;
  } catch (error) {
    logger.error("Failed to get top fast model", {error, index});
    return null;
  }
}


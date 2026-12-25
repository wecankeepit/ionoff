/**
 * Cost Logger - Track API usage costs for analytics and coopital accounting
 *
 * NOTE: User balance is computed from OpenRouter sub-key usage (source of truth).
 * This logger tracks per-model/per-conversation analytics AND maintains
 * coopital running totals (per-user and system-wide AI usage sums).
 */

import * as admin from "firebase-admin";
import {
  ApiCostLog,
} from "./types";

/**
 * Log an API call cost to Firestore for analytics and coopital tracking
 *
 * In addition to the per-call analytics log, this function atomically increments:
 * - users/{userId}/accounting/stats.totalAiUsage (user's cumulative AI cost)
 * - system/accounting.totalAiUsage (system-wide cumulative AI cost)
 * - system/accounting.totalAnonymousUsageCost (if anonymous user)
 * And sets users/{userId}/accounting/stats.firstPromptAt on first call.
 *
 * User balance is still computed from OpenRouter sub-key usage (source of truth).
 *
 * @param {object} params - Cost log parameters
 * @return {Promise<string>} The created cost log document ID
 */
export async function logApiCost(params: {
  conversationId: string;
  modelId: string;
  userId: string;
  costUSD: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  openRouterModel: string;
  success: boolean;
  isAnonymous?: boolean;
  /** response | grading | synthesis | selfEval | compaction | search ... */
  callType?: string;
  /** OpenRouter | Gemini */
  provider?: string;
  /** Prompt tokens served from the provider's prefix cache. */
  cachedTokens?: number;
  /** Prompt tokens written to the cache (Anthropic-style explicit caching). */
  cacheWriteTokens?: number;
}): Promise<string> {
  const db = admin.firestore();

  // Generate unique call ID
  const callId = db.collection("_").doc().id;
  const timestamp = admin.firestore.Timestamp.now();

  // Determine the date-based collection (YYYYMMDD)
  const date = timestamp.toDate();
  const dateStr = date.toISOString().split("T")[0].replace(/-/g, "");

  // Create cost log document (analytics)
  const costLog: ApiCostLog = {
    callId,
    conversationId: params.conversationId,
    modelId: params.modelId,
    userId: params.userId,
    costUSD: params.costUSD,
    promptTokens: params.promptTokens,
    completionTokens: params.completionTokens,
    totalTokens: params.totalTokens,
    timestamp,
    openRouterModel: params.openRouterModel,
    success: params.success,
    ...(params.callType && {callType: params.callType}),
    ...(params.provider && {provider: params.provider}),
    ...(params.cachedTokens !== undefined && {cachedTokens: params.cachedTokens}),
    ...(params.cacheWriteTokens !== undefined && {
      cacheWriteTokens: params.cacheWriteTokens,
    }),
  };

  const costPath = `system/accounting/costs/${dateStr}/calls/${callId}`;
  await db.doc(costPath).set(costLog);

  // Coopital: Atomically increment AI usage totals
  if (params.costUSD > 0 && params.userId && params.userId !== "unknown") {
    try {
      const batch = db.batch();

      // Increment system-wide total
      const systemRef = db.doc("system/accounting");
      batch.set(systemRef, {
        totalAiUsage: admin.firestore.FieldValue.increment(params.costUSD),
      }, {merge: true});

      // Increment anonymous usage if applicable
      if (params.isAnonymous) {
        batch.set(systemRef, {
          totalAnonymousUsageCost:
            admin.firestore.FieldValue.increment(params.costUSD),
        }, {merge: true});
      }

      // Increment user's AI usage total and set firstPromptAt if needed
      const userStatsRef = db.doc(
        `users/${params.userId}/accounting/stats`
      );
      batch.set(userStatsRef, {
        totalAiUsage: admin.firestore.FieldValue.increment(params.costUSD),
        lastCostUpdate: timestamp,
      }, {merge: true});

      await batch.commit();

      // Set firstPromptAt and baseline snapshots only on first call.
      // Baselines let us compute "costs since join" efficiently:
      // user's share of overhead = share × (currentOverhead - baseline)
      const userStatsDoc = await userStatsRef.get();
      if (!userStatsDoc.exists || !userStatsDoc.data()?.firstPromptAt) {
        // Read current system totals for baseline snapshot
        const systemDoc = await systemRef.get();
        const systemData = systemDoc.data() || {};
        await userStatsRef.set({
          firstPromptAt: timestamp,
          systemOverheadBaseline:
            systemData.totalSystemOverheadCost || 0,
          anonymousCostBaseline:
            systemData.totalAnonymousUsageCost || 0,
        }, {merge: true});
      }
    } catch (coopitalError) {
      // Non-blocking: don't fail the cost log if coopital increment fails
      console.error(
        "[Coopital] Failed to increment AI usage totals:",
        coopitalError
      );
    }
  }

  console.log(
    `[Analytics] API cost: $${params.costUSD.toFixed(4)} ` +
    `model=${params.modelId} user=${params.userId}` +
    (params.isAnonymous ? " (anonymous)" : "")
  );

  return callId;
}

/**
 * Read cache hit/write counts from a provider usage object. Handles the
 * OpenRouter shape (usage.prompt_tokens_details.cached_tokens /
 * cache_write_tokens), the flattened shape geminiCallService returns
 * (usage.cached_tokens / cache_write_tokens) and the raw Gemini shape
 * (usageMetadata.cachedContentTokenCount).
 * @param {any} usage - Usage object from any provider path
 * @return {{cachedTokens: number; cacheWriteTokens: number}} Counts
 */
export function extractCacheUsage(usage: any): {
  cachedTokens: number;
  cacheWriteTokens: number;
} {
  const details = usage?.prompt_tokens_details || {};
  const cachedTokens = Number(
    details.cached_tokens ??
    usage?.cached_tokens ??
    usage?.cachedContentTokenCount ??
    0
  ) || 0;
  const cacheWriteTokens = Number(
    details.cache_write_tokens ?? usage?.cache_write_tokens ?? 0
  ) || 0;
  return {cachedTokens, cacheWriteTokens};
}

/**
 * Extract cost from OpenRouter API response
 * OpenRouter provides cost information in different ways
 * depending on the endpoint
 *
 * @param {any} response - OpenRouter API response
 * @param {string} model - Model ID used for the call
 * @return {number | null} Cost in USD, or null if not available
 */
export function extractCostFromOpenRouterResponse(
  response: any,
  model: string
): number | null {
  // Method 1: Direct cost in response body
  if (response.cost !== undefined) {
    return response.cost;
  }

  // Method 2: Usage with pricing metadata
  if (response.usage) {
    const usage = response.usage;
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;

    // OpenRouter sometimes includes pricing in the response
    if (response.model_pricing) {
      const pricing = response.model_pricing;
      const promptCost = promptTokens * (pricing.prompt || 0) /
        1000000;
      const completionCost = completionTokens *
        (pricing.completion || 0) / 1000000;
      return promptCost + completionCost;
    }

    // Method 3: Check response headers (if passed as headers object)
    if (response.headers) {
      const costHeader = response.headers["x-openrouter-cost"];
      if (costHeader) {
        return parseFloat(costHeader);
      }
    }
  }

  // Method 4: Calculate from known pricing (fallback)
  // This would require maintaining a pricing table
  // For now, return null if we can't extract cost
  const warnMsg = "Unable to extract cost from OpenRouter response";
  console.warn(`${warnMsg} for model: ${model}`);
  return null;
}

/**
 * Get total costs for a user from ANALYTICS logs
 * NOTE: For user balance, use OpenRouter sub-key usage instead (checkUserBalance)
 *
 * @param {string} userId - User ID
 * @param {string} startDate - Start date (YYYYMMDD)
 * @param {string} endDate - End date (YYYYMMDD)
 * @return {Promise<number>} Total costs in USD from analytics logs
 */
export async function getUserTotalCostsFromAnalytics(
  userId: string,
  startDate: string,
  endDate: string
): Promise<number> {
  const db = admin.firestore();
  let totalCost = 0;

  // Query costs for date range
  const datesCollectionRef = db.collection("system/accounting/costs");
  const datesSnapshot = await datesCollectionRef
    .where(admin.firestore.FieldPath.documentId(), ">=", startDate)
    .where(admin.firestore.FieldPath.documentId(), "<=", endDate)
    .get();

  // For each date, query calls for this user
  for (const dateDoc of datesSnapshot.docs) {
    const callsSnapshot = await dateDoc.ref
      .collection("calls")
      .where("userId", "==", userId)
      .get();

    for (const callDoc of callsSnapshot.docs) {
      const call = callDoc.data() as ApiCostLog;
      totalCost += call.costUSD;
    }
  }

  return totalCost;
}

/**
 * Get cost breakdown by model for a user
 * @param {string} userId - User ID
 * @param {string} startDate - Start date (YYYYMMDD)
 * @param {string} endDate - End date (YYYYMMDD)
 * @return {Promise<Map<string, number>>} Map of model ID to cost
 */
export async function getUserCostsByModel(
  userId: string,
  startDate: string,
  endDate: string
): Promise<Map<string, number>> {
  const db = admin.firestore();
  const costs = new Map<string, number>();

  // Query costs for date range
  const datesCollectionRef = db.collection("system/accounting/costs");
  const datesSnapshot = await datesCollectionRef
    .where(admin.firestore.FieldPath.documentId(), ">=", startDate)
    .where(admin.firestore.FieldPath.documentId(), "<=", endDate)
    .get();

  // For each date, query calls for this user
  for (const dateDoc of datesSnapshot.docs) {
    const callsSnapshot = await dateDoc.ref
      .collection("calls")
      .where("userId", "==", userId)
      .get();

    for (const callDoc of callsSnapshot.docs) {
      const call = callDoc.data() as ApiCostLog;
      const currentCost = costs.get(call.modelId) || 0;
      costs.set(call.modelId, currentCost + call.costUSD);
    }
  }

  return costs;
}

/**
 * Get system-wide cost analytics
 * @param {string} startDate - Start date (YYYYMMDD)
 * @param {string} endDate - End date (YYYYMMDD)
 * @return {Promise<object>} Cost analytics summary
 */
export async function getSystemCostAnalytics(
  startDate: string,
  endDate: string
): Promise<{
  totalCost: number;
  callCount: number;
  successCount: number;
  failureCount: number;
  costsByModel: Map<string, number>;
  costsByUser: Map<string, number>;
}> {
  const db = admin.firestore();
  let totalCost = 0;
  let callCount = 0;
  let successCount = 0;
  let failureCount = 0;
  const costsByModel = new Map<string, number>();
  const costsByUser = new Map<string, number>();

  // Query costs for date range
  const datesCollectionRef = db.collection("system/accounting/costs");
  const datesSnapshot = await datesCollectionRef
    .where(admin.firestore.FieldPath.documentId(), ">=", startDate)
    .where(admin.firestore.FieldPath.documentId(), "<=", endDate)
    .get();

  // Aggregate all calls
  for (const dateDoc of datesSnapshot.docs) {
    const callsSnapshot = await dateDoc.ref.collection("calls").get();

    for (const callDoc of callsSnapshot.docs) {
      const call = callDoc.data() as ApiCostLog;

      totalCost += call.costUSD;
      callCount++;

      if (call.success) {
        successCount++;
      } else {
        failureCount++;
      }

      // Aggregate by model
      const modelCost = costsByModel.get(call.modelId) || 0;
      costsByModel.set(call.modelId, modelCost + call.costUSD);

      // Aggregate by user
      const userCost = costsByUser.get(call.userId) || 0;
      costsByUser.set(call.userId, userCost + call.costUSD);
    }
  }

  return {
    totalCost,
    callCount,
    successCount,
    failureCount,
    costsByModel,
    costsByUser,
  };
}


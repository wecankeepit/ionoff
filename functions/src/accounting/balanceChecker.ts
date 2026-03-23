/**
 * Balance Checker - OpenRouter balance monitoring with caching
 * and history logging
 */

import * as admin from "firebase-admin";
import axios from "axios";
import {
  SystemAccounting,
  BalanceCheckResult,
  BalanceHistory,
} from "./types";

const RATE_LIMIT_MINUTES = 1;
const HISTORY_SNAPSHOT_INTERVAL_MINUTES = 15;

// In-memory cache for balance (survives within function instance lifecycle)
let cachedBalance: BalanceCheckResult | null = null;
let lastCacheTime: number | null = null;
const CACHE_TTL_MS = 60 * 1000; // 1 minute

/**
 * Check system balance with rate limiting and caching
 * @param {boolean} forceRefresh - Force a fresh fetch from OR API
 * @return {Promise<BalanceCheckResult>} Balance check result
 */
export async function checkSystemBalance(
  forceRefresh = false
): Promise<BalanceCheckResult> {
  const db = admin.firestore();

  // Check in-memory cache first (within function instance)
  if (!forceRefresh && cachedBalance && lastCacheTime) {
    const cacheAge = Date.now() - lastCacheTime;
    if (cacheAge < CACHE_TTL_MS) {
      const ageS = Math.round(cacheAge / 1000);
      console.log("Returning cached balance (age: " + ageS + "s)");
      return cachedBalance;
    }
  }

  // Use Firestore transaction to prevent race conditions
  const result = await db.runTransaction(async (transaction) => {
    const accountingRef = db.doc("system/accounting");
    const accountingDoc = await transaction.get(accountingRef);

    if (!accountingDoc.exists) {
      throw new Error("system/accounting document not initialized");
    }

    const accounting = accountingDoc.data() as SystemAccounting;

    // Check if we need to fetch from OpenRouter (rate limit)
    const now = admin.firestore.Timestamp.now();
    const lastCheckTime = accounting.lastBalanceCheck?.toMillis() || 0;
    const timeSinceCheck = now.toMillis() - lastCheckTime;
    const minutesSinceCheck = timeSinceCheck / (1000 * 60);

    let currentOpenRouterBalance = accounting.openRouterBalance;
    let shouldSaveHistory = false;

    // Fetch fresh balance if rate limit passed or forced
    if (forceRefresh || minutesSinceCheck >= RATE_LIMIT_MINUTES) {
      console.log("Fetching fresh OpenRouter balance...");
      try {
        currentOpenRouterBalance = await fetchOpenRouterBalance();
        const balMsg = "OpenRouter balance: $";
        console.log(balMsg + currentOpenRouterBalance.toFixed(2));

        // Update accounting document
        transaction.update(accountingRef, {
          openRouterBalance: currentOpenRouterBalance,
          lastBalanceCheck: now,
          lastBalanceFetch: currentOpenRouterBalance,
          updatedAt: now,
        });

        // Check if we should save a history snapshot
        const lastHistoryTime =
          accounting.lastBalanceCheck?.toMillis() || 0;
        const minutesSinceHistory =
          (now.toMillis() - lastHistoryTime) / (1000 * 60);
        shouldSaveHistory =
          minutesSinceHistory >= HISTORY_SNAPSHOT_INTERVAL_MINUTES;
      } catch (error) {
        console.error("Failed to fetch OpenRouter balance:", error);
        // Fallback to cached balance
        currentOpenRouterBalance = accounting.openRouterBalance;
      }
    } else {
      const minAgo = Math.round(minutesSinceCheck * 10) / 10;
      const rateMsg = "Using rate-limited balance (checked ";
      console.log(rateMsg + minAgo + " min ago)");
    }

    // Calculate display balance (pool + adjustment + pledges)
    const adjustment = accounting.balanceAdjustment || 0;
    const pledged = accounting.paypalPledged || 0;
    const displayBalance = currentOpenRouterBalance +
      accounting.virtualStripePool + adjustment + pledged;
    const isLow = displayBalance < accounting.alertThreshold;
    const isCritical = displayBalance <= 0;

    const balanceResult: BalanceCheckResult = {
      displayBalance,
      openRouterBalance: currentOpenRouterBalance,
      virtualStripePool: accounting.virtualStripePool,
      isLow,
      isCritical,
    };

    // Save history snapshot if needed (outside transaction)
    if (shouldSaveHistory) {
      // Schedule async history save (non-blocking)
      setImmediate(() => {
        saveBalanceHistory({
          timestamp: now,
          displayBalance,
          openRouterBalance: currentOpenRouterBalance,
          virtualStripePool: accounting.virtualStripePool,
          totalSpent: accounting.totalSpent,
          active: true,
        }).catch(console.error);
      });
    }

    return balanceResult;
  });

  // Update in-memory cache
  cachedBalance = result;
  lastCacheTime = Date.now();

  return result;
}

/**
 * Fetch current balance from OpenRouter API
 * @return {Promise<number>} Balance in USD
 */
async function fetchOpenRouterBalance(): Promise<number> {
  const apiKey = process.env.REACT_APP_OPENROUTER_API_KEY ||
                  process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    console.error("OPENROUTER_API_KEY not found in environment");
    throw new Error("OpenRouter API key not configured");
  }

  console.log("Calling OpenRouter credits API...");

  try {
    // OpenRouter credits endpoint - returns total_credits and total_usage
    const response = await axios.get(
      "https://openrouter.ai/api/v1/credits",
      {
        headers: {
          "Authorization": `Bearer ${apiKey}`,
        },
        timeout: 10000,
      }
    );

    // Response: { "data": { "total_credits": 280, ... } }
    const creditData = response.data;

    if (creditData.data?.total_credits !== undefined &&
        creditData.data?.total_usage !== undefined) {
      // Balance = total credits - total usage
      const balance =
        creditData.data.total_credits - creditData.data.total_usage;
      console.log(`OR Credits: $${creditData.data.total_credits.toFixed(2)}, ` +
                  `Usage: $${creditData.data.total_usage.toFixed(2)}, ` +
                  `Balance: $${balance.toFixed(2)}`);
      return balance;
    }

    const warnMsg = "Unexpected OpenRouter API response structure:";
    console.warn(warnMsg, creditData);
    const errMsg = "Unable to parse OpenRouter balance from API";
    throw new Error(errMsg + " response");
  } catch (error: any) {
    const errData = error.response?.data || error.message;
    console.error("OpenRouter API error:", errData);
    throw error;
  }
}

/**
 * Save balance history snapshot for sparkline graph
 * @param {BalanceHistory} history - History snapshot to save
 * @return {Promise<void>}
 */
async function saveBalanceHistory(
  history: BalanceHistory
): Promise<void> {
  const db = admin.firestore();

  // Use ISO timestamp as document ID for easy sorting/querying
  const historyId = history.timestamp.toDate().toISOString();

  const ref = `system/accounting/history/${historyId}`;
  await db.doc(ref).set(history);

  console.log("Saved balance history snapshot:", historyId);
}

/**
 * Get balance history for sparkline (last 48 hours)
 * @param {number} hoursBack - Number of hours to fetch (default 48)
 * @return {Promise<BalanceHistory[]>} Array of balance history points
 */
export async function getBalanceHistory(
  hoursBack = 48
): Promise<BalanceHistory[]> {
  const db = admin.firestore();

  const cutoffTime = admin.firestore.Timestamp.fromMillis(
    Date.now() - (hoursBack * 60 * 60 * 1000)
  );

  const snapshot = await db
    .collection("system/accounting/history")
    .where("timestamp", ">=", cutoffTime)
    .orderBy("timestamp", "asc")
    .limit(100) // Max 100 points for performance
    .get();

  return snapshot.docs.map((doc) => doc.data() as BalanceHistory);
}

/**
 * Invalidate the in-memory cache (call after manual balance changes)
 */
export function invalidateBalanceCache(): void {
  cachedBalance = null;
  lastCacheTime = null;
  console.log("Balance cache invalidated");
}


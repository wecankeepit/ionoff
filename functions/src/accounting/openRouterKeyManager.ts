/**
 * OpenRouter Key Manager - Manages per-user API keys via Provisioning API
 *
 * Uses OpenRouter's Provisioning API to create and manage individual API keys
 * for each user, enabling per-user balance tracking and spending limits.
 */

import * as admin from "firebase-admin";
import axios from "axios";

const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";
const BALANCE_CUSHION = 1.0; // $1 cushion - treat as zero balance

/** Raw GET /credits fields for management-account time-series logging */
export interface OpenRouterManagementCreditsSnapshot {
  remaining: number;
  totalCredits: number;
  totalUsage: number;
}

/**
 * Full management-account /credits response (remaining = total_credits − total_usage).
 */
export async function fetchOpenRouterManagementCreditsSnapshot(): Promise<OpenRouterManagementCreditsSnapshot | null> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey?.trim()) {
    console.warn(
      "OPENROUTER_API_KEY missing; cannot fetch management account credits",
    );
    return null;
  }
  try {
    const response = await axios.get(`${OPENROUTER_API_BASE}/credits`, {
      headers: {Authorization: `Bearer ${apiKey}`},
      timeout: 15000,
    });
    const d = response.data?.data;
    if (
      typeof d?.total_credits !== "number" ||
      typeof d?.total_usage !== "number"
    ) {
      return null;
    }
    const remaining = d.total_credits - d.total_usage;
    return {
      remaining,
      totalCredits: d.total_credits,
      totalUsage: d.total_usage,
    };
  } catch (error: unknown) {
    const err = error as {response?: {data?: unknown}; message?: string};
    console.error(
      "OpenRouter /credits error:",
      err?.response?.data ?? err?.message,
    );
    return null;
  }
}

/**
 * Remaining credits on the OpenRouter *account* associated with
 * OPENROUTER_API_KEY (management key), via GET /credits.
 * Not the same as per-user sub-key limit_remaining.
 */
export async function fetchManagementAccountCreditsRemaining(): Promise<number | null> {
  const snap = await fetchOpenRouterManagementCreditsSnapshot();
  return snap?.remaining ?? null;
}

/**
 * OpenRouter key data structure (from API response)
 */
export interface OpenRouterKeyData {
  hash: string;
  label: string; // The actual API key (sk-or-v1-...)
  name: string;
  disabled: boolean;
  limit: number | null;
  limit_remaining: number | null;
  limit_reset: string | null; // "daily" | "weekly" | "monthly" | null
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  created_at: string;
  updated_at: string;
}

/**
 * User's OpenRouter key info stored in Firestore
 */
export interface UserOpenRouterKey {
  keyHash: string; // For management operations
  keyLabel: string; // First 10 + last 4 chars for display
  fullKey: string; // The actual API key (encrypted or stored securely)
  createdAt: admin.firestore.Timestamp;
  lastFundedAt: admin.firestore.Timestamp;
  totalFunded: number; // Total USD added to this key
}

/**
 * Get the provisioning API key from environment
 */
function getProvisioningKey(): string {
  const key = process.env.OPENROUTER_PROVISIONING_KEY;
  if (!key) {
    throw new Error("OPENROUTER_PROVISIONING_KEY not configured");
  }
  return key;
}

/**
 * Create a new OpenRouter API key for a user
 *
 * @param userId - Firebase user ID
 * @param initialLimit - Initial spending limit in USD
 * @param name - Optional name for the key
 * @returns The created key data
 */
export async function createUserKey(
  userId: string,
  initialLimit: number,
  name?: string
): Promise<{keyData: OpenRouterKeyData; fullKey: string}> {
  const provisioningKey = getProvisioningKey();

  const keyName = name || `ionoff-user-${userId.substring(0, 8)}`;

  console.log(`Creating OpenRouter key for user ${userId} with limit $${initialLimit}`);

  try {
    const response = await axios.post(
      `${OPENROUTER_API_BASE}/keys`,
      {
        name: keyName,
        limit: initialLimit,
        // No limit_reset - users must add more funds when depleted
      },
      {
        headers: {
          "Authorization": `Bearer ${provisioningKey}`,
          "Content-Type": "application/json",
        },
        timeout: 30000,
      }
    );

    const keyData = response.data.data as OpenRouterKeyData;
    const fullKey = response.data.key as string; // Only returned on creation

    console.log(`Created OpenRouter key: ${keyData.hash} for user ${userId}`);

    return {keyData, fullKey};
  } catch (error: any) {
    const errMsg = error.response?.data?.error || error.message;
    console.error("Failed to create OpenRouter key:", errMsg);
    throw new Error(`Failed to create OpenRouter key: ${errMsg}`);
  }
}

/**
 * Get details of an existing OpenRouter key
 *
 * @param keyHash - The key hash (from creation)
 * @returns Key data including current balance
 */
export async function getKeyDetails(
  keyHash: string
): Promise<OpenRouterKeyData> {
  const provisioningKey = getProvisioningKey();

  try {
    const response = await axios.get(
      `${OPENROUTER_API_BASE}/keys/${keyHash}`,
      {
        headers: {
          "Authorization": `Bearer ${provisioningKey}`,
        },
        timeout: 15000,
      }
    );

    return response.data.data as OpenRouterKeyData;
  } catch (error: any) {
    const errMsg = error.response?.data?.error || error.message;
    console.error("Failed to get OpenRouter key details:", errMsg);
    throw new Error(`Failed to get key details: ${errMsg}`);
  }
}

/**
 * Update an OpenRouter key's limit (add more funds)
 *
 * @param keyHash - The key hash
 * @param newLimit - New total limit (not increment)
 * @returns Updated key data
 */
export async function updateKeyLimit(
  keyHash: string,
  newLimit: number
): Promise<OpenRouterKeyData> {
  const provisioningKey = getProvisioningKey();

  console.log(`Updating OpenRouter key ${keyHash} limit to $${newLimit}`);

  try {
    const response = await axios.patch(
      `${OPENROUTER_API_BASE}/keys/${keyHash}`,
      {
        limit: newLimit,
      },
      {
        headers: {
          "Authorization": `Bearer ${provisioningKey}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    return response.data.data as OpenRouterKeyData;
  } catch (error: any) {
    const errMsg = error.response?.data?.error || error.message;
    console.error("Failed to update OpenRouter key:", errMsg);
    throw new Error(`Failed to update key limit: ${errMsg}`);
  }
}

/**
 * Disable an OpenRouter key
 *
 * @param keyHash - The key hash
 */
export async function disableKey(keyHash: string): Promise<void> {
  const provisioningKey = getProvisioningKey();

  try {
    await axios.patch(
      `${OPENROUTER_API_BASE}/keys/${keyHash}`,
      {disabled: true},
      {
        headers: {
          "Authorization": `Bearer ${provisioningKey}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    console.log(`Disabled OpenRouter key: ${keyHash}`);
  } catch (error: any) {
    const errMsg = error.response?.data?.error || error.message;
    console.error("Failed to disable OpenRouter key:", errMsg);
    throw new Error(`Failed to disable key: ${errMsg}`);
  }
}

/**
 * Check if a user has sufficient balance to send a prompt
 *
 * @param userId - Firebase user ID
 * @returns Object with canSend boolean and current balance info
 */
export async function checkUserBalance(userId: string): Promise<{
  canSend: boolean;
  balance: number;
  limit: number;
  usage: number;
  message?: string;
}> {
  const db = admin.firestore();

  // Get user's OpenRouter key info from Firestore
  const userKeyDoc = await db
    .doc(`users/${userId}/openRouter/keyInfo`)
    .get();

  if (!userKeyDoc.exists) {
    // User has no key - they need to contribute first
    return {
      canSend: false,
      balance: 0,
      limit: 0,
      usage: 0,
      message: "Please add funds to continue using ionoff.",
    };
  }

  const keyInfo = userKeyDoc.data() as UserOpenRouterKey;

  // Get current balance from OpenRouter
  try {
    const keyData = await getKeyDetails(keyInfo.keyHash);

    const balance = keyData.limit_remaining ?? 0;
    const limit = keyData.limit ?? 0;
    const usage = keyData.usage ?? 0;

    // Check against cushion
    if (balance <= BALANCE_CUSHION) {
      return {
        canSend: false,
        balance,
        limit,
        usage,
        message: `Balance too low ($${balance.toFixed(2)}). ` +
                 "Please add funds to continue.",
      };
    }

    return {
      canSend: true,
      balance,
      limit,
      usage,
    };
  } catch (error: any) {
    console.error("Error checking user balance:", error);
    // On error, be conservative - don't allow sending
    return {
      canSend: false,
      balance: 0,
      limit: 0,
      usage: 0,
      message: "Unable to verify balance. Please try again.",
    };
  }
}

/**
 * Get user's OpenRouter API key for making requests
 *
 * @param userId - Firebase user ID
 * @returns The user's API key or null if not found
 */
export async function getUserApiKey(userId: string): Promise<string | null> {
  const db = admin.firestore();

  const userKeyDoc = await db
    .doc(`users/${userId}/openRouter/keyInfo`)
    .get();

  if (!userKeyDoc.exists) {
    return null;
  }

  const keyInfo = userKeyDoc.data() as UserOpenRouterKey;
  return keyInfo.fullKey;
}

/**
 * Provision a new key for a user and store in Firestore
 * Called when user makes their first contribution
 *
 * @param userId - Firebase user ID
 * @param amount - Contribution amount in USD
 * @returns The created key info
 */
export async function provisionUserKey(
  userId: string,
  amount: number
): Promise<UserOpenRouterKey> {
  const db = admin.firestore();
  const now = admin.firestore.Timestamp.now();

  // Create the key on OpenRouter
  const {keyData, fullKey} = await createUserKey(userId, amount);

  // Create masked label for display (first 10 + last 4)
  const keyLabel = fullKey.length > 14 ?
    `${fullKey.substring(0, 10)}...${fullKey.substring(fullKey.length - 4)}` :
    fullKey;

  // Store key info in Firestore
  const userKeyInfo: UserOpenRouterKey = {
    keyHash: keyData.hash,
    keyLabel,
    fullKey, // TODO: Consider encrypting this
    createdAt: now,
    lastFundedAt: now,
    totalFunded: amount,
  };

  await db.doc(`users/${userId}/openRouter/keyInfo`).set(userKeyInfo);

  console.log(`Provisioned OpenRouter key for user ${userId}: ${keyLabel}`);

  return userKeyInfo;
}

/**
 * Add funds to an existing user's key
 * Called when user makes additional contributions
 *
 * @param userId - Firebase user ID
 * @param amount - Additional contribution amount in USD
 * @returns Updated key info
 */
export async function addFundsToUserKey(
  userId: string,
  amount: number
): Promise<{newLimit: number; balance: number}> {
  const db = admin.firestore();
  const now = admin.firestore.Timestamp.now();

  // Get existing key info
  const userKeyDoc = await db
    .doc(`users/${userId}/openRouter/keyInfo`)
    .get();

  if (!userKeyDoc.exists) {
    // No existing key - provision a new one
    await provisionUserKey(userId, amount);
    return {newLimit: amount, balance: amount};
  }

  const keyInfo = userKeyDoc.data() as UserOpenRouterKey;

  // Get current key details to calculate new limit
  const keyData = await getKeyDetails(keyInfo.keyHash);
  const currentLimit = keyData.limit ?? 0;
  const newLimit = currentLimit + amount;

  // Update limit on OpenRouter
  await updateKeyLimit(keyInfo.keyHash, newLimit);

  // Update Firestore
  await db.doc(`users/${userId}/openRouter/keyInfo`).update({
    lastFundedAt: now,
    totalFunded: admin.firestore.FieldValue.increment(amount),
  });

  console.log(
    `Added $${amount} to user ${userId} key. New limit: $${newLimit}`
  );

  // Return new balance (limit - usage)
  const balance = newLimit - keyData.usage;
  return {newLimit, balance};
}

/**
 * System functionality types that have dedicated OR sub-keys
 */
export type SystemFunctionality =
  | "coaching"
  | "custom-rubric"
  | "daily-lists"
  | "linguistic-analysis"
  | "try-before-pay";

/**
 * System functionality key info stored in Firestore
 */
export interface SystemFunctionalityKey {
  keyHash: string;
  keyLabel: string;
  fullKey: string;
  functionality: SystemFunctionality;
  createdAt: admin.firestore.Timestamp;
  description: string;
}

/**
 * Get the OpenRouter API key for a system functionality
 * These keys have no limits and are used for tracking system costs
 *
 * @param functionality - The system functionality type
 * @returns The API key or null if not found
 */
export async function getSystemFunctionalityKey(
  functionality: SystemFunctionality
): Promise<string | null> {
  const db = admin.firestore();

  const keyDoc = await db
    .doc(`system/accounting/shared-functionalities/${functionality}`)
    .get();

  if (!keyDoc.exists) {
    console.warn(`No system key found for functionality: ${functionality}`);
    return null;
  }

  const keyInfo = keyDoc.data() as SystemFunctionalityKey;
  return keyInfo.fullKey;
}

/**
 * Provision a new system functionality key
 * Called once per functionality to set up tracking
 *
 * @param functionality - The system functionality type
 * @param description - Human-readable description
 * @returns The created key info
 */
export async function provisionSystemFunctionalityKey(
  functionality: SystemFunctionality,
  description: string
): Promise<SystemFunctionalityKey> {
  const db = admin.firestore();
  const now = admin.firestore.Timestamp.now();

  // Check if key already exists
  const existingDoc = await db
    .doc(`system/accounting/shared-functionalities/${functionality}`)
    .get();

  if (existingDoc.exists) {
    console.log(`System key already exists for: ${functionality}`);
    return existingDoc.data() as SystemFunctionalityKey;
  }

  // Create key on OpenRouter (no limit for system keys)
  const provisioningKey = getProvisioningKey();
  const keyName = `ionoff-system-${functionality}`;

  console.log(`Creating system OpenRouter key for: ${functionality}`);

  const response = await axios.post(
    `${OPENROUTER_API_BASE}/keys`,
    {
      name: keyName,
      // No limit - system keys track usage but aren't capped
    },
    {
      headers: {
        "Authorization": `Bearer ${provisioningKey}`,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    }
  );

  const keyData = response.data.data as OpenRouterKeyData;
  const fullKey = response.data.key as string;

  // Create masked label for display
  const keyLabel = fullKey.length > 14 ?
    `${fullKey.substring(0, 10)}...${fullKey.substring(fullKey.length - 4)}` :
    fullKey;

  // Store in Firestore
  const systemKeyInfo: SystemFunctionalityKey = {
    keyHash: keyData.hash,
    keyLabel,
    fullKey,
    functionality,
    createdAt: now,
    description,
  };

  await db
    .doc(`system/accounting/shared-functionalities/${functionality}`)
    .set(systemKeyInfo);

  console.log(`Provisioned system key for ${functionality}: ${keyLabel}`);

  return systemKeyInfo;
}

/**
 * Get usage stats for all system functionality keys
 * Useful for monitoring system costs
 */
export async function getSystemFunctionalityUsage(): Promise<
  Array<{functionality: SystemFunctionality; usage: number; keyHash: string}>
  > {
  const db = admin.firestore();
  const results: Array<{
    functionality: SystemFunctionality;
    usage: number;
    keyHash: string;
  }> = [];

  const snapshot = await db
    .collection("system/accounting/shared-functionalities")
    .get();

  for (const doc of snapshot.docs) {
    const keyInfo = doc.data() as SystemFunctionalityKey;
    try {
      const keyDetails = await getKeyDetails(keyInfo.keyHash);
      results.push({
        functionality: keyInfo.functionality,
        usage: keyDetails.usage,
        keyHash: keyInfo.keyHash,
      });
    } catch (error) {
      console.error(`Failed to get usage for ${keyInfo.functionality}:`, error);
    }
  }

  return results;
}

// ============================================================================
// DAILY USAGE TRACKING - Track system key costs
// ============================================================================

/**
 * Log daily usage for a system functionality key
 * Stores the current usage and calculates delta from previous day
 *
 * @param functionality - The system functionality to log
 * @returns The logged usage data including delta
 */
export async function logDailySystemUsage(
  functionality: SystemFunctionality
): Promise<{
  date: string;
  usage: number;
  previousUsage: number;
  delta: number;
} | null> {
  const db = admin.firestore();

  // Get the key info
  const keyDoc = await db
    .doc(`system/accounting/shared-functionalities/${functionality}`)
    .get();

  if (!keyDoc.exists) {
    console.warn(`No system key found for functionality: ${functionality}`);
    return null;
  }

  const keyInfo = keyDoc.data() as SystemFunctionalityKey;

  // Get current usage from OpenRouter
  const keyDetails = await getKeyDetails(keyInfo.keyHash);
  const currentUsage = keyDetails.usage;

  // Get today's date in YYYY-MM-DD format
  const today = new Date().toISOString().split("T")[0];

  // Get yesterday's usage from history
  const historyRef = db.collection(
    `system/accounting/shared-functionalities/${functionality}/usage-history`
  );

  // Find the most recent entry before today
  const previousSnapshot = await historyRef
    .orderBy("date", "desc")
    .limit(1)
    .get();

  let previousUsage = 0;
  if (!previousSnapshot.empty) {
    const prevData = previousSnapshot.docs[0].data();
    previousUsage = prevData.usage || 0;
  }

  const delta = currentUsage - previousUsage;

  // Store today's usage
  const usageData = {
    date: today,
    usage: currentUsage,
    previousUsage,
    delta,
    loggedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  await historyRef.doc(today).set(usageData);

  console.log(`📊 Daily usage logged for ${functionality}:`, {
    date: today,
    usage: currentUsage.toFixed(4),
    previousUsage: previousUsage.toFixed(4),
    delta: delta.toFixed(4),
  });

  return {
    date: today,
    usage: currentUsage,
    previousUsage,
    delta,
  };
}

// ============================================================================
// JUBILEE MODE - Demo mode that bypasses per-user keys
// ============================================================================

/**
 * Check if jubileeMode is enabled in Firestore config
 * When enabled, all OpenRouter calls use the global API key instead of sub-keys
 */
export async function isJubileeModeEnabled(): Promise<boolean> {
  try {
    const db = admin.firestore();
    const configDoc = await db.doc("system/config").get();

    if (!configDoc.exists) {
      return false;
    }

    const config = configDoc.data();
    return config?.jubileeMode === true;
  } catch (error) {
    console.error("Error checking jubileeMode:", error);
    return false; // Default to false (normal mode) on error
  }
}

/**
 * Get the effective API key for OpenRouter calls
 * Returns global key if jubileeMode is enabled, otherwise returns the provided key
 *
 * @param userOrSystemKey - The user's sub-key or system functionality key
 * @returns The key to use for OpenRouter API calls
 */
export async function getEffectiveApiKey(
  userOrSystemKey: string | null
): Promise<string | null> {
  const jubileeMode = await isJubileeModeEnabled();

  if (jubileeMode) {
    const globalKey = process.env.OPENROUTER_API_KEY;
    if (globalKey) {
      console.log("🎉 JubileeMode enabled - using global OpenRouter key");
      return globalKey;
    }
    console.warn("JubileeMode enabled but no global OPENROUTER_API_KEY set");
  }

  return userOrSystemKey;
}

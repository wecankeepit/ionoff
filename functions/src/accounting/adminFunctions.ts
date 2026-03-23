/**
 * Admin Functions - Manual refill logging and emergency adjustments
 */

import * as admin from "firebase-admin";
import * as functions from "firebase-functions";
import {
  RefillLog,
  SystemAccounting,
  LogRefillParams,
} from "./types";
import {invalidateBalanceCache} from "./balanceChecker";

/**
 * List of admin user IDs (hardcoded for security)
 * TODO: Move to Firebase config or Firestore document
 */
const ADMIN_UIDS: string[] = [
  // Add your admin UIDs here
  // Example: "abc123def456ghi789"
];

/**
 * Check if a user is an admin
 * @param {string} uid - User ID
 * @return {boolean} True if admin
 */
function isAdmin(uid: string): boolean {
  return ADMIN_UIDS.includes(uid);
}

/**
 * Log a manual OpenRouter refill
 * This is called after an admin manually adds credits to
 * OpenRouter
 *
 * IMPORTANT: This decrements the virtual Stripe pool to
 * prevent double-counting
 *
 * @param {LogRefillParams} params - Refill parameters
 * @param {string} adminUserId - Admin user ID
 * @return {Promise<RefillLog>} Refill log with updated state
 */
export async function logOpenRouterRefill(
  params: LogRefillParams,
  adminUserId: string
): Promise<RefillLog> {
  // Verify admin permissions
  if (!isAdmin(adminUserId)) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can log refills"
    );
  }

  const {amount, notes = ""} = params;

  if (amount <= 0) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Refill amount must be positive"
    );
  }

  const db = admin.firestore();
  const timestamp = admin.firestore.Timestamp.now();

  // Use transaction to ensure atomic updates
  const refillLog = await db.runTransaction(async (transaction) => {
    const accountingRef = db.doc("system/accounting");
    const accountingDoc = await transaction.get(accountingRef);

    if (!accountingDoc.exists) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        "system/accounting not initialized"
      );
    }

    const accounting = accountingDoc.data() as SystemAccounting;

    // Capture state before refill
    const openRouterBalanceBefore = accounting.openRouterBalance;
    const virtualPoolBefore = accounting.virtualStripePool;

    // Calculate new OpenRouter balance (assume admin refilled this amount)
    const openRouterBalanceAfter = openRouterBalanceBefore + amount;

    // Decrement virtual pool by refill amount (floor at 0)
    const virtualPoolAfter = Math.max(0, virtualPoolBefore - amount);

    // Generate refill ID
    const refillId = db.collection("_").doc().id;

    // Create refill log
    const log: RefillLog = {
      refillId,
      amount,
      adminUserId,
      timestamp,
      notes,
      openRouterBalanceBefore,
      openRouterBalanceAfter,
      virtualPoolBefore,
      virtualPoolAfter,
    };

    // Save refill log
    const refillLogRef = db.doc(`system/accounting/refills/${refillId}`);
    transaction.set(refillLogRef, log);

    // Update system accounting
    transaction.update(accountingRef, {
      openRouterBalance: openRouterBalanceAfter,
      virtualStripePool: virtualPoolAfter,
      totalRefills: admin.firestore.FieldValue.increment(amount),
      updatedAt: timestamp,
    });

    const refillMsg = `✅ Refill logged: $${amount.toFixed(2)}`;
    console.log(refillMsg + ` by admin ${adminUserId}`);
    const balMsg = `   OR Balance: $${openRouterBalanceBefore.toFixed(2)}`;
    console.log(balMsg + ` → $${openRouterBalanceAfter.toFixed(2)}`);
    const poolMsg = `   Virtual Pool: $${virtualPoolBefore.toFixed(2)}`;
    console.log(poolMsg + ` → $${virtualPoolAfter.toFixed(2)}`);

    return log;
  });

  // Invalidate balance cache to force fresh fetch
  invalidateBalanceCache();

  return refillLog;
}

/**
 * Get accounting dashboard data for admin view
 * Returns comprehensive accounting state
 * @param {string} adminUserId - Admin user ID
 * @return {Promise<object>} Dashboard data
 */
export async function getAccountingDashboard(
  adminUserId: string
): Promise<{
  accounting: SystemAccounting;
  recentRefills: RefillLog[];
  recentContributions: any[];
  displayBalance: number;
}> {
  // Verify admin permissions
  if (!isAdmin(adminUserId)) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can access dashboard"
    );
  }

  const db = admin.firestore();

  // Get main accounting document
  const accountingDoc = await db.doc("system/accounting").get();
  if (!accountingDoc.exists) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "system/accounting not initialized"
    );
  }

  const accounting = accountingDoc.data() as SystemAccounting;
  const adjustment = accounting.balanceAdjustment || 0;
  const pledged = accounting.paypalPledged || 0;
  const displayBalance = accounting.openRouterBalance +
    accounting.virtualStripePool + adjustment + pledged;

  // Get recent refills (last 10)
  const refillsSnapshot = await db
    .collection("system/accounting/refills")
    .orderBy("timestamp", "desc")
    .limit(10)
    .get();

  const recentRefills = refillsSnapshot.docs.map(
    (doc) => doc.data() as RefillLog
  );

  // Get recent contributions (last 10)
  const contributionsSnapshot = await db
    .collection("system/accounting/contributions")
    .orderBy("timestamp", "desc")
    .limit(10)
    .get();

  const recentContributions = contributionsSnapshot.docs.map(
    (doc) => doc.data()
  );

  return {
    accounting,
    recentRefills,
    recentContributions,
    displayBalance,
  };
}

/**
 * Manual adjustment for emergency corrections
 * Use with extreme caution - logs all changes for audit
 * @param {object} params - Adjustment parameters
 * @return {Promise<object>} Success result
 */
export async function manualAdjustment(params: {
  field: "openRouterBalance" | "virtualStripePool" |
    "totalContributions" | "totalSpent" | "balanceAdjustment" | "paypalPledged";
  amount: number;
  reason: string;
  adminUserId: string;
}): Promise<{success: boolean; message: string}> {
  const {field, amount, reason, adminUserId} = params;

  // Verify admin permissions
  if (!isAdmin(adminUserId)) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can make manual adjustments"
    );
  }

  if (!reason || reason.trim().length === 0) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Reason is required for manual adjustments"
    );
  }

  const db = admin.firestore();
  const timestamp = admin.firestore.Timestamp.now();

  // Log the adjustment for audit trail
  const adjustmentLog = {
    adjustmentId: db.collection("_").doc().id,
    field,
    amount,
    reason,
    adminUserId,
    timestamp,
  };

  const batch = db.batch();

  // Save adjustment log
  const adjustmentLogRef = db.doc(
    `system/accounting/adjustments/${adjustmentLog.adjustmentId}`
  );
  batch.set(adjustmentLogRef, adjustmentLog);

  // Apply adjustment
  const accountingRef = db.doc("system/accounting");
  batch.update(accountingRef, {
    [field]: admin.firestore.FieldValue.increment(amount),
    updatedAt: timestamp,
  });

  await batch.commit();

  // Invalidate balance cache
  invalidateBalanceCache();

  const sign = amount > 0 ? "+" : "";
  const adjMsg = `⚠️  Manual adjustment: ${field} ${sign}`;
  console.log(adjMsg + `${amount.toFixed(2)}`);
  console.log(`   Reason: ${reason}`);
  console.log(`   Admin: ${adminUserId}`);

  const sign2 = amount > 0 ? "+" : "";
  const msg = `Adjustment applied: ${field} ${sign2}`;
  return {
    success: true,
    message: msg + `${amount.toFixed(2)}`,
  };
}

/**
 * Get contribution history with pagination
 * @param {object} params - Query parameters
 * @return {Promise<any[]>} Contribution history
 */
export async function getContributionHistory(params: {
  adminUserId: string;
  limit?: number;
  offset?: number;
}): Promise<any[]> {
  const {adminUserId, limit = 50, offset = 0} = params;

  // Verify admin permissions
  if (!isAdmin(adminUserId)) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can access contribution history"
    );
  }

  const db = admin.firestore();

  const snapshot = await db
    .collection("system/accounting/contributions")
    .orderBy("timestamp", "desc")
    .limit(limit)
    .offset(offset)
    .get();

  return snapshot.docs.map((doc) => doc.data());
}

/**
 * Set admin UIDs dynamically (called during initialization)
 * @param {string[]} uids - Array of admin user IDs
 * @return {void}
 */
export function setAdminUids(uids: string[]): void {
  ADMIN_UIDS.length = 0; // Clear existing
  ADMIN_UIDS.push(...uids); // Add new
  const msg = `Admin UIDs updated: ${uids.length} admins configured`;
  console.log(msg);
}


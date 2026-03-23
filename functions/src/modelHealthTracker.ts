import {getFirestore} from "firebase-admin/firestore";
import {logger} from "firebase-functions/v2";

/**
 * Sanitize model ID for use as Firestore document ID
 * Replaces characters that Firestore doesn't allow (/, ., :, etc.)
 * @param {string} modelId - The OpenRouter model ID
 * @return {string} Sanitized model ID safe for use as document ID
 */
function sanitizeModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/[^a-z0-9]/g, "_");
}

/**
 * Track a model failure
 * @param {string} modelId - The OpenRouter model ID that failed
 * @param {string} errorCode - The error code (e.g., "429" for rate limit)
 */
export async function trackModelFailure(
  modelId: string,
  errorCode: string
): Promise<void> {
  try {
    const db = getFirestore();
    const now = new Date();
    const docId = sanitizeModelId(modelId);

    // Store failure in modelHealth collection
    await db.collection("modelHealth").doc(docId).set({
      modelId, // Store original ID in the document
      lastFailure: now,
      lastFailureCode: errorCode,
    }, {merge: true});

    // Add to failures subcollection with timestamp
    await db.collection("modelHealth")
      .doc(docId)
      .collection("recentFailures")
      .add({
        timestamp: now,
        errorCode,
      });

    logger.info("Tracked model failure", {modelId, errorCode});
  } catch (error) {
    logger.error("Failed to track model failure", {
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Check if a model is healthy (< 3 failures in the last hour)
 * @param {string} modelId - The OpenRouter model ID to check
 * @return {Promise<boolean>} True if healthy, false if unhealthy
 */
export async function isModelHealthy(modelId: string): Promise<boolean> {
  try {
    const db = getFirestore();
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const docId = sanitizeModelId(modelId);

    const failuresSnapshot = await db.collection("modelHealth")
      .doc(docId)
      .collection("recentFailures")
      .where("timestamp", ">", oneHourAgo)
      .get();

    const failureCount = failuresSnapshot.size;
    const isHealthy = failureCount < 3;

    if (!isHealthy) {
      logger.warn("Model marked as unhealthy", {
        modelId,
        failureCount,
        threshold: 3,
      });
    }

    return isHealthy;
  } catch (error) {
    logger.error("Failed to check model health", {
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    // On error, assume healthy (fail open)
    return true;
  }
}

/**
 * Filter unhealthy models from a model list
 * @param {any[]} models - Array of model objects with openrouterId field
 * @return {Promise<any[]>} Filtered array with only healthy models
 */
export async function filterHealthyModels(models: any[]): Promise<any[]> {
  // 🔒 TIMEOUT PROTECTION: Prevent indefinite hangs on health checks
  const HEALTH_CHECK_TIMEOUT = 30000; // 30 seconds total for all health checks

  const healthCheckPromises = models.map(async (model) => {
    try {
      const isHealthy = await isModelHealthy(model.openrouterId);
      return {model, isHealthy};
    } catch (error) {
      logger.warn("Health check failed for model", {
        modelId: model.openrouterId,
        error: error instanceof Error ? error.message : String(error),
      });
      // On error, assume healthy (fail open)
      return {model, isHealthy: true};
    }
  });

  let healthChecksSettled: PromiseSettledResult<any>[];

  try {
    healthChecksSettled = await Promise.race([
      Promise.allSettled(healthCheckPromises),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Health checks timeout")),
          HEALTH_CHECK_TIMEOUT
        )
      ),
    ]).then((r: any) => r);
  } catch (timeoutError) {
    logger.error("❌ Health checks timed out - assuming all models healthy", {
      timeout: HEALTH_CHECK_TIMEOUT,
      modelCount: models.length,
    });
    // On timeout, return all models (fail open)
    return models;
  }

  // Extract successful health checks
  const healthChecks = healthChecksSettled
    .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled")
    .map((r) => r.value);

  const failed = healthChecksSettled.filter((r) => r.status === "rejected");

  if (failed.length > 0) {
    logger.warn("⚠️ Some health checks failed", {
      failedCount: failed.length,
      totalModels: models.length,
    });
  }

  const healthyModels = healthChecks
    .filter((check) => check.isHealthy)
    .map((check) => check.model);

  const filteredCount = models.length - healthyModels.length;
  if (filteredCount > 0) {
    logger.info("Filtered unhealthy models", {
      totalModels: models.length,
      healthyModels: healthyModels.length,
      filteredOut: filteredCount,
    });
  }

  return healthyModels;
}

/**
 * Reset model health for a specific model (called during daily rebuild)
 * @param {string} modelId - The OpenRouter model ID to reset
 */
export async function resetModelHealth(modelId: string): Promise<void> {
  try {
    const db = getFirestore();
    const docId = sanitizeModelId(modelId);

    // Delete all recent failures
    const failuresSnapshot = await db.collection("modelHealth")
      .doc(docId)
      .collection("recentFailures")
      .get();

    const batch = db.batch();
    failuresSnapshot.docs.forEach((doc) => {
      batch.delete(doc.ref);
    });
    await batch.commit();

    // Reset the main health doc
    await db.collection("modelHealth").doc(docId).set({
      modelId, // Store original ID in the document
      lastReset: new Date(),
      resetDuringDailyBuild: true,
    }, {merge: true});

    logger.info("Reset model health", {modelId});
  } catch (error) {
    logger.error("Failed to reset model health", {
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Clean up old failures (> 2 hours old) to keep collection size manageable
 */
export async function cleanupOldFailures(): Promise<void> {
  try {
    const db = getFirestore();
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

    // Get all modelHealth documents
    const healthDocs = await db.collection("modelHealth").get();

    let totalDeleted = 0;
    for (const healthDoc of healthDocs.docs) {
      const oldFailures = await healthDoc.ref
        .collection("recentFailures")
        .where("timestamp", "<", twoHoursAgo)
        .get();

      if (oldFailures.size > 0) {
        const batch = db.batch();
        oldFailures.docs.forEach((doc) => {
          batch.delete(doc.ref);
        });
        await batch.commit();
        totalDeleted += oldFailures.size;
      }
    }

    if (totalDeleted > 0) {
      logger.info("Cleaned up old model failures", {
        deletedCount: totalDeleted,
        olderThan: "2 hours",
      });
    }
  } catch (error) {
    logger.error("Failed to cleanup old failures", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}



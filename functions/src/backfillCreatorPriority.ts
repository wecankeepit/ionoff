/**
 * Backfill prioritySetting for Creator Aggregates
 *
 * Cloud Function to add missing prioritySetting field to existing
 * creator-level aggregates by inferring it from associated model-level
 * aggregates.
 */

import * as logger from "firebase-functions/logger";
import {HttpsError} from "firebase-functions/v2/https";
import {maintenanceCall} from "./maintenance";
import {getFirestore, FieldValue} from "firebase-admin/firestore";

const db = getFirestore();

interface BackfillResult {
  updated: number;
  skipped: number;
  errors: number;
}

/**
 * Backfill prioritySetting for a specific user's creator aggregates
 * @param {string} userId - The user ID to backfill
 * @return {Promise<BackfillResult>} Result with counts
 */
async function backfillUserCreatorPriority(
  userId: string
): Promise<BackfillResult> {
  logger.info(`Backfilling user creator aggregates for: ${userId}`);

  const userCreatorRef = db
    .collection("users")
    .doc(userId)
    .collection("creatorGrades");
  const creatorSnapshot = await userCreatorRef.get();

  logger.info(`Found ${creatorSnapshot.size} creator documents for user`);

  let updated = 0;
  let skipped = 0;
  let errors = 0;

  for (const creatorDoc of creatorSnapshot.docs) {
    const creatorData = creatorDoc.data();
    const creatorPrefix = creatorData.creatorPrefix || creatorDoc.id;

    // Skip if already has prioritySetting
    if (creatorData.prioritySetting) {
      logger.info(
        `Skipping ${creatorPrefix} ` +
        `(has prioritySetting: ${creatorData.prioritySetting})`
      );
      skipped++;
      continue;
    }

    try {
      // Find a model from this creator to infer priority
      const userModelRef = db
        .collection("users")
        .doc(userId)
        .collection("modelGrades");
      const modelSnapshot = await userModelRef
        .where("modelId", ">=", creatorPrefix + "/")
        .where("modelId", "<", creatorPrefix + "0")
        .limit(1)
        .get();

      let inferredPriority = "speed"; // Default

      if (!modelSnapshot.empty) {
        const modelData = modelSnapshot.docs[0].data();
        inferredPriority = modelData.prioritySetting || "speed";
      } else {
        logger.warn(
          `No models for creator ${creatorPrefix}, defaulting to "speed"`
        );
      }

      logger.info(
        `Updating ${creatorPrefix} ` +
        `with prioritySetting: ${inferredPriority}`
      );
      await creatorDoc.ref.update({
        prioritySetting: inferredPriority,
        lastUpdated: FieldValue.serverTimestamp(),
      });
      updated++;
    } catch (error) {
      logger.error(`Error updating ${creatorPrefix}:`, error);
      errors++;
    }
  }

  logger.info(
    `User backfill complete: ${updated} updated, ` +
    `${skipped} skipped, ${errors} errors`
  );

  return {updated, skipped, errors};
}

/**
 * Backfill prioritySetting for global creator aggregates
 * @return {Promise<BackfillResult>} Result with counts
 */
async function backfillGlobalCreatorPriority(): Promise<BackfillResult> {
  logger.info("Backfilling global creator aggregates");

  const globalCreatorRef = db.collection("globalCreatorGrades");
  const creatorSnapshot = await globalCreatorRef.get();

  logger.info(`Found ${creatorSnapshot.size} global creator documents`);

  let updated = 0;
  let skipped = 0;
  let errors = 0;

  for (const creatorDoc of creatorSnapshot.docs) {
    const creatorData = creatorDoc.data();
    const creatorPrefix = creatorData.creatorPrefix || creatorDoc.id;

    // Skip if already has prioritySetting
    if (creatorData.prioritySetting) {
      logger.info(
        `Skipping ${creatorPrefix} ` +
        `(has prioritySetting: ${creatorData.prioritySetting})`
      );
      skipped++;
      continue;
    }

    try {
      // Find a model from this creator to infer priority
      const globalModelRef = db.collection("globalModelGrades");
      const modelSnapshot = await globalModelRef
        .where("modelId", ">=", creatorPrefix + "/")
        .where("modelId", "<", creatorPrefix + "0")
        .limit(1)
        .get();

      let inferredPriority = "speed"; // Default

      if (!modelSnapshot.empty) {
        const modelData = modelSnapshot.docs[0].data();
        inferredPriority = modelData.prioritySetting || "speed";
      } else {
        logger.warn(
          `No models for creator ${creatorPrefix}, defaulting to "speed"`
        );
      }

      logger.info(
        `Updating ${creatorPrefix} ` +
        `with prioritySetting: ${inferredPriority}`
      );
      await creatorDoc.ref.update({
        prioritySetting: inferredPriority,
        lastUpdated: FieldValue.serverTimestamp(),
      });
      updated++;
    } catch (error) {
      logger.error(`Error updating ${creatorPrefix}:`, error);
      errors++;
    }
  }

  logger.info(
    `Global backfill complete: ${updated} updated, ` +
    `${skipped} skipped, ${errors} errors`
  );

  return {updated, skipped, errors};
}

/**
 * Backfill all users with creator aggregates
 * @return {Promise<BackfillResult>} Result with counts
 */
async function backfillAllUsers(): Promise<BackfillResult> {
  logger.info("Finding all users with creator aggregates...");

  const usersRef = db.collection("users");
  const usersSnapshot = await usersRef.get();

  logger.info(`Found ${usersSnapshot.size} users`);

  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;

  for (const userDoc of usersSnapshot.docs) {
    const userId = userDoc.id;
    const creatorGradesRef = db
      .collection("users")
      .doc(userId)
      .collection("creatorGrades");
    const creatorSnapshot = await creatorGradesRef.limit(1).get();

    if (creatorSnapshot.empty) {
      continue; // Skip users with no creator grades
    }

    const result = await backfillUserCreatorPriority(userId);
    totalUpdated += result.updated;
    totalSkipped += result.skipped;
    totalErrors += result.errors;
  }

  logger.info(
    `All users backfill complete: ${totalUpdated} updated, ` +
    `${totalSkipped} skipped, ${totalErrors} errors`
  );

  return {
    updated: totalUpdated,
    skipped: totalSkipped,
    errors: totalErrors,
  };
}

/**
 * Callable Cloud Function to backfill prioritySetting for creator aggregates
 *
 * Usage from frontend:
 *   const backfill = httpsCallable(functions,
 *     'backfillCreatorPriority');
 *   const result = await backfill({ userId: 'optional-user-id' });
 *
 * @param {any} request - Request with optional userId
 * @return {Promise<any>} Result object
 */
export const backfillCreatorPriority = maintenanceCall(
  {maxInstances: 1, timeoutSeconds: 540},
  async (request) => {
    const userId = request.data?.userId;

    logger.info("Starting creator priority backfill", {userId});

    try {
      let userResult: BackfillResult = {updated: 0, skipped: 0, errors: 0};

      if (userId) {
        // Backfill specific user
        userResult = await backfillUserCreatorPriority(userId);
      } else {
        // Backfill all users
        userResult = await backfillAllUsers();
      }

      // Always backfill global
      const globalResult = await backfillGlobalCreatorPriority();

      const totalResult = {
        user: userResult,
        global: globalResult,
        total: {
          updated: userResult.updated + globalResult.updated,
          skipped: userResult.skipped + globalResult.skipped,
          errors: userResult.errors + globalResult.errors,
        },
      };

      logger.info("Backfill complete", totalResult);

      return {
        success: true,
        result: totalResult,
      };
    } catch (error) {
      logger.error("Backfill failed", error);
      const errorMessage = error instanceof Error ?
        error.message : String(error);
      throw new HttpsError("internal", `Backfill failed: ${errorMessage}`);
    }
  }
);


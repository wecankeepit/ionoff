/**
 * Ionoff Version Manager
 *
 * Manages ionoff versions and their linkage to synthesis variants.
 * Creates new versions when orchestration prompts change.
 */

import * as logger from "firebase-functions/logger";
import {FieldValue} from "firebase-admin/firestore";

export interface IonoffVersion {
  ionoffModelId: string;
  ionoffCreator: string;
  isCurrent: boolean;
  createdAt: FirebaseFirestore.Timestamp;
  linkedSynthesisVariant: string;
  orchestrationPrompts: {
    synthesis: string;
    grading: string;
    extractGrades: string;
    modelMatching: string;
    titleGeneration: string;
  };
  changedFrom?: string;
  changeReason?: string;
}

/**
 * Get the current active ionoff version
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @return {Promise<IonoffVersion | null>} Current ionoff version or null
 */
export async function getCurrentIonoffVersion(
  db: FirebaseFirestore.Firestore
): Promise<IonoffVersion | null> {
  try {
    const versionsRef = db.collection("system").doc("ionoffVersions");
    const snapshot = await versionsRef
      .collection("versions")
      .where("isCurrent", "==", true)
      .limit(1)
      .get();

    if (snapshot.empty) {
      logger.warn("No current ionoff version found");
      return null;
    }

    const doc = snapshot.docs[0];
    return {
      ...doc.data(),
      ionoffModelId: doc.id,
    } as IonoffVersion;
  } catch (error) {
    logger.error("Error fetching current ionoff version", {error});
    return null;
  }
}

/**
 * Create a new ionoff version
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {object} orchestrationPrompts - Orchestration prompt versions
 * @param {string} linkedSynthesisVariant - Linked synthesis variant
 * @param {string} changeReason - Reason for version change
 * @return {Promise<string>} New ionoff version ID
 */
export async function createIonoffVersion(
  db: FirebaseFirestore.Firestore,
  orchestrationPrompts: {
    synthesis: string;
    grading: string;
    extractGrades: string;
    modelMatching: string;
    titleGeneration: string;
  },
  linkedSynthesisVariant: string,
  changeReason?: string
): Promise<string> {
  try {
    // Get current version to mark as inactive
    const currentVersion = await getCurrentIonoffVersion(db);

    // Generate new version ID based on current date
    const today = new Date();
    const versionDate = today.toISOString().slice(0, 10).replace(/-/g, "");
    const versionId = `ionoff-v${versionDate}`;
    const ionoffModelId = `ionoff/${versionId}`;

    const versionsRef = db.collection("system").doc("ionoffVersions");

    // Create new version document
    const newVersionData: Partial<IonoffVersion> = {
      ionoffModelId,
      ionoffCreator: "ionoff",
      isCurrent: true,
      createdAt: FieldValue.serverTimestamp() as any,
      linkedSynthesisVariant,
      orchestrationPrompts,
      changeReason: changeReason || "Initial version",
    };

    if (currentVersion) {
      newVersionData.changedFrom = currentVersion.ionoffModelId;

      // Mark current version as inactive
      await versionsRef
        .collection("versions")
        .doc(currentVersion.ionoffModelId)
        .update({
          isCurrent: false,
        });
    }

    // Create new version
    await versionsRef
      .collection("versions")
      .doc(ionoffModelId)
      .set(newVersionData);

    logger.info("✅ Created new ionoff version", {
      versionId: ionoffModelId,
      linkedVariant: linkedSynthesisVariant,
      previousVersion: currentVersion?.ionoffModelId,
    });

    return ionoffModelId;
  } catch (error) {
    logger.error("❌ Error creating ionoff version", {error});
    throw error;
  }
}

/**
 * Check if orchestration prompts have changed
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {object} currentPrompts - Current orchestration prompt versions
 * @param {string} linkedSynthesisVariant - Linked synthesis variant
 * @return {Promise<string>} Current or new ionoff version ID
 */
export async function checkAndUpdateIonoffVersion(
  db: FirebaseFirestore.Firestore,
  currentPrompts: {
    synthesis: string;
    grading: string;
    extractGrades: string;
    modelMatching: string;
    titleGeneration: string;
  },
  linkedSynthesisVariant: string
): Promise<string> {
  try {
    const currentVersion = await getCurrentIonoffVersion(db);

    // If no current version exists, create initial version
    if (!currentVersion) {
      logger.info("No current version found, creating initial version");
      return await createIonoffVersion(
        db,
        currentPrompts,
        linkedSynthesisVariant,
        "Initial ionoff version"
      );
    }

    // Check if any prompt versions have changed
    const oldPrompts = currentVersion.orchestrationPrompts;
    const promptsChanged =
      oldPrompts.synthesis !== currentPrompts.synthesis ||
      oldPrompts.grading !== currentPrompts.grading ||
      oldPrompts.extractGrades !== currentPrompts.extractGrades ||
      oldPrompts.modelMatching !== currentPrompts.modelMatching ||
      oldPrompts.titleGeneration !== currentPrompts.titleGeneration;

    // Check if linked synthesis variant changed
    const variantChanged =
      currentVersion.linkedSynthesisVariant !== linkedSynthesisVariant;

    if (promptsChanged || variantChanged) {
      const changes: string[] = [];
      if (promptsChanged) changes.push("orchestration prompts");
      if (variantChanged) changes.push("linked synthesis variant");

      logger.info("Orchestration changes detected, creating new version", {
        changes,
        old: currentVersion.orchestrationPrompts,
        new: currentPrompts,
      });

      return await createIonoffVersion(
        db,
        currentPrompts,
        linkedSynthesisVariant,
        `Updated: ${changes.join(", ")}`
      );
    }

    // No changes, return current version
    return currentVersion.ionoffModelId;
  } catch (error) {
    logger.error("Error checking ionoff version", {error});
    throw error;
  }
}

/**
 * Get linked synthesis variant for current ionoff version
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @return {Promise<string>} Linked synthesis variant name
 */
export async function getLinkedSynthesisVariant(
  db: FirebaseFirestore.Firestore
): Promise<string> {
  const currentVersion = await getCurrentIonoffVersion(db);
  return currentVersion?.linkedSynthesisVariant || "plain"; // Default to plain
}


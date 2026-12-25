/**
 * Cloud Functions triggers for automatic grade aggregation
 *
 * When a grade is created in the grades collection, automatically:
 * 1. Update conversation-level aggregates (modelGrades, creatorGrades)
 * 2. Update user-level aggregates (modelGrades, creatorGrades)
 * 3. Update global aggregates (globalModelGrades, globalCreatorGrades)
 */

import {onDocumentCreated} from "firebase-functions/v2/firestore";
import * as logger from "firebase-functions/logger";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {
  calculateMedianFromCounts,
  type GradeCounts,
} from "./gradingAlgorithms";

/**
 * Calculate majority judgment from grade counts
 * Uses centralized algorithm from gradingAlgorithms.ts
 * @param {object} gradeCounts - Object mapping grade letters to counts
 * @return {object} Object with medianGrade, judgmentsNumber,
 * promptsNumber (and legacy N/M for compatibility)
 */
function calculateMajorityJudgment(gradeCounts: {
  [key: string]: number;
}): {
  medianGrade: string;
  judgmentsNumber: number;
  promptsNumber: number;
} {
  const counts: GradeCounts = {
    A: gradeCounts.A || 0,
    B: gradeCounts.B || 0,
    C: gradeCounts.C || 0,
    D: gradeCounts.D || 0,
    F: gradeCounts.F || 0,
  };

  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

  if (total === 0) {
    return {
      medianGrade: "C",
      judgmentsNumber: 0,
      promptsNumber: 0,
    };
  }

  // Use centralized median calculation
  const medianGrade = calculateMedianFromCounts(counts, total);

  return {
    medianGrade,
    judgmentsNumber: total, // Total number of judgments/grades
    promptsNumber: 1, // Will be calculated separately for unique prompts
  };
}

/**
 * Trigger: Update aggregates when a grade is created
 */
export const onGradeCreated = onDocumentCreated(
  {
    document: "grades/{gradeId}",
    region: "us-central1",
  },
  async (event) => {
    await aggregateCreatedGrade(event.data?.data());
  }
);

/**
 * Whether a grade document came from a level 0 decision-model judge. Such
 * grades never feed any aggregate.
 * @param {object} gradeData - Grade document data
 * @return {boolean} True for decision-judge grades
 */
export function isDecisionGrade(
  gradeData: {judgeType?: unknown} | null | undefined
): boolean {
  return gradeData?.judgeType === "decision";
}

/**
 * Update user and global aggregates for one newly created grade document.
 * The body of the onGradeCreated trigger, exported so it can be tested with
 * a fake Firestore.
 * @param {object} gradeData - Grade document data
 * @param {Function} getDb - Firestore accessor (injectable for tests)
 */
export async function aggregateCreatedGrade(
  gradeData: FirebaseFirestore.DocumentData | undefined,
  getDb: () => FirebaseFirestore.Firestore = getFirestore
): Promise<void> {
  if (!gradeData) {
    logger.warn("No grade data found in created document");
    return;
  }

  const {
    conversationId,
    userId,
    modelId,
    creator,
    grade,
    prioritySetting, // NEW: Extract priority for filtering
    userPromptMessageId, // NEW: Extract for tracking unique prompts
    // +Human feature fields
    isHumanResponse,
    humanResponseAuthor,
    isHumanGrader,
    // humanGraderId, // Unused
    plusHumanOn,
    excludeFromGlobalLeaderboard,
  } = gradeData;

  if (!conversationId || !userId || !modelId || !grade) {
    logger.warn("Missing required fields in grade document", {gradeData});
    return;
  }

  // Level 0 (instant judging) grades stay out of every leaderboard and
  // aggregate: user, global and creator.
  if (isDecisionGrade(gradeData)) {
    logger.info("⏭️ Skipping aggregation for decision-judge grade", {
      conversationId,
      modelId,
      graderModelId: gradeData.graderModelId,
    });
    return;
  }

  const db = getDb();

  logger.info("Processing grade creation for aggregation", {
    conversationId,
    userId,
    modelId,
    creator,
    grade,
    isHumanResponse: !!isHumanResponse,
    isHumanGrader: !!isHumanGrader,
    plusHumanOn: !!plusHumanOn,
  });

  try {
    // Run all updates in parallel with timeout protection
    // 🔒 TIMEOUT PROTECTION: Prevent indefinite hangs on aggregation updates
    const AGGREGATION_TIMEOUT = 60000; // 1 minute total for all aggregations

    // ⚠️ CONVERSATION-LEVEL AGGREGATION DISABLED
    // Frontend now handles conversation-level grade processing locally
    // Only user and global level aggregations run here
    const updatePromises = [
      // REMOVED: updateConversationLevelAggregates - now handled by frontend
      updateUserLevelAggregates(
        db,
        userId,
        modelId,
        creator,
        grade,
        prioritySetting, // Pass priority setting
        userPromptMessageId, // Pass prompt ID for tracking
        isHumanResponse,
        humanResponseAuthor,
        excludeFromGlobalLeaderboard
      ),
      updateGlobalAggregates(
        db,
        modelId,
        creator,
        grade,
        prioritySetting, // Pass priority setting
        userPromptMessageId, // Pass prompt ID for tracking
        isHumanResponse,
        excludeFromGlobalLeaderboard
      ),
    ];

    let resultsSettled: PromiseSettledResult<any>[];

    try {
      resultsSettled = await Promise.race([
        Promise.allSettled(updatePromises),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Aggregation updates timeout")),
            AGGREGATION_TIMEOUT
          )
        ),
      ]).then((r: any) => r);
    } catch (timeoutError) {
      logger.error("❌ Aggregation updates timed out", {
        timeout: AGGREGATION_TIMEOUT,
        conversationId,
        userId,
        modelId,
      });
      throw timeoutError;
    }

    const successful = resultsSettled.filter((r) => r.status === "fulfilled");
    const failed = resultsSettled.filter((r) => r.status === "rejected");

    if (failed.length > 0) {
      logger.warn("⚠️ Some aggregation updates failed", {
        successCount: successful.length,
        failCount: failed.length,
        conversationId,
        userId,
        modelId,
      });
    }

    if (successful.length === 0) {
      throw new Error("All aggregation updates failed");
    }

    logger.info("Successfully updated aggregates for grade", {
      conversationId,
      userId,
      modelId,
      successCount: successful.length,
      failCount: failed.length,
    });
  } catch (error) {
    logger.error("Failed to update aggregates for grade", {
      error: error instanceof Error ? error.message : String(error),
      conversationId,
      userId,
      modelId,
    });
  }
}

/**
 * Update conversation-level aggregates
 * DISABLED: Frontend now handles conversation-level grade processing locally
 * This function is kept for reference but not used.
 */
// async function updateConversationLevelAggregates(...) { ... }
// REMOVED - Frontend handles conversation-level aggregation locally

/**
 * Update user-level aggregates
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {string} userId - ID of the user
 * @param {string} modelId - ID of the model that was graded
 * @param {string} creator - Creator/organization of the model
 * @param {string} grade - Grade given (A, B, C, D, or F)
 * @param {string} prioritySetting - Priority setting (speed, balance,
 *   intelligence, free)
 * @param {string} userPromptMessageId - Message ID of the user prompt (for
 *   tracking unique prompts)
 * @param {boolean} isHumanResponse - Whether this grade is for a human
 *   response
 * @param {string} humanResponseAuthor - User ID of human response author
 * @param {boolean} _excludeFromGlobalLeaderboard - Whether to exclude from
 *   global (unused at user level)
 */
async function updateUserLevelAggregates(
  db: FirebaseFirestore.Firestore,
  userId: string,
  modelId: string,
  creator: string,
  grade: string,
  prioritySetting: string,
  userPromptMessageId: string,
  isHumanResponse?: boolean,
  humanResponseAuthor?: string,
  _excludeFromGlobalLeaderboard?: boolean
) {
  // 🧑 HUMAN RESPONSE HANDLING
  // For human responses, create a separate aggregate using the human
  // author's userId
  // Note: excludeFromGlobalLeaderboard is only used at global level,
  // not for user-level aggregates
  if (isHumanResponse && humanResponseAuthor) {
    const humanModelDocId = `${humanResponseAuthor}_plusHuman`;
    const humanModelRef = db
      .collection("users")
      .doc(userId)
      .collection("modelGrades")
      .doc(humanModelDocId);

    await db.runTransaction(async (transaction) => {
      const humanModelDoc = await transaction.get(humanModelRef);
      const existingData = humanModelDoc.data() || {};

      const gradeCounts = existingData.gradeCounts || {
        A: 0,
        B: 0,
        C: 0,
        D: 0,
        F: 0,
      };
      gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

      // Track unique prompts
      const promptIds = new Set(existingData.promptIds || []);
      promptIds.add(userPromptMessageId); // Add current prompt
      const promptsCount = promptIds.size;

      const mj = calculateMajorityJudgment(gradeCounts);
      mj.promptsNumber = promptsCount;

      transaction.set(
        humanModelRef,
        {
          modelId: humanResponseAuthor, // Use human's userId as modelId
          creator: humanResponseAuthor, // Use human's userId as creator
          prioritySetting, // Add priority setting for filtering
          isHumanAggregate: true, // Flag for identification
          promptIds: Array.from(promptIds), // Persist the updated prompt IDs
          gradeCounts,
          majorityJudgment: mj,
          lastUpdated: FieldValue.serverTimestamp(),
        },
        {merge: true}
      );
    });

    logger.info("✅ Updated user-level human response aggregate", {
      userId,
      humanResponseAuthor,
      grade,
    });

    // For human responses, we don't create a creator-level aggregate
    // since the "creator" is just the user's ID
    return;
  }

  // Update model-level aggregate (regular AI models)
  const modelDocId = modelId.replace(/\//g, "_");
  const modelRef = db
    .collection("users")
    .doc(userId)
    .collection("modelGrades")
    .doc(modelDocId);

  await db.runTransaction(async (transaction) => {
    const modelDoc = await transaction.get(modelRef);
    const existingData = modelDoc.data() || {};

    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Track unique prompts
    const promptIds = new Set(existingData.promptIds || []);
    promptIds.add(userPromptMessageId); // Add current prompt
    const promptsCount = promptIds.size; // Number of unique prompts

    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptsCount;

    transaction.set(
      modelRef,
      {
        modelId,
        creator,
        prioritySetting, // Add priority setting for filtering
        promptIds: Array.from(promptIds), // Persist the updated prompt IDs
        gradeCounts,
        majorityJudgment: mj,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  });

  // Update creator-level aggregate
  const creatorDocId = creator.toLowerCase();
  const creatorRef = db
    .collection("users")
    .doc(userId)
    .collection("creatorGrades")
    .doc(creatorDocId);

  await db.runTransaction(async (transaction) => {
    const creatorDoc = await transaction.get(creatorRef);
    const existingData = creatorDoc.data() || {};

    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Track unique prompts
    const promptIds = new Set(existingData.promptIds || []);
    promptIds.add(userPromptMessageId); // Add current prompt
    const promptsCount = promptIds.size;

    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptsCount;

    transaction.set(
      creatorRef,
      {
        creatorPrefix: creator.toLowerCase(),
        prioritySetting, // Add priority setting for filtering
        promptIds: Array.from(promptIds), // Persist the updated prompt IDs
        gradeCounts,
        majorityJudgment: mj,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  });
}

/**
 * Update global aggregates
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {string} modelId - ID of the model that was graded
 * @param {string} creator - Creator/organization of the model
 * @param {string} grade - Grade given (A, B, C, D, or F)
 * @param {string} prioritySetting - Priority setting (speed, balance,
 *   intelligence, free)
 * @param {string} userPromptMessageId - Message ID of the user prompt (for
 *   tracking unique prompts)
 * @param {boolean} isHumanResponse - Whether this grade is for a human
 *   response
 * @param {boolean} excludeFromGlobalLeaderboard - Whether to exclude from
 *   global
 */
async function updateGlobalAggregates(
  db: FirebaseFirestore.Firestore,
  modelId: string,
  creator: string,
  grade: string,
  prioritySetting: string,
  userPromptMessageId: string,
  isHumanResponse?: boolean,
  excludeFromGlobalLeaderboard?: boolean
) {
  // 🧑 HUMAN RESPONSE HANDLING
  // For human responses, create a global "+human" aggregate (unless opted out)
  if (isHumanResponse) {
    // Skip if user opted out of global leaderboard
    if (excludeFromGlobalLeaderboard) {
      logger.info("⏭️ Skipping global aggregate (user opted out)", {
        modelId,
        grade,
      });
      return;
    }

    // Include priority in docId so each priority has separate aggregation
    const humanDocId = `_plusHuman_${prioritySetting}`;
    const humanModelRef = db.collection("globalModelGrades").doc(humanDocId);

    await db.runTransaction(async (transaction) => {
      const humanModelDoc = await transaction.get(humanModelRef);
      const existingData = humanModelDoc.data() || {};

      const gradeCounts = existingData.gradeCounts || {
        A: 0,
        B: 0,
        C: 0,
        D: 0,
        F: 0,
      };
      gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

      // Track unique prompts
      const promptIds = new Set(existingData.promptIds || []);
      promptIds.add(userPromptMessageId); // Add current prompt
      const promptsCount = promptIds.size;

      const mj = calculateMajorityJudgment(gradeCounts);
      mj.promptsNumber = promptsCount;

      transaction.set(
        humanModelRef,
        {
          modelId: "+human", // Global identifier for human responses
          creator: "+human",
          prioritySetting, // Add priority setting for filtering
          isHumanAggregate: true,
          promptIds: Array.from(promptIds), // Persist the updated prompt IDs
          gradeCounts,
          majorityJudgment: mj,
          lastUpdated: FieldValue.serverTimestamp(),
        },
        {merge: true}
      );
    });

    logger.info("✅ Updated global +human aggregate", {
      grade,
      excludeFromGlobalLeaderboard: false,
    });

    // For human responses, we don't create a creator-level aggregate
    return;
  }

  // Update model-level aggregate (regular AI models)
  // Include priority in docId so each priority has separate aggregation
  const modelDocId = `${modelId.replace(/\//g, "_")}_${prioritySetting}`;
  const modelRef = db.collection("globalModelGrades").doc(modelDocId);

  await db.runTransaction(async (transaction) => {
    const modelDoc = await transaction.get(modelRef);
    const existingData = modelDoc.data() || {};

    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Track unique prompts
    const promptIds = new Set(existingData.promptIds || []);
    promptIds.add(userPromptMessageId); // Add current prompt
    const promptsCount = promptIds.size;

    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptsCount;

    transaction.set(
      modelRef,
      {
        modelId,
        creator,
        prioritySetting, // Add priority setting for filtering
        promptIds: Array.from(promptIds), // Persist the updated prompt IDs
        gradeCounts,
        majorityJudgment: mj,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  });

  // Update creator-level aggregate
  // Include priority in docId so each priority has separate aggregation
  const creatorDocId = `${creator.toLowerCase()}_${prioritySetting}`;
  const creatorRef = db.collection("globalCreatorGrades").doc(creatorDocId);

  await db.runTransaction(async (transaction) => {
    const creatorDoc = await transaction.get(creatorRef);
    const existingData = creatorDoc.data() || {};

    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Track unique prompts
    const promptIds = new Set(existingData.promptIds || []);
    promptIds.add(userPromptMessageId); // Add current prompt
    const promptsCount = promptIds.size;

    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptsCount;

    transaction.set(
      creatorRef,
      {
        creatorPrefix: creator.toLowerCase(),
        prioritySetting, // Add priority setting for filtering
        promptIds: Array.from(promptIds), // Persist the updated prompt IDs
        gradeCounts,
        majorityJudgment: mj,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  });
}

/**
 * Trigger: Aggregate self-eval grades when a self-eval grading message is
 * created Self-eval grades are stored in rawGradingData within messages, not
 * in the grades collection
 */
export const onSelfEvalGradesCreated = onDocumentCreated(
  {
    document: "conversations/{conversationId}/messages/{messageId}",
    region: "us-central1",
  },
  async (event) => {
    const messageData = event.data?.data();
    if (!messageData) {
      return;
    }

    // Only process self-eval grading messages
    const rawGradingData = messageData.rawGradingData;
    if (!rawGradingData || !rawGradingData.isSelfEval) {
      return; // Not a self-eval message
    }

    const {userId, conversationId, prioritySetting} = rawGradingData;

    if (!userId || !conversationId || !prioritySetting) {
      logger.warn("Missing required fields in self-eval message", {
        messageId: event.data?.id,
        hasUserId: !!userId,
        hasConversationId: !!conversationId,
        hasPrioritySetting: !!prioritySetting,
      });
      return;
    }

    logger.info("Processing self-eval grades for aggregation", {
      conversationId,
      userId,
      prioritySetting,
      messageId: event.data?.id,
    });

    const db = getFirestore();

    try {
      // Extract grades from rawGradingData
      const extractedGrades = rawGradingData.extractedGrades;
      const candidateIndices = rawGradingData.candidateIndices || [];
      const candidateModelIds = rawGradingData.candidateModelIds || [];

      if (!extractedGrades || candidateIndices.length === 0) {
        logger.warn("No grades found in self-eval message", {
          messageId: event.data?.id,
        });
        return;
      }

      // Process each candidate's grade
      const gradesToAggregate: Array<{modelId: string; grade: string}> = [];

      for (let i = 0; i < candidateIndices.length; i++) {
        const candidateNum = i + 1;
        const rawGrade = extractedGrades[`candidate${candidateNum}_grade`];

        // Normalize grade
        let normalizedGrade = String(rawGrade || "").trim().toUpperCase();
        normalizedGrade = normalizedGrade.replace(/^[*\-•>\s]+/, "");

        // Validate grade
        const validGrades = ["A", "B", "C", "D", "F"];
        if (!validGrades.includes(normalizedGrade)) {
          logger.warn("Invalid self-eval grade, skipping", {
            candidateNum,
            rawGrade,
            normalizedGrade,
            candidateModelId: candidateModelIds[i],
          });
          continue;
        }

        const candidateModelId = candidateModelIds[i];
        gradesToAggregate.push({
          modelId: candidateModelId,
          grade: normalizedGrade,
        });
      }

      if (gradesToAggregate.length === 0) {
        logger.warn("No valid grades to aggregate", {
          messageId: event.data?.id,
        });
        return;
      }

      // Aggregate to user and global collections
      const updatePromises = gradesToAggregate.map((gradeData) =>
        Promise.all([
          updateUserSelfEvalAggregate(
            db,
            userId,
            gradeData.modelId,
            gradeData.grade,
            prioritySetting,
            conversationId
          ),
          updateGlobalSelfEvalAggregate(
            db,
            gradeData.modelId,
            gradeData.grade,
            prioritySetting,
            conversationId
          ),
        ])
      );

      await Promise.all(updatePromises);

      logger.info("Successfully aggregated self-eval grades", {
        conversationId,
        userId,
        gradesCount: gradesToAggregate.length,
        messageId: event.data?.id,
      });
    } catch (error) {
      logger.error("Failed to aggregate self-eval grades", {
        error: error instanceof Error ? error.message : String(error),
        conversationId,
        userId,
        messageId: event.data?.id,
      });
    }
  }
);

/**
 * Update user-level self-eval aggregate
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {string} userId - ID of the user
 * @param {string} modelId - ID of the model being graded (ionoff variant or
 *   best)
 * @param {string} grade - Grade given (A, B, C, D, or F)
 * @param {string} prioritySetting - Priority setting for the conversation
 * @param {string} conversationId - ID of the conversation (used as unique
 *   prompt ID)
 */
async function updateUserSelfEvalAggregate(
  db: FirebaseFirestore.Firestore,
  userId: string,
  modelId: string,
  grade: string,
  prioritySetting: string,
  conversationId: string
) {
  const docId = modelId.replace(/\//g, "_");
  const selfEvalRef = db
    .collection("users")
    .doc(userId)
    .collection("selfEvalGrades")
    .doc(docId);

  await db.runTransaction(async (transaction) => {
    const doc = await transaction.get(selfEvalRef);
    const existingData = doc.data() || {};

    // Track unique prompts (conversations)
    const promptIds = new Set(existingData.promptIds || []);
    const wasNewPrompt = !promptIds.has(conversationId);
    promptIds.add(conversationId);

    // Update grade counts
    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Calculate majority judgment
    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptIds.size; // Number of unique prompts

    transaction.set(
      selfEvalRef,
      {
        modelId,
        prioritySetting,
        gradeCounts,
        majorityJudgment: mj,
        promptIds: Array.from(promptIds),
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );

    if (wasNewPrompt) {
      logger.info("Added new prompt to user self-eval aggregate", {
        userId,
        modelId,
        promptsNumber: promptIds.size,
      });
    }
  });
}

/**
 * Update global self-eval aggregate
 * @param {FirebaseFirestore.Firestore} db - Firestore database instance
 * @param {string} modelId - ID of the model being graded (ionoff variant or
 *   best)
 * @param {string} grade - Grade given (A, B, C, D, or F)
 * @param {string} prioritySetting - Priority setting for the conversation
 * @param {string} conversationId - ID of the conversation (used as unique
 *   prompt ID)
 */
async function updateGlobalSelfEvalAggregate(
  db: FirebaseFirestore.Firestore,
  modelId: string,
  grade: string,
  prioritySetting: string,
  conversationId: string
) {
  const docId = modelId.replace(/\//g, "_");
  const selfEvalRef = db.collection("globalSelfEvalGrades").doc(docId);

  await db.runTransaction(async (transaction) => {
    const doc = await transaction.get(selfEvalRef);
    const existingData = doc.data() || {};

    // Track unique prompts (conversations)
    const promptIds = new Set(existingData.promptIds || []);
    const wasNewPrompt = !promptIds.has(conversationId);
    promptIds.add(conversationId);

    // Update grade counts
    const gradeCounts = existingData.gradeCounts || {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;

    // Calculate majority judgment
    const mj = calculateMajorityJudgment(gradeCounts);
    mj.promptsNumber = promptIds.size; // Number of unique prompts

    transaction.set(
      selfEvalRef,
      {
        modelId,
        prioritySetting,
        gradeCounts,
        majorityJudgment: mj,
        promptIds: Array.from(promptIds),
        lastUpdated: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );

    if (wasNewPrompt) {
      logger.info("Added new prompt to global self-eval aggregate", {
        modelId,
        promptsNumber: promptIds.size,
      });
    }
  });
}

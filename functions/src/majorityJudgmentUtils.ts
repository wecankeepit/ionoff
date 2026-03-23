/**
 * Majority Judgment Utilities for Cloud Functions
 *
 * Uses shared grading algorithms from gradingAlgorithms.ts
 * Queries grades collection directly for aggregation
 */

import {
  GradeCounts,
  calculateMedianFromCounts,
} from "./gradingAlgorithms";

/**
 * Update conversation-level majority judgment for a specific model
 * @param {any} db - Firestore database instance
 * @param {string} conversationId - Conversation ID
 * @param {string} modelId - Model ID to update judgment for
 * @param {string} prioritySetting - Optional priority filter
 * @param {boolean} isSelfEval - Filter by self-eval status
 * @return {Promise<void>}
 */
export async function updateConversationMajorityJudgment(
  db: any,
  conversationId: string,
  modelId: string,
  prioritySetting?: string,
  isSelfEval = false
): Promise<void> {
  // Build query with filters
  let query = db.collection("grades")
    .where("conversationId", "==", conversationId)
    .where("modelId", "==", modelId)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query
    .orderBy("grade", "asc") // Alphabetical: A < B < C < D < F
    .get();

  if (gradesSnapshot.empty) {
    console.log("No grades found for conversation-level judgment", {
      conversationId,
      modelId,
    });
    return;
  }

  // Compute grade counts (O(n) single pass)
  const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
  const userPromptIds = new Set<string>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const grade = data.grade as keyof GradeCounts;
    if (grade && gradeCounts[grade] !== undefined) {
      gradeCounts[grade]++;
    }
    if (data.userPromptMessageId) {
      userPromptIds.add(data.userPromptMessageId);
    }
  });

  const numGrades = gradesSnapshot.size;
  const numPrompts = userPromptIds.size;
  const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

  // Store in conversation subcollection with priority-specific document ID
  // Format: {modelId}_{prioritySetting} or just {modelId} if no priority
  let docId = modelId.replace(/\//g, "_");
  if (prioritySetting) {
    docId = `${docId}_${prioritySetting}`;
  }

  await db
    .collection("conversations")
    .doc(conversationId)
    .collection("modelGrades")
    .doc(docId)
    .set({
      modelId,
      prioritySetting: prioritySetting || null,
      majorityJudgment: {
        medianGrade, // e.g., "B" or "A/B"
        judgmentsNumber: numGrades, // Number of grades/judgments
        promptsNumber: numPrompts, // Number of unique user prompts
        gradeCounts, // Counts for Balinski gauge (scalable)
      },
      lastUpdated: new Date(),
    });

  console.log("✅ Updated conversation-level majority judgment", {
    conversationId,
    modelId,
    medianGrade,
    judgmentsNumber: numGrades,
    promptsNumber: numPrompts,
  });
}

/**
 * Update user-level majority judgment for a specific model
 * @param {any} db - Firestore database instance
 * @param {string} userId - User ID
 * @param {string} modelId - Model ID to update judgment for
 * @param {string} prioritySetting - Optional priority filter
 * @param {boolean} isSelfEval - Filter by self-eval status
 * @return {Promise<void>}
 */
export async function updateMajorityJudgmentForModel(
  db: any,
  userId: string,
  modelId: string,
  prioritySetting?: string,
  isSelfEval = false
): Promise<void> {
  // Build query with filters
  let query = db.collection("grades")
    .where("userId", "==", userId)
    .where("modelId", "==", modelId)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query
    .orderBy("grade", "asc")
    .get();

  if (gradesSnapshot.empty) {
    console.log("No grades found for user-level judgment", {
      userId,
      modelId,
    });
    return;
  }

  const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
  const userPromptIds = new Set<string>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const grade = data.grade as keyof GradeCounts;
    if (grade && gradeCounts[grade] !== undefined) {
      gradeCounts[grade]++;
    }
    if (data.userPromptMessageId) {
      userPromptIds.add(data.userPromptMessageId);
    }
  });

  const numGrades = gradesSnapshot.size;
  const numPrompts = userPromptIds.size;
  const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

  // Store in user subcollection with priority-specific document ID
  let docId = modelId.replace(/\//g, "_");
  if (prioritySetting) {
    docId = `${docId}_${prioritySetting}`;
  }

  await db
    .collection("users")
    .doc(userId)
    .collection("modelGrades")
    .doc(docId)
    .set({
      modelId,
      prioritySetting: prioritySetting || null,
      majorityJudgment: {
        medianGrade, // e.g., "B" or "A/B"
        judgmentsNumber: numGrades, // Number of grades/judgments
        promptsNumber: numPrompts, // Number of unique user prompts
        gradeCounts, // Counts for Balinski gauge (scalable)
      },
      lastUpdated: new Date(),
    });

  console.log("✅ Updated user-level majority judgment", {
    userId,
    modelId,
    medianGrade,
    judgmentsNumber: numGrades,
    promptsNumber: numPrompts,
  });

  // Also update global level
  await updateGlobalMajorityJudgment(db, modelId, prioritySetting, isSelfEval);
}

/**
 * Update global majority judgment for a specific model
 * @param {any} db - Firestore database instance
 * @param {string} modelId - Model ID to update judgment for
 * @param {string} prioritySetting - Optional priority filter
 * @param {boolean} isSelfEval - Filter by self-eval status
 * @return {Promise<void>}
 */
async function updateGlobalMajorityJudgment(
  db: any,
  modelId: string,
  prioritySetting?: string,
  isSelfEval = false
): Promise<void> {
  // Build query with filters
  let query = db.collection("grades")
    .where("modelId", "==", modelId)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query
    .orderBy("grade", "asc")
    .get();

  if (gradesSnapshot.empty) {
    console.log("No grades found for global judgment", {modelId});
    return;
  }

  const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
  const userPromptIds = new Set<string>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const grade = data.grade as keyof GradeCounts;
    if (grade && gradeCounts[grade] !== undefined) {
      gradeCounts[grade]++;
    }
    if (data.userPromptMessageId) {
      userPromptIds.add(data.userPromptMessageId);
    }
  });

  const numGrades = gradesSnapshot.size;
  const numPrompts = userPromptIds.size;
  const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

  // Store in global collection with priority-specific document ID
  let docId = modelId.replace(/\//g, "_");
  if (prioritySetting) {
    docId = `${docId}_${prioritySetting}`;
  }

  await db.collection("globalModelGrades").doc(docId).set({
    modelId,
    prioritySetting: prioritySetting || null,
    majorityJudgment: {
      medianGrade, // e.g., "B" or "A/B"
      judgmentsNumber: numGrades, // Number of grades/judgments
      promptsNumber: numPrompts, // Number of unique user prompts
      gradeCounts, // Counts for Balinski gauge (scalable)
    },
    lastUpdated: new Date(),
  });

  console.log("✅ Updated global majority judgment", {
    modelId,
    medianGrade,
    judgmentsNumber: numGrades,
    promptsNumber: numPrompts,
  });
}

/**
 * Extract creator prefix from model ID
 * @param {string} modelId - Full model ID
 * @return {string} Creator prefix
 */
export function extractCreatorPrefix(modelId: string): string {
  // Remove reasoning suffix if present
  const cleanId = modelId.replace(/ \((high|low)\)$/, "");

  // Special case: ionoff synthesis variants
  // (ionoff_plain, ionoff_a_final, etc.)
  // should all map to creator "ionoff" for creator-level aggregation
  if (cleanId === "ionoff" || cleanId.startsWith("ionoff_")) {
    return "ionoff";
  }

  // Extract creator (everything before first /)
  return cleanId.split("/")[0] || cleanId;
}

/**
 * Update conversation-level creator-aggregated majority judgment
 * @param {any} db - Firestore database instance
 * @param {string} conversationId - Conversation ID
 * @param {string} creatorPrefix - Creator prefix to aggregate
 * @param {string} prioritySetting - Optional priority filter
 * @param {boolean} isSelfEval - Filter by self-eval status
 * @return {Promise<void>}
 */
export async function updateConversationCreatorJudgment(
  db: any,
  conversationId: string,
  creatorPrefix: string,
  prioritySetting?: string,
  isSelfEval = false
): Promise<void> {
  // Build query with filters
  let query = db.collection("grades")
    .where("conversationId", "==", conversationId)
    .where("creator", "==", creatorPrefix)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query
    .orderBy("grade", "asc")
    .get();

  if (gradesSnapshot.empty) {
    console.log("No grades found for conversation creator judgment", {
      conversationId,
      creatorPrefix,
    });
    return;
  }

  const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
  const userPromptIds = new Set<string>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const grade = data.grade as keyof GradeCounts;
    if (grade && gradeCounts[grade] !== undefined) {
      gradeCounts[grade]++;
    }
    if (data.userPromptMessageId) {
      userPromptIds.add(data.userPromptMessageId);
    }
  });

  const numGrades = gradesSnapshot.size;
  const numPrompts = userPromptIds.size;
  const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

  // Store in conversation creatorGrades subcollection with priority-specific ID
  let docId = creatorPrefix;
  if (prioritySetting) {
    docId = `${docId}_${prioritySetting}`;
  }

  await db
    .collection("conversations")
    .doc(conversationId)
    .collection("creatorGrades")
    .doc(docId)
    .set({
      creatorPrefix,
      prioritySetting: prioritySetting || null,
      majorityJudgment: {
        medianGrade, // e.g., "B" or "A/B"
        judgmentsNumber: numGrades, // Number of grades/judgments
        promptsNumber: numPrompts, // Number of unique user prompts
        gradeCounts, // Counts for Balinski gauge (scalable)
      },
      lastUpdated: new Date(),
    });

  console.log("✅ Updated conversation creator judgment", {
    conversationId,
    creatorPrefix,
    medianGrade,
    judgmentsNumber: numGrades,
    promptsNumber: numPrompts,
  });
}

/**
 * Update user-level and global creator-aggregated majority judgment
 * @param {any} db - Firestore database instance
 * @param {string} userId - User ID
 * @param {string} creatorPrefix - Creator prefix to aggregate
 * @param {string} prioritySetting - Optional priority filter
 * @param {boolean} isSelfEval - Filter by self-eval status
 * @return {Promise<void>}
 */
export async function updateCreatorJudgment(
  db: any,
  userId: string,
  creatorPrefix: string,
  prioritySetting?: string,
  isSelfEval = false
): Promise<void> {
  // Build query for user-level creator judgment
  let userQuery = db.collection("grades")
    .where("userId", "==", userId)
    .where("creator", "==", creatorPrefix)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    userQuery = userQuery.where("prioritySetting", "==", prioritySetting);
  }

  const userGradesSnapshot = await userQuery
    .orderBy("grade", "asc")
    .get();

  if (!userGradesSnapshot.empty) {
    const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
    const userPromptIds = new Set<string>();

    userGradesSnapshot.forEach((doc: any) => {
      const data = doc.data();
      const grade = data.grade as keyof GradeCounts;
      if (grade && gradeCounts[grade] !== undefined) {
        gradeCounts[grade]++;
      }
      if (data.userPromptMessageId) {
        userPromptIds.add(data.userPromptMessageId);
      }
    });

    const numGrades = userGradesSnapshot.size;
    const numPrompts = userPromptIds.size;
    const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

    let docId = creatorPrefix;
    if (prioritySetting) {
      docId = `${docId}_${prioritySetting}`;
    }

    await db
      .collection("users")
      .doc(userId)
      .collection("creatorGrades")
      .doc(docId)
      .set({
        creatorPrefix,
        prioritySetting: prioritySetting || null,
        majorityJudgment: {
          medianGrade, // e.g., "B" or "A/B"
          judgmentsNumber: numGrades, // Number of grades/judgments
          promptsNumber: numPrompts, // Number of unique user prompts
          gradeCounts, // Counts for Balinski gauge (scalable)
        },
        lastUpdated: new Date(),
      });

    console.log("✅ Updated user creator judgment", {
      userId,
      creatorPrefix,
      medianGrade,
      judgmentsNumber: numGrades,
      promptsNumber: numPrompts,
    });
  }

  // Build query for global creator judgment
  let globalQuery = db.collection("grades")
    .where("creator", "==", creatorPrefix)
    .where("active", "==", true)
    .where("isSelfEval", "==", isSelfEval);

  // Add priority filter if specified
  if (prioritySetting) {
    globalQuery = globalQuery.where("prioritySetting", "==", prioritySetting);
  }

  const globalGradesSnapshot = await globalQuery
    .orderBy("grade", "asc")
    .get();

  if (!globalGradesSnapshot.empty) {
    const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
    const userPromptIds = new Set<string>();

    globalGradesSnapshot.forEach((doc: any) => {
      const data = doc.data();
      const grade = data.grade as keyof GradeCounts;
      if (grade && gradeCounts[grade] !== undefined) {
        gradeCounts[grade]++;
      }
      if (data.userPromptMessageId) {
        userPromptIds.add(data.userPromptMessageId);
      }
    });

    const numGrades = globalGradesSnapshot.size;
    const numPrompts = userPromptIds.size;
    const medianGrade = calculateMedianFromCounts(gradeCounts, numGrades);

    let docId = creatorPrefix;
    if (prioritySetting) {
      docId = `${docId}_${prioritySetting}`;
    }

    await db.collection("globalCreatorGrades").doc(docId).set({
      creatorPrefix,
      prioritySetting: prioritySetting || null,
      majorityJudgment: {
        medianGrade, // e.g., "B" or "A/B"
        judgmentsNumber: numGrades, // Number of grades/judgments
        promptsNumber: numPrompts, // Number of unique user prompts
        gradeCounts, // Counts for Balinski gauge (scalable)
      },
      lastUpdated: new Date(),
    });

    console.log("✅ Updated global creator judgment", {
      creatorPrefix,
      medianGrade,
      judgmentsNumber: numGrades,
      promptsNumber: numPrompts,
    });
  }
}

/**
 * Update conversation-level self-eval majority judgment for ionoff and best
 * @param {any} db - Firestore database instance
 * @param {string} conversationId - Conversation ID
 * @param {string} prioritySetting - Optional priority filter
 * @return {Promise<void>}
 */
export async function updateConversationSelfEvalMajorityJudgment(
  db: any,
  conversationId: string,
  prioritySetting?: string
): Promise<void> {
  console.log("🎯 updateConversationSelfEvalMajorityJudgment CALLED", {
    conversationId,
    prioritySetting,
  });

  let query = db.collection("grades")
    .where("conversationId", "==", conversationId)
    .where("isSelfEval", "==", true)
    .where("active", "==", true);

  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query.get();

  console.log("🔍 Query result:", {
    empty: gradesSnapshot.empty,
    size: gradesSnapshot.size,
    conversationId,
    prioritySetting,
  });

  if (gradesSnapshot.empty) {
    console.log("❌ No conversation self-eval grades found", {
      conversationId,
      prioritySetting,
    });
    return;
  }

  // Group grades by modelId (includes synthesis variants)
  const gradesByModel = new Map<string, any[]>();
  const promptIdsByModel = new Map<string, Set<string>>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const modelId = data.modelId;

    console.log("📊 Processing grade:", {
      modelId: data.modelId,
      grade: data.grade,
      prioritySetting: data.prioritySetting,
    });

    if (!gradesByModel.has(modelId)) {
      gradesByModel.set(modelId, []);
      promptIdsByModel.set(modelId, new Set<string>());
    }

    gradesByModel.get(modelId)!.push(data);
    if (data.userPromptMessageId) {
      promptIdsByModel.get(modelId)!.add(data.userPromptMessageId);
    }
  });

  // Compute and store aggregated judgment for each modelId
  for (const [modelId, grades] of gradesByModel.entries()) {
    if (grades.length === 0) continue;

    const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
    grades.forEach((data) => {
      const grade = data.grade as keyof GradeCounts;
      if (grade && gradeCounts[grade] !== undefined) {
        gradeCounts[grade]++;
      }
    });

    const medianGrade = calculateMedianFromCounts(
      gradeCounts,
      grades.length
    );

    // Determine display name: non-ionoff models are battle winners → "best"
    const isIonoffVariant = modelId.startsWith("ionoff");
    const displayModelId = isIonoffVariant ? modelId : "best";

    // Firestore doesn't allow slashes in doc IDs - replace with underscores
    const docId = displayModelId.replace(/\//g, "_");

    await db
      .collection("conversations")
      .doc(conversationId)
      .collection("selfEvalGrades")
      .doc(docId)
      .set({
        modelId: displayModelId, // Use "best" for battle winners
        originalModelId: isIonoffVariant ? null : modelId, // Keep original
        prioritySetting: prioritySetting || null,
        majorityJudgment: {
          medianGrade,
          judgmentsNumber: grades.length,
          promptsNumber: promptIdsByModel.get(modelId)!.size,
          gradeCounts,
        },
        lastUpdated: new Date(),
      });

    console.log("✅ Updated conversation self-eval judgment", {
      conversationId,
      modelId,
      displayModelId,
      docId,
      medianGrade,
      judgmentsNumber: grades.length,
      promptsNumber: promptIdsByModel.get(modelId)!.size,
      prioritySetting,
      path: `conversations/${conversationId}/selfEvalGrades/${docId}`,
    });
  }
}

/**
 * Update user-level self-eval majority judgment for ionoff and best contestant
 * Only uses grades where isSelfEval=true and isRetest=true
 * Creates aggregations for:
 * - ionoff: all self-eval grades for ionoff models
 * - best: all self-eval grades for non-ionoff models (battle winners)
 * @param {any} db - Firestore database instance
 * @param {string} userId - User ID
 * @param {string} prioritySetting - Optional priority filter
 * @return {Promise<void>}
 */
export async function updateSelfEvalMajorityJudgment(
  db: any,
  userId: string,
  prioritySetting?: string
): Promise<void> {
  // Build query for self-eval grades (isSelfEval=true)
  let query = db.collection("grades")
    .where("userId", "==", userId)
    .where("isSelfEval", "==", true)
    .where("active", "==", true);

  // Add priority filter if specified
  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query.get();

  if (gradesSnapshot.empty) {
    console.log("No self-eval grades found", {userId, prioritySetting});
    return;
  }

  // Group grades by modelId (includes synthesis variants)
  const gradesByModel = new Map<string, any[]>();
  const promptIdsByModel = new Map<string, Set<string>>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    const modelId = data.modelId;

    if (!gradesByModel.has(modelId)) {
      gradesByModel.set(modelId, []);
      promptIdsByModel.set(modelId, new Set<string>());
    }

    gradesByModel.get(modelId)!.push(data);
    if (data.userPromptMessageId) {
      promptIdsByModel.get(modelId)!.add(data.userPromptMessageId);
    }
  });

  // Compute and store aggregated judgment for each modelId
  for (const [modelId, grades] of gradesByModel.entries()) {
    if (grades.length === 0) continue;

    const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
    grades.forEach((data) => {
      const grade = data.grade as keyof GradeCounts;
      if (grade && gradeCounts[grade] !== undefined) {
        gradeCounts[grade]++;
      }
    });

    const numGrades = grades.length;
    const numPrompts = promptIdsByModel.get(modelId)!.size;
    const medianGrade = calculateMedianFromCounts(
      gradeCounts,
      numGrades
    );

    // Determine display name: non-ionoff models are battle winners → "best"
    const isIonoffVariant = modelId.startsWith("ionoff");
    const displayModelId = isIonoffVariant ? modelId : "best";

    // Firestore doesn't allow slashes in doc IDs - replace with underscores
    const docId = displayModelId.replace(/\//g, "_");

    await db
      .collection("users")
      .doc(userId)
      .collection("selfEvalGrades")
      .doc(docId)
      .set({
        modelId: displayModelId, // Use "best" for battle winners
        originalModelId: isIonoffVariant ? null : modelId, // Keep original
        majorityJudgment: {
          medianGrade,
          judgmentsNumber: numGrades,
          promptsNumber: numPrompts,
          gradeCounts,
        },
        prioritySetting: prioritySetting || null,
        lastUpdated: new Date(),
      });

    console.log("✅ Updated user self-eval judgment", {
      userId,
      modelId,
      displayModelId,
      medianGrade,
      judgmentsNumber: numGrades,
      promptsNumber: numPrompts,
      prioritySetting,
    });
  }
}

/**
 * Update global-level self-eval majority judgment for ionoff and best
 * @param {any} db - Firestore database instance
 * @param {string} prioritySetting - Optional priority filter
 * @return {Promise<void>}
 */
export async function updateGlobalSelfEvalMajorityJudgment(
  db: any,
  prioritySetting?: string
): Promise<void> {
  let query = db.collection("grades")
    .where("isSelfEval", "==", true)
    .where("active", "==", true);

  if (prioritySetting) {
    query = query.where("prioritySetting", "==", prioritySetting);
  }

  const gradesSnapshot = await query.get();

  if (gradesSnapshot.empty) {
    console.log("No global self-eval grades found", {prioritySetting});
    return;
  }

  // Group grades by modelId (includes synthesis variants)
  const gradesByModel = new Map<string, any[]>();
  const promptIdsByModel = new Map<string, Set<string>>();

  gradesSnapshot.forEach((doc: any) => {
    const data = doc.data();
    // For +human responses, consolidate all under "+human"
    // instead of individual userIds
    const modelId = data.isHumanResponse ? "+human" : data.modelId;

    if (!gradesByModel.has(modelId)) {
      gradesByModel.set(modelId, []);
      promptIdsByModel.set(modelId, new Set<string>());
    }

    gradesByModel.get(modelId)!.push(data);
    if (data.userPromptMessageId) {
      promptIdsByModel.get(modelId)!.add(data.userPromptMessageId);
    }
  });

  // Compute and store aggregated judgment for each modelId
  for (const [modelId, grades] of gradesByModel.entries()) {
    if (grades.length === 0) continue;

    const gradeCounts: GradeCounts = {A: 0, B: 0, C: 0, D: 0, F: 0};
    grades.forEach((data) => {
      const grade = data.grade as keyof GradeCounts;
      if (grade && gradeCounts[grade] !== undefined) {
        gradeCounts[grade]++;
      }
    });

    const medianGrade = calculateMedianFromCounts(
      gradeCounts,
      grades.length
    );

    // Determine display name: non-ionoff models are battle winners → "best"
    const isIonoffVariant = modelId.startsWith("ionoff");
    const displayModelId = isIonoffVariant ? modelId : "best";

    // Firestore doesn't allow slashes in doc IDs - replace with underscores
    const docId = displayModelId.replace(/\//g, "_");

    await db
      .collection("globalSelfEvalGrades")
      .doc(docId)
      .set({
        modelId: displayModelId, // Use "best" for battle winners
        originalModelId: isIonoffVariant ? null : modelId, // Keep original
        prioritySetting: prioritySetting || null,
        majorityJudgment: {
          medianGrade,
          judgmentsNumber: grades.length,
          promptsNumber: promptIdsByModel.get(modelId)!.size,
          gradeCounts,
        },
        lastUpdated: new Date(),
      });

    console.log("✅ Updated global self-eval judgment", {
      modelId,
      displayModelId,
      medianGrade,
      judgmentsNumber: grades.length,
      promptsNumber: promptIdsByModel.get(modelId)!.size,
      prioritySetting,
    });
  }
}

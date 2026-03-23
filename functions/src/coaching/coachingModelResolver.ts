/**
 * Coaching Model Resolver
 *
 * Resolves which AI model to use for coaching generation.
 * Fetches the top intelligence models from system/modelLists.top
 * (same data source used for prioritize=intelligence in the UI).
 * Returns up to 3 models for fallback handling.
 */

import {Firestore} from "firebase-admin/firestore";

export interface CoachingModel {
  openrouterId: string;
  name: string;
  creator: string;
  isGoogleDirect: boolean;
  intelligenceIndex: number;
}

/**
 * Get the top intelligence-ranked models for coaching
 *
 * Fetches from system/modelLists document, "top" field (same as prioritize=intelligence).
 * Models are already sorted by intelligence index in descending order.
 *
 * @param db - Firestore instance
 * @param limit - Maximum number of models to return (default: 3)
 * @return Ordered list of models, highest intelligence first
 */
export async function getCoachingModels(
  db: Firestore,
  limit = 3
): Promise<CoachingModel[]> {
  console.log("🧠 Resolving coaching models from system/modelLists.top...");

  try {
    // Fetch from system/modelLists - same source used for prioritize=intelligence
    const modelListsDoc = await db.collection("system").doc("modelLists").get();
    const modelListsData = modelListsDoc.data();

    if (!modelListsData) {
      console.error("❌ system/modelLists document not found");
      return [];
    }

    // Get the "top" field which contains the intelligence-ranked models
    const topData = modelListsData.top;
    if (!topData?.models || !Array.isArray(topData.models)) {
      console.error("❌ system/modelLists.top.models not found or not an array");
      return [];
    }

    // Take the first N models (already sorted by intelligence index)
    const models: CoachingModel[] = topData.models
      .slice(0, limit)
      .map((m: any) => ({
        openrouterId: m.openrouterId,
        name: m.name,
        creator: m.modelCreator || m.creator,
        isGoogleDirect: isGoogleModel(m.openrouterId),
        intelligenceIndex: m.intelligenceIndex || 0,
      }));

    if (models.length === 0) {
      console.error("❌ No models found in system/modelLists.top");
      return [];
    }

    console.log(`   Found ${models.length} top intelligence models:`);
    models.forEach((m: CoachingModel, i: number) => {
      console.log(`   ${i + 1}. ${m.name} (${m.creator}) - II: ${m.intelligenceIndex}`);
    });

    return models;
  } catch (error) {
    console.error("❌ Error resolving coaching models:", error);
    return [];
  }
}

/**
 * Check if a model is from Google (for direct API routing)
 */
function isGoogleModel(openrouterId: string): boolean {
  return openrouterId.toLowerCase().startsWith("google/");
}

/**
 * Get the primary coaching model (first in the list)
 */
export async function getPrimaryCoachingModel(db: Firestore): Promise<CoachingModel | null> {
  const models = await getCoachingModels(db, 1);
  return models.length > 0 ? models[0] : null;
}



/**
 * Model Display Utilities
 *
 * Handles conversion between openrouterId and displayedModelID:
 *
 * - **openrouterId**: Used ONLY for OpenRouter API calls
 *   Example: "google/gemini-2.5-flash-lite-preview-09-2025"
 *
 * - **displayedModelID**: Used for EVERYTHING stored in Firestore
 *   (messages, grades) and UI
 *   Format: "Creator/AAModelName" with optional reasoning suffix
 *   Example: "Google/Gemini 2.5 Flash-Lite Preview (Sep '25) (Reasoning)"
 *   Example: "OpenAI/gpt-oss-120B (high)"
 *
 * Key Concept:
 * - A model called with different reasoning settings should be treated as
 *   separate models for grading purposes
 * - displayedModelID includes both AA model name AND reasoning suffix
 */

import {getFirestore} from "firebase-admin/firestore";

/**
 * Compute the displayed OpenRouter ID based on reasoning configuration
 *
 * This determines how the model will appear in:
 * - Model chips in the UI
 * - Leaderboard stacks
 * - Grade aggregations (modelGrades collections)
 *
 * Logic:
 * 1. If user slider = "high": ALL models show (high)
 * 2. If user slider = "default": Models requiring high reasoning show (high)
 * 3. If user slider = "low": NO models show any suffix
 *
 * @param {string} actualModelId - The actual OpenRouter model ID
 * @param {string} userReasoningEffort - User's reasoning slider setting
 * @param {string} modelReasoningRequirement - Model's default reasoning req
 * @return {string} The displayed model ID (may include suffix)
 */
export function computeDisplayedOpenrouterId(
  actualModelId: string,
  userReasoningEffort: "default" | "low" | "high" = "default",
  modelReasoningRequirement?: "low" | "high"
): string {
  // User explicitly requests high reasoning for all models
  if (userReasoningEffort === "high") {
    return `${actualModelId} (high)`;
  }

  // User explicitly requests low reasoning - strip all suffixes
  if (userReasoningEffort === "low") {
    return actualModelId;
  }

  // User at default - show (high) only for models that require it
  if (userReasoningEffort === "default" &&
      modelReasoningRequirement === "high") {
    return `${actualModelId} (high)`;
  }

  // Default case - no suffix
  return actualModelId;
}

/**
 * Extract the actual OpenRouter ID from a displayed ID
 * Strips any reasoning suffixes to get the base model ID for API calls
 *
 * @param {string} displayedModelId - The displayed model ID
 * @return {string} The actual OpenRouter model ID
 */
export function extractActualModelId(displayedModelId: string): string {
  // Remove " (high)" or " (low)" suffix if present
  return displayedModelId.replace(/\s+\((high|low)\)$/i, "");
}

/**
 * Check if a displayed model ID has a reasoning suffix
 *
 * @param {string} displayedModelId - The displayed model ID
 * @return {boolean} True if the ID has a reasoning suffix
 */
export function hasReasoningSuffix(displayedModelId: string): boolean {
  return /\s+\((high|low)\)$/i.test(displayedModelId);
}

/**
 * Extract reasoning effort from a displayed model ID
 *
 * @param {string} displayedModelId - The displayed model ID
 * @return {string|undefined} The reasoning effort indicated by the suffix
 */
export function extractReasoningFromDisplayId(
  displayedModelId: string
): "high" | "low" | undefined {
  const match = displayedModelId.match(/\s+\((high|low)\)$/i);
  if (match) {
    return match[1].toLowerCase() as "high" | "low";
  }
  return undefined;
}

/**
 * Extract creator prefix from a model ID (displayed or actual)
 * Examples:
 * - "openai/gpt-4" → "openai"
 * - "openai/gpt-oss-120b (high)" → "openai"
 * - "google/gemini-2.5-flash" → "google"
 * - "anthropic/claude-3-5-sonnet" → "anthropic"
 * - "ionoff" → "ionoff" (special case for synthesis)
 *
 * @param {string} modelId - The model ID (displayed or actual)
 * @return {string} The creator prefix
 */
export function extractCreatorPrefix(modelId: string): string {
  // Remove reasoning suffix if present
  const actualId = extractActualModelId(modelId);

  // Special case: ionoff is both model ID and creator
  if (actualId === "ionoff") {
    return "ionoff";
  }

  // Special case: ionoff synthesis variants
  // (ionoff_plain, ionoff_a_final, etc.)
  // should all map to creator "ionoff" for creator-level aggregation
  if (actualId.startsWith("ionoff_")) {
    return "ionoff";
  }

  // Split by "/" and take first part
  const parts = actualId.split("/");
  if (parts.length > 0 && parts[0]) {
    return parts[0].toLowerCase();
  }

  // Fallback to "unknown" if no "/" found
  return "unknown";
}

/**
 * In-memory cache for model mappings (openrouterId → displayedModelID)
 */
let modelCache: Map<string, {
  openrouterId: string;
  displayedModelID: string;
  creator: string;
  aaModelName: string;
  defaultReasoningEffort?: "low" | "high";
}> | null = null;

let cacheInitialized = false;

/**
 * Initialize model cache from Firestore system/modelLists
 */
async function initializeModelCache(): Promise<void> {
  if (cacheInitialized) return;

  try {
    const db = getFirestore();
    const modelListsRef = db.collection("system").doc("modelLists");
    const modelListsSnap = await modelListsRef.get();

    if (!modelListsSnap.exists) {
      console.warn("⚠️ system/modelLists not found");
      modelCache = new Map();
      cacheInitialized = true;
      return;
    }

    const data = modelListsSnap.data();
    const cache = new Map();

    // Process all priority lists
    const lists = [
      "top",
      "speedy",
      "balanced",
      "cheap",
      "free",
      "freeUnified",
      "balancedFree",
    ];

    for (const listName of lists) {
      const listData = data?.[listName];
      if (!listData?.models || !Array.isArray(listData.models)) continue;

      for (const model of listData.models) {
        if (!model.openrouterId || !model.name) continue;

        const openrouterId = model.openrouterId;
        const key = openrouterId.toLowerCase();

        // Skip if already cached (first occurrence wins)
        if (cache.has(key)) continue;

        // Extract creator from openrouterId (lowercase)
        const creator = openrouterId.split("/")[0] || "";

        // AA model name from 'name' field (lowercase)
        const aaModelName = model.name.toLowerCase();

        // Build displayedModelID: "creator/aa model name" (lowercase)
        const displayedModelID = `${creator}/${aaModelName}`;

        cache.set(key, {
          openrouterId,
          displayedModelID,
          creator,
          aaModelName,
          defaultReasoningEffort: model.defaultReasoningEffort,
        });
      }
    }

    modelCache = cache;
    cacheInitialized = true;

    console.log(`✅ Model ID cache initialized with ${cache.size} models`);
  } catch (error) {
    console.error("❌ Failed to initialize model cache:", error);
    modelCache = new Map();
    cacheInitialized = true;
  }
}

/**
 * Get displayedModelID from openrouterId
 * INCLUDES reasoning suffix if specified
 * Returns openrouterId if not found in cache
 * @param {string} openrouterId - The OpenRouter model ID
 * @param {string} reasoningEffort - Optional reasoning effort level
 * @return {Promise<string>} The displayed model ID
 */
export async function getDisplayedModelID(
  openrouterId: string,
  reasoningEffort?: "default" | "low" | "high"
): Promise<string> {
  if (!openrouterId) return "";

  await initializeModelCache();

  // Clean openrouterId (no reasoning suffix)
  const cleanId = openrouterId.replace(
    /\s*\((high|low|medium|default)\)\s*$/,
    ""
  );
  const key = cleanId.toLowerCase();

  const cached = modelCache?.get(key);
  if (cached) {
    let displayedId = cached.displayedModelID;

    // Add reasoning suffix if model has defaultReasoningEffort
    if (reasoningEffort && reasoningEffort !== "default" &&
        cached.defaultReasoningEffort === reasoningEffort) {
      displayedId = `${displayedId} (${reasoningEffort})`;
    }

    return displayedId;
  }

  // Fallback: Custom models not in system/modelLists
  // Keep openrouterId exactly as-is (already lowercase)
  return cleanId;
}

/**
 * Get openrouterId from displayedModelID (strips reasoning suffix first)
 * @param {string} displayedModelID - The displayed model ID
 * @return {Promise<string|null>} The OpenRouter ID or null if not found
 */
export async function getOpenrouterIdFromDisplayed(
  displayedModelID: string
): Promise<string | null> {
  if (!displayedModelID) return null;

  await initializeModelCache();

  // Strip reasoning suffix if present
  const baseDisplayedId = displayedModelID.replace(
    /\s*\((high|low|medium|default)\)\s*$/,
    ""
  );

  // Search cache for matching displayedModelID
  for (const data of modelCache?.values() || []) {
    if (data.displayedModelID === baseDisplayedId) {
      return data.openrouterId;
    }
  }

  return null;
}


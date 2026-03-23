/**
 * Coaching Orchestrator
 *
 * Generates personalized coaching pointers for ionoff users.
 * Called in parallel with main prompt processing when user sends a message.
 */

import {Firestore, FieldValue} from "firebase-admin/firestore";
import {aggregateGoals, formatCompletedGoals, formatPendingGoals} from "./goalAggregator";
import {getCoachingModels, CoachingModel} from "./coachingModelResolver";
import {callGeminiWithFallback, GeminiCallOptions} from "../geminiCallService";

export interface CoachingRequest {
  userId: string;
  conversationId: string;
  triggerPromptId: string;
  currentPromptContent: string;
  deviceType: "desktop" | "mobile";
}

export interface ApiMetadata {
  endpoint: string;
  model: string;
  provider: string;
  temperature: number;
  maxOutputTokens: number | null; // null = no limit applied (using model default)
  costUSD: number;
  timestamp: string;
}

export interface CoachingResponse {
  success: boolean;
  pointer?: string;
  coachingId?: string;
  modelUsed?: string;
  costUSD?: number;
  fullPrompt?: string;
  apiMetadata?: ApiMetadata;
  error?: string;
}

interface CoachingConfig {
  evergreens: string[];
  coachingMaxPrompts: number;
  coachingEnabled: boolean;
  coachingPrompt: string;
}

interface ConversationHistory {
  title: string;
  conversationId: string;
  prompts: Array<{
    content: string;
    timestamp: Date;
  }>;
}

/**
 * Fetch coaching configuration from Firestore
 */
async function getCoachingConfig(db: Firestore): Promise<CoachingConfig | null> {
  try {
    const configDoc = await db.collection("system").doc("config").get();
    const data = configDoc.data();

    if (!data) {
      console.warn("⚠️ No system config found");
      return null;
    }

    return {
      evergreens: data.evergreens || [],
      coachingMaxPrompts: data.coachingMaxPrompts || 100,
      coachingEnabled: data.coachingEnabled !== false,
      coachingPrompt: data.coachingPrompt || "",
    };
  } catch (error) {
    console.error("❌ Error fetching coaching config:", error);
    return null;
  }
}

/**
 * Check if coaching is enabled for a user
 */
async function isCoachingEnabledForUser(
  userId: string,
  db: Firestore,
  globalEnabled: boolean
): Promise<boolean> {
  if (!globalEnabled) return false;

  try {
    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    // Default to enabled if not explicitly set
    return userData?.coachingEnabled !== false;
  } catch (error) {
    console.error("❌ Error checking user coaching preference:", error);
    return true; // Default to enabled
  }
}

/**
 * Fetch coaching history for a user
 */
async function getCoachingHistory(
  userId: string,
  db: Firestore,
  limit = 50
): Promise<Array<{ pointer: string; timestamp: Date }>> {
  try {
    const historyRef = db
      .collection("users")
      .doc(userId)
      .collection("coachingHistory");

    const snapshot = await historyRef
      .orderBy("timestamp", "desc")
      .limit(limit)
      .get();

    // Return in chronological order (oldest first)
    return snapshot.docs
      .map((doc) => {
        const data = doc.data();
        return {
          pointer: data.pointer,
          timestamp: data.timestamp?.toDate() || new Date(),
        };
      })
      .reverse();
  } catch (error) {
    console.error("❌ Error fetching coaching history:", error);
    return [];
  }
}

/**
 * Fetch user's conversation history
 */
async function getUserConversationHistory(
  userId: string,
  db: Firestore,
  maxPrompts: number
): Promise<ConversationHistory[]> {
  try {
    // Fetch user's conversations, most recent first
    const conversationsRef = db.collection("conversations");
    const conversationsQuery = conversationsRef
      .where("userId", "==", userId)
      .where("active", "!=", false)
      .orderBy("active", "desc")
      .orderBy("lastUpdatedAt", "desc")
      .limit(50); // Fetch more than needed, will trim by prompt count

    const conversationsSnapshot = await conversationsQuery.get();

    const history: ConversationHistory[] = [];
    let promptCount = 0;

    for (const convDoc of conversationsSnapshot.docs) {
      if (promptCount >= maxPrompts) break;

      const convData = convDoc.data();

      // Skip right2Bforgotten conversations
      if (convData.title === "right2Bforgotten") continue;

      // Fetch user messages for this conversation
      const messagesRef = convDoc.ref.collection("messages");
      const messagesQuery = messagesRef
        .where("role", "==", "user")
        .orderBy("timestamp", "asc");

      const messagesSnapshot = await messagesQuery.get();

      const prompts = messagesSnapshot.docs
        .slice(0, maxPrompts - promptCount)
        .map((msgDoc) => {
          const msgData = msgDoc.data();
          return {
            content: msgData.content || "",
            timestamp: msgData.timestamp?.toDate() || new Date(),
          };
        });

      if (prompts.length > 0) {
        history.push({
          title: convData.title || "Untitled",
          conversationId: convDoc.id,
          prompts,
        });
        promptCount += prompts.length;
      }
    }

    // Return in chronological order (oldest first)
    return history.reverse();
  } catch (error) {
    console.error("❌ Error fetching conversation history:", error);
    return [];
  }
}

/**
 * Format conversation history for the prompt
 */
function formatConversationHistory(history: ConversationHistory[]): string {
  if (history.length === 0) {
    return "(no conversation history)";
  }

  return history
    .map((conv) => {
      const promptLines = conv.prompts
        .map((p) => `  - [${p.timestamp.toISOString()}] ${truncateText(p.content, 200)}`)
        .join("\n");
      return `### ${conv.title}\n${promptLines}`;
    })
    .join("\n\n");
}

/**
 * Format coaching history for the prompt
 */
function formatCoachingHistory(
  history: Array<{ pointer: string; timestamp: Date }>
): string {
  if (history.length === 0) {
    return "(no coaching history)";
  }

  return history
    .map((h) => `- [${h.timestamp.toISOString()}] ${h.pointer}`)
    .join("\n");
}

/**
 * Format evergreens for the prompt
 */
function formatEvergreens(evergreens: string[]): string {
  if (evergreens.length === 0) {
    return "(none defined)";
  }

  return evergreens
    .map((eg, i) => `${i + 1}. ${eg}`)
    .join("\n");
}

/**
 * Truncate text to a maximum length
 */
function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength - 3) + "...";
}

/**
 * Build the complete coaching prompt
 */
function buildCoachingPrompt(
  template: string,
  goalsCompleted: string,
  goalsPending: string,
  evergreens: string,
  coachingHistory: string,
  conversationHistory: string,
  deviceType: string
): string {
  return template
    .replace("{goalsCompleted}", goalsCompleted)
    .replace("{goalsPending}", goalsPending)
    .replace("{evergreens}", evergreens)
    .replace("{coachingHistory}", coachingHistory)
    .replace("{conversationHistory}", conversationHistory)
    .replace("{deviceType}", deviceType);
}

/**
 * Save coaching result to history
 */
async function saveCoachingHistory(
  userId: string,
  db: Firestore,
  pointer: string,
  triggerPromptId: string,
  conversationId: string,
  goalsCompleted: string[],
  goalsPending: string[],
  modelUsed: string,
  costUSD: number,
  fullPrompt: string,
  apiMetadata: ApiMetadata
): Promise<string> {
  const historyRef = db
    .collection("users")
    .doc(userId)
    .collection("coachingHistory");

  const docRef = await historyRef.add({
    pointer,
    timestamp: FieldValue.serverTimestamp(),
    triggerPromptId,
    conversationId,
    goalsCompleted,
    goalsPending,
    modelUsed,
    costUSD,
    fullPrompt,
    apiMetadata,
  });

  return docRef.id;
}

interface CoachingModelResult {
  content: string;
  modelUsed: string;
  costUSD: number;
  provider: string;
  endpoint: string;
  temperature: number;
  maxOutputTokens: number | null; // null = no limit applied (using Gemini default)
}

/**
 * Call the coaching model with fallback
 */
async function callCoachingModel(
  prompt: string,
  models: CoachingModel[],
  googleApiKey: string,
  openRouterApiKey: string
): Promise<CoachingModelResult | null> {
  const TEMPERATURE = 0.7;
  // No maxOutputTokens limit - let Gemini 3 use default (up to 64k)
  // Coaching naturally produces short responses (1 sentence)
  // Artificial caps can interfere with Gemini 3's internal reasoning

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    console.log(`🤖 Trying coaching model ${i + 1}/${models.length}: ${model.name}`);

    try {
      const options: GeminiCallOptions = {
        prompt,
        temperature: TEMPERATURE,
        // maxOutputTokens omitted - use Gemini 3 default for full reasoning depth
        isCollabogradeRelated: false,
        debugLabel: "coaching",
        googleApiKey,
        openRouterApiKey,
        skipFirestoreLogging: true,
        // Always pass the selected model so geminiCallService uses it
        userSelectedModel: model.openrouterId,
      };

      const result = await callGeminiWithFallback(options);

      if (result.success && result.content) {
        // Clean up the response - remove quotes, extra whitespace
        let content = result.content.trim();
        if (content.startsWith("\"") && content.endsWith("\"")) {
          content = content.slice(1, -1);
        }
        if (content.startsWith("'") && content.endsWith("'")) {
          content = content.slice(1, -1);
        }

        // Determine endpoint based on provider
        const provider = result.provider || "Unknown";
        const endpoint = provider === "Gemini API" ?
          `https://generativelanguage.googleapis.com/v1beta/models/${model.name}:generateContent` :
          "https://openrouter.ai/api/v1/chat/completions";

        return {
          content,
          modelUsed: result.modelUsed || model.name,
          costUSD: result.costUSD || 0,
          provider,
          endpoint,
          temperature: TEMPERATURE,
          maxOutputTokens: null, // No limit applied - using Gemini default
        };
      }

      console.warn(`⚠️ Model ${model.name} failed, trying next...`);
    } catch (error) {
      console.error(`❌ Error calling model ${model.name}:`, error);
    }
  }

  return null;
}

/**
 * Main coaching generation function
 */
export async function generateCoaching(
  request: CoachingRequest,
  db: Firestore,
  googleApiKey: string,
  openRouterApiKey: string
): Promise<CoachingResponse> {
  console.log("🎯 Starting coaching generation...");
  console.log(`   User: ${request.userId}`);
  console.log(`   Conversation: ${request.conversationId}`);
  console.log(`   Device: ${request.deviceType}`);

  try {
    // 1. Fetch coaching config
    const config = await getCoachingConfig(db);
    if (!config) {
      return {success: false, error: "Coaching config not found"};
    }

    if (!config.coachingEnabled) {
      return {success: false, error: "Coaching globally disabled"};
    }

    if (!config.coachingPrompt) {
      return {success: false, error: "Coaching prompt template not configured"};
    }

    // 2. Check if coaching is enabled for this user
    const userEnabled = await isCoachingEnabledForUser(
      request.userId,
      db,
      config.coachingEnabled
    );

    if (!userEnabled) {
      return {success: false, error: "Coaching disabled for user"};
    }

    // 3. Gather all data in parallel
    const [goals, coachingHistory, conversationHistory, models] = await Promise.all([
      aggregateGoals(request.userId, db),
      getCoachingHistory(request.userId, db),
      getUserConversationHistory(request.userId, db, config.coachingMaxPrompts),
      getCoachingModels(db),
    ]);

    // 4. Format data for prompt
    // Completed goals: semantic format showing understanding/achievement
    // Pending goals: structured format with intro text and full descriptions
    const goalsCompletedStr = formatCompletedGoals(goals.completed);
    const goalsPendingStr = formatPendingGoals(goals.pending);
    const evergreensStr = formatEvergreens(config.evergreens);
    const coachingHistoryStr = formatCoachingHistory(coachingHistory);
    const conversationHistoryStr = formatConversationHistory(conversationHistory);

    // 5. Build the complete prompt
    const fullPrompt = buildCoachingPrompt(
      config.coachingPrompt,
      goalsCompletedStr,
      goalsPendingStr,
      evergreensStr,
      coachingHistoryStr,
      conversationHistoryStr,
      request.deviceType
    );

    console.log(`📝 Built coaching prompt (${fullPrompt.length} chars)`);

    // 6. Call the model
    if (models.length === 0) {
      return {success: false, error: "No coaching models available"};
    }

    const result = await callCoachingModel(
      fullPrompt,
      models,
      googleApiKey,
      openRouterApiKey
    );

    if (!result) {
      return {success: false, error: "All coaching models failed"};
    }

    console.log(`✅ Coaching generated: "${truncateText(result.content, 50)}"`);

    // 7. Build API metadata
    const apiMetadata: ApiMetadata = {
      endpoint: result.endpoint,
      model: result.modelUsed,
      provider: result.provider,
      temperature: result.temperature,
      maxOutputTokens: result.maxOutputTokens,
      costUSD: result.costUSD,
      timestamp: new Date().toISOString(),
    };

    // 8. Save to history
    const coachingId = await saveCoachingHistory(
      request.userId,
      db,
      result.content,
      request.triggerPromptId,
      request.conversationId,
      goals.completed.map((g) => g.id),
      goals.pending.map((g) => g.id),
      result.modelUsed,
      result.costUSD,
      fullPrompt,
      apiMetadata
    );

    return {
      success: true,
      pointer: result.content,
      coachingId,
      modelUsed: result.modelUsed,
      costUSD: result.costUSD,
      fullPrompt,
      apiMetadata,
    };
  } catch (error) {
    console.error("❌ Error generating coaching:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}



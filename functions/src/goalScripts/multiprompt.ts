/**
 * Multiprompt Goal Script
 *
 * Checks if the user has had a multi-turn conversation (2+ user prompts)
 * in the last 7 days.
 *
 * Multi-turn conversations are a reliable sign of a more engaged AI chatbot user.
 *
 * Criteria:
 * - Conversation must be owned by the user (userId === currentUserId)
 * - Conversation must not be inactive (active !== false)
 * - Conversation must not be deleted via Right2Privacy (title !== 'right2Bforgotten')
 * - Conversation must have been created in the last 7 days
 * - Conversation must have 2+ user messages (role === 'user')
 */

import {Firestore} from "firebase-admin/firestore";
import {GoalResult} from "./types";

/** How many days back to look for multi-prompt conversations */
const LOOKBACK_DAYS = 7;

/** Minimum number of user prompts to count as multi-turn */
const MIN_USER_PROMPTS = 2;

/**
 * Check if user has recorded a conversation with more than one prompt
 * in the last 7 days.
 */
export async function multipromptGoalScript(
  userId: string,
  db: Firestore
): Promise<GoalResult> {
  try {
    // Calculate the date threshold (7 days ago)
    const now = new Date();
    const lookbackDate = new Date(now.getTime() - (LOOKBACK_DAYS * 24 * 60 * 60 * 1000));

    console.log(`🎯 Checking multiprompt goal for user: ${userId}`);
    console.log(`   Looking back to: ${lookbackDate.toISOString()}`);

    // Query conversations for this user in the last 7 days
    // Note: We can't combine multiple inequality filters in Firestore,
    // so we filter active and title checks in code
    const conversationsRef = db.collection("conversations");
    const conversationsQuery = conversationsRef
      .where("userId", "==", userId)
      .where("createdAt", ">=", lookbackDate)
      .orderBy("createdAt", "desc");

    const conversationsSnapshot = await conversationsQuery.get();

    console.log(`   Found ${conversationsSnapshot.size} conversations in time range`);

    // Check each conversation for multi-turn criteria
    for (const conversationDoc of conversationsSnapshot.docs) {
      const conversationData = conversationDoc.data();

      // Skip inactive conversations
      if (conversationData.active === false) {
        console.log(`   ⏭️ Skipping inactive conversation: ${conversationDoc.id}`);
        continue;
      }

      // Skip Right2Bforgotten conversations
      if (conversationData.title === "right2Bforgotten") {
        console.log(`   ⏭️ Skipping right2Bforgotten conversation: ${conversationDoc.id}`);
        continue;
      }

      // Count user messages in this conversation
      const messagesRef = conversationDoc.ref.collection("messages");
      const userMessagesQuery = messagesRef.where("role", "==", "user");
      const userMessagesSnapshot = await userMessagesQuery.get();

      const userMessageCount = userMessagesSnapshot.size;
      console.log(`   📝 Conversation ${conversationDoc.id}: ${userMessageCount} user prompts`);

      // Check if this conversation has enough user prompts
      if (userMessageCount >= MIN_USER_PROMPTS) {
        console.log(`   ✅ GOAL_COMPLETE: Found multi-turn conversation with ${userMessageCount} prompts`);
        return "GOAL_COMPLETE";
      }
    }

    console.log(`   ⏳ GOAL_PENDING: No multi-turn conversations found in the last ${LOOKBACK_DAYS} days`);
    return "GOAL_PENDING";
  } catch (error) {
    console.error("❌ Error checking multiprompt goal:", error);
    // On error, default to pending (don't block coaching)
    return "GOAL_PENDING";
  }
}

export default multipromptGoalScript;

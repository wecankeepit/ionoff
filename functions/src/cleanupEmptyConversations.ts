import * as logger from "firebase-functions/logger";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {getFirestore, FieldValue} from "firebase-admin/firestore";

/**
 * Cleanup empty "New Conversation" placeholders
 * Runs every 15 minutes to remove conversations with no messages
 *
 * These empty conversations are created when:
 * - Playwright test browsers close before message is written
 * - User creates conversation but navigates away before sending
 * - Any other case where conversation doc exists but no messages
 */
export const cleanupEmptyConversations = onSchedule(
  {
    schedule: "every 15 minutes",
    timeZone: "America/New_York",
    memory: "256MiB",
  },
  async () => {
    const db = getFirestore();
    logger.info("🧹 Starting cleanup of empty conversations");

    try {
      // Find conversations older than 5 minutes with no messages
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

      // Only by date, newest first: together with `active` the search would
      // need an index that isn't there, and every run failed (until
      // 26 December 2026)
      const conversationsSnapshot = await db
        .collection("conversations")
        .where("createdAt", "<", fiveMinutesAgo)
        .where("createdAt", ">", twoDaysAgo)
        .orderBy("createdAt", "desc")
        .limit(300)
        .get();

      logger.info(
        `Found ${conversationsSnapshot.size} conversations between 5 minutes and 2 days old`
      );

      const emptyConversations: string[] = [];

      // Check each conversation for messages
      for (const doc of conversationsSnapshot.docs) {
        if (doc.get("active") !== true) continue;
        const messagesSnapshot = await doc.ref
          .collection("messages")
          .limit(1)
          .get();

        if (messagesSnapshot.empty) {
          emptyConversations.push(doc.id);
        }
      }

      logger.info(`Found ${emptyConversations.length} empty conversations`);

      if (emptyConversations.length === 0) {
        logger.info("✅ No empty conversations to clean up");
        return;
      }

      // Mark empty conversations as inactive instead of deleting
      // This preserves them for debugging but removes from active list
      const batch = db.batch();

      for (const conversationId of emptyConversations) {
        const conversationRef = db
          .collection("conversations")
          .doc(conversationId);
        batch.update(conversationRef, {
          active: false,
          cleanedUpAt: FieldValue.serverTimestamp(),
          cleanupReason: "empty_conversation",
        });
      }

      await batch.commit();

      const countMsg = `✅ Marked ${emptyConversations.length} empty ` +
        "conversations as inactive";
      logger.info(countMsg);
      logger.info(
        `   Conversation IDs: ${emptyConversations.join(", ")}`
      );
    } catch (error) {
      logger.error("❌ Cleanup failed:", error);
      throw error;
    }
  }
);


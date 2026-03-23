/**
 * History Cleanup - Scheduled function to delete old balance
 * history. Runs daily to prevent unbounded growth of history
 * collection
 */

import * as admin from "firebase-admin";

const HISTORY_RETENTION_DAYS = 7;

/**
 * Clean up old balance history snapshots
 * Deletes history documents older than HISTORY_RETENTION_DAYS
 *
 * This function should be scheduled to run daily
 * @return {Promise<object>} Cleanup summary
 */
export async function cleanupOldHistory(): Promise<{
  deletedCount: number;
  oldestKept: string | null;
}> {
  const db = admin.firestore();

  // Calculate cutoff date
  const cutoffTime = admin.firestore.Timestamp.fromMillis(
    Date.now() - (HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  );

  const cutoffMsg = "Cleaning up balance history older than ";
  console.log(cutoffMsg + cutoffTime.toDate().toISOString());

  // Query old history documents
  const oldHistorySnapshot = await db
    .collection("system/accounting/history")
    .where("timestamp", "<", cutoffTime)
    .get();

  if (oldHistorySnapshot.empty) {
    console.log("No old history documents to clean up");
    return {deletedCount: 0, oldestKept: null};
  }

  // Delete in batches (Firestore batch limit is 500)
  const batchSize = 500;
  let deletedCount = 0;

  for (let i = 0; i < oldHistorySnapshot.docs.length; i += batchSize) {
    const batch = db.batch();
    const batchDocs = oldHistorySnapshot.docs.slice(i, i + batchSize);

    batchDocs.forEach((doc) => {
      batch.delete(doc.ref);
    });

    await batch.commit();
    deletedCount += batchDocs.length;

    const batchMsg = `Deleted batch of ${batchDocs.length}`;
    console.log(batchMsg + ` history documents (total: ${deletedCount})`);
  }

  // Find the oldest remaining document
  const oldestSnapshot = await db
    .collection("system/accounting/history")
    .orderBy("timestamp", "asc")
    .limit(1)
    .get();

  const oldestKept = oldestSnapshot.empty ?
    null :
    oldestSnapshot.docs[0].id;

  const completeMsg = `✅ Cleanup complete: ${deletedCount}`;
  console.log(completeMsg + " old history documents deleted");
  if (oldestKept) {
    console.log(`   Oldest kept: ${oldestKept}`);
  }

  return {deletedCount, oldestKept};
}


/**
 * Account Linking - Migrates anonymous user data to email-authenticated user
 *
 * When a user with an anonymous account signs in with email, this service
 * migrates their data (conversations, contributions, OpenRouter keys, etc.)
 * from the anonymous UID to the email-based UID.
 */

import * as admin from "firebase-admin";

interface LinkAccountResult {
  success: boolean;
  migratedCollections: string[];
  message: string;
}

/**
 * Link an anonymous user's data to an email-authenticated user
 *
 * This is called when:
 * 1. User was anonymous, clicked magic link, now has email auth
 * 2. User is on a new device, signs in with email, had data under different anonymous UID
 *
 * @param anonymousUid - The old anonymous user ID
 * @param emailUid - The new email-authenticated user ID
 * @param email - The user's email address
 */
export async function linkAnonymousToEmailAccount(
  anonymousUid: string,
  emailUid: string,
  email: string
): Promise<LinkAccountResult> {
  console.log(`🔗 Linking anonymous account ${anonymousUid} to email account ${emailUid} (${email})`);

  const db = admin.firestore();
  const migratedCollections: string[] = [];

  // If the UIDs are the same, nothing to migrate
  if (anonymousUid === emailUid) {
    return {
      success: true,
      migratedCollections: [],
      message: "Same UID - no migration needed",
    };
  }

  try {
    // 1. Migrate user document
    const anonymousUserRef = db.doc(`users/${anonymousUid}`);
    const emailUserRef = db.doc(`users/${emailUid}`);

    const anonymousUserDoc = await anonymousUserRef.get();
    if (anonymousUserDoc.exists) {
      const userData = anonymousUserDoc.data();
      // Merge with existing email user data if any
      const emailUserDoc = await emailUserRef.get();
      if (emailUserDoc.exists) {
        // Merge - email user takes precedence for conflicts
        await emailUserRef.update({
          ...userData,
          ...emailUserDoc.data(),
          linkedAnonymousUids: admin.firestore.FieldValue.arrayUnion(anonymousUid),
          email,
          updatedAt: admin.firestore.Timestamp.now(),
        });
      } else {
        await emailUserRef.set({
          ...userData,
          linkedAnonymousUids: [anonymousUid],
          email,
          updatedAt: admin.firestore.Timestamp.now(),
        });
      }
      migratedCollections.push("users");
    }

    // 2. Migrate conversations
    const conversationsQuery = await db
      .collection("conversations")
      .where("userId", "==", anonymousUid)
      .get();

    if (!conversationsQuery.empty) {
      const batch = db.batch();
      for (const doc of conversationsQuery.docs) {
        batch.update(doc.ref, {
          userId: emailUid,
          previousUserId: anonymousUid,
          migratedAt: admin.firestore.Timestamp.now(),
        });
      }
      await batch.commit();
      migratedCollections.push(`conversations (${conversationsQuery.size})`);
    }

    // 3. Migrate user accounting stats
    const anonStatsRef = db.doc(`users/${anonymousUid}/accounting/stats`);
    const emailStatsRef = db.doc(`users/${emailUid}/accounting/stats`);

    const anonStatsDoc = await anonStatsRef.get();
    if (anonStatsDoc.exists) {
      const anonStats = anonStatsDoc.data()!;
      const emailStatsDoc = await emailStatsRef.get();

      if (emailStatsDoc.exists) {
        // Merge stats - sum up contributions and costs
        const emailStats = emailStatsDoc.data()!;
        await emailStatsRef.update({
          totalContributions: (emailStats.totalContributions || 0) + (anonStats.totalContributions || 0),
          contributionCount: (emailStats.contributionCount || 0) + (anonStats.contributionCount || 0),
          totalCosts: (emailStats.totalCosts || 0) + (anonStats.totalCosts || 0),
          impact: ((emailStats.totalContributions || 0) + (anonStats.totalContributions || 0)) -
                  ((emailStats.totalCosts || 0) + (anonStats.totalCosts || 0)),
          lastCostUpdate: admin.firestore.Timestamp.now(),
        });
      } else {
        await emailStatsRef.set(anonStats);
      }
      migratedCollections.push("accounting/stats");
    }

    // 4. Migrate contributions
    const anonContribsQuery = await db
      .collection(`users/${anonymousUid}/contributions`)
      .get();

    if (!anonContribsQuery.empty) {
      const batch = db.batch();
      for (const doc of anonContribsQuery.docs) {
        const newRef = db.doc(`users/${emailUid}/contributions/${doc.id}`);
        batch.set(newRef, {
          ...doc.data(),
          originalUserId: anonymousUid,
        });
      }
      await batch.commit();
      migratedCollections.push(`contributions (${anonContribsQuery.size})`);
    }

    // 5. Migrate OpenRouter key info (if exists)
    const anonKeyRef = db.doc(`users/${anonymousUid}/openRouter/keyInfo`);
    const emailKeyRef = db.doc(`users/${emailUid}/openRouter/keyInfo`);

    const anonKeyDoc = await anonKeyRef.get();
    if (anonKeyDoc.exists) {
      const emailKeyDoc = await emailKeyRef.get();
      if (!emailKeyDoc.exists) {
        // Only migrate if email user doesn't have a key
        await emailKeyRef.set(anonKeyDoc.data()!);
        migratedCollections.push("openRouter/keyInfo");
      }
      // If email user already has a key, we keep that one
      // (they may have contributed from a different device)
    }

    // 6. Update contribution logs in system/accounting to reference new UID
    const systemContribsQuery = await db
      .collection("system/accounting/contributions")
      .where("userId", "==", anonymousUid)
      .get();

    if (!systemContribsQuery.empty) {
      const batch = db.batch();
      for (const doc of systemContribsQuery.docs) {
        batch.update(doc.ref, {
          userId: emailUid,
          previousUserId: anonymousUid,
        });
      }
      await batch.commit();
      migratedCollections.push(`system/contributions (${systemContribsQuery.size})`);
    }

    // 7. Record the link in a dedicated collection for audit
    await db.collection("accountLinks").add({
      anonymousUid,
      emailUid,
      email,
      linkedAt: admin.firestore.Timestamp.now(),
      migratedCollections,
    });

    console.log(`✅ Account linking complete: ${migratedCollections.join(", ")}`);

    return {
      success: true,
      migratedCollections,
      message: `Successfully linked account. Migrated: ${migratedCollections.join(", ")}`,
    };
  } catch (error: any) {
    console.error("❌ Account linking failed:", error);
    return {
      success: false,
      migratedCollections,
      message: `Account linking failed: ${error.message}`,
    };
  }
}

/**
 * Check if an email has any linked anonymous accounts
 * Useful for debugging and admin purposes
 */
export async function getLinkedAccounts(email: string): Promise<string[]> {
  const db = admin.firestore();

  const linksQuery = await db
    .collection("accountLinks")
    .where("email", "==", email)
    .get();

  return linksQuery.docs.map((doc) => doc.data().anonymousUid);
}

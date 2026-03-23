/**
 * Grade Rankings Loader - Single Source of Truth
 *
 * Loads K3 rankings from Firestore majorityJudgmentWords collection
 * This is the ONLY place rankings should be defined
 */

import {getFirestore} from "firebase-admin/firestore";

/** K3 rankings cache (loaded once at function cold start) */
let cachedRankings: Record<string, number> | null = null;

/**
 * Load K3 rankings from Firestore majorityJudgmentWords collection
 * Results are cached for the lifetime of the function instance
 *
 * @return {Promise<Record<string, number>>} Rankings map (grade->K3)
 */
export async function getGradeRankings(): Promise<Record<string, number>> {
  if (cachedRankings) {
    return cachedRankings;
  }

  try {
    const db = getFirestore();
    const snapshot = await db.collection("majorityJudgmentWords").get();

    if (snapshot.empty) {
      console.warn(
        "⚠️ majorityJudgmentWords collection is empty, using fallback"
      );
      return getFallbackRankings();
    }

    const rankings: Record<string, number> = {};

    snapshot.forEach((doc) => {
      const data = doc.data();
      const k1 = data.k1 || data.grade; // Support legacy field name
      const k3 = data.k3 || data.rank || 9; // Support legacy field name

      if (k1) {
        rankings[k1] = k3;
      }
    });

    console.log("✅ Loaded K3 rankings from Firestore", {
      count: Object.keys(rankings).length,
      rankings,
    });

    cachedRankings = rankings;
    return cachedRankings;
  } catch (error) {
    console.error("❌ Error loading K3 rankings from Firestore:", error);
    return getFallbackRankings();
  }
}

/**
 * Fallback rankings if Firestore load fails
 * Should match the current majorityJudgmentWords collection
 * @return {Record<string, number>} Fallback rankings map
 */
function getFallbackRankings(): Record<string, number> {
  const rankings: Record<string, number> = {
    "A": 1, "A/B": 2, "A/C": 3, "B": 4, "A/D": 5,
    "B/C": 6, "A/F": 7, "B/D": 8, "C": 9, "B/F": 10,
    "C/D": 11, "C/F": 12, "D": 13, "D/F": 14, "F": 15,
  };

  console.warn("⚠️ Using fallback K3 rankings (Firestore unavailable)");
  return rankings;
}

/**
 * Clear cache (useful for testing)
 */
export function clearGradeRankingsCache(): void {
  cachedRankings = null;
}

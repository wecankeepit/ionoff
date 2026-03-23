/**
 * Coopital Voting System
 *
 * Implements weighted majority judgment for two cooperative ballots:
 * - tryBeforePay: max free prompts for anonymous users
 * - marginRate: percentage of AI usage pie shared among coop members
 *
 * Vote weight = voter's coopital share (proportional to cumulative AI usage).
 * Uses the same A/B/C/D/F grading scale as ionoff's collabograding,
 * with the same Balinski majority judgment algorithm for ranking candidates.
 */

import * as admin from "firebase-admin";

type BallotType = "tryBeforePay" | "marginRate";
type Grade = "A" | "B" | "C" | "D" | "F";

interface GradeCounts {
  A: number;
  B: number;
  C: number;
  D: number;
  F: number;
}

interface BallotOption {
  value: number;
  gradeCounts: GradeCounts;
  totalWeight: number;
  voterCount: number;
  addedBy: string;
  addedAt: admin.firestore.Timestamp;
}

interface VoterRecord {
  userId: string;
  coopitalShareAtVote: number;
  grades: Record<string, Grade>; // value -> grade
  votedAt: admin.firestore.Timestamp;
  updatedAt: admin.firestore.Timestamp;
}

/**
 * Weighted median: finds the grade at the midpoint of weighted counts.
 * Unlike integer-count median, this works with fractional weights.
 */
function weightedMedian(counts: GradeCounts, totalWeight: number): string {
  if (totalWeight <= 0) return "C";

  const grades: Grade[] = ["A", "B", "C", "D", "F"];
  const mid = totalWeight / 2;

  let cumulative = 0;
  for (const grade of grades) {
    cumulative += counts[grade];
    if (cumulative > mid) return grade;
  }

  return "F";
}

/**
 * Balinski-style tie-breaking for weighted counts.
 * Sequentially removes weight from median grade and recomputes.
 * Returns positive if A wins, negative if B wins, 0 for true tie.
 */
function weightedBalinskiTieBreaker(
  countsA: GradeCounts,
  countsB: GradeCounts,
  totalA: number,
  totalB: number,
): number {
  const gradeRank: Record<string, number> = {
    "A": 5, "A/B": 4.5, "B": 4, "B/C": 3.5, "C": 3,
    "C/D": 2.5, "D": 2, "D/F": 1.5, "F": 1,
  };

  const workA = {...countsA};
  const workB = {...countsB};
  let wA = totalA;
  let wB = totalB;

  const maxIter = 100;
  for (let i = 0; i < maxIter; i++) {
    const medA = weightedMedian(workA, wA);
    const medB = weightedMedian(workB, wB);

    const rankA = gradeRank[medA] || 3;
    const rankB = gradeRank[medB] || 3;

    if (rankA !== rankB) return rankA - rankB;

    // Remove a small unit of weight from the median grade of each
    const removeAmount = 0.001;
    if (workA[medA as Grade] > removeAmount) {
      workA[medA as Grade] -= removeAmount;
      wA -= removeAmount;
    }
    if (workB[medB as Grade] > removeAmount) {
      workB[medB as Grade] -= removeAmount;
      wB -= removeAmount;
    }

    if (wA <= 0 && wB <= 0) break;
  }

  return 0;
}

/**
 * Recompute majority judgment for all options in a ballot.
 * Called after every vote change.
 *
 * 1. Reads all votes for this ballot
 * 2. Fetches each voter's CURRENT coopital share (not snapshot)
 * 3. Rebuilds weighted grade counts per option
 * 4. Computes weighted median for each option
 * 5. Ranks options by median grade (Balinski tie-break)
 * 6. Updates winning value in system/accounting
 */
export async function recomputeBallotMajorityJudgment(
  ballotType: BallotType
): Promise<{winningValue: number; results: Array<{value: number; median: string}>}> {
  const db = admin.firestore();
  const ballotPath = `system/coopital/ballots/${ballotType}`;

  // Read all votes
  const votesSnapshot = await db.collection(`${ballotPath}/votes`).get();
  if (votesSnapshot.empty) {
    return {winningValue: getDefaultValue(ballotType), results: []};
  }

  // Fetch current coopital shares for all voters
  const systemDoc = await db.doc("system/accounting").get();
  const systemTotalAiUsage = systemDoc.data()?.totalAiUsage || 0;

  // Build voter weights
  const voterWeights = new Map<string, number>();
  for (const voteDoc of votesSnapshot.docs) {
    const userId = voteDoc.id;
    const userStatsDoc = await db
      .doc(`users/${userId}/accounting/stats`)
      .get();
    const userAiUsage = userStatsDoc.data()?.totalAiUsage || 0;
    const share = systemTotalAiUsage > 0 ?
      userAiUsage / systemTotalAiUsage :
      0;
    voterWeights.set(userId, share);
  }

  // Read all options
  const optionsSnapshot = await db.collection(`${ballotPath}/options`).get();
  const optionValues = optionsSnapshot.docs.map(
    (doc) => parseInt(doc.id, 10)
  );

  // Build weighted grade counts per option
  const optionCounts = new Map<number, {counts: GradeCounts; totalWeight: number}>();
  for (const value of optionValues) {
    optionCounts.set(value, {
      counts: {A: 0, B: 0, C: 0, D: 0, F: 0},
      totalWeight: 0,
    });
  }

  let totalVoteWeight = 0;
  for (const voteDoc of votesSnapshot.docs) {
    const vote = voteDoc.data() as VoterRecord;
    const weight = voterWeights.get(voteDoc.id) || 0;
    totalVoteWeight += weight;

    for (const [valueStr, grade] of Object.entries(vote.grades)) {
      const value = parseInt(valueStr, 10);
      const optionData = optionCounts.get(value);
      if (optionData && isValidGrade(grade)) {
        optionData.counts[grade] += weight;
        optionData.totalWeight += weight;
      }
    }
  }

  // Compute median for each option
  const results: Array<{value: number; median: string; counts: GradeCounts; totalWeight: number}> = [];
  for (const [value, data] of optionCounts.entries()) {
    const median = weightedMedian(data.counts, data.totalWeight);
    results.push({value, median, counts: data.counts, totalWeight: data.totalWeight});
  }

  // Rank: highest median wins. Tie-break with Balinski.
  const gradeRank: Record<string, number> = {
    A: 5, B: 4, C: 3, D: 2, F: 1,
  };
  results.sort((a, b) => {
    const rankDiff = (gradeRank[b.median] || 3) - (gradeRank[a.median] || 3);
    if (rankDiff !== 0) return rankDiff;
    return weightedBalinskiTieBreaker(b.counts, a.counts, b.totalWeight, a.totalWeight);
  });

  // Winner is the first result (or default if no votes on any option)
  const winningValue = results.length > 0 && results[0].totalWeight > 0 ?
    results[0].value :
    getDefaultValue(ballotType);

  // Write results back
  const batch = db.batch();

  // Update ballot document
  batch.set(db.doc(ballotPath), {
    winningValue,
    totalVoteWeight,
    lastUpdated: admin.firestore.Timestamp.now(),
  }, {merge: true});

  // Update each option's weighted counts
  for (const result of results) {
    const optionRef = db.doc(`${ballotPath}/options/${result.value}`);
    batch.set(optionRef, {
      gradeCounts: result.counts,
      totalWeight: result.totalWeight,
    }, {merge: true});
  }

  // Apply winning value to system/accounting
  const systemField = ballotType === "tryBeforePay" ?
    "tryBeforePayThreshold" :
    "coopitalMarginRate";
  batch.set(db.doc("system/accounting"), {
    [systemField]: winningValue,
  }, {merge: true});

  await batch.commit();

  console.log(
    `[Coopital] Ballot ${ballotType} recomputed: ` +
    `winner=${winningValue}, voters=${votesSnapshot.size}, ` +
    `totalWeight=${totalVoteWeight.toFixed(4)}`
  );

  return {
    winningValue,
    results: results.map((r) => ({value: r.value, median: r.median})),
  };
}

/**
 * Cast or update a vote on a coopital ballot.
 */
export async function castVote(
  userId: string,
  ballotType: BallotType,
  value: number,
  grade: Grade
): Promise<void> {
  const db = admin.firestore();
  const ballotPath = `system/coopital/ballots/${ballotType}`;
  const now = admin.firestore.Timestamp.now();

  // Verify the option exists
  const optionRef = db.doc(`${ballotPath}/options/${value}`);
  const optionDoc = await optionRef.get();
  if (!optionDoc.exists) {
    throw new Error(`Option ${value} does not exist on ballot ${ballotType}`);
  }

  // Get voter's current coopital share
  const systemDoc = await db.doc("system/accounting").get();
  const systemTotal = systemDoc.data()?.totalAiUsage || 0;
  const userStatsDoc = await db.doc(`users/${userId}/accounting/stats`).get();
  const userAiUsage = userStatsDoc.data()?.totalAiUsage || 0;
  const coopitalShare = systemTotal > 0 ? userAiUsage / systemTotal : 0;

  // Write/update the vote
  const voteRef = db.doc(`${ballotPath}/votes/${userId}`);
  const voteDoc = await voteRef.get();

  if (voteDoc.exists) {
    const existingGrades = voteDoc.data()?.grades || {};
    existingGrades[String(value)] = grade;
    await voteRef.update({
      grades: existingGrades,
      coopitalShareAtVote: coopitalShare,
      updatedAt: now,
    });
  } else {
    await voteRef.set({
      userId,
      coopitalShareAtVote: coopitalShare,
      grades: {[String(value)]: grade},
      votedAt: now,
      updatedAt: now,
    });
  }

  // Update voter count on the option
  if (!voteDoc.exists || !voteDoc.data()?.grades?.[String(value)]) {
    await optionRef.update({
      voterCount: admin.firestore.FieldValue.increment(1),
    });
  }
}

/**
 * Add a write-in option and cast the initial vote on it.
 */
export async function addWriteInOption(
  userId: string,
  ballotType: BallotType,
  value: number,
  grade: Grade
): Promise<void> {
  const db = admin.firestore();
  const ballotPath = `system/coopital/ballots/${ballotType}`;
  const now = admin.firestore.Timestamp.now();

  // Validate: must be a positive whole number
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("Write-in value must be a non-negative whole number");
  }

  // Check if option already exists
  const optionRef = db.doc(`${ballotPath}/options/${value}`);
  const optionDoc = await optionRef.get();
  if (optionDoc.exists) {
    // Option exists, just cast a vote on it
    await castVote(userId, ballotType, value, grade);
    return;
  }

  // Create the new option
  await optionRef.set({
    value,
    gradeCounts: {A: 0, B: 0, C: 0, D: 0, F: 0},
    totalWeight: 0,
    voterCount: 0,
    addedBy: userId,
    addedAt: now,
  });

  // Add to ballot's options array
  await db.doc(ballotPath).update({
    options: admin.firestore.FieldValue.arrayUnion(value),
  });

  // Cast the initial vote
  await castVote(userId, ballotType, value, grade);
}

/**
 * Get ballot data for display, including user's existing votes.
 */
export async function getBallotData(
  userId: string,
  ballotType: BallotType
): Promise<{
  question: string;
  options: Array<{
    value: number;
    gradeCounts: GradeCounts;
    voterCount: number;
    median: string;
  }>;
  winningValue: number;
  userVotes: Record<string, Grade>;
  userVoteWeight: number;
}> {
  const db = admin.firestore();
  const ballotPath = `system/coopital/ballots/${ballotType}`;

  // Read ballot
  const ballotDoc = await db.doc(ballotPath).get();
  const ballot = ballotDoc.data();
  if (!ballot) {
    throw new Error(`Ballot ${ballotType} not found`);
  }

  // Read options
  const optionsSnapshot = await db
    .collection(`${ballotPath}/options`)
    .get();
  const options = optionsSnapshot.docs.map((doc) => {
    const data = doc.data() as BallotOption;
    return {
      value: data.value,
      gradeCounts: data.gradeCounts,
      voterCount: data.voterCount,
      median: weightedMedian(data.gradeCounts, data.totalWeight),
    };
  });

  // Sort options by value (ascending)
  options.sort((a, b) => a.value - b.value);

  // Read user's votes
  const userVoteDoc = await db.doc(`${ballotPath}/votes/${userId}`).get();
  const userVotes = userVoteDoc.exists ?
    (userVoteDoc.data()?.grades as Record<string, Grade>) || {} :
    {};

  // Get user's current vote weight
  const systemDoc = await db.doc("system/accounting").get();
  const systemTotal = systemDoc.data()?.totalAiUsage || 0;
  const userStatsDoc = await db.doc(`users/${userId}/accounting/stats`).get();
  const userAiUsage = userStatsDoc.data()?.totalAiUsage || 0;
  const userVoteWeight = systemTotal > 0 ? userAiUsage / systemTotal : 0;

  return {
    question: ballot.question,
    options,
    winningValue: ballot.winningValue,
    userVotes,
    userVoteWeight,
  };
}

function getDefaultValue(ballotType: BallotType): number {
  return ballotType === "tryBeforePay" ? 2 : 10;
}

function isValidGrade(grade: string): grade is Grade {
  return ["A", "B", "C", "D", "F"].includes(grade);
}

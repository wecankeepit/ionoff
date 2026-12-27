/**
 * Decision roster for level 0 instant judging: a hand-ordered list of
 * OpenRouter decision models (`system/instantJudging.rosterOrder`, falling
 * back to the seed order in code), validated against OpenRouter's decisions
 * model list and written to `system/modelLists.decision` in roster order.
 *
 * A nightly job and a manual HTTP trigger both call refreshDecisionRoster.
 * It never overwrites the stored roster with an empty one.
 */

import axios from "axios";
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import {maintenanceRequest} from "./maintenance";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {buildDecisionRoster, DEFAULT_ROSTER_ORDER} from "./instantJudging";

const DECISION_MODELS_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=decisions";

/**
 * Validate the roster order against OpenRouter and store the result.
 * @return {Promise<object>} Written roster summary
 */
export async function refreshDecisionRoster(): Promise<{
  count: number;
  dropped: string[];
  order: string[];
}> {
  const db = admin.firestore();
  const settings = await db.collection("system").doc("instantJudging").get();
  const stored = settings.exists ? settings.data()?.rosterOrder : null;
  const order: string[] = Array.isArray(stored) && stored.length > 0 ?
    stored.filter((id: unknown) => typeof id === "string") :
    DEFAULT_ROSTER_ORDER;

  const response = await axios.get(DECISION_MODELS_URL, {timeout: 30000});
  const listed = response.data?.data;
  if (!Array.isArray(listed) || listed.length === 0) {
    throw new Error("OpenRouter returned no decision models; roster kept");
  }

  const {models, dropped} = buildDecisionRoster(order, listed);
  if (models.length === 0) {
    throw new Error("No roster model is still listed; roster kept");
  }
  if (dropped.length > 0) {
    logger.warn("Decision roster: dropped delisted models", {dropped});
  }

  await db.collection("system").doc("modelLists").set({
    decision: {
      models,
      count: models.length,
      lastUpdated: new Date().toISOString(),
      description: "Decision models for level 0 instant judging, in " +
        "hand-set roster order (system/instantJudging.rosterOrder)",
    },
  }, {merge: true});

  logger.info("Decision roster updated", {
    count: models.length,
    dropped,
    top: models[0]?.openrouterId,
  });
  return {count: models.length, dropped, order};
}

// Nightly validation (after the other roster jobs).
export const updateDecisionRosterDaily = onSchedule(
  {schedule: "every day 02:00", timeoutSeconds: 120, maxInstances: 1},
  async () => {
    await refreshDecisionRoster();
  }
);

// Manual trigger.
export const triggerUpdateDecisionRoster = maintenanceRequest(
  {timeoutSeconds: 120, maxInstances: 2},
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }
    try {
      const result = await refreshDecisionRoster();
      res.status(200).json({success: true, ...result});
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : "Update failed",
      });
    }
  }
);

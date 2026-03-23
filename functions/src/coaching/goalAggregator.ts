/**
 * Goal Aggregator Service
 *
 * Aggregates user goals from two sources:
 * 1. UI Questionmarks - goals tied to UI controls (completed when user has interacted)
 * 2. Script Goals - goals checked by server-side scripts (GOAL_COMPLETE/GOAL_PENDING)
 *
 * Returns categorized lists for the coaching orchestrator.
 */

import {Firestore} from "firebase-admin/firestore";
import {goalScripts, GoalResult} from "../goalScripts";

export interface GoalItem {
  id: string;
  text: string;
  source: "questionmark" | "script";
  completedAt?: Date;
  priority?: number;
}

export interface AggregatedGoals {
  completed: GoalItem[];
  pending: GoalItem[];
}

interface QuestionMarkConfig {
  controlId: string;
  helpText: string;
  isScript: boolean;
  scriptName?: string;
}

/**
 * Data structure for interacted controls with timestamps
 * Maps controlId -> ISO timestamp string of when the interaction occurred
 */
type InteractedControlsMap = Record<string, string>;

/**
 * Parse questionmark entries from Firestore
 */
function parseQuestionMarks(raw: string[]): QuestionMarkConfig[] {
  const configs: QuestionMarkConfig[] = [];

  for (const entry of raw) {
    const match = entry.match(/^<([^>]+)>(.+)$/s);
    if (!match) continue;

    const controlId = match[1].toLowerCase().trim();
    const helpText = match[2].trim();

    // Check if this is a script entry
    if (controlId.startsWith("_script_")) {
      configs.push({
        controlId,
        helpText,
        isScript: true,
        scriptName: controlId.replace("_script_", ""),
      });
    } else {
      configs.push({
        controlId,
        helpText,
        isScript: false,
      });
    }
  }

  return configs;
}

/**
 * Run all goal scripts and return their results
 */
async function runGoalScripts(
  userId: string,
  db: Firestore,
  scriptConfigs: QuestionMarkConfig[]
): Promise<Map<string, GoalResult>> {
  const results = new Map<string, GoalResult>();

  // Run all scripts in parallel
  const scriptPromises = scriptConfigs
    .filter((c) => c.isScript && c.scriptName)
    .map(async (config) => {
      const scriptName = config.scriptName!;
      const script = goalScripts[scriptName];

      if (!script) {
        console.warn(`⚠️ Goal script not found: ${scriptName}`);
        results.set(scriptName, "GOAL_PENDING");
        return;
      }

      try {
        const result = await script(userId, db);
        results.set(scriptName, result);
        console.log(`✅ Script ${scriptName}: ${result}`);
      } catch (error) {
        console.error(`❌ Error running script ${scriptName}:`, error);
        results.set(scriptName, "GOAL_PENDING");
      }
    });

  await Promise.all(scriptPromises);
  return results;
}

/**
 * Merge interacted controls from both old (array) and new (map with timestamps) formats
 * Returns a map of controlId -> ISO timestamp (or empty string for legacy entries)
 */
function mergeInteractedControls(
  legacyControls: string[] = [],
  controlsWithTimestamps: InteractedControlsMap = {}
): InteractedControlsMap {
  const merged: InteractedControlsMap = {...controlsWithTimestamps};

  // Add legacy controls without timestamps (use empty string as placeholder)
  for (const controlId of legacyControls) {
    if (!merged[controlId]) {
      merged[controlId] = "";
    }
  }

  return merged;
}

/**
 * Aggregate all goals for a user
 *
 * @param userId - The user's Firebase UID
 * @param db - Firestore instance
 * @return Categorized completed and pending goals
 */
export async function aggregateGoals(
  userId: string,
  db: Firestore
): Promise<AggregatedGoals> {
  console.log(`🎯 Aggregating goals for user: ${userId}`);

  const completed: GoalItem[] = [];
  const pending: GoalItem[] = [];

  try {
    // Fetch questionmarks config
    const configDoc = await db.collection("system").doc("config").get();
    const configData = configDoc.data();
    const questionmarks = configData?.questionmarks || [];

    // Parse questionmarks
    const configs = parseQuestionMarks(questionmarks);
    console.log(`   Found ${configs.length} questionmark configs`);

    // Separate UI questionmarks from script goals
    const uiConfigs = configs.filter((c) => !c.isScript);
    const scriptConfigs = configs.filter((c) => c.isScript);

    // Fetch user's interacted controls (both old and new formats)
    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    // Merge old array format with new timestamp map format
    const interactedControlsMap = mergeInteractedControls(
      userData?.interactedControls || [],
      userData?.interactedControlsWithTimestamps || {}
    );

    console.log(`   User has interacted with ${Object.keys(interactedControlsMap).length} controls`);

    // Process UI questionmarks
    let priority = 1;
    for (const config of uiConfigs) {
      const timestamp = interactedControlsMap[config.controlId];
      const isCompleted = timestamp !== undefined;

      const goalItem: GoalItem = {
        id: config.controlId,
        text: config.helpText,
        source: "questionmark",
      };

      if (isCompleted) {
        // User has interacted with this control - goal complete
        // Add completedAt if we have a timestamp
        if (timestamp) {
          goalItem.completedAt = new Date(timestamp);
        }
        completed.push(goalItem);
      } else {
        // User hasn't interacted yet - goal pending
        goalItem.priority = priority++;
        pending.push(goalItem);
      }
    }

    // Run script goals
    const scriptResults = await runGoalScripts(userId, db, scriptConfigs);

    // Process script results
    for (const config of scriptConfigs) {
      if (!config.scriptName) continue;

      const result = scriptResults.get(config.scriptName) || "GOAL_PENDING";
      const goalItem: GoalItem = {
        id: config.scriptName,
        text: config.helpText,
        source: "script",
      };

      if (result === "GOAL_COMPLETE") {
        completed.push(goalItem);
      } else {
        goalItem.priority = priority++;
        pending.push(goalItem);
      }
    }

    console.log(`   Completed goals: ${completed.length}, Pending goals: ${pending.length}`);

    return {completed, pending};
  } catch (error) {
    console.error("❌ Error aggregating goals:", error);
    return {completed: [], pending: []};
  }
}

/**
 * Clean text by removing newlines and collapsing whitespace into single spaces
 */
function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Format COMPLETED goals for inclusion in coaching prompt
 *
 * Separates UI element understanding from usage goal achievements:
 * - UI elements: "{timestamp}. The user demonstrated understanding of: {id}"
 * - Scripts: "{timestamp}. The user achieved the following usage goal: {id}."
 */
export function formatCompletedGoals(goals: GoalItem[]): string {
  if (goals.length === 0) {
    return "(none)";
  }

  const uiElements = goals.filter((g) => g.source === "questionmark");
  const scripts = goals.filter((g) => g.source === "script");

  const lines: string[] = [];

  // Format UI element completions
  uiElements.forEach((g) => {
    const timestamp = g.completedAt ? g.completedAt.toISOString() : "unknown";
    lines.push(
      `${lines.length + 1}. ${timestamp}. The user demonstrated understanding of the ` +
      `following user interface element: ${g.id}`
    );
  });

  // Format script/usage goal completions
  scripts.forEach((g) => {
    const timestamp = g.completedAt ? g.completedAt.toISOString() : "unknown";
    lines.push(
      `${lines.length + 1}. ${timestamp}. The user achieved the following usage goal: ${g.id}.`
    );
  });

  return lines.join("\n");
}

/**
 * Format PENDING goals for inclusion in coaching prompt
 *
 * Splits into two semantic sections:
 * 1. UI elements the user hasn't explored yet (with full descriptions)
 * 2. Usage goals the user hasn't achieved yet (with full descriptions)
 */
export function formatPendingGoals(goals: GoalItem[]): string {
  if (goals.length === 0) {
    return "(none)";
  }

  const uiElements = goals.filter((g) => g.source === "questionmark");
  const scripts = goals.filter((g) => g.source === "script");

  const sections: string[] = [];

  // Section 1: UI elements not yet explored
  if (uiElements.length > 0) {
    const uiLines = ["The user has not yet demonstrated understanding of the following user interface elements:"];
    uiElements.forEach((g, i) => {
      const cleanedText = cleanText(g.text);
      uiLines.push(`${i + 1}. ${g.id}. ${cleanedText}`);
    });
    sections.push(uiLines.join("\n"));
  }

  // Section 2: Usage goals not yet achieved
  if (scripts.length > 0) {
    const scriptLines = ["The user has not yet achieved the following usage goals:"];
    scripts.forEach((g, i) => {
      const cleanedText = cleanText(g.text);
      scriptLines.push(`${i + 1}. ${g.id}. ${cleanedText}`);
    });
    sections.push(scriptLines.join("\n"));
  }

  return sections.join("\n\n") || "(none)";
}

/**
 * Legacy format function for backward compatibility
 * @deprecated Use formatCompletedGoals or formatPendingGoals instead
 */
export function formatGoalsForPrompt(goals: GoalItem[], isCompleted = false): string {
  return isCompleted ? formatCompletedGoals(goals) : formatPendingGoals(goals);
}



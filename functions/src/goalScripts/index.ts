/**
 * Goal Scripts Index
 *
 * This file exports all goal-checking scripts. Each script checks whether
 * a user has achieved a specific coaching goal.
 *
 * Scripts are defined in Firestore at system/config.questionmarks with the
 * format: <_script_SCRIPTNAME>instruction text
 *
 * To add a new script:
 * 1. Create the script file (e.g., multiprompt.ts)
 * 2. Export it from this index
 * 3. Run questionmarks_script_check to verify alignment with Firestore
 */

export * from "./types";

// Goal script registry - maps script names to their implementations
import {GoalScript} from "./types";
import {multipromptGoalScript} from "./multiprompt";

export const goalScripts: Record<string, GoalScript> = {
  "multiprompt": multipromptGoalScript,
};

/**
 * Check if a goal script exists
 */
export function hasGoalScript(scriptName: string): boolean {
  return scriptName in goalScripts;
}

/**
 * Get a goal script by name
 */
export function getGoalScript(scriptName: string): GoalScript | undefined {
  return goalScripts[scriptName];
}

/**
 * Get all registered script names
 */
export function getRegisteredScriptNames(): string[] {
  return Object.keys(goalScripts);
}


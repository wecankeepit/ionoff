/**
 * Goal Script Types
 *
 * These types define the interface for goal-tracking scripts that determine
 * whether a user has achieved specific coaching goals.
 */

import {Firestore} from "firebase-admin/firestore";

/** Result of a goal check */
export type GoalResult = "GOAL_COMPLETE" | "GOAL_PENDING";

/**
 * Interface for goal-checking scripts
 *
 * Each script receives the userId and Firestore instance,
 * and returns whether the goal is complete or pending.
 */
export interface GoalScript {
  (userId: string, db: Firestore): Promise<GoalResult>;
}

/**
 * Metadata about a goal script definition from Firestore
 */
export interface GoalScriptDefinition {
  /** Script name extracted from <_script_NAME> prefix */
  scriptName: string;
  /** Full instruction text for generating/understanding the script */
  instructions: string;
  /** Raw entry from Firestore */
  rawEntry: string;
}

/**
 * Result of running the goal script checker
 */
export interface GoalScriptCheckResult {
  /** Scripts that exist in the codebase */
  existing: string[];
  /** Scripts defined in Firestore but missing from codebase */
  missing: GoalScriptDefinition[];
}

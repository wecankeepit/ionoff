/**
 * Free chats in the visitor's own browser: the gateway's page, in a frame of ionoff's, runs an open-source harness there, so each free AI can look things
 * up and work in several steps before it answers. The page carries like for subscriptions (plansCouncil.ts). Whatever keeps the browser from
 * answering, the council on the server (freeCouncil.ts) takes the same prompt.
 */
import * as logger from "firebase-functions/logger";
import {Asked} from "./councilRecord";
import {askPlans} from "./plansCouncil";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const free = require("../wikiware/free");

const TICKETS = "https://us-central1-bloomwinnow.cloudfunctions.net/work/ticket";
/** A page that can do it speaks within seconds, and every ten seconds from then on. */
const WAITS = {first: 15_000, silent: 75_000, all: 270_000};
const PROMPT_CHARS = 90_000; // the frame takes 100,000

/**
 * Whether the visitor's browser is asked.
 * @param {Asked} o - The prompt. `sendConfig.tab` is the page's word that its frame can run a harness
 * @param {object | undefined} config - system/config; `browserHarness` is "on", or one user's id to try it. Without it, nobody's browser is asked
 * @return {boolean} True for the browser
 */
export const inTab = (o: Asked, config: {browserHarness?: string} | undefined): boolean =>
  ["on", o.userId].includes(config?.browserHarness || "") && o.message.sendConfig?.tab === true && o.wanted.length !== 1 &&
  o.history.reduce((n, {content}) => n + content.length + 30, 0) < PROMPT_CHARS;

/**
 * Puts the prompt to free AIs in the visitor's browser.
 * @param {Asked} o - The prompt and what the records need
 * @param {object | undefined} config - system/config
 * @return {Promise<string | null>} "answered", "cancelled", or null when the server has to answer
 */
export async function askTab(o: Asked, config: {browserHarness?: string} | undefined): Promise<"answered" | "cancelled" | null> {
  if (!inTab(o, config)) return null;
  const began = Date.now();
  // The gateway's own free models may not serve Europe
  const ticket = o.message.sendConfig?.region === "eea" ? "" : await free.workTicket({address: TICKETS});
  try {
    return await askPlans(o, {priority: "free", waits: WAITS, ticket});
  } catch (error) {
    logger.info("tabCouncil: the server answers instead", {conversationId: o.conversationId, why: (error as Error).message, ms: Date.now() - began});
    return null;
  }
}

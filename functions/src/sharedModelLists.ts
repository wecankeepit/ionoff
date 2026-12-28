/**
 * ionoff's model lists from bloomwinnow's.
 *
 * bloomwinnow keeps one list of models for all of the sites, every night: which model of OpenRouter each one is, its score, speed and price, and
 * whether it answers. ionoff used to work the same out for itself, with paid calls that matched names and tested models. Now it reads that list,
 * puts it in its own orders, and writes them to the same places in system/modelLists, in the same shape. Nothing here calls a model.
 *
 * The way back: set `modelLists` to "own" in system/config. The next night's jobs then work as before, paid calls included.
 */
import axios from "axios";
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";

export const CATALOG = "https://firestore.googleapis.com/v1/projects/bloomwinnow/databases/(default)/documents/system/catalog";
/** Older than this and the lists stay as they are. */
const OLDEST_MS = 4 * 24 * 60 * 60_000;
const LENGTH = 10;
/** A lighter twin costs at most this share of its original. */
const TWIN_PRICE = 0.6;
/** A twin is no older than this before its original. */
const TWIN_AGE_MS = 365 * 24 * 60 * 60_000;

/** A model in bloomwinnow's list, as far as it matters here. */
export interface SharedModel {
  id: string;
  vendor: string;
  iq?: number;
  speed?: number;
  measuredSpeed?: number;
  price?: number;
  free?: boolean;
  released?: string;
  alive?: boolean;
  aa?: string;
  aaName?: string;
}
/** A model in OpenRouter's public list. */
export interface Offered {
  id: string;
  name: string;
}

/**
 * A value as Firestore's public address writes it, as a plain one.
 * @param {any} v - For example {stringValue: "x"}
 * @return {any} For example "x"
 */
export function plain(v: any): any {
  const [kind, x] = Object.entries(v)[0] as [string, any];
  if (kind === "mapValue") return Object.fromEntries(Object.entries(x.fields || {}).map(([k, y]) => [k, plain(y)]));
  if (kind === "arrayValue") return (x.values || []).map(plain);
  return kind === "integerValue" ? Number(x) : kind === "nullValue" ? null : x;
}

/** A model that has a score and is offered today, with the names ionoff shows. */
interface Known extends SharedModel {
  iq: number;
  orName: string;
  name: string;
  creator: string;
}

/**
 * Puts bloomwinnow's models in ionoff's orders. One model of each maker, as ever.
 * @param {SharedModel[]} models - bloomwinnow's list
 * @param {Offered[]} offered - OpenRouter's list
 * @param {string} now - The time to write on them
 * @return {object} The parts of system/modelLists, and the models with a score
 */
export function listsFrom(models: SharedModel[], offered: Offered[], now: string) {
  const byId = new Map(offered.map((m) => [m.id.toLowerCase(), m]));
  const known: Known[] = models.flatMap((m) => {
    const orName = byId.get(m.id.toLowerCase())?.name;
    if (!orName || m.iq == null || m.alive === false) return [];
    const [creator, ...rest] = orName.split(": ");
    return [{...m, iq: m.iq, orName, name: m.aaName || rest.join(": ") || orName, creator: rest.length ? creator : m.vendor}];
  });
  // Free ones have lists of their own.
  const paid = known.filter((m) => !m.free);
  const byIq = [...paid].sort((a, b) => b.iq - a.iq);
  const timed = byIq.filter((m) => m.speed);
  const bySpeed = [...timed].sort((a, b) => b.speed! - a.speed!);
  const oneEach = <T extends Known>(sorted: T[]): T[] =>
    sorted.filter((m, i) => sorted.findIndex((x) => x.vendor === m.vendor) === i).slice(0, LENGTH);
  const shown = (m: Known) => {
    const effort = /\((high|medium|low)\)/i.exec(m.name)?.[1].toLowerCase();
    return {
      id: m.aa || m.id, name: m.name, modelCreator: m.creator, openrouterId: m.id, ...(effort && {defaultReasoningEffort: effort}), lastUpdated: now,
    };
  };
  const list = <T>(items: T[]) => ({models: items, lastUpdated: now, count: items.length, source: "bloomwinnow"});

  const best = oneEach(byIq);
  const balanced = timed
    .map((m) => ({...m, intelligenceRank: timed.indexOf(m) + 1, speedRank: bySpeed.indexOf(m) + 1}))
    .sort((a, b) => (a.intelligenceRank + a.speedRank) - (b.intelligenceRank + b.speedRank));
  const at = (m: Known) => Date.parse(m.released || "") || 0;
  const twins = best.map((m) => {
    // The best of the same maker that is clearly cheaper and not from long before.
    const twin = m.price && byIq.find((x) => x.vendor === m.vendor && x.id !== m.id && x.price != null && x.price <= m.price! * TWIN_PRICE && at(x) >= at(m) - TWIN_AGE_MS);
    const is = twin || m;
    return {
      originalOpenrouterId: m.id, originalName: m.name, originalCreator: m.creator, intelligenceIndex: m.iq,
      twinOpenrouterId: is.id, twinName: is.orName, isTwin: is !== m, lastUpdated: now,
    };
  });
  return {
    known,
    lists: {
      top: list(best.map((m) => ({...shown(m), intelligenceIndex: m.iq}))),
      speedy: list(oneEach(bySpeed).map((m) => ({...shown(m), speed: m.speed}))),
      balanced: list(oneEach(balanced).map((m) => ({
        ...shown(m), intelligenceIndex: m.iq, speed: m.speed,
        intelligenceRank: m.intelligenceRank, speedRank: m.speedRank, combinedRank: m.intelligenceRank + m.speedRank,
      }))),
      topTwins: {...list(twins), matchingModelUsed: "none", actualTwinsCount: twins.filter((t) => t.isTwin).length},
    },
  };
}

/**
 * Whether ionoff works its lists out for itself, as before.
 * @return {Promise<boolean>} True after the way back was taken
 */
export async function ownLists(): Promise<boolean> {
  return (await admin.firestore().doc("system/config").get()).data()?.modelLists === "own";
}

/**
 * Reads bloomwinnow's list and writes ionoff's. When anything about it looks wrong, the lists of the day before stay.
 * @return {Promise<object>} The lists as written
 */
export async function refreshFromBloomwinnow() {
  const [catalog, or] = await Promise.all([
    axios.get(CATALOG, {timeout: 60_000, maxContentLength: 50_000_000}),
    axios.get("https://openrouter.ai/api/v1/models", {timeout: 30_000}),
  ]);
  const age = Date.now() - Date.parse(catalog.data.updateTime);
  if (!(age < OLDEST_MS)) throw new Error(`bloomwinnow's list is from ${catalog.data.updateTime}, so ionoff's stay as they are`);
  const now = new Date().toISOString();
  const {known, lists} = listsFrom(plain(catalog.data.fields.models), or.data.data, now);
  const short = Object.entries(lists).filter(([, l]) => l.count < LENGTH / 2).map(([name]) => name);
  if (short.length) throw new Error(`bloomwinnow's list gives too few models for ${short.join(", ")}, so ionoff's stay as they are`);

  const db = admin.firestore();
  await db.doc("system/modelLists").set(lists, {merge: true});
  // The free lists, made later in the night, read score and speed from here.
  const matches = db.collection("system/modelMatches/openrouterToAa");
  const writer = db.bulkWriter();
  for (const m of known) {
    void writer.set(matches.doc(m.id.toLowerCase().replace(/[^a-z0-9]/g, "_")), {
      openrouterId: m.id.toLowerCase(), aaModelName: m.name, aaCreator: m.creator, intelligenceIndex: m.iq,
      speedTokensPerSec: m.speed ?? m.measuredSpeed ?? null, modelReleaseDate: m.released || null, matchedAt: new Date(), matchedBy: "bloomwinnow",
    }, {merge: true});
  }
  await writer.close();
  logger.info("Model lists taken from bloomwinnow", {
    scored: known.length, ...Object.fromEntries(Object.entries(lists).map(([name, l]) => [name, l.count])),
  });
  return lists;
}

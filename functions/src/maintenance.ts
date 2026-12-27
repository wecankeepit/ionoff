/**
 * The functions that only the owner runs by hand: refreshing model lists, repairing grades, looking inside.
 * They cost money or change what everybody sees, and their addresses can be called by anyone, so they answer only while the
 * document system/maintenance in Firestore holds an `openUntil` (a timestamp) that lies ahead. No visitor can write there.
 * What runs every night doesn't pass here: its schedule calls the same work directly.
 */
import {getFirestore} from "firebase-admin/firestore";
import {CallableRequest, HttpsError, HttpsOptions, onCall, onRequest, Request} from "firebase-functions/v2/https";
import type {Response} from "express";

const LONGEST_MS = 24 * 60 * 60_000;
const CLOSED = "Closed for maintenance work. To open it for a while, set openUntil in system/maintenance.";

/** Forgotten open doors close too: a time more than a day ahead does not count. */
export async function isOpen(now = Date.now()): Promise<boolean> {
  const until = (await getFirestore().doc("system/maintenance").get()).data()?.openUntil?.toMillis?.() ?? 0;
  return until > now && until <= now + LONGEST_MS;
}

export const maintenanceRequest = (options: HttpsOptions, work: (req: Request, res: Response) => void | Promise<void>) =>
  onRequest(options, async (req, res) => {
    if (await isOpen()) await work(req, res);
    else res.status(403).send(CLOSED);
  });

export const maintenanceCall = <T>(options: HttpsOptions, work: (request: CallableRequest) => Promise<T>) =>
  onCall(options, async (request) => {
    if (!await isOpen()) throw new HttpsError("permission-denied", CLOSED);
    return work(request);
  });

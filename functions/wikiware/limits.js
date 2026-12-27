/**
 * limits.js — who may ask, how often, and how much at once.
 *
 * Five layers, cheapest first: a burst limit in memory, a daily limit for each address, a daily cap for the
 * whole site, a small proof of work, and checks on the messages themselves.
 */
const admin = require("firebase-admin");
const crypto = require("crypto");
const { marks: MARKS, limits: OWN = {} } = require("./settings");
const secretWords = require("./secret");

/* ── Rate-limit tunables: a site's settings may name its own (limits: { address, all }) ── */
const BURST_WINDOW_MS = 60_000;
const BURST_MAX = 5;
const IP_DAILY_MAX = OWN.address || 100;
const GLOBAL_DAILY_MAX = OWN.all || 500;
const RATE_LIMIT_COL = '_rateLimits';
const DAILY_USAGE_DOC = 'config/dailyUsage';

/* ── Input-size tunables ─────────────────────────────────── */
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4000;

/* ── Proof-of-work tunables ──────────────────────────────── */
const POW_DIFFICULTY = 4;
const POW_MAX_AGE_MS = 120_000;

// Without a secret in the environment (a local run), one that lasts as long as this process.
const LONE = crypto.randomBytes(32).toString('hex');

/* ─────────────────────────────────────────────────────────── *
 *  Layer 1 — In-memory burst limiter (fast, per-instance)    *
 * ─────────────────────────────────────────────────────────── */
const ipHits = new Map();

/** The address a request came from, as Google's front end writes it. */
function addressOf(req) {
    return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip || req.socket?.remoteAddress || "unknown";
}

function burstRateLimit(ip, most = BURST_MAX) {
    const now = Date.now();
    // Periodic cleanup
    if (ipHits.size > 500) {
        for (const [k, v] of ipHits) {
            if (now - v.windowStart > BURST_WINDOW_MS * 2) ipHits.delete(k);
        }
    }
    const entry = ipHits.get(ip);
    if (!entry || now - entry.windowStart > BURST_WINDOW_MS) {
        ipHits.set(ip, { count: 1, windowStart: now });
        return true;
    }
    if (entry.count >= most) return false;
    entry.count += 1;
    return true;
}

/* ─────────────────────────────────────────────────────────── *
 *  Layer 2 — Firestore daily per-IP limit (persistent)       *
 * ─────────────────────────────────────────────────────────── */
/** A visitor's address as this server keeps it, for a day's count and in its log. There are few enough internet addresses
    to try them all, so it is mixed with this server's own secret, and with the date: tomorrow the same visitor has another. */
function hashIp(ip, now = new Date()) {
    const secret = secretWords() || LONE;
    return crypto
        .createHmac('sha256', secret)
        .update(`${MARKS.ip}:${now.toISOString().slice(0, 10)}:${ip}`)
        .digest('hex')
        .slice(0, 16);
}

/** `who` is an address, or whatever else a site knows one visitor by. */
async function checkDailyIpLimit(who, most = IP_DAILY_MAX) {
    const db = admin.firestore();
    const ref = db.collection(RATE_LIMIT_COL).doc(hashIp(who));
    const today = new Date().toISOString().slice(0, 10);
    const ttl = admin.firestore.Timestamp.fromDate(
        new Date(Date.now() + 48 * 3600_000),
    );
    return db.runTransaction(async (t) => {
        const doc = await t.get(ref);
        const data = doc.data() || {};
        if (data.date !== today) {
            t.set(ref, { count: 1, date: today, expireAt: ttl });
            return true;
        }
        if (data.count >= most) return false;
        t.update(ref, {
            count: admin.firestore.FieldValue.increment(1),
            expireAt: ttl,
        });
        return true;
    });
}

/* ─────────────────────────────────────────────────────────── *
 *  Layer 3 — Firestore global daily cap (budget guard)       *
 * ─────────────────────────────────────────────────────────── */
async function checkGlobalDailyCap() {
    const db = admin.firestore();
    const ref = db.doc(DAILY_USAGE_DOC);
    const today = new Date().toISOString().slice(0, 10);
    return db.runTransaction(async (t) => {
        const doc = await t.get(ref);
        const data = doc.data() || {};
        if (data.date !== today) {
            t.set(ref, { count: 1, date: today });
            return true;
        }
        if (data.count >= GLOBAL_DAILY_MAX) return false;
        t.update(ref, {
            count: admin.firestore.FieldValue.increment(1),
        });
        return true;
    });
}

/* ─────────────────────────────────────────────────────────── *
 *  Layer 4 — Proof-of-work verification (bot deterrent)      *
 * ─────────────────────────────────────────────────────────── */
/** `mark` ties the work to this site, or to one place on it. */
function verifyProofOfWork(pow, mark = MARKS.work) {
    if (!pow || typeof pow.t !== 'number' || typeof pow.n !== 'number') {
        return { valid: false, reason: 'Missing proof-of-work.' };
    }
    if (Math.abs(Date.now() - pow.t) > POW_MAX_AGE_MS) {
        return { valid: false, reason: 'Proof-of-work expired.' };
    }
    const hex = crypto
        .createHash('sha256')
        .update(`${pow.t}:${mark}:${pow.n}`)
        .digest('hex');
    if (!hex.startsWith('0'.repeat(POW_DIFFICULTY))) {
        return { valid: false, reason: 'Invalid proof-of-work.' };
    }
    return { valid: true };
}

/* ─────────────────────────────────────────────────────────── *
 *  Layer 5 — Input validation (cost containment)             *
 * ─────────────────────────────────────────────────────────── */
function validateMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return 'messages array is required.';
    }
    if (messages.length > MAX_MESSAGES) {
        return `Too many messages (max ${MAX_MESSAGES}). Clear your chat and try again.`;
    }
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || typeof m.content !== 'string' || typeof m.role !== 'string') {
            return `Invalid message at index ${i}.`;
        }
        if (m.content.length > MAX_MESSAGE_CHARS) {
            return `Message ${i + 1} is too long (max ${MAX_MESSAGE_CHARS} characters).`;
        }
    }
    return null;
}

module.exports = { addressOf, burstRateLimit, checkDailyIpLimit, checkGlobalDailyCap, verifyProofOfWork, validateMessages, hashIp };

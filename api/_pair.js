// Pairing a device by a short code, shared by the hallway TV (api/tv.js, kind "tv") and the
// canteen tablet (api/canteen.js, kind "canteen"):
//   1. the device, with no key yet, calls start(kind) and shows the 6-character code on screen;
//   2. an admin types the code on their phone (api/admin.js "pair"), which makes the device its own
//      key -- kept only as sha256 in secrets/<kind>, up to 10 devices -- and parks it on the record;
//   3. the device keeps calling check(), and collects the key once. Only the device that started
//      the pairing holds `pairId`, so seeing the code on screen isn't enough to take the key.
// Records live in devicePairs/ (server-only), found by sha256 of kind + code, for 10 minutes.
const crypto = require("crypto");
const fb = require("./_firebase");
const S = require("./_server");

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const PAIR_MS = 10 * 60000;
const KINDS = { tv: "TV", canteen: "canteen tablet" };
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const pairRef = (kind, code) => fb.db().collection("devicePairs").doc(S.sha256(kind + ":" + normCode(code)));

async function start(kind) {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  const pairId = crypto.randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + PAIR_MS;
  await pairRef(kind, code).set({ kind, pairIdHash: S.sha256(pairId), createdAt: Date.now(), expiresAt, key: null });
  return { ok: true, code, pairId, expiresAt };
}
// -> [status, body]
async function check(kind, code, pairId) {
  const ref = pairRef(kind, code), snap = await ref.get();
  const d = snap.exists ? snap.data() : null;
  if (!d || d.pairIdHash !== S.sha256(pairId || "")) return [404, { ok: false, error: "expired" }];
  if (d.key) { await ref.delete(); return [200, { ok: true, key: d.key }]; }
  if (Date.now() > d.expiresAt) { await ref.delete(); return [404, { ok: false, error: "expired" }]; }
  return [200, { ok: true, waiting: true }];
}
// -> [status, body]
async function approve(kind, code, by) {
  const what = KINDS[kind];
  if (!what) return [400, { ok: false, error: "Unknown device." }];
  code = normCode(code);
  if (code.length !== 6) return [400, { ok: false, error: "Type the 6 letters and numbers shown on the " + what + "." }];
  const ref = pairRef(kind, code), snap = await ref.get();
  const d = snap.exists ? snap.data() : null;
  if (!d || Date.now() > d.expiresAt) return [404, { ok: false, error: "That code isn’t on any " + what + " right now — check it, or reload the " + what + " for a new one." }];
  if (d.key) return [409, { ok: false, error: "That " + what + " is already being connected." }];
  const key = crypto.randomBytes(24).toString("base64url");
  const sec = fb.db().collection("secrets").doc(kind), cur = await sec.get();
  const hashes = ((cur.exists && cur.data().keyHashes) || []).concat([S.sha256(key)]).slice(-10);
  await sec.set({ keyHashes: hashes, at: Date.now(), by });
  await ref.set(Object.assign({}, d, { key, pairedAt: Date.now(), pairedBy: by }));
  return [200, { ok: true }];
}

module.exports = { start, check, approve, normCode };

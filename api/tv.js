// POST /api/tv  -- the hallway TV.
//
//   { key }                          ->  { ok, token }  sign in with this TV's key and get a "tv" pass:
//                                        it can read what it shows and report that it's online, nothing else
//   { action: "pairStart" }          ->  { ok, code, pairId, expiresAt }  a TV with no key asks for a
//                                        short code to show on screen (good for 10 minutes)
//   { action: "pairCheck", code, pairId }  ->  { ok, waiting } until an admin has typed the code in
//                                        Admin > TV Display > Connect a TV (api/admin.js "tvPair"), then
//                                        { ok, key } once -- the TV keeps that key and signs in with it.
// Keys are kept only as sha256 in secrets/tv; pairing records live in tvPairs/ (server-only), found by
// the code's sha256, and only the TV that started one (it holds pairId) can collect the key.
const crypto = require("crypto");
const fb = require("./_firebase");
const S = require("./_server");

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const PAIR_MS = 10 * 60000;
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const pairRef = (code) => fb.db().collection("tvPairs").doc(S.sha256("tvpair:" + normCode(code)));

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  const b = S.body(req);
  try {
    if (b.action === "pairStart") {
      let code = "";
      for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      const pairId = crypto.randomBytes(24).toString("base64url");
      const expiresAt = Date.now() + PAIR_MS;
      await pairRef(code).set({ pairIdHash: S.sha256(pairId), createdAt: Date.now(), expiresAt, key: null });
      return S.send(res, 200, { ok: true, code, pairId, expiresAt });
    }
    if (b.action === "pairCheck") {
      const ref = pairRef(b.code), snap = await ref.get();
      const d = snap.exists ? snap.data() : null;
      if (!d || d.pairIdHash !== S.sha256(b.pairId || "")) return S.send(res, 404, { ok: false, error: "expired" });
      if (d.key) { await ref.delete(); return S.send(res, 200, { ok: true, key: d.key }); }
      if (Date.now() > d.expiresAt) { await ref.delete(); return S.send(res, 404, { ok: false, error: "expired" }); }
      return S.send(res, 200, { ok: true, waiting: true });
    }
    const { key } = b;
    if (!key || String(key).length < 20) return S.send(res, 400, { ok: false, error: "This TV isn’t connected yet." });
    if (!(await S.keyOk("tv", key))) return S.send(res, 401, { ok: false, error: "This TV’s connection was replaced or removed — connect it again from Admin › TV Display." });
    const token = await fb.auth().createCustomToken("tv_hallway", { role: "tv" });
    return S.send(res, 200, { ok: true, token });
  } catch (e) { return S.fail(res, e); }
};
module.exports.pairRef = pairRef;
module.exports.normCode = normCode;

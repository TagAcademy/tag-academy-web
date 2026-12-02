// POST /api/tv  -- the hallway TV.
//
//   { key }                          ->  { ok, token }  sign in with this TV's key and get a "tv" pass:
//                                        it can read what it shows and report that it's online, nothing else
//   { action: "pairStart" }          ->  { ok, code, pairId, expiresAt }  a TV with no key asks for a
//                                        short code to show on screen (good for 10 minutes)
//   { action: "pairCheck", code, pairId }  ->  { ok, waiting } until an admin has typed the code in
//                                        Admin > TV Display > Connect a TV (api/admin.js "tvPair"), then
//                                        { ok, key } once -- the TV keeps that key and signs in with it.
// Pairing is shared with the canteen tablet: see api/_pair.js.
const fb = require("./_firebase");
const S = require("./_server");
const pair = require("./_pair");

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  const b = S.body(req);
  try {
    if (b.action === "pairStart") return S.send(res, 200, await pair.start("tv"));
    if (b.action === "pairCheck") { const [code, out] = await pair.check("tv", b.code, b.pairId); return S.send(res, code, out); }
    const { key } = b;
    if (!key || String(key).length < 20) return S.send(res, 400, { ok: false, error: "This TV isn’t connected yet." });
    if (!(await S.keyOk("tv", key))) return S.send(res, 401, { ok: false, error: "This TV’s connection was replaced or removed — connect it again from Admin › TV Display." });
    const token = await fb.auth().createCustomToken("tv_hallway", { role: "tv" });
    return S.send(res, 200, { ok: true, token });
  } catch (e) { return S.fail(res, e); }
};

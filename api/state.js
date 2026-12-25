// POST /api/state  { revOnly }  (anyone signed in)
//
// A second way for the app to get the shared data (app/state), through this server instead of
// Firestore's own connection: used when that connection is slow or stuck, so the app never sits
// on "Loading…". { revOnly: true } returns just the save counter (_rev) -- a tiny check the app
// makes every so often to see whether its live updates have fallen behind. It returns exactly
// what the Firestore rules already let any signed-in person read, nothing more.
const S = require("./_server");

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  try {
    const me = await S.caller(req);
    const b = S.body(req);
    // ver: which published version of the app is live, so open pages can update themselves.
    const ver = process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || null;
    if (b.revOnly) return S.send(res, 200, { ok: true, rev: (me.state && me.state._rev) || 0, ver });
    // The older months come separately, so the app can keep them apart from app/state.
    return S.send(res, 200, { ok: true, state: me.state, archives: await S.readArchives(me.state), ver });
  } catch (e) { return S.fail(res, e); }
};

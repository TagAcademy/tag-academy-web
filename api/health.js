// GET /api/health -- "is the server connected to Firebase?" Used once while setting up sign-in.
// Says whether the service-account key is set and whether the shared data can be read, plus the
// project name, how many staff/students it sees, and how big the shared data is (sizes only).
// It never returns any of the data itself.
const { db, serviceAccount } = require("./_firebase");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const sa = serviceAccount();
  if (!sa) {
    res.status(200).json({ ok: false, problem: "The FIREBASE_SERVICE_ACCOUNT setting is missing in Vercel (or isn't the whole downloaded file)." });
    return;
  }
  try {
    const snap = await db().collection("app").doc("state").get();
    if (!snap.exists) { res.status(200).json({ ok: false, project: sa.project_id, problem: "Connected, but there's no app/state document in this project." }); return; }
    const s = snap.data() || {};
    // How big the shared data is (every device downloads all of it), and its biggest parts -- sizes only.
    const kb = (v) => Math.round(Buffer.byteLength(JSON.stringify(v === undefined ? null : v)) / 1024);
    const parts = {};
    Object.keys(s).forEach((k) => { parts[k] = kb(s[k]); });
    const biggest = Object.entries(parts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => k + " " + v + " KB");
    res.status(200).json({ ok: true, project: sa.project_id, staff: (s.staff || []).length, students: (s.roster || []).length, sizeKB: kb(s), limitKB: 1024, biggest,
      olderMonthsSeparate: !!(s.settings && s.settings.archiveOn), monthsArchived: Object.keys((s.settings && s.settings.archiveV) || {}).length });
  } catch (e) {
    res.status(200).json({ ok: false, project: sa.project_id, problem: "Couldn't read the data: " + (e.message || String(e)).slice(0, 200) });
  }
};

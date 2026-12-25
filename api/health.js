// GET /api/health -- "is the server connected to Firebase?" Used once while setting up sign-in.
// Says whether the service-account key is set and whether the shared data can be read, plus the
// project name, how many staff/students it sees, and how big the shared data is (sizes only).
// It never returns any of the data itself.
const { db, serviceAccount } = require("./_firebase");

// A check that the older months and the main record fit together: counts only, no names. Every
// record should be in exactly one place, and the coin totals with the older months included are
// what every balance shows.
async function integrity(s) {
  const S = require("./_server");
  const arch = await S.readArchives(s);
  const months = {};
  let dupA = 0, dupS = 0, archNewer = 0;
  const mainA = new Set((s.attendance || []).map((r) => r.id)), mainS = new Set((s.staffAttendance || []).map((r) => r.id));
  const seenA = new Set(), seenS = new Set();
  Object.keys(arch).sort().forEach((ym) => {
    const d = arch[ym];
    months[ym] = { v: d.v, listedV: ((s.settings || {}).archiveV || {})[ym], records: (d.attendance || []).length, staffRecords: (d.staffAttendance || []).length };
    (d.attendance || []).forEach((r) => { if (mainA.has(r.id) || seenA.has(r.id)) dupA++; seenA.add(r.id); if (String(r.date).slice(0, 7) !== ym) archNewer++; });
    (d.staffAttendance || []).forEach((r) => { if (mainS.has(r.id) || seenS.has(r.id)) dupS++; seenS.add(r.id); if (String(r.date).slice(0, 7) !== ym) archNewer++; });
  });
  let coins = null;
  try {
    const { withState } = require("../lib/appcode");
    const full = S.withArchives(s, arch), act = (s.roster || []).filter((r) => r.active !== false);
    const sum = (st) => Math.round(act.reduce((t, r) => t + (withState(st).computeStats(r.id, {}).balance || 0), 0) * 100) / 100;
    coins = { allStudentsTotal: sum(full), withoutOlderMonths: sum(s) };
  } catch (e) { coins = { error: String(e.message || e).slice(0, 120) }; }
  const mainDates = (s.attendance || []).map((r) => r.date).sort();
  return { months, mainRecords: (s.attendance || []).length, mainStaffRecords: (s.staffAttendance || []).length, mainOldest: mainDates[0] || null,
    // A record briefly in both places (edited on a device that was still loading that month) is
    // counted once -- the main copy wins -- and moves into its month on the next save from a device
    // that has it. recordsInWrongMonth should always be 0.
    recordsWaitingToTidy: dupA + dupS, recordsInWrongMonth: archNewer, coins };
}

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
      olderMonthsSeparate: !!(s.settings && s.settings.archiveOn), monthsArchived: Object.keys((s.settings && s.settings.archiveV) || {}).length,
      integrity: await integrity(s) });
  } catch (e) {
    res.status(200).json({ ok: false, project: sa.project_id, problem: "Couldn't read the data: " + (e.message || String(e)).slice(0, 200) });
  }
};

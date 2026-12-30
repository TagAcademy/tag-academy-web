// POST /api/trips  -- trips in the TAG vehicles: a dashboard photo before leaving, and a dashboard
// photo plus a photo of the inside at the end. The times are the server's own, never typed in.
//
// Who: admins, staff with "Drives TAG vehicles" (staff.drivesVehicles, Admin > Staff Accounts) and
// Head Staff (canClockInOut). Admins and Head Staff see everyone's trips; a driver sees his own.
// Everything is kept where only this server can read it (trips/, tripPhotos/, secrets/tripSheet).
//
// Signed in (Authorization: Bearer <ID token>):
//   list  {}                                          his open trip, recent trips, who's out now
//   start { id, vehicle, place, details, photo, agoMs }   agoMs: how long ago the photo was taken
//   end   { id, photo, inside, problem, agoMs }       (a slow connection doesn't change the time)
//   missed { id }                                     end it without photos -- marked as such
//   photo { id, which: start | end | inside }
//   sync  {}                                          copy waiting trips to the Google Sheet
//   remove { id }                                     (admin) take it off the list
//   setup {} / connect { url }                        (admin) the Google Sheet connection
const crypto = require("crypto");
const fb = require("./_firebase");
const S = require("./_server");
const tripsheet = require("../lib/tripsheet");

const VEHICLES = { tahoe: "Tahoe", van: "15-passenger van" };
// Places that need a word about where exactly.
const PLACES = { aizik: "Rabbi Aizik’s house", zalmy: "Rabbi Zalmy’s house", errand: "Store or errand", outing: "Trip with boys", other: "Somewhere else" };
const NEEDS_DETAILS = ["errand", "outing", "other"];
const KEEP_PHOTOS_MS = 60 * 86400000; // here; the Drive copies stay
const MAX_AGO_MS = 30 * 60000;

const trips = () => fb.db().collection("trips");
const photoRef = (id, which) => fb.db().collection("tripPhotos").doc(id + "_" + which);
const sheetRef = () => fb.db().collection("secrets").doc("tripSheet");
const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const seesAll = (me) => me.role === "admin" || !!me.rec.canClockInOut;
const canUse = (me) => me.ptype === "staff" && me.role !== "family" && (seesAll(me) || !!me.rec.drivesVehicles);

function picture(v, what) {
  v = String(v || "");
  if (!v) throw bad("Take the photo of " + what + " first.");
  if (v.length > 950000) throw bad("That photo is too big — take it again.");
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) throw bad("That photo couldn’t be read — take it again.");
  return v;
}
function takenAt(agoMs) { const n = Number(agoMs); return Date.now() - (n > 0 ? Math.min(n, MAX_AGO_MS) : 0); }
const ny = (ms, opt) => new Date(ms).toLocaleString("en-US", Object.assign({ timeZone: "America/New_York" }, opt));
const nyDate = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const nyTime = (ms) => ny(ms, { hour: "numeric", minute: "2-digit" });
const STATUS = { out: "Out now", done: "Finished", missed: "No end photos", removed: "Removed" };

// What the page gets: never the photos themselves.
const forPage = (t) => ({ id: t.id, status: t.status, by: t.by, vehicle: VEHICLES[t.vehicle], place: PLACES[t.place], details: t.details,
  startedAt: t.startedAt, endedAt: t.endedAt || null, problem: t.problem || "", notes: t.notes || "", photos: t.photos || [] });

async function mineOpen(me) {
  const s = await trips().where("byUid", "==", me.uid).where("status", "==", "out").limit(1).get();
  return s.empty ? null : Object.assign({ id: s.docs[0].id }, s.docs[0].data());
}

// Copy one trip (and the photos not copied yet) to the Google Sheet. The row is found by trip id
// and a photo by its file name, so sending twice changes nothing.
async function sendTrip(cfg, t) {
  const photos = {}, links = t.links || {};
  for (const which of t.photos || []) {
    if (links[which]) continue;
    const p = await photoRef(t.id, which).get();
    if (p.exists) photos[which] = p.data().data;
  }
  const row = { id: t.id, status: STATUS[t.status], driver: t.by, vehicle: VEHICLES[t.vehicle], place: PLACES[t.place], details: t.details, date: nyDate(t.startedAt),
    start: nyTime(t.startedAt), end: t.endedAt ? (nyDate(t.endedAt) !== nyDate(t.startedAt) ? nyDate(t.endedAt) + " " : "") + nyTime(t.endedAt) : "", problem: t.problem || "", notes: t.notes || "", links,
    fileName: nyDate(t.startedAt) + " " + t.id };
  const r = await postSheet(cfg, { trip: row, photos });
  await fb.db().runTransaction(async (tx) => {
    const ref = trips().doc(t.id), cur = await tx.get(ref);
    if (!cur.exists) return;
    // Changed while it was being sent (the trip just ended)? Keep it waiting.
    const same = (cur.data().rev || 0) === (t.rev || 0);
    tx.update(ref, { links: Object.assign({}, cur.data().links || {}, r.links || {}), waiting: !same });
  });
  for (const which of Object.keys(photos)) if ((r.links || {})[which]) await photoRef(t.id, which).update({ expireAt: Date.now() + KEEP_PHOTOS_MS });
}
async function postSheet(cfg, payload) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 40000);
  try {
    const res = await fetch(cfg.url, { method: "POST", redirect: "follow", signal: ctl.signal, headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(Object.assign({ secret: cfg.secret }, payload)) });
    let d = null;
    try { d = JSON.parse(await res.text()); } catch (e) {}
    if (!d) throw bad("The sheet’s script didn’t answer properly. Check the link, and that “Who has access” is Anyone.", 502);
    if (!d.ok) throw bad("The sheet’s script said: " + String(d.error || "unknown problem").slice(0, 200), 502);
    return d;
  } catch (e) { throw e.status ? e : bad("Couldn’t reach the sheet’s script.", 502); }
  finally { clearTimeout(timer); }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  try {
    const me = await S.caller(req), b = S.body(req);
    if (!canUse(me)) return S.send(res, 403, { ok: false, error: "Only staff who drive the TAG vehicles can use this." });
    const who = { uid: me.uid, name: me.name }, admin = me.role === "admin";
    const needAdmin = () => { if (!admin) throw bad("Only an admin can do that.", 403); };
    const getTrip = async () => {
      const id = String(b.id || "");
      if (!/^t_[a-z0-9]{12,40}$/.test(id)) throw bad("Which trip?");
      const s = await trips().doc(id).get();
      if (!s.exists) throw bad("That trip isn’t there anymore.", 404);
      const t = Object.assign({ id }, s.data());
      if (t.byUid !== me.uid && !seesAll(me)) throw bad("That’s someone else’s trip.", 403);
      return t;
    };

    if (b.action === "list") {
      const [open, recent, sheet] = await Promise.all([mineOpen(me), trips().orderBy("startedAt", "desc").limit(100).get(), sheetRef().get()]);
      const all = recent.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter((t) => t.status !== "removed");
      const list = seesAll(me) ? all : all.filter((t) => t.byUid === me.uid).slice(0, 10);
      const out = { ok: true, open: open ? forPage(open) : null, trips: list.map(forPage), seesAll: seesAll(me), isAdmin: admin,
        waiting: list.some((t) => t.waiting), connected: !!(sheet.exists && sheet.data().url) };
      return S.send(res, 200, out);
    }

    if (b.action === "start") {
      const id = String(b.id || "");
      if (!/^t_[a-z0-9]{12,40}$/.test(id)) throw bad("Something’s missing — reload the page and try again.");
      if (!Object.prototype.hasOwnProperty.call(VEHICLES, b.vehicle)) throw bad("Choose the vehicle.");
      if (!Object.prototype.hasOwnProperty.call(PLACES, b.place)) throw bad("Choose where you’re going.");
      const details = String(b.details || "").trim().slice(0, 120);
      if (NEEDS_DETAILS.includes(b.place) && !details) throw bad("Write where exactly.");
      const data = picture(b.photo, "the dashboard"), startedAt = takenAt(b.agoMs);
      let trip = null;
      await fb.db().runTransaction(async (tx) => {
        const ref = trips().doc(id), had = await tx.get(ref);
        if (had.exists) { // the same tap sent twice
          if (had.data().byUid !== me.uid) throw bad("Something went wrong — reload the page and try again.", 409);
          trip = Object.assign({ id }, had.data()); return;
        }
        const out = await tx.get(trips().where("status", "==", "out").limit(20));
        const open = out.docs.map((d) => d.data());
        if (open.some((t) => t.byUid === me.uid)) throw bad("You still have a trip open. Finish that one first.", 409);
        const other = open.find((t) => t.vehicle === b.vehicle);
        trip = { by: me.name, byUid: me.uid, vehicle: b.vehicle, place: b.place, details, startedAt, savedAt: Date.now(), status: "out", photos: ["start"], problem: "",
          notes: other ? "Started while " + other.by + "’s trip in the same vehicle was still open." : "", rev: 1, waiting: true };
        tx.set(photoRef(id, "start"), { data, at: startedAt });
        tx.set(ref, trip);
        trip = Object.assign({ id }, trip);
      });
      return S.send(res, 200, { ok: true, open: forPage(trip) });
    }

    if (b.action === "end" || b.action === "missed") {
      const t = await getTrip();
      if (t.byUid !== me.uid && !admin) throw bad("Only the driver can finish this trip.", 403);
      if (t.status !== "out") return S.send(res, 200, { ok: true, already: true });
      const missed = b.action === "missed";
      const dash = missed ? null : picture(b.photo, "the dashboard"), inside = missed ? null : picture(b.inside, "the inside");
      const at = missed ? null : Math.max(takenAt(b.agoMs), t.startedAt);
      await fb.db().runTransaction(async (tx) => {
        const ref = trips().doc(t.id), cur = await tx.get(ref);
        if (!cur.exists || cur.data().status !== "out") return;
        const c = cur.data();
        if (!missed) { tx.set(photoRef(t.id, "end"), { data: dash, at }); tx.set(photoRef(t.id, "inside"), { data: inside, at }); }
        tx.update(ref, missed
          ? { status: "missed", notes: [c.notes, "Closed " + nyDate(Date.now()) + " " + nyTime(Date.now()) + " by " + me.name + " without end photos."].filter(Boolean).join(" "), rev: c.rev + 1, waiting: true }
          : { status: "done", endedAt: at, problem: String(b.problem || "").trim().slice(0, 500), photos: ["start", "end", "inside"], rev: c.rev + 1, waiting: true });
      });
      if (missed) await S.audit(who, "tripNoEndPhotos", { id: t.id, driver: t.by });
      return S.send(res, 200, { ok: true });
    }

    if (b.action === "photo") {
      const t = await getTrip();
      if (!["start", "end", "inside"].includes(b.which)) throw bad("Which photo?");
      const p = await photoRef(t.id, b.which).get();
      if (p.exists) return S.send(res, 200, { ok: true, data: p.data().data });
      const link = (t.links || {})[b.which];
      return S.send(res, 200, link ? { ok: true, link } : { ok: false, error: "No photo." });
    }

    if (b.action === "sync") {
      const s = await sheetRef().get(), cfg = s.exists ? s.data() : {};
      if (!cfg.url) return S.send(res, 200, { ok: true, sent: 0, connected: false });
      const w = await trips().where("waiting", "==", true).limit(3).get();
      for (const d of w.docs) await sendTrip(cfg, Object.assign({ id: d.id }, d.data()));
      const old = await fb.db().collection("tripPhotos").where("expireAt", "<", Date.now()).limit(10).get();
      for (const d of old.docs) await d.ref.delete();
      return S.send(res, 200, { ok: true, sent: w.docs.length, more: w.docs.length === 3 });
    }

    if (b.action === "remove") {
      needAdmin();
      const t = await getTrip();
      await trips().doc(t.id).update({ status: "removed", notes: [t.notes, "Removed by " + me.name + "."].filter(Boolean).join(" "), rev: (t.rev || 0) + 1, waiting: true });
      await S.audit(who, "tripRemove", { id: t.id, driver: t.by });
      return S.send(res, 200, { ok: true });
    }

    if (b.action === "setup") {
      needAdmin();
      const s = await sheetRef().get();
      let secret = s.exists && s.data().secret;
      if (!secret) { secret = crypto.randomBytes(24).toString("base64url"); await sheetRef().set({ secret, at: Date.now(), by: me.name }); }
      return S.send(res, 200, { ok: true, script: tripsheet.script(secret) });
    }
    if (b.action === "connect") {
      needAdmin();
      const url = String(b.url || "").trim();
      if (!/^https:\/\/script\.google\.com\/(a\/macros\/[a-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) throw bad("That isn’t the web app link. It starts with https://script.google.com and ends in /exec.");
      const s = await sheetRef().get();
      if (!s.exists || !s.data().secret) throw bad("Copy the script first.");
      const r = await postSheet({ url, secret: s.data().secret }, { action: "ping" });
      await sheetRef().set(Object.assign({}, s.data(), { url, connectedAt: Date.now(), by: me.name }));
      await S.audit(who, "tripSheetConnect", {});
      return S.send(res, 200, { ok: true, sheet: String(r.sheet || "") });
    }
    return S.send(res, 400, { ok: false, error: "Unknown action." });
  } catch (e) { return S.fail(res, e); }
};

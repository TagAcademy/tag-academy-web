// POST /api/shluchim  -- the Shluchim Fund: donations made on the ShulConnect "ShluchimFund" form.
//
// Only staff with "Shluchim Fund access" (staff.shluchimAccess, set in Admin > Staff Accounts) and
// admins can see it. The donations are kept where only this server can read them
// (shluchimDonations/, shluchimFund/settings -- the Firestore rules let no browser in), never in the
// shared app/state every signed-in account can read. Donors' phone numbers and emails are never kept.
//
// Signed in (Authorization: Bearer <ID token>):
//   list {}                               the donations, newest first, total, count and goal
//   add  { name, amount, date, note }     (admin) a donation by hand (cash, a check...)
//   addMany { lines: "Name, amount, date\n..." }  (admin) several at once
//   remove { id }                         (admin)
//   goal { amount }                       (admin) the goal for the progress bar (0 = none)
//   hookKey {}                            (admin) a new key for ShulConnect's webhook (replaces the old)
//   spend { item, amount, date, note, receipt }  record money spent from the fund -- anyone who can see
//                                         it; receipt is an optional photo (a JPEG data URL, kept in
//                                         shluchimReceipts/ so the list stays small)
//   removeSpend { id }                    the person who recorded it, or an admin
//   receipt { id }                        the receipt photo for one expense
// From ShulConnect (the form's "webhook" submission action, POST /api/shluchim?k=<key>):
//   the submission's answers -- the donor's name and the "donation_amount" -- are recorded, once per
//   submission. Anything it can't read is still kept (with what came in) so an admin can fix it.
const crypto = require("crypto");
const fb = require("./_firebase");
const S = require("./_server");

const r2 = (n) => Math.round(Number(n) * 100) / 100;
const col = () => fb.db().collection("shluchimDonations");
const settingsRef = () => fb.db().collection("shluchimFund").doc("settings");
const spendCol = () => fb.db().collection("shluchimExpenses");
const receiptRef = (id) => fb.db().collection("shluchimReceipts").doc(id);
const canSee = (me) => me.role === "admin" || (me.ptype === "staff" && !!me.rec.shluchimAccess);

// Pull the donor's name, the amount and the submission id out of whatever ShulConnect sends.
function readHook(body) {
  let name = "", amount = null, subId = "", when = "";
  const nameOf = (v) => (v && typeof v === "object" ? [v.firstName || v.first || "", v.lastName || v.last || ""].join(" ").trim() : String(v || "").trim());
  const walk = (o, depth) => {
    if (!o || typeof o !== "object" || depth > 6) return;
    if (Array.isArray(o)) {
      // [{ field: "Name", value: "..." }] shaped answers
      o.forEach((x) => {
        if (x && typeof x === "object" && "value" in x && (x.field || x.label || x.id)) {
          const k = String(x.field || x.label || x.id).toLowerCase();
          if (!name && (k === "name" || k.includes("full name"))) name = nameOf(x.value);
          if (amount === null && /donation_amount|donation amount|^amount$/.test(k) && !isNaN(Number(x.value))) amount = Number(x.value);
        }
        walk(x, depth + 1);
      });
      return;
    }
    Object.keys(o).forEach((key) => {
      const v = o[key], k = key.toLowerCase();
      if (amount === null && /donation_amount|paymentamountmajorunits/.test(k) && v !== "" && !isNaN(Number(v))) amount = Number(v);
      if (!name && (k === "name" || k === "field-b90d4be9-902e-498c-9fc7-e18148b8318b" || k === "submittername" || k === "fullname")) name = nameOf(v);
      if (!subId && (k === "submissionid" || k === "formsubmissionid" || k === "submission_id")) subId = String(v || "");
      if (!when && (k === "submittedat" || k === "submitted_at" || k === "createdat" || k === "created_at") && !isNaN(Date.parse(v))) when = String(v);
      if (v && typeof v === "object") walk(v, depth + 1);
    });
  };
  walk(body, 0);
  if (!name && body && body.contact) name = nameOf(body.contact);
  if (amount === null && body) for (const k of ["amount", "total", "paymentAmount"]) if (body[k] !== undefined && !isNaN(Number(body[k]))) { amount = Number(body[k]); break; }
  return { name, amount, subId, when };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  const b = S.body(req);
  try {
    // ---- from ShulConnect ----
    let k = req.query && req.query.k;
    if (!k && req.url) { try { k = new URL(req.url, "http://x").searchParams.get("k"); } catch (e) {} }
    if (k) {
      if (!(await S.keyOk("shluchimHook", k))) return S.send(res, 401, { ok: false, error: "Wrong key." });
      const { name, amount, subId, when } = readHook(b);
      const at = when ? Date.parse(when) : Date.now();
      // The donation's own day where the school is (a "date" sent with it wins).
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : new Date(at).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const id = subId ? "sc_" + S.sha256(subId).slice(0, 24) : "sc_" + crypto.randomBytes(9).toString("hex");
      const ref = col().doc(id);
      if (subId && (await ref.get()).exists) return S.send(res, 200, { ok: true, duplicate: true });
      const ok = amount !== null && amount > 0;
      await ref.set({ name: name || "(no name)", amount: ok ? r2(amount) : 0, date, at, via: "ShulConnect",
        needsCheck: !ok || !name, raw: ok && name ? null : JSON.stringify(b).slice(0, 3000) });
      return S.send(res, 200, { ok: true });
    }

    // ---- signed in ----
    const me = await S.caller(req);
    if (!canSee(me)) return S.send(res, 403, { ok: false, error: "Only the shluchim can see the Shluchim Fund." });
    const who = { uid: me.uid, name: me.name };
    if (b.action === "list") {
      const snap = await col().orderBy("at", "desc").limit(2000).get();
      // Entries ShulConnect sent that couldn't be read are only for admins (to fix).
      const donations = snap.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter((d) => me.role === "admin" || !d.needsCheck);
      const st = await settingsRef().get();
      const sett = st.exists ? st.data() : {};
      const total = r2(donations.reduce((t, d) => t + (Number(d.amount) || 0), 0));
      const hook = await fb.db().collection("secrets").doc("shluchimHook").get();
      const sp = await spendCol().orderBy("at", "desc").limit(2000).get();
      const expenses = sp.docs.map((d) => Object.assign({ id: d.id }, d.data()));
      const spent = r2(expenses.reduce((t, x) => t + (Number(x.amount) || 0), 0));
      return S.send(res, 200, { ok: true, donations, total, count: donations.filter((d) => d.amount > 0).length, goal: Number(sett.goal) || 0,
        expenses, spent, left: r2(total - spent),
        connected: hook.exists && (hook.data().keyHashes || []).length > 0, isAdmin: me.role === "admin", me: { uid: me.uid } });
    }
    if (b.action === "spend") {
      const item = String(b.item || "").trim().slice(0, 120), amount = r2(b.amount), note = String(b.note || "").trim().slice(0, 300);
      if (!item) return S.send(res, 400, { ok: false, error: "Say what it was for." });
      if (!(amount > 0)) return S.send(res, 400, { ok: false, error: "Enter how much it cost." });
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      let receipt = null;
      if (b.receipt) {
        receipt = String(b.receipt);
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(receipt)) return S.send(res, 400, { ok: false, error: "That receipt picture couldn’t be read — try another photo." });
        if (receipt.length > 950000) return S.send(res, 400, { ok: false, error: "That receipt picture is too big." });
      }
      const id = "x_" + crypto.randomBytes(9).toString("hex");
      if (receipt) await receiptRef(id).set({ data: receipt, at: Date.now() });
      await spendCol().doc(id).set({ item, amount, date, note, at: Date.parse(date + "T12:00:00Z") || Date.now(), enteredAt: Date.now(), by: me.name, byUid: me.uid, hasReceipt: !!receipt });
      await S.audit(who, "shluchimSpend", { item, amount });
      return S.send(res, 200, { ok: true, id });
    }
    if (b.action === "removeSpend") {
      const ref = spendCol().doc(String(b.id || "")), snap = await ref.get();
      if (!snap.exists) return S.send(res, 404, { ok: false, error: "That’s already gone." });
      const x = snap.data();
      if (me.role !== "admin" && x.byUid !== me.uid) return S.send(res, 403, { ok: false, error: "Only whoever recorded it, or an admin, can remove it." });
      await ref.delete();
      await receiptRef(String(b.id)).delete().catch(() => {});
      await S.audit(who, "shluchimSpendRemove", { item: x.item, amount: x.amount });
      return S.send(res, 200, { ok: true });
    }
    if (b.action === "receipt") {
      const snap = await receiptRef(String(b.id || "")).get();
      if (!snap.exists) return S.send(res, 404, { ok: false, error: "No receipt picture for this one." });
      return S.send(res, 200, { ok: true, data: snap.data().data });
    }
    if (me.role !== "admin") return S.send(res, 403, { ok: false, error: "Only an admin can change the Shluchim Fund." });
    const addOne = async (name, amount, date, note) => {
      name = String(name || "").trim().slice(0, 80); amount = r2(amount);
      if (!name) throw Object.assign(new Error("Enter the donor’s name."), { status: 400 });
      if (!(amount > 0)) throw Object.assign(new Error("Enter the amount for " + name + "."), { status: 400 });
      const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? date : new Date().toISOString().slice(0, 10);
      await col().doc("m_" + crypto.randomBytes(9).toString("hex")).set({ name, amount, date: d, at: Date.parse(d + "T12:00:00Z") || Date.now(), via: "Entered by " + me.name, note: String(note || "").slice(0, 120) });
    };
    if (b.action === "add") {
      await addOne(b.name, b.amount, b.date, b.note);
      await S.audit(who, "shluchimAdd", { name: b.name, amount: r2(b.amount) });
      return S.send(res, 200, { ok: true });
    }
    if (b.action === "addMany") {
      const lines = String(b.lines || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 500);
      const parsed = lines.map((l, i) => {
        const m = /^(.*?)[,\t]\s*\$?\s*([\d,]+(?:\.\d+)?)\s*(?:[,\t]\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(l);
        if (!m) throw Object.assign(new Error("Line " + (i + 1) + " should look like: Name, amount, 2026-11-23"), { status: 400 });
        return [m[1], Number(m[2].replace(/,/g, "")), m[3]];
      });
      for (const [n, a, d] of parsed) await addOne(n, a, d);
      await S.audit(who, "shluchimAdd", { count: parsed.length });
      return S.send(res, 200, { ok: true, added: parsed.length });
    }
    if (b.action === "remove") {
      if (!b.id) return S.send(res, 400, { ok: false, error: "Which one?" });
      await col().doc(String(b.id)).delete();
      await S.audit(who, "shluchimRemove", { id: b.id });
      return S.send(res, 200, { ok: true });
    }
    if (b.action === "goal") {
      const goal = Math.max(0, r2(b.amount) || 0);
      await settingsRef().set({ goal, at: Date.now(), by: me.name });
      return S.send(res, 200, { ok: true });
    }
    if (b.action === "hookKey") {
      const key = crypto.randomBytes(24).toString("base64url");
      await fb.db().collection("secrets").doc("shluchimHook").set({ keyHashes: [S.sha256(key)], at: Date.now(), by: me.name });
      await S.audit(who, "shluchimHook", {});
      return S.send(res, 200, { ok: true, key });
    }
    return S.send(res, 400, { ok: false, error: "Unknown action." });
  } catch (e) { return S.fail(res, e); }
};
module.exports.readHook = readHook;

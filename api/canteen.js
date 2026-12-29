// POST /api/canteen  { key, action, ... }  -- the shared canteen tablet.
//
// The tablet never signs in to the data itself. It holds only a canteen key -- from pairing with a
// code (pairStart / pairCheck below, typed in by an admin in Canteen > Canteen tablet; see
// api/_pair.js) or from a link -- stored only scrambled in secrets/canteen. With its key it can:
//   items {}                                  the items for sale, with prices and stock
//   buy   { username, password, cart, date }  a student pays with their own coins: their
//                                             username and password are checked for this one
//                                             purchase (same lockout as the sign-in page);
//                                             students and staff both pay from their own coins
//   clockList {}                              staff with Time Clock access: who's clocked in
//   clock { staffId, pin, category, closeAt, thenIn }  clock in or out with their own PIN (see
//                                             _server.js verifyPin). closeAt: first end a session
//                                             left open from an earlier day at that time; thenIn:
//                                             also clock in now after that.
//   payOther { method: "cash"|"coins", cart, date }  paid into the canteen box instead (cash, or
//                                             physical TAG coins): records the sale and the stock
const S = require("./_server");
const canteen = require("./_canteen");
const pair = require("./_pair");

module.exports = async (req, res) => {
  if (req.method !== "POST") return S.send(res, 405, { ok: false, error: "Use POST." });
  const b = S.body(req);
  try {
    if (b.action === "pairStart") return S.send(res, 200, await pair.start("canteen"));
    if (b.action === "pairCheck") { const [code, out] = await pair.check("canteen", b.code, b.pairId); return S.send(res, code, out); }
    if (!(await S.keyOk("canteen", b.key))) return S.send(res, 401, { ok: false, error: "This tablet isn’t connected — open the link from Canteen › Canteen tablet on it." });
    if (b.action === "items") {
      const st = await S.readState();
      return S.send(res, 200, { ok: true, items: canteen.itemsForShop(st || {}) });
    }
    if (b.action === "clockList") {
      const st = (await S.readState()) || {};
      const tc = st.timeClock || [];
      const staff = (st.staff || []).filter((s) => s.canClockInOut && !S.isGraduated("staff", s)).sort((a, b) => String(a.name).localeCompare(String(b.name))).map((s) => {
        const open = tc.find((e) => e.staffId === s.id && !e.dayOff && !e.clockOutAt);
        return { id: s.id, name: s.name, pin: !!s.hasClockPin, since: open ? open.clockInAt : null };
      });
      return S.send(res, 200, { ok: true, staff });
    }
    if (b.action === "clock") {
      const staffId = String(b.staffId || "");
      await S.verifyPin(staffId, b.pin);
      const now = Date.now();
      let out = null;
      await S.changeState((st) => {
        const me = (st.staff || []).find((s) => s.id === staffId);
        if (!me || !me.canClockInOut || S.isGraduated("staff", me)) throw Object.assign(new Error("This account can’t use the Time Clock."), { status: 403 });
        st.timeClock = st.timeClock || [];
        let open = st.timeClock.find((e) => e.staffId === staffId && !e.dayOff && !e.clockOutAt);
        out = { name: me.name };
        if (b.closeAt != null) {
          const at = Number(b.closeAt);
          if (!open || !(at > open.clockInAt) || at > now) throw Object.assign(new Error("Pick a time after you clocked in that’s already passed."), { status: 400 });
          open.clockOutAt = at; open.endSetAt = now; open.editedBy = me.name + " (tablet)";
          out.closed = at; open = null;
          if (!b.thenIn) { out.action = "fixed"; return st; }
        }
        if (open) { open.clockOutAt = now; out.action = "out"; out.at = now; out.since = open.clockInAt; }
        else {
          const cat = String(b.category || "Student").slice(0, 40);
          st.timeClock.push({ id: "tc_" + require("crypto").randomBytes(5).toString("hex"), staffId, clockInAt: now, clockOutAt: null, category: cat, via: "tablet" });
          out.action = "in"; out.at = now; out.category = cat;
        }
        return st;
      });
      await S.audit({ uid: S.uidFor("staff", staffId), name: out.name }, "tabletClock", { name: out.name, action: out.action });
      return S.send(res, 200, Object.assign({ ok: true }, out));
    }
    if (b.action === "payOther") {
      let out = null;
      await S.changeState((st) => { out = canteen.sellOther(st, b.cart, b.method, { by: "Canteen tablet" }, "tablet", b.date); return st; });
      await S.audit({ uid: "canteen_tablet", name: "Canteen tablet" }, "canteenBuy", { total: out.total, items: out.lines, method: b.method, via: "tablet" });
      return S.send(res, 200, { ok: true, total: out.total, method: b.method });
    }
    if (b.action === "buy") {
      const { ptype, rec } = await S.verifyLogin(b.username, b.password);
      if (S.roleOf(ptype, rec) === "family") return S.send(res, 403, { ok: false, error: "This account can’t buy at the canteen." });
      const name = S.displayName(ptype, rec);
      let out = null;
      await S.changeState((st) => {
        const me = S.findPerson(st, ptype, rec.id);
        if (!me || S.isGraduated(ptype, me)) throw Object.assign(new Error("This account can’t buy anymore."), { status: 403 });
        out = canteen.buy(st, { ptype, id: rec.id }, b.cart, name, "tablet", b.date);
        return st;
      });
      await S.audit({ uid: S.uidFor(ptype, rec.id), name }, "canteenBuy", { total: out.total, items: out.lines, via: "tablet" });
      return S.send(res, 200, { ok: true, first: ptype === "staff" ? String(rec.name || "").split(" ")[0] : rec.first, total: out.total, balance: out.balance });
    }
    return S.send(res, 400, { ok: false, error: "Unknown action." });
  } catch (e) { return S.fail(res, e); }
};

// The canteen's one rule for a purchase, shared by someone's own phone (api/me.js "buy") and the
// canteen tablet (api/canteen.js). Students and staff both buy; each pays from their own coins. Items live in state.canteen.items:
//   { id, name, emoji, price, cashPrice (dollars, or none = not sold for cash), stock (a number, or null = not counted), lowAt, barcode, active }
// A student's purchase is one ordinary "Spent/Redeemed" ledger entry, a staff member's one "Charge"
// in staffLedger (so balances, coin history and reports need nothing new), marked canteen: true and
// listing what was bought; stock goes down by what was sold.
// Paying in cash or with physical TAG coins is kept in state.canteen.sales instead (see sellOther).
const { withState } = require("../lib/appcode");

const r2 = (n) => Math.round(Number(n) * 100) / 100;
const refuse = (msg) => { throw Object.assign(new Error(msg), { status: 400 }); };

function dayOf(d) {
  const utc = new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ""))) return utc;
  return Math.abs(Date.parse(d) - Date.parse(utc)) <= 86400000 ? d : utc;
}

// The cart as [{ id, qty }] -> checked lines (stock checked). Throws (nothing is saved) if wrong.
function checkCart(st, cart) {
  const items = ((st.canteen || {}).items) || [];
  const want = new Map();
  (Array.isArray(cart) ? cart : []).forEach((c) => {
    const qty = Math.floor(Number(c && c.qty));
    if (c && typeof c.id === "string" && qty > 0) want.set(c.id, (want.get(c.id) || 0) + qty);
  });
  if (!want.size) refuse("Nothing in the cart.");
  const lines = [];
  want.forEach((qty, id) => {
    const it = items.find((x) => x.id === id);
    if (!it || it.active === false) refuse("Something in the cart isn’t sold anymore — take it out and try again.");
    if (qty > 50) refuse("That’s a lot of " + it.name + " — at most 50 at a time.");
    if (typeof it.stock === "number" && it.stock < qty) refuse(it.stock <= 0 ? it.name + " is sold out." : "There " + (it.stock === 1 ? "is" : "are") + " only " + it.stock + " " + it.name + " left.");
    lines.push({ id, name: it.name, qty, price: r2(it.price), cashPrice: typeof it.cashPrice === "number" ? r2(it.cashPrice) : null });
  });
  return lines;
}
function takeStock(st, lines) {
  const items = ((st.canteen || {}).items) || [];
  lines.forEach((l) => { const it = items.find((x) => x.id === l.id); if (it && typeof it.stock === "number") it.stock -= l.qty; });
}
const lineNote = (lines) => lines.map((l) => (l.qty > 1 ? l.qty + "× " : "") + l.name).join(", ");
const newId = () => "cn_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Paying from the buyer's own TAG coin balance. `buyer` is { ptype: "student"|"staff", id }.
// `date` is the buyer's own calendar date (their device's), used if it's within a day of now.
function buy(st, buyer, cart, enteredBy, via, date) {
  const lines = checkCart(st, cart);
  const total = r2(lines.reduce((s, l) => s + l.price * l.qty, 0));
  const staff = buyer.ptype === "staff";
  const app = withState(st);
  const bal = staff ? app.computeStaffStats(buyer.id, {}).balance : app.computeStats(buyer.id, {}).balance;
  if (total > bal + 1e-9) refuse("That’s " + total + " TAG coins, and you have " + r2(bal) + ".");
  takeStock(st, lines);
  const entry = {
    id: newId(), date: dayOf(date), amount: total, canteen: true, items: lines.map(({ cashPrice, ...l }) => l), via: via || "phone",
    note: "Canteen: " + lineNote(lines), enteredBy, enteredAt: Date.now(),
  };
  if (staff) { st.staffLedger = st.staffLedger || []; st.staffLedger.push(Object.assign({ staffId: buyer.id, type: "Charge" }, entry)); }
  else { st.ledger = st.ledger || []; st.ledger.push(Object.assign({ studentId: buyer.id, type: "Spent/Redeemed" }, entry)); }
  return { total, lines, balance: r2(bal - total) };
}

// Paying in cash ("cash", at each item's cash price) or with physical TAG coins ("coins", at the
// TAG coin price): no balance changes -- the money goes in the canteen box -- but the stock goes
// down and the sale is kept in state.canteen.sales so an admin can count the box against it.
function sellOther(st, cart, method, who, via, date) {
  if (method !== "cash" && method !== "coins") refuse("Choose how you’re paying.");
  const lines = checkCart(st, cart);
  if (method === "cash") { const no = lines.find((l) => l.cashPrice === null); if (no) refuse(no.name + " doesn’t have a cash price — pay with TAG coins instead."); }
  const total = r2(lines.reduce((s, l) => s + (method === "cash" ? l.cashPrice : l.price) * l.qty, 0));
  takeStock(st, lines);
  st.canteen.sales = st.canteen.sales || [];
  st.canteen.sales.push(Object.assign({ id: newId(), date: dayOf(date), at: Date.now(), method, total, via: via || "phone", items: lines, note: lineNote(lines) }, who || {}));
  // Keep the list from growing forever: the last 2000 sales.
  if (st.canteen.sales.length > 2000) st.canteen.sales = st.canteen.sales.slice(-2000);
  return { total, lines };
}

// What a shop screen needs to show (no barcodes are secret, but nothing else is sent).
function itemsForShop(st) {
  return (((st.canteen || {}).items) || []).filter((x) => x.active !== false)
    .map((x) => ({ id: x.id, name: x.name, emoji: x.emoji || "", price: r2(x.price), cashPrice: typeof x.cashPrice === "number" ? r2(x.cashPrice) : null, stock: typeof x.stock === "number" ? x.stock : null, barcode: x.barcode || "" }));
}

// A canteen-manager student (roster canteenManager, set by an admin) changing the items -- the same
// edits an admin makes in the Canteen tab, checked here because students can't write the data
// directly. Refunds and the tablet stay admin-only. op: "save" | "delete" | "restock" | "hide".
function manage(st, op, p) {
  st.canteen = st.canteen || {}; st.canteen.items = st.canteen.items || [];
  const items = st.canteen.items;
  const find = () => { const it = items.find((x) => x.id === p.id); if (!it) refuse("That item isn’t there anymore."); return it; };
  if (op === "save") {
    const name = String(p.name || "").trim().slice(0, 60);
    if (!name) refuse("Give the item a name.");
    const price = r2(p.price);
    if (!(price >= 0) || price > 10000) refuse("Enter the price in TAG coins.");
    const cashPrice = p.cashPrice === null || p.cashPrice === "" || p.cashPrice === undefined ? null : r2(p.cashPrice);
    if (cashPrice !== null && !(cashPrice >= 0 && cashPrice <= 10000)) refuse("The cash price should be a number (or empty).");
    const stock = p.stock === null || p.stock === "" || p.stock === undefined ? null : Math.floor(Number(p.stock));
    if (stock !== null && !(stock >= 0 && stock <= 100000)) refuse("Stock should be a number (or empty).");
    const fields = { name, emoji: String(p.emoji || "").trim().slice(0, 8), price, cashPrice, stock,
      lowAt: Math.max(0, Math.min(1000, Math.floor(Number(p.lowAt) || 0))), barcode: String(p.barcode || "").trim().slice(0, 40) };
    const existing = typeof p.id === "string" && items.find((x) => x.id === p.id);
    if (existing) Object.assign(existing, fields);
    else {
      const id = typeof p.id === "string" && /^ci_[a-z0-9]{3,20}$/.test(p.id) ? p.id : "ci_" + Math.random().toString(36).slice(2, 9);
      items.push(Object.assign({ id, active: true, createdAt: new Date().toISOString().slice(0, 10) }, fields));
    }
    return { what: (existing ? "edited " : "added ") + name };
  }
  if (op === "delete") { const it = find(); st.canteen.items = items.filter((x) => x !== it); return { what: "deleted " + it.name }; }
  if (op === "restock") {
    const it = find(), n = Math.floor(Number(p.n));
    if (!(n > 0 && n <= 10000)) refuse("How many are you adding?");
    it.stock = (typeof it.stock === "number" ? Math.max(0, it.stock) : 0) + n;
    return { what: "added " + n + " " + it.name };
  }
  if (op === "hide") { const it = find(); it.active = it.active === false; return { what: (it.active ? "showed " : "hid ") + it.name }; }
  refuse("Unknown change.");
}

module.exports = { buy, sellOther, itemsForShop, manage };

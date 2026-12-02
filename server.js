// Neighbor Gatherings: self-hosted backend. Needs Node 22+ and `npm install` (for nodemailer).
// Data lives in ./data/gatherings.db (SQLite). Run: node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 8787;
fs.mkdirSync(path.join(__dirname, "data"), { recursive: true });
const db = new DatabaseSync(path.join(__dirname, "data", "gatherings.db"));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, host_name TEXT, title TEXT NOT NULL, description TEXT, location TEXT NOT NULL, starts_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rsvps (id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, name TEXT NOT NULL, guests INTEGER NOT NULL, contact TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reminders_sent (event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, email TEXT NOT NULL, sent_at TEXT NOT NULL, PRIMARY KEY (event_id, email));
`);
if (!db.prepare("PRAGMA table_info(rsvps)").all().some((c) => c.name === "email")) db.exec("ALTER TABLE rsvps ADD COLUMN email TEXT");

const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

/* ---------------- Email reminders ---------------- */
const MAIL = {
  host: process.env.SMTP_HOST, port: +(process.env.SMTP_PORT || 465), user: process.env.SMTP_USER, pass: process.env.SMTP_PASS,
  from: process.env.MAIL_FROM || process.env.SMTP_USER,
  site: (process.env.PUBLIC_URL || "https://weekh.github.io/neighbor-gatherings/").replace(/\/?$/, "/"),
  hour: process.env.REMINDER_HOUR === undefined || process.env.REMINDER_HOUR === "" ? 0 : +process.env.REMINDER_HOUR
};
const mailOn = !!(MAIL.host && MAIL.user && MAIL.pass);
const transport = mailOn ? require("nodemailer").createTransport({ host: MAIL.host, port: MAIL.port, secure: MAIL.port === 465, auth: { user: MAIL.user, pass: MAIL.pass } }) : null;
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (iso) => new Date(iso).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", hour12: true });

async function sendReminder(ev, to, name, guests, isHost, total) {
  const link = MAIL.site + "#/" + (isHost ? "manage/" : "e/") + ev.id;
  const lines = [
    `Hi ${name},`, "",
    isHost ? `Reminder: your event "${ev.title}" is today.` : `Reminder: "${ev.title}" is today, hosted by ${ev.host_name || "your neighbor"}.`,
    "", `When: ${when(ev.starts_at)}`, `Where: ${ev.location}`,
    ...(ev.description ? ["", ev.description] : []),
    "", isHost ? `Guests expected so far: ${total}.` : `We've counted ${guests} ${guests === 1 ? "person" : "people"} for you.`,
    "", isHost ? `Manage your event: ${link}` : `Event page: ${link}`, "", "See you there!"
  ];
  const html = `<div style="font:16px/1.5 system-ui,sans-serif;max-width:520px"><p>Hi ${escH(name)},</p><p><b>${isHost ? "Reminder: your event is today" : "Reminder: you're invited today"}</b></p>
<h2 style="margin:.2em 0">${escH(ev.title)}</h2><p>📅 ${escH(when(ev.starts_at))}<br>📍 ${escH(ev.location)}</p>${ev.description ? `<p>${escH(ev.description)}</p>` : ""}
<p>${isHost ? `Guests expected so far: <b>${total}</b>.` : `We've counted <b>${guests}</b> ${guests === 1 ? "person" : "people"} for you.`}</p><p><a href="${escH(link)}">${isHost ? "Manage your event" : "Open the event page"}</a></p></div>`;
  await transport.sendMail({ from: MAIL.from, to, subject: `Today: ${ev.title}`, text: lines.join("\n"), html });
}

// Send reminders for one event to everyone (host + RSVPs with an email) not yet reminded.
async function remindEvent(ev) {
  const host = one("SELECT name,email FROM users WHERE id=?", ev.owner);
  const rs = q("SELECT name,email,guests FROM rsvps WHERE event_id=? AND email IS NOT NULL AND email<>''", ev.id);
  const total = one("SELECT COALESCE(SUM(guests),0) AS n FROM rsvps WHERE event_id=?", ev.id).n;
  const targets = [{ name: host.name, email: host.email, guests: 0, isHost: true }, ...rs.map((r) => ({ ...r, isHost: false }))];
  const seen = new Set(); let sent = 0;
  for (const t of targets) {
    const key = t.email.toLowerCase();
    if (seen.has(key) || one("SELECT 1 FROM reminders_sent WHERE event_id=? AND email=?", ev.id, key)) continue;
    seen.add(key);
    try {
      await sendReminder(ev, t.email, t.name, t.guests, t.isHost, total);
      run("INSERT INTO reminders_sent VALUES (?,?,?)", ev.id, key, now()); sent++;
    } catch (e) { console.error("Reminder failed for", t.email, e.message); }
  }
  return sent;
}

let ticking = false;
async function reminderTick() {
  if (!mailOn || ticking) return;
  ticking = true;
  try {
    const t = new Date(), startOfDay = new Date(t.getFullYear(), t.getMonth(), t.getDate());
    if (t < new Date(startOfDay.getTime() + MAIL.hour * 36e5)) return; // too early today
    const endOfDay = new Date(startOfDay.getTime() + 864e5);
    // events happening today (server local time) that haven't started yet
    for (const ev of q("SELECT * FROM events WHERE starts_at>=? AND starts_at<?", startOfDay.toISOString(), endOfDay.toISOString())) {
      if (new Date(ev.starts_at) > t) { const n = await remindEvent(ev); if (n) console.log(`Sent ${n} reminder(s) for "${ev.title}"`); }
    }
  } catch (e) { console.error("Reminder check failed:", e.message); } finally { ticking = false; }
}
setInterval(reminderTick, 5 * 60 * 1000);
setTimeout(reminderTick, 5000);

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  run("INSERT INTO sessions VALUES (?,?,?)", token, userId, Date.now());
  return token;
}
function authed(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer /, "");
  const row = t && one("SELECT u.id,u.name,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created_at>?", t, Date.now() - 30 * 864e5);
  if (!row) throw new HttpError(401, "Please log in.");
  return { user: row, token: t };
}
function ownEvent(user, id) {
  const e = one("SELECT * FROM events WHERE id=?", id);
  if (!e || e.owner !== user.id) throw new HttpError(404, "Event not found.");
  return e;
}

// crude per-IP rate limit for unauthenticated writes
const hits = new Map();
function limit(req, max = 30) {
  const ip = req.socket.remoteAddress + (req.headers["cf-connecting-ip"] || "");
  const k = ip, t = Date.now();
  const arr = (hits.get(k) || []).filter((x) => t - x < 600000);
  arr.push(t); hits.set(k, arr);
  if (arr.length > max) throw new HttpError(429, "Too many requests. Please wait a few minutes.");
}

const routes = [
  ["POST", /^\/api\/signup$/, (req, b) => {
    limit(req, 20);
    const name = clip(b.name, 80), email = clip(b.email, 200).toLowerCase(), pw = String(b.password || "");
    if (!name) throw new HttpError(400, "Please enter your name.");
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, "Please enter a valid email.");
    if (pw.length < 6) throw new HttpError(400, "Password must be at least 6 characters.");
    if (one("SELECT 1 FROM users WHERE email=?", email)) throw new HttpError(409, "That email is already registered.");
    const id = uid(), salt = crypto.randomBytes(16).toString("hex");
    run("INSERT INTO users VALUES (?,?,?,?,?)", id, name, email, salt, hashPw(pw, salt));
    return { token: newSession(id), user: { id, name, email } };
  }],
  ["POST", /^\/api\/login$/, (req, b) => {
    limit(req, 20);
    const u = one("SELECT * FROM users WHERE email=?", clip(b.email, 200).toLowerCase());
    const ok = u && crypto.timingSafeEqual(Buffer.from(hashPw(String(b.password || ""), u.salt), "hex"), Buffer.from(u.hash, "hex"));
    if (!ok) throw new HttpError(401, "Invalid email or password.");
    return { token: newSession(u.id), user: { id: u.id, name: u.name, email: u.email } };
  }],
  ["GET", /^\/api\/features$/, () => ({ email: mailOn })],
  ["GET", /^\/api\/me$/,(req) => ({ user: authed(req).user })],
  ["POST", /^\/api\/logout$/, (req) => { const { token } = authed(req); run("DELETE FROM sessions WHERE token=?", token); return {}; }],
  ["POST", /^\/api\/events$/, (req, b) => {
    const { user } = authed(req);
    const title = clip(b.title, 100), loc = clip(b.location, 150), starts = new Date(b.starts_at);
    if (!title || !loc || isNaN(starts)) throw new HttpError(400, "Please fill in the title, date and place.");
    const e = { id: uid(), owner: user.id, host_name: user.name, title, description: clip(b.description, 1000), location: loc, starts_at: starts.toISOString(), created_at: now() };
    run("INSERT INTO events VALUES (?,?,?,?,?,?,?,?)", e.id, e.owner, e.host_name, e.title, e.description, e.location, e.starts_at, e.created_at);
    return e;
  }],
  ["GET", /^\/api\/events\/mine$/, (req) => {
    const { user } = authed(req);
    return q(`SELECT e.*, COUNT(r.id) AS responses, COALESCE(SUM(r.guests),0) AS guests FROM events e LEFT JOIN rsvps r ON r.event_id=e.id WHERE e.owner=? GROUP BY e.id ORDER BY e.starts_at`, user.id);
  }],
  ["GET", /^\/api\/events\/([\w-]+)$/, (req, b, m) => one("SELECT id,host_name,title,description,location,starts_at,owner FROM events WHERE id=?", m[1]) || null],
  ["DELETE", /^\/api\/events\/([\w-]+)$/, (req, b, m) => { ownEvent(authed(req).user, m[1]); run("DELETE FROM events WHERE id=?", m[1]); return {}; }],
  ["GET", /^\/api\/events\/([\w-]+)\/rsvps$/, (req, b, m) => { ownEvent(authed(req).user, m[1]); return q("SELECT * FROM rsvps WHERE event_id=? ORDER BY created_at", m[1]); }],
  ["POST", /^\/api\/events\/([\w-]+)\/remind$/, async (req, b, m) => {
    const ev = ownEvent(authed(req).user, m[1]);
    if (!mailOn) throw new HttpError(503, "Email isn't set up on the server yet (see README).");
    return { sent: await remindEvent(ev) };
  }],
  ["POST", /^\/api\/events\/([\w-]+)\/rsvps$/, (req, b, m) => {
    limit(req, 30);
    if (!one("SELECT 1 FROM events WHERE id=?", m[1])) throw new HttpError(404, "Event not found.");
    const name = clip(b.name, 80), guests = parseInt(b.guests, 10);
    if (!name) throw new HttpError(400, "Please tell us your name.");
    if (!(guests >= 1 && guests <= 20)) throw new HttpError(400, "Number of guests must be between 1 and 20.");
    const email = clip(b.email, 200).toLowerCase();
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, "Please enter a valid email address.");
    run("INSERT INTO rsvps (id,event_id,name,guests,contact,note,created_at,email) VALUES (?,?,?,?,?,?,?,?)", uid(), m[1], name, guests, clip(b.contact, 80), clip(b.note, 200), now(), email);
    return { ok: true };
  }],
  ["DELETE", /^\/api\/rsvps\/([\w-]+)$/, (req, b, m) => {
    const { user } = authed(req);
    const r = one("SELECT r.id FROM rsvps r JOIN events e ON e.id=r.event_id WHERE r.id=? AND e.owner=?", m[1], user.id);
    if (!r) throw new HttpError(404, "Not found.");
    run("DELETE FROM rsvps WHERE id=?", m[1]); return {};
  }]
];

const STATIC = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/style.css": "style.css" };
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS"
  };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }

  if (url.pathname === "/config.js") { // when served by this server, always use this server as the backend
    res.writeHead(200, { "Content-Type": TYPES[".js"], "Cache-Control": "no-store" });
    return res.end('window.APP_CONFIG = { BACKEND: "rest", API_URL: "" };');
  }
  if (url.pathname.startsWith("/api/")) {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on("end", () => {
      const send = (code, obj) => { res.writeHead(code, { ...cors, "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      const fail = (e) => {
        if (!(e instanceof HttpError)) console.error(e);
        send(e.code || 500, { error: e instanceof HttpError ? e.message : "Server error." });
      };
      try {
        let b = {}; if (body) { try { b = JSON.parse(body); } catch { throw new HttpError(400, "Bad request."); } }
        for (const [method, re, fn] of routes) {
          const m = url.pathname.match(re);
          if (m && req.method === method) { Promise.resolve(fn(req, b, m)).then((out) => send(200, out === undefined ? {} : out)).catch(fail); return; }
        }
        throw new HttpError(404, "Not found.");
      } catch (e) { fail(e); }
    });
    return;
  }
  const f = STATIC[url.pathname];
  if (!f) { res.writeHead(404); return res.end("Not found"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(f)], "Cache-Control": "no-cache" });
  fs.createReadStream(path.join(__dirname, f)).pipe(res);
});
server.listen(PORT, () => { console.log(mailOn ? `Email reminders ON (sent at ${MAIL.hour}:00 on event day)` : "Email reminders OFF (no SMTP settings in .env)");
  console.log(`Neighbor Gatherings running at http://localhost:${PORT}\nDatabase file: ${path.join(__dirname, "data", "gatherings.db")}`); });

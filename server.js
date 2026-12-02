// Neighbor Gatherings: self-hosted backend. No dependencies; needs Node 22+.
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
`);

const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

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
  ["GET", /^\/api\/me$/, (req) => ({ user: authed(req).user })],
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
  ["POST", /^\/api\/events\/([\w-]+)\/rsvps$/, (req, b, m) => {
    limit(req, 30);
    if (!one("SELECT 1 FROM events WHERE id=?", m[1])) throw new HttpError(404, "Event not found.");
    const name = clip(b.name, 80), guests = parseInt(b.guests, 10);
    if (!name) throw new HttpError(400, "Please tell us your name.");
    if (!(guests >= 1 && guests <= 20)) throw new HttpError(400, "Number of guests must be between 1 and 20.");
    run("INSERT INTO rsvps VALUES (?,?,?,?,?,?,?)", uid(), m[1], name, guests, clip(b.contact, 80), clip(b.note, 200), now());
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
      try {
        let b = {}; if (body) { try { b = JSON.parse(body); } catch { throw new HttpError(400, "Bad request."); } }
        for (const [method, re, fn] of routes) {
          const m = url.pathname.match(re);
          if (m && req.method === method) { const out = fn(req, b, m); return send(200, out === undefined ? {} : out); }
        }
        throw new HttpError(404, "Not found.");
      } catch (e) {
        if (!(e instanceof HttpError)) console.error(e);
        send(e.code || 500, { error: e instanceof HttpError ? e.message : "Server error." });
      }
    });
    return;
  }
  const f = STATIC[url.pathname];
  if (!f) { res.writeHead(404); return res.end("Not found"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(f)], "Cache-Control": "no-cache" });
  fs.createReadStream(path.join(__dirname, f)).pipe(res);
});
server.listen(PORT, () => console.log(`Neighbor Gatherings running at http://localhost:${PORT}\nDatabase file: ${path.join(__dirname, "data", "gatherings.db")}`));

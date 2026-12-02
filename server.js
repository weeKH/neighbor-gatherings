// Neighbor Gatherings: self-hosted backend. Needs Node 22.13+ and `npm install` (for nodemailer).
// Data lives in ./data/gatherings.db (SQLite). Run: node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const RULES = require("./rules.js");
const createReminders = require("./reminders.js");
const { LIMITS, TIME, MSG, isEmail } = RULES;

const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data"); // DATA_DIR lets tests use a temporary database
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "gatherings.db"));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, host_name TEXT, title TEXT NOT NULL, description TEXT, location TEXT NOT NULL, starts_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rsvps (id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, name TEXT NOT NULL, guests INTEGER NOT NULL, contact TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reminders_sent (event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, email TEXT NOT NULL, sent_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'auto', PRIMARY KEY (event_id, email, kind));
`);
if (
  !db
    .prepare("PRAGMA table_info(rsvps)")
    .all()
    .some((c) => c.name === "email")
)
  db.exec("ALTER TABLE rsvps ADD COLUMN email TEXT");
// one-time migration for older databases: reminders_sent gets a `kind` column ('auto' | 'manual'); old rows become 'auto'
if (
  !db
    .prepare("PRAGMA table_info(reminders_sent)")
    .all()
    .some((c) => c.name === "kind")
) {
  try {
    db.exec(`BEGIN;
DROP TABLE IF EXISTS reminders_sent_new;
CREATE TABLE reminders_sent_new (event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, email TEXT NOT NULL, sent_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'auto', PRIMARY KEY (event_id, email, kind));
INSERT INTO reminders_sent_new (event_id, email, sent_at, kind) SELECT event_id, email, sent_at, 'auto' FROM reminders_sent;
DROP TABLE reminders_sent;
ALTER TABLE reminders_sent_new RENAME TO reminders_sent;
COMMIT;`);
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* no open transaction */
    }
    throw e;
  }
}

const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const clip = (v, n) =>
  String(v ?? "")
    .trim()
    .slice(0, n);

/* ---------------- Email reminders (see reminders.js) ---------------- */
const reminders = createReminders({ q, one, run, now });
const { mailOn, busyEvents, remindEvent } = reminders;

class HttpError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
  }
}

function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  run("INSERT INTO sessions VALUES (?,?,?)", token, userId, Date.now());
  return token;
}
function authed(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer /, "");
  const row =
    t &&
    one(
      "SELECT u.id,u.name,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created_at>?",
      t,
      Date.now() - TIME.sessionTtlDays * TIME.DAY_MS
    );
  if (!row) throw new HttpError(401, MSG.needLogin);
  return { user: row, token: t };
}
function ownEvent(user, id) {
  const e = one("SELECT * FROM events WHERE id=?", id);
  if (!e || e.owner !== user.id) throw new HttpError(404, MSG.eventNotFound);
  return e;
}

// Client IP: the server only listens on 127.0.0.1 (the Cloudflare tunnel), so trust cf-connecting-ip only from a loopback peer.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
function clientIp(req) {
  const peer = req.socket.remoteAddress || "";
  if (LOOPBACK.has(peer)) {
    const cf = String(req.headers["cf-connecting-ip"] || "")
      .trim()
      .slice(0, 64);
    if (cf) return cf;
  }
  return peer;
}

// crude per-IP rate limit for unauthenticated writes
const hits = new Map();
const HIT_WINDOW = 600000,
  MAX_KEYS = 10000;
function limit(req, max = 30) {
  const k = clientIp(req),
    t = Date.now();
  const arr = (hits.get(k) || []).filter((x) => t - x < HIT_WINDOW);
  arr.push(t);
  hits.set(k, arr);
  if (hits.size > MAX_KEYS)
    for (const old of hits.keys()) {
      if (hits.size <= MAX_KEYS) break;
      if (old !== k) hits.delete(old);
    } // drop oldest keys
  if (arr.length > max) throw new HttpError(429, "Too many requests. Please wait a few minutes.");
}
// per-(account, IP) throttle: 10 failed logins per 15 minutes, so an attacker can only lock their own IP out of an account
const failedLogins = new Map();
const LOGIN_WINDOW = 15 * 60 * 1000,
  LOGIN_MAX_FAILS = 10;
const recentFails = (email) => {
  const t = Date.now();
  const a = (failedLogins.get(email) || []).filter((x) => t - x < LOGIN_WINDOW);
  if (a.length) failedLogins.set(email, a);
  else failedLogins.delete(email);
  return a;
};

// periodically forget IPs whose timestamps have all expired
setInterval(() => {
  const t = Date.now();
  for (const [k, arr] of hits) if (arr.every((x) => t - x >= HIT_WINDOW)) hits.delete(k);
  for (const k of [...failedLogins.keys()]) recentFails(k);
  run("DELETE FROM sessions WHERE created_at<?", t - TIME.sessionTtlDays * TIME.DAY_MS); // expired sessions
}, 60 * 1000).unref();

const routes = [
  [
    "POST",
    /^\/api\/signup$/,
    (req, b) => {
      limit(req, 20);
      const name = clip(b.name, LIMITS.name),
        email = String(b.email ?? "")
          .trim()
          .toLowerCase(),
        pw = String(b.password || "");
      if (!name) throw new HttpError(400, MSG.needName);
      if (!isEmail(email)) throw new HttpError(400, MSG.badEmail);
      if (pw.length < LIMITS.passwordMin) throw new HttpError(400, MSG.passwordShort);
      if (one("SELECT 1 FROM users WHERE email=?", email)) throw new HttpError(409, MSG.emailTaken);
      const id = uid(),
        salt = crypto.randomBytes(16).toString("hex");
      run("INSERT INTO users VALUES (?,?,?,?,?)", id, name, email, salt, hashPw(pw, salt));
      return { token: newSession(id), user: { id, name, email } };
    }
  ],
  [
    "POST",
    /^\/api\/login$/,
    (req, b) => {
      limit(req, 20);
      const em = clip(b.email, LIMITS.email).toLowerCase();
      const fk = em + "|" + clientIp(req);
      if (recentFails(fk).length >= LOGIN_MAX_FAILS)
        throw new HttpError(429, "Too many failed attempts for this account. Please wait 15 minutes.");
      const u = one("SELECT * FROM users WHERE email=?", em);
      const ok =
        u &&
        crypto.timingSafeEqual(
          Buffer.from(hashPw(String(b.password || ""), u.salt), "hex"),
          Buffer.from(u.hash, "hex")
        );
      if (!ok) {
        failedLogins.set(fk, [...recentFails(fk), Date.now()]);
        throw new HttpError(401, MSG.badLogin);
      }
      failedLogins.delete(fk);
      return { token: newSession(u.id), user: { id: u.id, name: u.name, email: u.email } };
    }
  ],
  ["GET", /^\/api\/features$/, () => ({ email: mailOn })],
  ["GET", /^\/api\/me$/, (req) => ({ user: authed(req).user })],
  [
    "POST",
    /^\/api\/logout$/,
    (req) => {
      const { token } = authed(req);
      run("DELETE FROM sessions WHERE token=?", token);
      return {};
    }
  ],
  [
    "POST",
    /^\/api\/events$/,
    (req, b) => {
      limit(req, 30);
      const { user } = authed(req);
      const recent = one(
        "SELECT COUNT(*) AS n FROM events WHERE owner=? AND created_at>?",
        user.id,
        new Date(Date.now() - TIME.DAY_MS).toISOString()
      ).n;
      if (recent >= 10) throw new HttpError(429, "You can create up to 10 events per day. Please try again tomorrow.");
      const title = clip(b.title, LIMITS.title),
        loc = clip(b.location, LIMITS.location),
        starts = new Date(b.starts_at);
      if (!title || !loc || isNaN(starts)) throw new HttpError(400, MSG.needEventFields);
      const e = {
        id: uid(),
        owner: user.id,
        host_name: user.name,
        title,
        description: clip(b.description, LIMITS.description),
        location: loc,
        starts_at: starts.toISOString(),
        created_at: now()
      };
      run(
        "INSERT INTO events VALUES (?,?,?,?,?,?,?,?)",
        e.id,
        e.owner,
        e.host_name,
        e.title,
        e.description,
        e.location,
        e.starts_at,
        e.created_at
      );
      return e;
    }
  ],
  [
    "GET",
    /^\/api\/events\/mine$/,
    (req) => {
      const { user } = authed(req);
      return q(
        `SELECT e.*, COUNT(r.id) AS responses, COALESCE(SUM(r.guests),0) AS guests FROM events e LEFT JOIN rsvps r ON r.event_id=e.id WHERE e.owner=? GROUP BY e.id ORDER BY e.starts_at`,
        user.id
      );
    }
  ],
  [
    "GET",
    /^\/api\/events\/([\w-]+)$/,
    (req, b, m) =>
      one("SELECT id,host_name,title,description,location,starts_at,owner FROM events WHERE id=?", m[1]) || null
  ],
  [
    "DELETE",
    /^\/api\/events\/([\w-]+)$/,
    (req, b, m) => {
      ownEvent(authed(req).user, m[1]);
      run("DELETE FROM events WHERE id=?", m[1]);
      return {};
    }
  ],
  [
    "GET",
    /^\/api\/events\/([\w-]+)\/rsvps$/,
    (req, b, m) => {
      ownEvent(authed(req).user, m[1]);
      return q("SELECT * FROM rsvps WHERE event_id=? ORDER BY created_at", m[1]);
    }
  ],
  [
    "POST",
    /^\/api\/events\/([\w-]+)\/remind$/,
    async (req, b, m) => {
      const ev = ownEvent(authed(req).user, m[1]);
      if (!mailOn) throw new HttpError(503, "Email isn't set up on the server yet (see README).");
      if (new Date(ev.starts_at) < new Date(Date.now() - TIME.HOUR_MS))
        throw new HttpError(400, "This event has already happened.");
      if (busyEvents.has(ev.id)) throw new HttpError(409, "Reminders are already being sent for this event.");
      busyEvents.add(ev.id);
      try {
        return { sent: await remindEvent(ev, "manual") };
      } finally {
        busyEvents.delete(ev.id);
      }
    }
  ],
  [
    "POST",
    /^\/api\/events\/([\w-]+)\/rsvps$/,
    (req, b, m) => {
      limit(req, 30);
      if (!one("SELECT 1 FROM events WHERE id=?", m[1])) throw new HttpError(404, MSG.eventNotFound);
      const name = clip(b.name, LIMITS.name),
        guests = parseInt(b.guests, 10);
      if (!name) throw new HttpError(400, MSG.needTellName);
      if (!(guests >= LIMITS.guestsMin && guests <= LIMITS.guestsMax)) throw new HttpError(400, MSG.guestsRange);
      const email = String(b.email ?? "")
        .trim()
        .toLowerCase();
      if (email && !isEmail(email)) throw new HttpError(400, MSG.badEmailAddress);
      run(
        "INSERT INTO rsvps (id,event_id,name,guests,contact,note,created_at,email) VALUES (?,?,?,?,?,?,?,?)",
        uid(),
        m[1],
        name,
        guests,
        clip(b.contact, LIMITS.contact),
        clip(b.note, LIMITS.note),
        now(),
        email
      );
      return { ok: true };
    }
  ],
  [
    "DELETE",
    /^\/api\/rsvps\/([\w-]+)$/,
    (req, b, m) => {
      const { user } = authed(req);
      const r = one(
        "SELECT r.id FROM rsvps r JOIN events e ON e.id=r.event_id WHERE r.id=? AND e.owner=?",
        m[1],
        user.id
      );
      if (!r) throw new HttpError(404, "Not found.");
      run("DELETE FROM rsvps WHERE id=?", m[1]);
      return {};
    }
  ]
];

const STATIC = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/rules.js": "rules.js",
  "/style.css": "style.css"
};
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8"
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS"
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }

  if (url.pathname === "/config.js") {
    // when served by this server, always use this server as the backend
    res.writeHead(200, { "Content-Type": TYPES[".js"], "Cache-Control": "no-store" });
    return res.end('window.APP_CONFIG = { BACKEND: "rest", API_URL: "" };');
  }
  if (url.pathname.startsWith("/api/")) {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 20000) req.destroy();
    });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      const fail = (e) => {
        if (!(e instanceof HttpError)) console.error(e);
        send(e.code || 500, { error: e instanceof HttpError ? e.message : "Server error." });
      };
      try {
        let b = {};
        if (body) {
          try {
            b = JSON.parse(body);
          } catch {
            throw new HttpError(400, "Bad request.");
          }
        }
        for (const [method, re, fn] of routes) {
          const m = url.pathname.match(re);
          if (m && req.method === method) {
            Promise.resolve(fn(req, b, m))
              .then((out) => send(200, out === undefined ? {} : out))
              .catch(fail);
            return;
          }
        }
        throw new HttpError(404, "Not found.");
      } catch (e) {
        fail(e);
      }
    });
    return;
  }
  const f = STATIC[url.pathname];
  if (!f) {
    res.writeHead(404);
    return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(f)], "Cache-Control": "no-cache" });
  fs.createReadStream(path.join(__dirname, f))
    .on("error", () => res.destroy())
    .pipe(res);
});
reminders.start();
// local only: the Cloudflare tunnel connects from this machine, nobody else can reach the server directly
server.listen(PORT, "127.0.0.1", () => {
  console.log(
    mailOn
      ? `Email reminders ON (sent at ${reminders.hour}:00 on event day)`
      : "Email reminders OFF (no SMTP settings in .env)"
  );
  console.log(
    `Neighbor Gatherings running at http://127.0.0.1:${PORT}\nDatabase file: ${path.join(DATA_DIR, "gatherings.db")}`
  );
});

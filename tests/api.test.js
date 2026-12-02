// Starts server.js on a free port with a temporary database and exercises the main routes.
const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let proc, base, dir;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ng-test-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = "http://127.0.0.1:" + port;
  proc = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, SMTP_HOST: "", SMTP_USER: "", SMTP_PASS: "" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 10000);
    proc.stdout.on("data", (d) => {
      if (String(d).includes("running at")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("exit", () => reject(new Error("server exited")));
  });
});

test.after(async () => {
  proc.kill();
  await new Promise((resolve) => proc.once("exit", resolve)); // release the SQLite file before deleting it (Windows)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const call = async (method, p, body, token) => {
  const r = await fetch(base + "/api" + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

test("signup, event, RSVP and owner-only RSVP list", async () => {
  const su = await call("POST", "/signup", { name: "Host", email: "host@example.com", password: "secret1" });
  assert.strictEqual(su.status, 200);
  const token = su.body.token;
  const ev = await call(
    "POST",
    "/events",
    { title: "Party", location: "Garden", starts_at: new Date(Date.now() + 864e5).toISOString() },
    token
  );
  assert.strictEqual(ev.status, 200);
  const id = ev.body.id;

  assert.strictEqual((await call("POST", "/events/" + id + "/rsvps", { name: "Tom", guests: 3 })).status, 200);
  assert.strictEqual((await call("GET", "/events/" + id + "/rsvps")).status, 401, "anonymous cannot list RSVPs");
  const list = await call("GET", "/events/" + id + "/rsvps", null, token);
  assert.strictEqual(list.body.length, 1);
  assert.strictEqual(list.body[0].guests, 3);
});

test("validation: guest range and email lists are rejected", async () => {
  const su = await call("POST", "/signup", { name: "H2", email: "h2@example.com", password: "secret1" });
  const ev = await call(
    "POST",
    "/events",
    { title: "T", location: "L", starts_at: new Date(Date.now() + 864e5).toISOString() },
    su.body.token
  );
  const id = ev.body.id;
  assert.strictEqual((await call("POST", "/events/" + id + "/rsvps", { name: "A", guests: 0 })).status, 400);
  assert.strictEqual((await call("POST", "/events/" + id + "/rsvps", { name: "A", guests: 21 })).status, 400);
  assert.strictEqual(
    (await call("POST", "/events/" + id + "/rsvps", { name: "A", guests: 1, email: "a@x.com,b@y.com" })).status,
    400
  );
  assert.strictEqual(
    (await call("POST", "/signup", { name: "X", email: "a@x.com,b@y.com", password: "secret1" })).status,
    400
  );
});

test("login failures are throttled per account and IP", async () => {
  await call("POST", "/signup", { name: "Y", email: "y@example.com", password: "secret1" });
  let last;
  for (let i = 0; i < 11; i++) last = await call("POST", "/login", { email: "y@example.com", password: "wrong" });
  assert.strictEqual(last.status, 429);
});

test("missing event is null; rules.js is served; server.js is not", async () => {
  assert.strictEqual((await call("GET", "/events/does-not-exist")).body, null);
  assert.strictEqual((await fetch(base + "/rules.js")).status, 200);
  assert.strictEqual((await fetch(base + "/server.js")).status, 404);
});

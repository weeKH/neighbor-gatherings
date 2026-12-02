const test = require("node:test");
const assert = require("node:assert");
const { isEmail, esc, sumGuests, LIMITS, MSG } = require("../rules.js");

test("isEmail accepts single normal addresses", () => {
  for (const e of ["tom@example.com", "o'brien@example.com", "a.b+c@sub.example.org"]) assert.ok(isEmail(e), e);
});

test("isEmail rejects lists, spaces, missing parts and long input", () => {
  for (const e of ["a@x.com,b@y.com", "a@x.com;b@y.com", "a b@x.com", "a@x", "@x.com", "", "<a@x.com>"])
    assert.ok(!isEmail(e), e);
  assert.ok(!isEmail("a".repeat(LIMITS.email) + "@x.com"));
  assert.ok(!isEmail(null));
});

test("esc escapes HTML and tolerates null", () => {
  assert.strictEqual(esc('<b a="1">&\'</b>'), "&lt;b a=&quot;1&quot;&gt;&amp;&#39;&lt;/b&gt;");
  assert.strictEqual(esc(undefined), "");
});

test("sumGuests adds guest counts", () => {
  assert.strictEqual(sumGuests([{ guests: 2 }, { guests: 3 }, {}]), 5);
  assert.strictEqual(sumGuests([]), 0);
});

test("guest range message follows the limits", () => {
  assert.ok(MSG.guestsRange.includes(String(LIMITS.guestsMax)));
});

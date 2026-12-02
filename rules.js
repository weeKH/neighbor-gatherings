// Shared rules: loaded by the browser (window.RULES, via <script src="rules.js">) and by server.js (require("./rules.js")).
// Keep validation limits, time constants, user-facing error strings and the HTML escaper here so both sides agree.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RULES = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const MINUTE_MS = 6e4;
  const HOUR_MS = 36e5;
  const DAY_MS = 864e5;

  const LIMITS = {
    passwordMin: 6,
    guestsMin: 1,
    guestsMax: 20,
    name: 80,
    email: 200,
    title: 100,
    location: 150,
    description: 1000,
    contact: 80,
    note: 200
  };

  const TIME = {
    MINUTE_MS,
    HOUR_MS,
    DAY_MS,
    eventDurationHours: 2, // calendar entries have no stored end time
    sessionTtlDays: 30
  };

  // User-facing messages used by both client-side checks and server responses.
  const MSG = {
    needName: "Please enter your name.",
    badEmail: "Please enter a valid email.",
    badEmailAddress: "Please enter a valid email address.",
    passwordShort: `Password must be at least ${LIMITS.passwordMin} characters.`,
    needTellName: "Please tell us your name.",
    guestsRange: `Number of guests must be between ${LIMITS.guestsMin} and ${LIMITS.guestsMax}.`,
    needEventFields: "Please fill in the title, date and place.",
    emailTaken: "That email is already registered.",
    badLogin: "Invalid email or password.",
    needLogin: "Please log in.",
    eventNotFound: "Event not found."
  };

  // Strict single-address check: rejects lists like "a@x.com,b@y.com", whitespace and header-injection characters.
  const BAD = `\\s@,;<>"()[\\]\\\\`;
  const EMAIL_RE = new RegExp(`^[^${BAD}]+@[^${BAD}']+\\.[^${BAD}']+$`);
  const isEmail = (s) => typeof s === "string" && s.length <= LIMITS.email && EMAIL_RE.test(s);

  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );

  const sumGuests = (rsvps) => rsvps.reduce((total, r) => total + Number(r.guests || 0), 0);

  return { LIMITS, TIME, MSG, isEmail, esc, sumGuests };
});

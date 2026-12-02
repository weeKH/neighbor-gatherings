// Email reminders: SMTP settings, the reminder mail, and the automatic daily check.
// server.js creates this with createReminders({ q, one, run, now }); this file has no HTTP code.
const RULES = require("./rules.js");
const { TIME, isEmail, esc } = RULES;

const MAX_RECIPIENTS_PER_EVENT = 200;

const oneLine = (s) =>
  String(s ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim(); // no CR/LF in email headers
const when = (iso) =>
  new Date(iso).toLocaleString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  });
const sameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

module.exports = function createReminders({ q, one, run, now }) {
  const MAIL = {
    host: process.env.SMTP_HOST,
    port: +(process.env.SMTP_PORT || 465),
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    site: (process.env.PUBLIC_URL || "https://weekh.github.io/neighbor-gatherings/").replace(/\/?$/, "/"),
    hour: 0
  };
  {
    const raw = process.env.REMINDER_HOUR;
    if (raw !== undefined && raw !== "") {
      const h = Number(raw);
      if (Number.isInteger(h) && h >= 0 && h <= 23) MAIL.hour = h;
      else console.warn(`Ignoring invalid REMINDER_HOUR "${raw}" (use a whole number 0-23); using 0.`);
    }
  }
  const mailOn = !!(MAIL.host && MAIL.user && MAIL.pass);
  const transport = mailOn
    ? require("nodemailer").createTransport({
        host: MAIL.host,
        port: MAIL.port,
        secure: MAIL.port === 465,
        auth: { user: MAIL.user, pass: MAIL.pass }
      })
    : null;
  // events currently being sent (shared by the automatic tick and the manual "remind" route)
  const busyEvents = new Set();

  async function sendReminder(ev, to, name, guests, isHost, total) {
    const link = MAIL.site + "#/" + (isHost ? "manage/" : "e/") + ev.id;
    const start = new Date(ev.starts_at);
    const today = sameDay(start, new Date());
    const dayStr =
      start.toLocaleDateString("en-GB", { weekday: "long" }) +
      ", " +
      start.toLocaleDateString("en-GB", { day: "numeric", month: "long" });
    const whenTxt = today ? "is today" : `is on ${dayStr}`;
    const inviteTxt = today ? "today" : `on ${dayStr}`;
    const lines = [
      `Hi ${name},`,
      "",
      isHost
        ? `Reminder: your event "${ev.title}" ${whenTxt}.`
        : `Reminder: "${ev.title}" ${whenTxt}, hosted by ${ev.host_name || "your neighbor"}.`,
      "",
      `When: ${when(ev.starts_at)}`,
      `Where: ${ev.location}`,
      ...(ev.description ? ["", ev.description] : []),
      "",
      isHost
        ? `Guests expected so far: ${total}.`
        : `We've counted ${guests} ${guests === 1 ? "person" : "people"} for you.`,
      "",
      isHost ? `Manage your event: ${link}` : `Event page: ${link}`,
      "",
      "See you there!"
    ];
    const html = `<div style="font:16px/1.5 system-ui,sans-serif;max-width:520px"><p>Hi ${esc(name)},</p><p><b>${isHost ? `Reminder: your event ${whenTxt}` : `Reminder: you're invited ${inviteTxt}`}</b></p>
<h2 style="margin:.2em 0">${esc(ev.title)}</h2><p>📅 ${esc(when(ev.starts_at))}<br>📍 ${esc(ev.location)}</p>${ev.description ? `<p>${esc(ev.description)}</p>` : ""}
<p>${isHost ? `Guests expected so far: <b>${total}</b>.` : `We've counted <b>${guests}</b> ${guests === 1 ? "person" : "people"} for you.`}</p><p><a href="${esc(link)}">${isHost ? "Manage your event" : "Open the event page"}</a></p></div>`;
    const subject = oneLine(today ? `Today: ${ev.title}` : `Reminder: ${ev.title}`);
    await transport.sendMail({ from: MAIL.from, to, subject, text: lines.join("\n"), html });
  }

  // Send reminders for one event to everyone (host + RSVPs with an email) not yet reminded with this kind ('auto' | 'manual').
  // Caller must hold the event's busyEvents lock.
  async function remindEvent(ev, kind) {
    const host = one("SELECT name,email FROM users WHERE id=?", ev.owner);
    const rs = q("SELECT name,email,guests FROM rsvps WHERE event_id=? AND email IS NOT NULL AND email<>''", ev.id);
    const total = one("SELECT COALESCE(SUM(guests),0) AS n FROM rsvps WHERE event_id=?", ev.id).n;
    // re-validate stored addresses: rows saved before isEmail existed may hold comma-separated lists
    const targets = [
      { name: host.name, email: host.email, guests: 0, isHost: true },
      ...rs.map((r) => ({ ...r, isHost: false }))
    ]
      .filter((t) =>
        isEmail(
          String(t.email || "")
            .trim()
            .toLowerCase()
        )
      )
      .map((t) => ({ ...t, email: t.email.trim() }));
    const already = one("SELECT COUNT(*) AS n FROM reminders_sent WHERE event_id=? AND kind=?", ev.id, kind).n;
    let budget = MAX_RECIPIENTS_PER_EVENT - already;
    const seen = new Set();
    let sent = 0;
    for (const t of targets) {
      if (budget <= 0) {
        console.error(`Reminder cap (${MAX_RECIPIENTS_PER_EVENT}) reached for event ${ev.id}`);
        break;
      }
      const key = t.email.toLowerCase();
      if (
        seen.has(key) ||
        one("SELECT 1 FROM reminders_sent WHERE event_id=? AND email=? AND kind=?", ev.id, key, kind)
      )
        continue;
      seen.add(key);
      try {
        await sendReminder(ev, t.email, t.name, t.guests, t.isHost, total);
        run("INSERT INTO reminders_sent (event_id,email,sent_at,kind) VALUES (?,?,?,?)", ev.id, key, now(), kind);
        sent++;
        budget--;
      } catch (e) {
        console.error("Reminder failed for", t.email, e.message);
      }
    }
    return sent;
  }

  let ticking = false;
  async function reminderTick() {
    if (!mailOn || ticking) return;
    ticking = true;
    try {
      const t = new Date(),
        startOfDay = new Date(t.getFullYear(), t.getMonth(), t.getDate());
      if (t < new Date(startOfDay.getTime() + MAIL.hour * TIME.HOUR_MS)) return; // too early today
      const endOfDay = new Date(startOfDay.getTime() + TIME.DAY_MS);
      // events happening today (server local time) that haven't started yet
      for (const ev of q(
        "SELECT * FROM events WHERE starts_at>=? AND starts_at<?",
        startOfDay.toISOString(),
        endOfDay.toISOString()
      )) {
        if (new Date(ev.starts_at) > t && !busyEvents.has(ev.id)) {
          busyEvents.add(ev.id);
          try {
            const n = await remindEvent(ev, "auto");
            if (n) console.log(`Sent ${n} reminder(s) for "${ev.title}"`);
          } finally {
            busyEvents.delete(ev.id);
          }
        }
      }
    } catch (e) {
      console.error("Reminder check failed:", e.message);
    } finally {
      ticking = false;
    }
  }

  return {
    mailOn,
    hour: MAIL.hour,
    busyEvents,
    remindEvent,
    reminderTick,
    // called once by server.js at startup: first check after 5s, then every 5 minutes
    start() {
      setInterval(reminderTick, 5 * 60 * 1000);
      setTimeout(reminderTick, 5000);
    }
  };
};

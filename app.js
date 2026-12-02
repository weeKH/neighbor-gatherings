(() => {
  if (!window.RULES) {
    // rules.js failed to load (e.g. a stale cached page): say so instead of leaving a blank page
    document.querySelector("#app").innerHTML =
      '<div class="card"><h1>Please refresh</h1><p class="muted">Part of the page did not load. Reload this page to continue.</p></div>';
    return;
  }
  const cfg = window.APP_CONFIG || {};
  const useSb = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && window.supabase);
  const { LIMITS, TIME, MSG, isEmail, esc, sumGuests } = window.RULES;
  const $ = (s) => document.querySelector(s);
  const fmtDate = (iso) =>
    new Date(iso).toLocaleString([], {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit"
    });
  const uid = () =>
    crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);

  /* ---------------- Backend: Supabase ---------------- */
  function makeSupabaseApi() {
    const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    const fail = (e) => {
      if (e) throw new Error(e.message || String(e));
    };
    return {
      async user() {
        const { data } = await sb.auth.getSession();
        const u = data.session?.user;
        return u ? { id: u.id, email: u.email, name: u.user_metadata?.name || u.email } : null;
      },
      async signUp(name, email, password) {
        const { data, error } = await sb.auth.signUp({ email, password, options: { data: { name } } });
        fail(error);
        return { needsConfirm: !data.session };
      },
      async signIn(email, password) {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        fail(error);
      },
      async signOut() {
        await sb.auth.signOut();
      },
      async createEvent(ev) {
        const u = await this.user();
        const { data, error } = await sb
          .from("events")
          .insert({ ...ev, owner: u.id, host_name: u.name })
          .select()
          .single();
        fail(error);
        return data;
      },
      async myEvents() {
        const u = await this.user();
        const { data, error } = await sb.from("events").select("*, rsvps(guests)").eq("owner", u.id).order("starts_at");
        fail(error);
        return data.map((e) => ({
          ...e,
          responses: e.rsvps.length,
          guests: sumGuests(e.rsvps)
        }));
      },
      async getEvent(id) {
        const { data, error } = await sb.from("events").select("*").eq("id", id).maybeSingle();
        fail(error);
        return data;
      },
      async rsvps(eventId) {
        const { data, error } = await sb.from("rsvps").select("*").eq("event_id", eventId).order("created_at");
        fail(error);
        return data;
      },
      async addRsvp(r) {
        const { error } = await sb.from("rsvps").insert(r); // anon can insert, not read
        fail(error);
      },
      async deleteEvent(id) {
        const { error } = await sb.from("events").delete().eq("id", id);
        fail(error);
      },
      async deleteRsvp(id) {
        const { error } = await sb.from("rsvps").delete().eq("id", id);
        fail(error);
      }
    };
  }

  /* ---------------- Backend: local demo (this browser only) ---------------- */
  function makeLocalApi() {
    const load = (k, d) => {
      try {
        return JSON.parse(localStorage.getItem("ng_" + k)) ?? d;
      } catch {
        return d;
      }
    };
    const save = (k, v) => localStorage.setItem("ng_" + k, JSON.stringify(v));
    return {
      async user() {
        return load("session", null);
      },
      async signUp(name, email, password) {
        const users = load("users", []);
        if (users.some((u) => u.email === email.toLowerCase())) throw new Error(MSG.emailTaken);
        const u = { id: uid(), email: email.toLowerCase(), name, password };
        users.push(u);
        save("users", users);
        save("session", { id: u.id, email: u.email, name: u.name });
        return { needsConfirm: false };
      },
      async signIn(email, password) {
        const u = load("users", []).find((x) => x.email === email.toLowerCase() && x.password === password);
        if (!u) throw new Error(MSG.badLogin);
        save("session", { id: u.id, email: u.email, name: u.name });
      },
      async signOut() {
        localStorage.removeItem("ng_session");
      },
      async createEvent(ev) {
        const u = await this.user();
        const e = { ...ev, id: uid(), owner: u.id, host_name: u.name, created_at: new Date().toISOString() };
        save("events", [...load("events", []), e]);
        return e;
      },
      async myEvents() {
        const u = await this.user();
        const rs = load("rsvps", []);
        return load("events", [])
          .filter((e) => e.owner === u.id)
          .sort((a, b) => a.starts_at.localeCompare(b.starts_at))
          .map((e) => {
            const r = rs.filter((x) => x.event_id === e.id);
            return { ...e, responses: r.length, guests: sumGuests(r) };
          });
      },
      async getEvent(id) {
        return load("events", []).find((e) => e.id === id) || null;
      },
      async rsvps(id) {
        return load("rsvps", []).filter((r) => r.event_id === id);
      },
      async addRsvp(r) {
        save("rsvps", [...load("rsvps", []), { ...r, id: uid(), created_at: new Date().toISOString() }]);
      },
      async deleteEvent(id) {
        save(
          "events",
          load("events", []).filter((e) => e.id !== id)
        );
        save(
          "rsvps",
          load("rsvps", []).filter((r) => r.event_id !== id)
        );
      },
      async deleteRsvp(id) {
        save(
          "rsvps",
          load("rsvps", []).filter((r) => r.id !== id)
        );
      }
    };
  }

  /* ---------------- Backend: self-hosted server (server.js, SQLite on your PC) ---------------- */
  function makeRestApi() {
    const base = (cfg.API_URL || "").replace(/\/$/, "");
    const tok = () => localStorage.getItem("ng_token");
    const call = async (method, p, body) => {
      const r = await fetch(base + "/api" + p, {
        method,
        headers: { "Content-Type": "application/json", ...(tok() ? { Authorization: "Bearer " + tok() } : {}) },
        body: body ? JSON.stringify(body) : undefined
      }).catch(() => {
        throw new Error("Can't reach the host's computer right now. Please try again later.");
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Request failed.");
      return j;
    };
    const withNum = (e) => ({ ...e, responses: +e.responses, guests: +e.guests });
    return {
      async user() {
        if (!tok()) return null;
        try {
          return (await call("GET", "/me")).user;
        } catch {
          localStorage.removeItem("ng_token");
          return null;
        }
      },
      async signUp(name, email, password) {
        const r = await call("POST", "/signup", { name, email, password });
        localStorage.setItem("ng_token", r.token);
        return { needsConfirm: false };
      },
      async signIn(email, password) {
        const r = await call("POST", "/login", { email, password });
        localStorage.setItem("ng_token", r.token);
      },
      async signOut() {
        try {
          await call("POST", "/logout");
        } catch {
          /* offline or already logged out: clear locally anyway */
        }
        localStorage.removeItem("ng_token");
      },
      createEvent: (ev) => call("POST", "/events", ev),
      async myEvents() {
        return (await call("GET", "/events/mine")).map(withNum);
      },
      getEvent: (id) => call("GET", "/events/" + id),
      rsvps: (id) => call("GET", "/events/" + id + "/rsvps"),
      addRsvp: (r) => call("POST", "/events/" + r.event_id + "/rsvps", r),
      features: () => call("GET", "/features"),
      remind: (id) => call("POST", "/events/" + id + "/remind"),
      deleteEvent: (id) => call("DELETE", "/events/" + id),
      deleteRsvp: (id) => call("DELETE", "/rsvps/" + id)
    };
  }

  const useRest = cfg.BACKEND === "rest" || !!cfg.API_URL;
  const api = useRest ? makeRestApi() : useSb ? makeSupabaseApi() : makeLocalApi();
  let me = null;

  /* ---------------- UI helpers ---------------- */
  const app = $("#app");
  const eventUrl = (id) => location.origin + location.pathname + "#/e/" + id;
  const go = (h) => {
    location.hash = h;
  };

  function renderChrome() {
    $("#nav").innerHTML = me
      ? `<span class="who">Hi, ${esc(me.name)}</span><a class="btn ghost sm" href="#/dashboard">My events</a><button class="ghost sm" id="logout">Log out</button>`
      : `<a class="btn ghost sm" href="#/login">Log in</a><a class="btn sm" href="#/signup">Sign up</a>`;
    const lo = $("#logout");
    if (lo)
      lo.onclick = async () => {
        await api.signOut();
        me = null;
        go("#/");
      };
    $("#banner").innerHTML =
      useSb || useRest
        ? ""
        : `<div class="demo">Demo mode: data is saved only in this browser. Connect Supabase in <code>config.js</code> to share with real neighbors.</div>`;
    $("#modeLabel").textContent = useRest ? "Self-hosted" : useSb ? "Powered by Supabase" : "Local demo mode";
  }

  // Shows a status message in the container `sel`. The text is always escaped.
  function flash(sel, kind, text) {
    const el = $(sel);
    if (!el) return;
    el.innerHTML =
      kind === "ok" ? `<div class="okmsg">${esc(text)}</div>` : `<div class="err" role="alert">${esc(text)}</div>`;
  }
  const showErr = (msg) => flash("#msg", "err", msg);

  /* ---------------- Calendar + WhatsApp reminders ---------------- */
  const pad2 = (n) => String(n).padStart(2, "0");
  const icsStamp = (d) =>
    d.getUTCFullYear() +
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    "T" +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    "00Z";
  const icsText = (t) =>
    String(t || "")
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\r?\n/g, "\\n");
  function buildIcs(ev, url) {
    const start = new Date(ev.starts_at),
      end = new Date(start.getTime() + TIME.eventDurationHours * TIME.HOUR_MS);
    const morning = new Date(start);
    morning.setHours(9, 0, 0, 0);
    const alarm = (mins, text) => [
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:" + icsText(text),
      "TRIGGER:-PT" + mins + "M",
      "END:VALARM"
    ];
    const alarms = alarm(120, ev.title + " starts in 2 hours");
    const mins = Math.round((start - morning) / TIME.MINUTE_MS);
    if (mins > 180) alarms.push(...alarm(mins, ev.title + " is today"));
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Neighbor Gatherings//EN",
      "CALSCALE:GREGORIAN",
      "BEGIN:VEVENT",
      "UID:" + ev.id + "@neighbor-gatherings",
      "DTSTAMP:" + icsStamp(new Date()),
      "DTSTART:" + icsStamp(start),
      "DTEND:" + icsStamp(end),
      "SUMMARY:" + icsText(ev.title),
      "LOCATION:" + icsText(ev.location),
      "DESCRIPTION:" + icsText((ev.description ? ev.description + "\n\n" : "") + "Event page: " + url),
      "URL:" + url,
      ...alarms,
      "END:VEVENT",
      "END:VCALENDAR"
    ].join("\r\n");
  }
  function downloadIcs(ev) {
    const blob = new Blob([buildIcs(ev, eventUrl(ev.id))], { type: "text/calendar;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = (ev.title.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "event") + ".ics";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  function gcalUrl(ev) {
    const st = new Date(ev.starts_at),
      en = new Date(st.getTime() + TIME.eventDurationHours * TIME.HOUR_MS);
    return (
      "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" +
      encodeURIComponent(ev.title) +
      "&dates=" +
      icsStamp(st) +
      "/" +
      icsStamp(en) +
      "&location=" +
      encodeURIComponent(ev.location) +
      "&details=" +
      encodeURIComponent((ev.description ? ev.description + "\n\n" : "") + "Event page: " + eventUrl(ev.id))
    );
  }
  const calButtons = () =>
    '<div class="row" style="justify-content:center;margin-top:14px"><button id="ics">📅 Add to calendar (with reminder)</button><a class="btn ghost" id="gcal" target="_blank" rel="noopener">Google Calendar</a></div>';
  function wireCal(ev) {
    $("#ics").onclick = () => downloadIcs(ev);
    $("#gcal").href = gcalUrl(ev);
  }
  function reminderText(ev, total) {
    const st = new Date(ev.starts_at),
      sameDay = st.toDateString() === new Date().toDateString();
    const time = st.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day = sameDay
      ? "today"
      : "on " + st.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    return (
      "🏘️ Reminder: " +
      ev.title +
      " is " +
      day +
      " at " +
      time +
      "!\n📍 " +
      ev.location +
      (total ? "\n👥 " + total + " guests counted so far" : "") +
      "\n\nDetails and RSVP: " +
      eventUrl(ev.id)
    );
  }

  /* ---------------- Pages ---------------- */
  function pageHome() {
    app.innerHTML = `
  <section class="hero">
    <h1>Bring the neighborhood together</h1>
    <p>Post a block party, potluck or meeting. Share a QR code on a flyer or group chat, and neighbors tell you how many are coming.</p>
    <div class="row" style="justify-content:center">
      <a class="btn" href="#/signup">Create a free account</a>
      <a class="btn ghost" href="#/login">I already have one</a>
    </div>
    <div class="steps">
      <div class="card"><b>1. Post an event</b><br><span class="muted">Title, date, place, details.</span></div>
      <div class="card"><b>2. Share the QR</b><br><span class="muted">Print it or send the link.</span></div>
      <div class="card"><b>3. Count guests</b><br><span class="muted">Every neighbor says how many are coming.</span></div>
    </div>
  </section>`;
  }

  function authForm(kind) {
    const signup = kind === "signup";
    app.innerHTML = `
  <div class="card">
    <h1>${signup ? "Create your account" : "Welcome back"}</h1>
    <form id="f" novalidate>
      ${signup ? `<label for="name">Your name</label><input id="name" autocomplete="name" required placeholder="e.g. Maria Santos">` : ""}
      <label for="email">Email</label><input id="email" type="email" autocomplete="email" required placeholder="you@example.com">
      <label for="pw">Password ${signup ? `<span class="muted">(at least ${LIMITS.passwordMin} characters)</span>` : ""}</label>
      <input id="pw" type="password" autocomplete="${signup ? "new-password" : "current-password"}" required minlength="${LIMITS.passwordMin}">
      <div id="msg"></div>
      <div class="row" style="margin-top:16px"><button type="submit">${signup ? "Sign up" : "Log in"}</button>
      <a href="#/${signup ? "login" : "signup"}">${signup ? "Have an account? Log in" : "New here? Sign up"}</a></div>
    </form>
  </div>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const name = signup ? $("#name").value.trim() : "";
      const email = $("#email").value.trim(),
        pw = $("#pw").value;
      if (signup && !name) return showErr(MSG.needName);
      if (!isEmail(email)) return showErr(MSG.badEmail);
      if (pw.length < LIMITS.passwordMin) return showErr(MSG.passwordShort);
      const btn = e.submitter;
      btn.disabled = true;
      try {
        if (signup) {
          const r = await api.signUp(name, email, pw);
          if (r.needsConfirm) {
            flash("#msg", "ok", "Almost done! Check your email and click the confirmation link, then log in.");
            btn.disabled = false;
            return;
          }
        } else await api.signIn(email, pw);
        me = await api.user();
        renderChrome();
        go("#/dashboard");
      } catch (er) {
        showErr(er.message);
        btn.disabled = false;
      }
    };
  }

  async function pageDashboard() {
    if (!me) return go("#/login");
    app.innerHTML = `<p class="muted">Loading…</p>`;
    const evs = await api.myEvents();
    app.innerHTML = `
  <div class="row sb"><h1>My events</h1><a class="btn" href="#/new">+ New event</a></div>
  ${
    evs.length
      ? evs
          .map(
            (e) => `
    <a class="card ev" href="#/manage/${e.id}" style="text-decoration:none;color:inherit;display:flex">
      <div><h3>${esc(e.title)}</h3><span class="muted">${esc(fmtDate(e.starts_at))} · ${esc(e.location)}</span></div>
      <span class="pill">${e.guests} guest${e.guests === 1 ? "" : "s"} · ${e.responses} RSVP${e.responses === 1 ? "" : "s"}</span>
    </a>`
          )
          .join("")
      : `<div class="card hero"><p>No events yet. Post your first one!</p><a class="btn" href="#/new">Create an event</a></div>`
  }`;
  }

  function pageNew() {
    if (!me) return go("#/login");
    const d = new Date(Date.now() + 7 * TIME.DAY_MS);
    d.setHours(17, 0, 0, 0);
    const local = new Date(d - d.getTimezoneOffset() * TIME.MINUTE_MS).toISOString().slice(0, 16);
    app.innerHTML = `
  <div class="card"><h1>Post a new event</h1>
  <form id="f" novalidate>
    <label for="title">Event title</label><input id="title" required maxlength="${LIMITS.title}" placeholder="Block party, potluck, clean-up day…">
    <label for="when">Date &amp; time</label><input id="when" type="datetime-local" required value="${local}">
    <label for="where">Where</label><input id="where" required maxlength="${LIMITS.location}" placeholder="Community garden, 12 Maple St…">
    <label for="desc">Details <span class="muted">(optional)</span></label><textarea id="desc" maxlength="${LIMITS.description}" placeholder="What to bring, parking, rain plan…"></textarea>
    <div id="msg"></div>
    <div class="row" style="margin-top:16px"><button type="submit">Publish event</button><a href="#/dashboard">Cancel</a></div>
  </form></div>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const title = $("#title").value.trim(),
        when = $("#when").value,
        where = $("#where").value.trim();
      if (!title || !when || !where) return showErr(MSG.needEventFields);
      e.submitter.disabled = true;
      try {
        const ev = await api.createEvent({
          title,
          starts_at: new Date(when).toISOString(),
          location: where,
          description: $("#desc").value.trim()
        });
        go("#/manage/" + ev.id);
      } catch (er) {
        showErr(er.message);
        e.submitter.disabled = false;
      }
    };
  }

  /* Invite card: QR code, link, copy/download/print buttons. */
  const renderInviteCard = (url) => `
  <div class="card qrbox"><h2 style="margin-top:0">Invite neighbors</h2>
    <p class="muted">Neighbors scan this code with their phone camera to RSVP.</p>
    <div id="qr"></div><div class="linkbox" id="lnk">${esc(url)}</div>
    <div class="row noprint" style="justify-content:center">
      <button id="copy">Copy link</button><button class="ghost" id="dl">Download QR</button><button class="ghost" id="pr">Print flyer</button>
    </div><div id="msg"></div></div>`;

  /* "Who's coming" card: one row per household reply, with a Remove button. */
  const renderRsvpTable = (rsvps) => `
  <div class="card"><h2 style="margin-top:0">Who's coming</h2><div id="rmerr"></div>
  ${
    rsvps.length
      ? `<table><thead><tr><th>Name</th><th>Guests</th><th>Contact</th><th class="noprint"></th></tr></thead><tbody>
    ${rsvps.map((r) => `<tr><td>${esc(r.name)}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ""}</td><td><b>${r.guests}</b></td><td>${esc([r.contact, r.email].filter(Boolean).join(" · ") || "—")}</td><td class="noprint"><button class="btn danger sm" data-del="${r.id}">Remove</button></td></tr>`).join("")}
  </tbody></table>`
      : `<p class="muted">No replies yet. Share the QR code!</p>`
  }</div>`;

  /* Host-only cards: WhatsApp/calendar reminders, optional email reminders, delete. */
  const renderReminderCards = (feat) =>
    `<div class="noprint"><div class="card"><b>Remind your neighbors</b><p class="muted" style="margin:.3em 0 .8em">Send a ready-made reminder to your neighbors' group chat, and add the event to your own calendar with alerts.</p><div class="row"><a class="btn" id="wa" target="_blank" rel="noopener">Send on WhatsApp</a><button class="ghost" id="cpmsg">Copy message</button><button class="ghost" id="myics">📅 Add to my calendar</button></div><div id="rm2"></div></div>${feat.email ? `<div class="card"><b>Email reminders</b><p class="muted" style="margin:.3em 0 .8em">Reminders go out automatically on the event day to you and every neighbor who left an email. You can also send them now.</p><button class="ghost" id="remind">Send reminders now</button><div id="rmsg"></div></div>` : ""}<div id="delerr"></div><button class="btn danger" id="delev">Delete this event</button></div>`;

  /* Assembles the whole manage page as HTML. */
  const renderManage = (ev, rs, feat, url, total) => `
  <p class="noprint"><a href="#/dashboard">← My events</a></p>
  <div class="card"><h1>${esc(ev.title)}</h1><div class="muted">${esc(fmtDate(ev.starts_at))} · ${esc(ev.location)}</div>
    <div class="stats"><div class="stat"><b>${total}</b>guests coming</div><div class="stat"><b>${rs.length}</b>households replied</div></div></div>
  ${renderInviteCard(url)}
  ${renderRsvpTable(rs)}
  ${renderReminderCards(feat)}`;

  /* Attaches QR rendering, copy/download/print, reminder and delete handlers to the manage page. */
  function wireManage({ id, ev, total, url, feat }) {
    new QRCode($("#qr"), { text: url, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    $("#copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        flash("#msg", "ok", "Link copied!");
      } catch {
        flash("#msg", "err", "Couldn't copy; select the link above.");
      }
    };
    $("#dl").onclick = () => {
      const c = $("#qr canvas");
      const a = document.createElement("a");
      a.href = c ? c.toDataURL("image/png") : $("#qr img").src;
      a.download = "event-qr.png";
      a.click();
    };
    $("#pr").onclick = () => window.print();
    const msgText = reminderText(ev, total);
    $("#wa").href = "https://wa.me/?text=" + encodeURIComponent(msgText);
    $("#cpmsg").onclick = async () => {
      try {
        await navigator.clipboard.writeText(msgText);
        flash("#rm2", "ok", "Message copied. Paste it into your group chat.");
      } catch {
        flash("#rm2", "err", "Couldn't copy automatically.");
      }
    };
    $("#myics").onclick = () => downloadIcs(ev);
    if (feat.email)
      $("#remind").onclick = async (e) => {
        e.target.disabled = true;
        try {
          const r = await api.remind(id);
          flash(
            "#rmsg",
            "ok",
            r.sent
              ? "Sent " + r.sent + " reminder" + (r.sent === 1 ? "" : "s") + "."
              : "Everyone has already been reminded."
          );
        } catch (er) {
          flash("#rmsg", "err", er.message);
        }
        e.target.disabled = false;
      };
    document.querySelectorAll("[data-del]").forEach(
      (b) =>
        (b.onclick = async () => {
          if (!confirm("Remove this reply?")) return;
          b.disabled = true;
          try {
            await api.deleteRsvp(b.dataset.del);
          } catch (er) {
            flash("#rmerr", "err", er.message || "Couldn't remove that reply.");
            b.disabled = false;
            return;
          }
          try {
            await pageManage(id);
          } catch (er) {
            flash("#rmerr", "err", er.message || "Couldn't refresh the list.");
          }
        })
    );
    $("#delev").onclick = async () => {
      if (!confirm("Delete this event and all replies?")) return;
      const btn = $("#delev");
      btn.disabled = true;
      try {
        await api.deleteEvent(id);
        go("#/dashboard");
      } catch (er) {
        flash("#delerr", "err", er.message || "Couldn't delete the event.");
        btn.disabled = false;
      }
    };
  }

  async function pageManage(id) {
    if (!me) return go("#/login");
    const ev = await api.getEvent(id);
    if (!ev || ev.owner !== me.id) {
      app.innerHTML = `<div class="card"><h1>Event not found</h1><a href="#/dashboard">Back to my events</a></div>`;
      return;
    }
    const rs = await api.rsvps(id);
    const total = sumGuests(rs);
    const url = eventUrl(id);
    const feat = api.features ? await api.features().catch(() => ({})) : {};
    app.innerHTML = renderManage(ev, rs, feat, url, total);
    wireManage({ id, ev, total, url, feat });
  }

  async function pagePublic(id) {
    app.innerHTML = `<p class="muted">Loading…</p>`;
    const ev = await api.getEvent(id);
    if (!ev) {
      app.innerHTML = `<div class="card"><h1>Event not found</h1><p class="muted">The link may be wrong or the event was removed.</p></div>`;
      return;
    }
    const feat = api.features ? await api.features().catch(() => ({})) : {};
    app.innerHTML = `
  <div class="card"><div class="muted">${esc(ev.host_name || "A neighbor")} invites you to</div>
    <h1>${esc(ev.title)}</h1>
    <p>📅 <b>${esc(fmtDate(ev.starts_at))}</b><br>📍 <b>${esc(ev.location)}</b></p>
    ${ev.description ? `<p>${esc(ev.description).replace(/\n/g, "<br>")}</p>` : ""}</div>
  <div class="card" id="box"><h2 style="margin-top:0">Will you join us?</h2>
  <form id="f" novalidate>
    <label for="name">Your name</label><input id="name" required maxlength="${LIMITS.name}" autocomplete="name">
    <label for="guests">How many people are coming? <span class="muted">(including you)</span></label>
    <div class="stepper"><button type="button" class="ghost" id="minus" aria-label="Fewer">−</button>
    <input id="guests" type="number" min="${LIMITS.guestsMin}" max="${LIMITS.guestsMax}" value="1" inputmode="numeric" required>
    <button type="button" class="ghost" id="plus" aria-label="More">+</button></div>
    <label for="contact">Phone or unit number <span class="muted">(optional)</span></label><input id="contact" maxlength="${LIMITS.contact}">
    ${feat.email ? `<label for="email">Email <span class="muted">(optional: we'll remind you on the day)</span></label><input id="email" type="email" autocomplete="email" maxlength="${LIMITS.email}">` : ""}
    <label for="note">Note to host <span class="muted">(optional)</span></label><input id="note" maxlength="${LIMITS.note}" placeholder="Allergies, what you'll bring…">
    <div id="msg"></div>
    <div style="margin-top:16px"><button type="submit">Count us in</button></div>
  </form></div>`;
    const g = $("#guests");
    $("#minus").onclick = () => (g.value = Math.max(LIMITS.guestsMin, (+g.value || LIMITS.guestsMin) - 1));
    $("#plus").onclick = () => (g.value = Math.min(LIMITS.guestsMax, (+g.value || 0) + 1));
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#name").value.trim(),
        guests = parseInt(g.value, 10);
      if (!name) return showErr(MSG.needTellName);
      if (!(guests >= LIMITS.guestsMin && guests <= LIMITS.guestsMax)) return showErr(MSG.guestsRange);
      const email = feat.email && $("#email") ? $("#email").value.trim() : "";
      if (email && !isEmail(email)) return showErr("That email doesn't look right. Fix it or leave it blank.");
      e.submitter.disabled = true;
      try {
        const rsvp = { event_id: id, name, guests, contact: $("#contact").value.trim(), note: $("#note").value.trim() };
        if (feat.email) rsvp.email = email;
        await api.addRsvp(rsvp);
        $("#box").innerHTML =
          `<div class="big">🎉</div><h1 style="text-align:center">You're in, ${esc(name)}!</h1>
        <p style="text-align:center" class="muted">We've counted ${guests} ${guests === 1 ? "person" : "people"} for <b>${esc(ev.title)}</b>. See you there!${feat.email && email ? " We'll email you a reminder on the day." : ""}</p>` +
          calButtons() +
          `<p class="muted" style="text-align:center;font-size:.9rem">Add it to your calendar and your phone will remind you on the day.</p>`;
        wireCal(ev);
      } catch (er) {
        showErr(er.message);
        e.submitter.disabled = false;
      }
    };
  }

  /* ---------------- Router ---------------- */
  async function route() {
    const [, page, arg] = location.hash.slice(1).split("/");
    me = await api.user();
    renderChrome();
    window.scrollTo(0, 0);
    try {
      if (page === "e" && arg) return await pagePublic(arg);
      if (page === "signup" || page === "login") return me ? go("#/dashboard") : authForm(page);
      if (page === "dashboard") return await pageDashboard();
      if (page === "new") return pageNew();
      if (page === "manage" && arg) return await pageManage(arg);
      if (me && !page) return go("#/dashboard");
      pageHome();
    } catch (er) {
      app.innerHTML = `<div class="card"><h1>Something went wrong</h1><div class="err">${esc(er.message)}</div></div>`;
    }
  }
  window.addEventListener("hashchange", route);
  route();
})();

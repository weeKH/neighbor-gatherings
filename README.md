# Neighbor Gatherings

Post neighborhood events, share a QR code, and neighbors RSVP with how many guests are coming. Static site (no build step) hosted on GitHub Pages, with [Supabase](https://supabase.com) (free tier) as the database and login.

## Option A: database on your own PC (SQLite file)
No accounts needed. Requires [Node.js 22+](https://nodejs.org).
1. Double-click `start.cmd` (or run `node server.js`). The app runs at http://localhost:8787 and saves everything in `data/gatherings.db`. Back up that file to back up your data.
2. To let neighbors reach it from their phones, install a free tunnel (`winget install Cloudflare.cloudflared`); `start.cmd` then prints a public `https://...trycloudflare.com` address. Open the app **from that address** when creating events so the QR codes point to it.
3. Neighbors can only RSVP while your PC is on and `start.cmd` is running. The free tunnel address changes each time you restart it, so old QR codes stop working after a restart.

## Option B: free cloud database (Supabase), always on

1. Create a free project at supabase.com.
2. **SQL Editor → New query**, paste [`supabase.sql`](supabase.sql), click **Run**.
3. **Project Settings → API**: copy the *Project URL* and the *anon public* key into [`config.js`](config.js). (The anon key is meant to be public; the Row Level Security rules in the SQL protect the data.)
4. Optional but easier for neighbors: **Authentication → Providers → Email → turn off "Confirm email"**. If left on, new hosts must click an emailed link before logging in.
5. After deploying, set **Authentication → URL Configuration → Site URL** to your GitHub Pages URL.

## Publish on GitHub Pages
Push to `main`, then **Settings → Pages → Deploy from branch → main / (root)**. QR codes automatically point at your Pages URL.

## Run locally
```
python -m http.server 8000
```
Open http://localhost:8000. With `config.js` left empty the app runs in **demo mode** (data kept in your browser only, not shared).

## Privacy model
- Events are public to anyone with the link.
- Neighbors RSVP without an account; only the event owner can read or remove RSVPs.

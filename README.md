# Neighbor Gatherings

Post neighborhood events, share a QR code, and neighbors RSVP with how many guests are coming. Static site (no build step) hosted on GitHub Pages, with [Supabase](https://supabase.com) (free tier) as the database and login.

## Set up the free database (5 minutes)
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

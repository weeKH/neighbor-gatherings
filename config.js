// Backend for the published site. API_URL points at the host PC's public tunnel address
// (the https://....trycloudflare.com printed by start.cmd). It changes every time the tunnel
// restarts, so update it here and push when it does.
window.APP_CONFIG = {
  BACKEND: "rest",
  API_URL: "https://soil-card-chairs-linux.trycloudflare.com",
  SUPABASE_URL: "",
  SUPABASE_ANON_KEY: ""
};

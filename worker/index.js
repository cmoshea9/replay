// Replay back-end (Cloudflare Worker).
// For now it does one thing besides serving the site: /api/health,
// a test page that says whether the two secret keys are saved.
// It never shows the keys themselves, only "true" or "false".
// The "write the script" and "make the audio" jobs get added next.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        anthropicKeySaved: Boolean(env.ANTHROPIC_API_KEY),
        elevenLabsKeySaved: Boolean(env.ELEVENLABS_API_KEY),
      });
    }

    // Any other /api/ address doesn't exist yet.
    if (url.pathname.startsWith("/api/")) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    // Everything else: serve the Replay site as before.
    return env.ASSETS.fetch(request);
  },
};

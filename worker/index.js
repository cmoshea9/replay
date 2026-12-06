// Replay back-end (Cloudflare Worker).
// Jobs:
//   /api/health  - says whether the secret keys are saved (never shows the keys)
//   /api/script  - writes a podcast script with Claude, using the server's key
//   /api/admin/status - status for the admin page (no keys shown)
// The browser sends only the game data. The prompts live here, so the key
// can only ever be used to write Replay scripts.

const DAILY_SCRIPT_LIMIT = 25;          // whole site, all visitors combined
const LIMIT_TIME_ZONE = "America/New_York"; // the count resets at midnight Eastern
const MAX_BODY_BYTES = 200_000;          // game data for a full NFL week is well under this

/* ---------- Claude prompts (locked in the project brief) ---------- */
const PROMPTS = {
  league:
    "You are a sports broadcaster writing a podcast script. Use the game data below to write a lively, conversational 5-minute recap. Structure: (1) punchy intro with sport and week/date, (2) recap each game in 2-3 sentences with score, standout player, and one key moment, (3) closing take on the biggest storyline. Write for audio — no bullet points, natural speech rhythm. Only use facts from the data provided, never invent stats. Data: {game_data}",
  myteams:
    "You are a personal sports broadcaster for a fan whose favorite teams are {team_list}. Using only the game data below, write a 3-5 minute personalized podcast recap focused on their teams. Lead with their teams' results, include emotional context (big win, tough loss, strong performance), briefly mention key rival results only if relevant. Conversational tone, written for audio. Data: {game_data}",
  single:
    "You are a beat reporter covering {team_name}. Write a 3-minute audio segment about their most recent game using the data below. Cover: final score, key performers with stats, turning point of the game, and one forward-looking sentence about their next matchup. Conversational, energetic tone. Data: {game_data}",
};
// Appended to every prompt: keeps output TTS-ready and grounded in ESPN data only, and asks for stats and key plays.
const WORD_LIMITS = { league: 850, myteams: 700, single: 450 };
const EXTRAS = {
  league: "Give every game at least one concrete stat for its standout player, taken from topPerformers. Spend extra time on the games with a comeback, overtime, a lead change, or a big play, using the storyline and scoringPlays fields, and describe what actually happened in those plays. Name one top play of the week. Only call something a comeback if the storyline data shows the winner overcame a deficit. For NFL games, say the week number (for example, Week 5) instead of dates or a date range. Other sports do not need a week number.",
  myteams: "Include specific stats for the standout players, and describe the key plays and any comeback or lead changes using the storyline and scoringPlays fields. Only call something a comeback if the storyline data shows the winner overcame a deficit. For NFL games, say the week number (for example, Week 5) instead of dates or a date range. Other sports do not need a week number.",
  single: "Use scoringPlays and storyline to explain the turning point and any comeback, and include specific stats for the key performers. If it is an NFL game, say which week it was (for example, Week 5); other sports do not need a week number.",
};
const STYLE =
  "Style: sound like a friend who watched every game and is telling a buddy about it over coffee, not someone reading a stat sheet. Use contractions, and mix short punchy sentences with an occasional longer one. Do not go through the games in the order given or start every segment the same way. Open with the most dramatic games, group related stories together (comebacks, shootouts, blowouts, overtime finishes), and use natural spoken transitions like 'Meanwhile', 'Speaking of comebacks', or 'Not everybody had it that tough'. Give the big games real story: how it started, what turned it, how it ended. Move quickly through lopsided or quiet games in a sentence or two. Weave stats into the story instead of listing them, with no more than two or three numbers per game, and lead with the most surprising one. Show excitement through what actually happened rather than filler like 'wow', 'oh my goodness', or 'incredible'. Write numbers and names the way they are spoken aloud, such as 'a hundred and thirty-four yards', and drop suffixes like Junior or the Third. Never read out a list.";
const guardFor = (mode) =>
  `\n\nOutput rules: return only the words to be spoken aloud, with no headings, labels, markdown, or stage directions. Use only facts present in the data; if something is not in the data, leave it out. ${EXTRAS[mode]} ${STYLE} Stay under ${WORD_LIMITS[mode]} words and finish on a complete sentence.`;

/* ---------- Helpers ---------- */
const json = (body, status = 200) => Response.json(body, { status });

function todayKey() {
  // e.g. "scripts:2026-12-06", using Eastern time
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: LIMIT_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return `scripts:${d}`;
}

// Builds the full prompt the same way the app used to in the browser.
function buildPrompt({ mode, data, teamList, teamName }) {
  const dataText = JSON.stringify(data);
  let prompt;
  if (mode === "league") prompt = PROMPTS.league.replace("{game_data}", () => dataText);
  else if (mode === "myteams") prompt = PROMPTS.myteams.replace("{team_list}", () => teamList).replace("{game_data}", () => dataText);
  else prompt = PROMPTS.single.replace("{team_name}", () => teamName).replace("{game_data}", () => dataText);
  return prompt + guardFor(mode);
}

/* ---------- Admin ---------- */
// Status for the admin page. Open to anyone: it only says whether keys are
// saved (never the keys) and how many of today's scripts are used.
async function adminStatus(env) {
  return json({
    anthropicKeySaved: Boolean(env.ANTHROPIC_API_KEY),
    elevenLabsKeySaved: Boolean(env.ELEVENLABS_API_KEY),
    scriptsToday: Number(await env.LIMITS.get(todayKey())) || 0,
    dailyLimit: DAILY_SCRIPT_LIMIT,
  });
}

async function writeScript(request, env) {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "The server's Anthropic key isn't set up yet." }, 500);

  // 1. Read and check what the browser sent.
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: "Too much game data in one request. Try fewer games." }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "The request wasn't readable." }, 400); }
  const { mode, data } = body || {};
  if (!["league", "myteams", "single"].includes(mode)) return json({ error: "Unknown episode type." }, 400);
  if (!data || typeof data !== "object") return json({ error: "No game data was sent." }, 400);
  const teamList = String(body.teamList || "").slice(0, 500);
  const teamName = String(body.teamName || "").slice(0, 100);
  if (mode === "myteams" && !teamList) return json({ error: "No favorite teams were sent." }, 400);
  if (mode === "single" && !teamName) return json({ error: "No team was sent." }, 400);

  // 2. Daily limit.
  const key = todayKey();
  const used = Number(await env.LIMITS.get(key)) || 0;
  if (used >= DAILY_SCRIPT_LIMIT) {
    return json({ error: `Replay has written its ${DAILY_SCRIPT_LIMIT} scripts for today. Please try again after midnight Eastern time.`, limitReached: true }, 429);
  }

  // 3. Ask Claude.
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 2000,
      messages: [{ role: "user", content: buildPrompt({ mode, data, teamList, teamName }) }],
    }),
  });
  if (!r.ok) {
    console.log("Anthropic error", r.status, await r.text().catch(() => ""));
    if (r.status === 401) return json({ error: "The server's Anthropic key was rejected." }, 502);
    if (r.status === 429 || r.status === 529) return json({ error: "Claude is busy right now. Please try again in a minute." }, 503);
    return json({ error: `Script generation failed (${r.status}).` }, 502);
  }
  const d = await r.json();
  const script = (d.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!script) return json({ error: "Claude returned an empty script." }, 502);

  // 4. Count it only once a script was actually written. Old counts delete themselves after 2 days.
  await env.LIMITS.put(key, String(used + 1), { expirationTtl: 60 * 60 * 48 });
  return json({ script, usedToday: used + 1, dailyLimit: DAILY_SCRIPT_LIMIT });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health") {
        return json({
          ok: true,
          anthropicKeySaved: Boolean(env.ANTHROPIC_API_KEY),
          elevenLabsKeySaved: Boolean(env.ELEVENLABS_API_KEY),
        });
      }
      if (url.pathname === "/api/script") return await writeScript(request, env);
      if (url.pathname === "/api/admin/status") return await adminStatus(env);
      if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    } catch (e) {
      console.log("Server error", e && e.stack);
      return json({ error: "Something went wrong on Replay's server. Please try again." }, 500);
    }
    // Everything else: serve the Replay site as before.
    return env.ASSETS.fetch(request);
  },
};

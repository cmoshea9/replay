// Replay back-end (Cloudflare Worker).
// Jobs:
//   /api/health  - says whether the secret keys are saved (never shows the keys)
//   /api/script  - writes a podcast script with Claude, then fact-checks it against the data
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

/* ---------- Style notes for each sport ----------
   Added after the locked prompt and output rules. NFL has none: its scripts are
   already tuned by the rules above. Each note only asks for things the game data
   actually contains today. */
const SPORT_NOTES = {
  NBA: "For NBA games: the data has scores by quarter but no play-by-play, so do not describe scoring runs or lead changes, and do not invent them. Use periodScores to show how each game turned: a fourth quarter where the trailing team outscored the other, a big quarter that broke a game open, or a close game decided late. Only claim a swing that the quarter scores show. A fifth period or later means overtime. Lead with the top scorer's points, and mention rebounds or assists only when they stand out.",
  NHL: "For NHL games: goals are rare, so tell each story through them. Use scoringPlays to say who scored the tying and winning goals and in which period. If the game detail shows OT or SO, make the overtime winner or the shootout the centerpiece of that game. Call a goal a power-play or short-handed goal only if the play text says so. Mention a goalie only if one appears in topPerformers with a stat, and never guess save totals.",
  MLB: "For MLB games: pick the angle that fits each game. A pitchers' duel when runs were scarce and a pitcher stands out in topPerformers; home runs and big innings, using scoringPlays and periodScores to name the inning that swung it; or late-inning drama, meaning a lead change in the seventh inning or later, a comeback, or a walk-off. Only call it a walk-off if the home team's last scoring play came in the final inning and put them ahead. Mention a save only if the data names one. Say innings the way they are spoken, like 'the bottom of the eighth'.",
};

/* ---------- Replay's hosts and weekly segments ----------
   Suggested by a tester (Dec 6). Names checked against real athletes and broadcasters. */
const HOSTS = {
  NFL: { name: "Hank Mercer", sport: "football", phrases: ["Coffee's hot, the film's rolling.", "Let's go to the tape."] },
  NBA: { name: "Dez Carter", sport: "basketball", phrases: ["Let's run it back.", "Here's how it went down on the hardwood."] },
  MLB: { name: "Sully O'Brien", sport: "baseball", phrases: ["Pull up a seat in the bleachers.", "Let's go around the horn."] },
  NHL: { name: "Gus Whitlow", sport: "hockey", phrases: ["Drop the puck.", "Let's head to the ice."] },
  MINE: { name: "Riley Shaw", sport: "your teams", phrases: ["Let's check in on your squads."] },
};

// League Recaps and Single Team reviews use that sport's host; My Teams uses Riley.
function hostNoteFor(mode, data) {
  const sport = mode === "league" ? data && data.sport : mode === "single" ? data && data.lastGame && data.lastGame.sport : null;
  const h = mode === "myteams" ? HOSTS.MINE : HOSTS[sport];
  if (!h) return "";
  const phrases = h.phrases.map((p) => `'${p}'`).join(" and ");
  const signOff = sport === "NFL" ? "'That's your Instant Replay. See you next Monday morning.'" : "'That's your Instant Replay.'";
  return `\n\nHost: you are ${h.name}, Replay's host for ${h.sport}. In the opening lines, introduce yourself as Replay's host, for example 'I'm ${h.name}, your Replay host.' Work in ${h.phrases.length > 1 ? "these catchphrases where they fit" : "this catchphrase where it fits"} naturally, using each one at most once: ${phrases} End with this exact sign-off: ${signOff}`;
}

// Short segments in League Recaps, after the games and before the closing take.
// NBA has no play-by-play in the data yet, so it skips the Play segment.
function segmentNoteFor(mode, data) {
  if (mode !== "league") return "";
  const sport = data && data.sport;
  const span = sport === "NFL" ? "Week" : "Night";
  const withPlay = sport !== "NBA";
  const play = withPlay ? ` Third, 'Replay's Play of the ${span}': one play from scoringPlays, described as it happened. Favor a play that decided a game, such as a go-ahead or game-winning score late in the game, made by the team that won. If no game has scoringPlays, leave this segment out.` : "";
  return `\n\nSegments: after recapping the games and before the closing take, run ${withPlay ? "three" : "two"} short Replay segments in this order, each introduced by its name. First, 'Replay's Game of the ${span}': the closest or most dramatic finish, using the scores and storyline, and say in a sentence or two why it earns the spot. Second, 'Replay's Player of the ${span}': one player from topPerformers, with the stat that earned it.${play} Choose only from the games in the data. Refer back briefly to games you already covered instead of retelling them. Keep each segment to two or three sentences. These are Replay's own picks, not official league awards, so never call them official.`;
}

// Accuracy checks for every episode, added after tester review of a Week 12 script (Dec 6).
const ACCURACY_NOTE = "\n\nAccuracy checks: whenever you mention a score or a change in the score, make sure the numbers add up using scoringPlays and the final score. Only say a team tied it or took the lead if the data shows that score, and do not skip a score that was needed to get from one number to the next. Do not mention team or player history, streaks, all-time or season records, rankings, or comparisons such as 'one of the better defenses' unless they appear in the data, and that includes your reasons for Replay's picks. Always call a team by its nickname, such as the Giants or the Jets, never only by a city that two teams share, like New York or Los Angeles. Say player names without suffixes: Joe Milton, not Joe Milton the Third. For a comeback or a back-and-forth game, tell it by the start and the finish: how far behind the winner was, the one or two plays that turned it, and how it ended. Do not walk through every score in order, and keep to two or three numbers per game. Write the final version only: never correct yourself out loud, as in 'wait, let me flip that'; if you notice a mistake, rewrite the sentence. Never mention the data, what the data does or does not include, or what is coming later in the show, and never call anything a tease or a preview of a segment. If a segment has nothing to report, leave it out without saying so.";

// Which sports are in this episode's data (works for all three episode types).
function sportsIn(data) {
  const found = new Set();
  if (data && typeof data.sport === "string") found.add(data.sport);
  if (data && Array.isArray(data.games)) data.games.forEach((g) => g && typeof g.sport === "string" && found.add(g.sport));
  if (data && data.lastGame && typeof data.lastGame.sport === "string") found.add(data.lastGame.sport);
  return [...found];
}
function sportNotesFor(data) {
  const notes = sportsIn(data).map((sp) => SPORT_NOTES[sp]).filter(Boolean);
  return notes.length ? "\n\n" + notes.join(" ") : "";
}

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
  return prompt + guardFor(mode) + sportNotesFor(data) + hostNoteFor(mode, data) + segmentNoteFor(mode, data) + ACCURACY_NOTE;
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

/* ---------- Fact-check step ----------
   After the script is written, Claude checks it against the same ESPN data and
   fixes anything the data doesn't support. If this step fails, the original
   script is used, so an episode is never lost. */
const FACT_CHECK_PROMPT = `You are the fact-checker for Replay, a sports podcast. Below are the game data and a podcast script written from it. Check every claim in the script against the data. Work through this checklist:
1. Players and teams: every player named must appear in the data for that same game and team. If a player is not in the data for that game, or the script puts him on a different team, fix it or remove him.
2. Scores and stats: every score, stat and play must match the data, and any sequence of scores must add up.
3. Rankings, history and streaks: remove claims such as 'one of the best records in the league', 'leading scorer', 'career high', 'first of the season', winning or losing streaks, or home and road records, unless the data states them, including in a game's note.
4. Contradictions: if the script describes the same moment in different ways, such as the time left or the kind of shot, keep only what the data supports.
5. Clean audio: remove any spoken self-correction, such as 'wait, let me flip that', by rewriting the sentence correctly. Remove any mention of the data, of what is coming later in the show, or of a 'tease'. If a segment says it has nothing to report, remove that segment.

Fix only what is wrong or unsupported, with the smallest change that makes it true, or by removing the claim. Keep everything else exactly as written, including the host's introduction, catchphrases, segment names, sign-off, tone and length. Do not add new facts. Keep calling a team by its nickname, and keep player names without suffixes.

Reply with the full corrected script and nothing before it. Then a line containing only ---CHANGES--- and then one short line per fix saying what you changed, or the word None.

Data: {game_data}

Script:
{script}`;

async function askClaude(env, content) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 2000, messages: [{ role: "user", content }] }),
  });
  if (!r.ok) {
    const err = new Error(`Anthropic ${r.status}`);
    err.status = r.status;
    console.log("Anthropic error", r.status, await r.text().catch(() => ""));
    throw err;
  }
  const d = await r.json();
  return (d.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}

// Returns { script, factCheck }. Falls back to the original script if anything looks off.
async function factCheck(env, data, original) {
  try {
    const out = await askClaude(env, FACT_CHECK_PROMPT.replace("{game_data}", () => JSON.stringify(data)).replace("{script}", () => original));
    const [scriptPart, changesPart = ""] = out.split(/^\s*---CHANGES---\s*$/m);
    let checked = (scriptPart || "").trim();
    // Drop a stray opening line like "Here is the corrected script:" if one sneaks in.
    if (/^here('s| is)[^\n]*:\s*\n/i.test(checked)) checked = checked.replace(/^[^\n]*\n/, "").trim();
    const changes = changesPart.split("\n").map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim()).filter((l) => l && !/^none\.?$/i.test(l));
    // Safety: a checked script that is much shorter than the original probably went wrong.
    if (!checked || checked.length < original.length * 0.7) {
      return { script: original, factCheck: { checked: false, note: "The fact-check reply looked incomplete, so the original script was kept." } };
    }
    return { script: checked, factCheck: { checked: true, changes: changes.slice(0, 20) } };
  } catch (e) {
    return { script: original, factCheck: { checked: false, note: "The fact-check step didn't run, so this is the original script." } };
  }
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

  // 3. Ask Claude to write the script.
  let draft;
  try {
    draft = await askClaude(env, buildPrompt({ mode, data, teamList, teamName }));
  } catch (e) {
    if (e.status === 401) return json({ error: "The server's Anthropic key was rejected." }, 502);
    if (e.status === 429 || e.status === 529) return json({ error: "Claude is busy right now. Please try again in a minute." }, 503);
    return json({ error: `Script generation failed (${e.status || "network"}).` }, 502);
  }
  if (!draft) return json({ error: "Claude returned an empty script." }, 502);

  // 3b. Fact-check it against the same data.
  const { script, factCheck: check } = await factCheck(env, data, draft);

  // 4. Count it only once a script was actually written. Old counts delete themselves after 2 days.
  await env.LIMITS.put(key, String(used + 1), { expirationTtl: 60 * 60 * 48 });
  return json({ script, factCheck: check, usedToday: used + 1, dailyLimit: DAILY_SCRIPT_LIMIT });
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

// Keep in step with the client's src/config.js by hand.
export const ROOM_MAX_CLIENTS = 30;

// Longest accepted strings.
export const NAME_MAX = 64;
// Profile picture URL (Bloxity `pfp`), relayed so other players can draw it.
export const PFP_MAX_LEN = 512;

// Bloxity look (outfit) relayed through the roster so other players are drawn in their own
// avatar: the equipped item ids per slot (SDK avatar.getEquipped()) and the body proportions
// (SDK avatar.getProportions()). Only these keys pass; the result is stored as compact JSON.
export const LOOK_SLOTS = [
  "skinId", "faceId", "shirtId", "pantsId", "headId", "torsoId", "armLId", "armRId", "legLId", "legRId",
  "hatId", "backId", "hairId", "maskId", "neckId", "chestId", "waistId",
] as const;
export const LOOK_PROPORTIONS = ["height", "shoulderWidth", "armLength", "legOffsetX", "torsoScaleX", "neckHeight", "headScale"] as const;
export const LOOK_ID_PATTERN = /^-?[A-Za-z0-9_]{1,40}$/;
export const LOOK_MAX_LEN = 1024;

// Colyseus drops the whole connection for a WebSocket message above this (default 4 KB).
export const MAX_PAYLOAD_BYTES = 16 * 1024;

// How long a dropped connection (WiFi blip, backgrounded tab) may reconnect with the same session.
export const RECONNECT_SECONDS = 20;

// Upper bounds for saved values, so a forged payload cannot store a bogus number. Generous
// ceilings, not game rules (client config.js COINS / MISSIONS pay tens of coins per event).
export const COINS_MAX = 1e12;
export const COUNTER_MAX = 1e9; // lifetime counters (kills, blocks, ...)
export const PLAY_SECONDS_MAX = 31_536_000; // ~1 year

// Lifetime counters the client sends as running totals (game.js `stats`). They only ever go up,
// so the server stores them with $max: a stale or replayed save can't lower them.
// bestStreak (the longest run of match wins) only ever goes up too.
export const COUNTER_FIELDS = ["matches", "matchWins", "roundsWon", "kills", "deaths", "blocks", "walls", "tnt", "playtime", "bestStreak"] as const;
export type CounterField = (typeof COUNTER_FIELDS)[number];

// Missions (client config.js MISSIONS): saved as { id: { progress, done } }. Ids are slugs; the
// number of kinds and each progress value are bounded, the goals themselves are the client's.
export const MISSIONS_MAX = 32;
export const MISSION_PROGRESS_MAX = 1e6;

// Leaderboards (leaderboard.ts; the client menu's boards): the saved doc fields ranked, rows per
// board and how often the lists are re-read and re-sent.
// In the client's NET.boards order (the hub's Win Streak board shows bestStreak first).
export const LEADERBOARD_STATS = ["bestStreak", "matchWins", "kills", "blocks", "coins", "playtime"] as const;
export type LeaderboardStat = (typeof LEADERBOARD_STATS)[number];
export const LEADERBOARD_SIZE = 10;
export const LEADERBOARD_EVERY_MS = 60 * 1000;

// Gun shop (client config.js ITEMS): owned item ids (slugs, ID_PATTERN) and the equipped loadout,
// one item per slot.
export const ITEMS_MAX = 64;
export const LOADOUT_SLOTS = ["weapon", "ability", "utility"] as const;
// The current win streak (not a counter: a loss resets it to 0).
export const STREAK_MAX = 1e6;

// Mission ids: camelCase slugs, so nothing odd is stored.
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

// The client's per-browser fallback id for players who are not signed in to Bloxity.
// Guests are never persisted.
export const GUEST_ID_PREFIX = "guest-";

// --- Matches between real players (src/matchmaking.ts; client src/config.js MATCH / MATCHMAKING / MAPS) ---
// No bots: a match starts only once enough real players queue for the same team size.
export const TEAM_SIZES = [1, 2, 3] as const;
// Parties: friends who queue together (always on one team) or split into sides for a private match.
export const PARTY_MAX = 6; // a full private 3v3
export const PARTY_CODE_LEN = 5;
export const PARTY_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
export const PARTY_INVITE_MS = 60_000; // an invite expires after this
// Client MAPS ids; a "random" vote is an abstention.
export const MAP_IDS = ["forest", "railyard", "crosswalk", "swamp", "farmyard", "yard"] as const;
// The public lobby (no mode to pick): once any match is possible it fills this long, then starts
// the biggest one it can (3v3 > 2v2 > 1v1; a full 3v3 starts at once). Client MATCHMAKING.lobbyFill.
export const LOBBY_FILL_MS = 25_000;
export const MAP_PICK_MS = 20_000; // the Select Map vote (client MATCHMAKING.mapPickTime)
export const ROUNDS_TO_WIN = 3; // client MATCH.roundsToWin
export const COUNTDOWN_MS = 3_000; // client MATCH.countdown
export const ROUND_MS = 100_000; // client MATCH.roundTime (after the countdown)
export const ROUND_END_MS = 3_600; // client MATCH.roundEndDelay
export const MAX_HP = 120; // client config.js MAX_HP
// Lives per round (client MATCH.lives): a fighter who dies with a life left reports `spawn` once
// they are back (client MATCH.respawn s later); a team loses the round once nobody on it is
// standing and nobody has a life left. A `spawn` sooner than RESPAWN_MIN_MS after the death is
// dropped (the client waits 4 s; the margin covers latency).
export const LIVES_PER_ROUND = 2;
export const RESPAWN_MIN_MS = 3_000;
// Relay bounds per player: fighter-state snapshots (`s`, an array of numbers) and gameplay events
// (`e`, one small object) per second, and the largest event accepted (a Sapling's cells are ~3 KB).
export const STATE_PER_SEC = 40;
export const STATE_MAX_LEN = 16;
export const EVENTS_PER_SEC = 60;
export const EVENT_MAX_BYTES = 8 * 1024;
// Event kinds the relay passes on (client game.js NET_EVENTS). `hit` goes only to its target; `die`
// also drives the round (the victim reports its own death); `spawn` brings the sender back while
// they have a life left (else it is dropped).
export const EVENT_KINDS = ["shot", "hit", "die", "spawn", "proj", "det", "wall", "dep", "slot"] as const;

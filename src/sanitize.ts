import { COINS_MAX, COUNTER_FIELDS, COUNTER_MAX, ID_PATTERN, MISSIONS_MAX, MISSION_PROGRESS_MAX, PLAY_SECONDS_MAX, ITEMS_MAX, LOADOUT_SLOTS, STREAK_MAX } from "./constants.js";
import { LOOK_ID_PATTERN, LOOK_MAX_LEN, LOOK_PROPORTIONS, LOOK_SLOTS } from "./constants.js";
import type { PlayerDoc, SavedMission } from "./db.js";

export function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
export function clampNum(v: number, max: number): number {
  return Math.min(max, Math.max(0, v));
}
export function clampInt(v: number, max: number, min = 0): number {
  return Math.min(max, Math.max(min, Math.floor(v)));
}
function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
const isId = (v: unknown): v is string => typeof v === "string" && ID_PATTERN.test(v);

// Mission state { id: { progress, done } }: slug ids, whole non-negative progress, bounded kinds.
export function sanitizeMissions(raw: unknown): Record<string, SavedMission> {
  const out: Record<string, SavedMission> = {};
  if (!isObject(raw)) return out;
  for (const [id, m] of Object.entries(raw)) {
    if (Object.keys(out).length >= MISSIONS_MAX) break;
    if (!isId(id) || !isObject(m) || !finite(m.progress)) continue;
    out[id] = { progress: clampInt(m.progress, MISSION_PROGRESS_MAX), done: m.done === true };
  }
  return out;
}

// The game is client-authoritative -- no server-side gameplay validation. What IS enforced:
// shape and bounds, so a malformed payload can never corrupt this player's own Mongo document.
// A forged number can only ever affect the sender's own save.
export function sanitizeProgress(raw: unknown): Partial<PlayerDoc> | null {
  if (!isObject(raw)) return null;
  const out: Partial<PlayerDoc> = {};

  if (finite(raw.coins)) out.coins = clampInt(raw.coins, COINS_MAX);
  for (const f of COUNTER_FIELDS) {
    const v = raw[f];
    if (finite(v)) out[f] = clampInt(v, f === "playtime" ? PLAY_SECONDS_MAX : COUNTER_MAX);
  }
  if (raw.missions !== undefined) out.missions = sanitizeMissions(raw.missions);
  // Gun shop: owned item ids (unique slugs, bounded) and the loadout (one owned id per slot).
  if (Array.isArray(raw.items)) out.items = [...new Set(raw.items.filter(isId))].slice(0, ITEMS_MAX);
  if (isObject(raw.loadout)) {
    const lo: Record<string, string> = {};
    for (const slot of LOADOUT_SLOTS) {
      const id = raw.loadout[slot];
      if (isId(id) && (!out.items || out.items.includes(id))) lo[slot] = id;
    }
    out.loadout = lo;
  }
  if (finite(raw.streak)) out.streak = clampInt(raw.streak, STREAK_MAX);
  // When the hub's Free Rewards gift was last opened (epoch ms; not in the future).
  if (finite(raw.giftAt)) out.giftAt = clampInt(raw.giftAt, Date.now() + 10 * 60 * 1000);
  if (finite(raw.lastSeen)) out.lastSeen = clampInt(raw.lastSeen, Date.now() + 10 * 60 * 1000);
  return out;
}

// A player's Bloxity look for the roster: { equipped: { slot: id }, proportions: { key: n } } ->
// compact JSON `{"e":{...},"p":{...}}` with whitelisted keys only ("" = the default look). Ids are
// short slugs (numbers are accepted and stringified); proportions are finite and loosely bounded
// (the client clamps them to the SDK ranges itself).
export function sanitizeLook(raw: unknown): string {
  if (!isObject(raw)) return "";
  const e: Record<string, string> = {};
  if (isObject(raw.equipped)) {
    for (const k of LOOK_SLOTS) {
      const v = raw.equipped[k];
      const id = typeof v === "number" && Number.isInteger(v) ? String(v) : v;
      if (typeof id === "string" && LOOK_ID_PATTERN.test(id)) e[k] = id;
    }
  }
  const p: Record<string, number> = {};
  if (isObject(raw.proportions)) {
    for (const k of LOOK_PROPORTIONS) {
      const v = raw.proportions[k];
      if (finite(v)) p[k] = Math.round(Math.min(10, Math.max(-10, v)) * 1000) / 1000;
    }
  }
  if (!Object.keys(e).length && !Object.keys(p).length) return "";
  const out = JSON.stringify({ e, p });
  return out.length <= LOOK_MAX_LEN ? out : "";
}

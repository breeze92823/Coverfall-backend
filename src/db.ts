import { MongoClient, type Collection } from "mongodb";

import { LEADERBOARD_STATS } from "./constants.js";

// Bloxity Legion hosting injects MONGODB_URI per game+channel -- an isolated database with
// scoped credentials. A local `npm start` normally has no Mongo reachable, so a missing or
// unreachable URI must degrade to "no persistence" rather than crash the room.

// The persisted client state (what `saveProgress` carries, see sanitize.ts). The client keeps
// nothing in the browser: this document is the player's only save.
export interface PlayerDoc {
  _id: string; // Bloxity user id -- see WorldRoom.ts (guests are never saved)
  username?: string; // display name as of the last save
  coins?: number; // earned money (the only currency; never premium currency)
  missions?: Record<string, SavedMission>; // client config.js MISSIONS ids
  // Lifetime counters (COUNTER_FIELDS), stored with $max so they never drop.
  matches?: number; // matches finished
  matchWins?: number; // matches won
  roundsWon?: number;
  kills?: number; // eliminations
  deaths?: number;
  blocks?: number; // blocks broken
  walls?: number; // brick walls placed
  tnt?: number; // TNT thrown
  playtime?: number; // s in a match with the game visible
  bestStreak?: number; // longest run of match wins
  streak?: number; // current run of match wins (a loss resets it; plain $set)
  items?: string[]; // owned gun-shop items (client ITEMS ids), bought with coins
  loadout?: Record<string, string>; // equipped item per slot: weapon / ability / utility
  giftAt?: number; // epoch ms the Free Rewards gift was last opened
  lastSeen?: number; // epoch ms of the last activity
  version: number;
  updatedAt: Date;
}

// One mission's saved state: progress toward the client's goal, and whether it paid out.
export interface SavedMission {
  progress: number;
  done: boolean;
}

let client: MongoClient | null = null;
let players: Collection<PlayerDoc> | null = null;

export async function connectDb(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn("[db] MONGODB_URI not set -- player progress will not persist");
    return;
  }
  try {
    client = new MongoClient(uri);
    await client.connect();
    // No dbName passed to .db() -- the injected URI already points at this game+channel's database.
    players = client.db().collection<PlayerDoc>("players");
    console.log("[db] connected to MongoDB");
    // The leaderboards sort and count by these (leaderboard.ts).
    for (const stat of LEADERBOARD_STATS) {
      players.createIndex({ [stat]: -1 }).catch((err) => console.warn(`[db] index on ${stat} failed`, err));
    }
  } catch (err) {
    console.warn("[db] connect failed -- player progress will not persist:", err);
    client = null;
    players = null;
  }
}

// Null whenever Mongo is unset/unreachable -- every caller must treat that as "skip persistence".
export function getPlayers(): Collection<PlayerDoc> | null {
  return players;
}

// Test-only seam: exercise the save/load logic against an in-memory fake collection.
export function __setPlayersForTest(fake: Collection<PlayerDoc> | null): void {
  players = fake;
}

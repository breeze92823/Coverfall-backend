import { Room, Client, CloseCode } from "colyseus";
import { WorldState, PlayerState } from "./schema/WorldState.js";
import { COUNTER_FIELDS, GUEST_ID_PREFIX, LEADERBOARD_EVERY_MS, NAME_MAX, PFP_MAX_LEN, RECONNECT_SECONDS, ROOM_MAX_CLIENTS } from "../constants.js";
import { getPlayers, type PlayerDoc } from "../db.js";
import { sanitizeLook, sanitizeProgress } from "../sanitize.js";
import { ranksOf, topBoards } from "../leaderboard.js";
import { Matchmaker } from "../matchmaking.js";

function sanitizeName(raw: unknown): string {
  return typeof raw === "string" ? raw.slice(0, NAME_MAX) : "";
}

function sanitizePfp(raw: unknown): string {
  return typeof raw === "string" && raw.length <= PFP_MAX_LEN && /^https?:\/\//i.test(raw) ? raw : "";
}

/**
 * Room every client joins via `client.joinOrCreate("world", { userId, username })`. Loads and
 * saves each signed-in player's progress (MongoDB, see db.ts): coins, missions and lifetime match
 * stats. It also matches real players against each other (matchmaking.ts: queue, map vote, rounds,
 * relay; no bots). Client-authoritative: each client runs its own fighter, saves are only bounded
 * (sanitize.ts). Full rooms spill into a fresh one automatically (maxClients).
 */
export class WorldRoom extends Room<{ state: WorldState }> {
  state = new WorldState();
  maxClients = ROOM_MAX_CLIENTS;

  // sessionId -> user id (Bloxity id). Deliberately NOT part of WorldState: it only gates this
  // room's own Mongo reads/writes. Guests have no entry.
  userIds = new Map<string, string>();

  // sessionIds that already got a progress/noProgress answer for their current identity.
  private identified = new Set<string>();
  // sessionIds whose current identity's save has been read: only these may write. A save sent
  // before the load answered would overwrite the stored progress with a fresh player's defaults.
  private loaded = new Set<string>();

  // Real-player matches (matchmaking.ts). Each player's name and look come from the roster.
  private mm = new Matchmaker(
    (sid, type, msg) => {
      const c = this.clients.find((x) => x.sessionId === sid);
      try {
        c?.send(type, msg);
      } catch {
        // Gone meanwhile.
      }
    },
    { setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms) },
    (sid) => {
      const p = this.state.players.get(sid);
      return p ? { name: p.username || "Player", look: p.look, pfp: p.pfp } : null;
    },
    Math.random,
    Date.now,
    (type, msg) => this.broadcast(type, msg),
  );

  messages = {
    // Matchmaking (matchmaking.ts): `queue` { teamSize: n | n[] | 0 = any } waits for real players,
    // `queueAdd` { teamSize } also searches one more size, `unqueue` stops,
    // `vote` { map } in the Select Map vote, `leaveMatch` quits the current match.
    queue: (client: Client, msg: { teamSize?: unknown }) => this.mm.queue(client.sessionId, msg?.teamSize),
    queueAdd: (client: Client, msg: { teamSize?: unknown }) => this.mm.queueAdd(client.sessionId, msg?.teamSize),
    unqueue: (client: Client) => this.mm.unqueue(client.sessionId),
    vote: (client: Client, msg: { map?: unknown }) => this.mm.vote(client.sessionId, msg?.map),
    leaveMatch: (client: Client) => this.mm.leave(client.sessionId),
    // Parties (matchmaking.ts): invite / accept / decline / join by code / leave / kick, pick a
    // side and start a private match (leader).
    partyInvite: (client: Client, msg: { to?: unknown }) => this.mm.invite(client.sessionId, msg?.to),
    partyAccept: (client: Client, msg: { party?: unknown }) => this.mm.accept(client.sessionId, msg?.party),
    partyDecline: (client: Client, msg: { party?: unknown }) => this.mm.decline(client.sessionId, msg?.party),
    partyJoin: (client: Client, msg: { code?: unknown }) => this.mm.joinCode(client.sessionId, msg?.code),
    partyLeave: (client: Client) => this.mm.leaveParty(client.sessionId),
    partyKick: (client: Client, msg: { id?: unknown }) => this.mm.kick(client.sessionId, msg?.id),
    partySide: (client: Client, msg: { team?: unknown; id?: unknown }) => this.mm.side(client.sessionId, msg?.team, msg?.id),
    partyStart: (client: Client) => this.mm.startPrivate(client.sessionId),
    // In-match relay: `s` = the sender's fighter state, `e` = one gameplay event.
    s: (client: Client, msg: unknown) => this.mm.state(client.sessionId, msg),
    e: (client: Client, msg: unknown) => this.mm.event(client.sessionId, msg),
    // Debounced push of the client's whole progress. Upserts, so a first save creates the document.
    saveProgress: async (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      const patch = sanitizeProgress(msg);
      if (!p || !patch || !this.loaded.has(client.sessionId)) return;

      const userId = this.userIds.get(client.sessionId);
      if (!userId) return;
      const players = getPlayers();
      if (!players) return; // Mongo unset/unreachable -- degrade silently
      // Lifetime counters only ever go up ($max), so a stale or replayed save can't lower them.
      const counters: Record<string, number> = {};
      const rest: Record<string, unknown> = { ...patch };
      for (const f of COUNTER_FIELDS) {
        if (patch[f] !== undefined) counters[f] = patch[f] as number;
        delete rest[f];
      }
      try {
        await players.updateOne(
          { _id: userId },
          {
            // Display name comes from this connection's own PlayerState, not `msg`.
            $set: { ...rest, username: p.username || "Player", updatedAt: new Date() },
            ...(Object.keys(counters).length > 0 && { $max: counters }),
            $setOnInsert: { version: 1 },
          },
          { upsert: true },
        );
      } catch (err) {
        console.warn("[WorldRoom] saveProgress failed", err);
      }
    },
    // The sender's match state, relayed through the roster: { inMatch, teamSize }.
    status: (client: Client, msg: { inMatch?: unknown; teamSize?: unknown }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      p.inMatch = msg?.inMatch === true;
      const n = msg?.teamSize;
      p.teamSize = p.inMatch && typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 3 ? n : 0;
    },
    // Re-states identity after a login/logout that happens AFTER join (a guest who signs in
    // mid-session). The server answers with progress/noProgress for the new identity.
    // The sender's Bloxity outfit (after an avatar edit): { equipped, proportions }.
    look: (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      const look = sanitizeLook(msg);
      if (look !== p.look) p.look = look;
    },
    identify: (client: Client, msg: { username?: string; userId?: string; pfp?: string; look?: unknown }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      if (msg?.look !== undefined) p.look = sanitizeLook(msg.look);
      if (typeof msg?.username === "string") p.username = sanitizeName(msg.username);
      if (typeof msg?.pfp === "string") p.pfp = sanitizePfp(msg.pfp);
      if (typeof msg?.userId === "string") this.setUserId(client, p, msg.userId);
    },
  };

  // Leaderboards (leaderboard.ts): everyone gets the top lists + their own ranks every
  // LEADERBOARD_EVERY_MS, and once right after their save loads.
  onCreate() {
    this.clock.setInterval(() => {
      for (const c of this.clients) void this.sendLeaderboard(c);
    }, LEADERBOARD_EVERY_MS);
  }

  // `leaderboard` { boards: { matchWins|kills|coins|playtime: [{ name, value }] }, ranks: { stat: n | null } }.
  private async sendLeaderboard(client: Client) {
    const userId = this.userIds.get(client.sessionId) ?? "";
    const [boards, ranks] = await Promise.all([topBoards(), ranksOf(userId)]);
    if (!this.state.players.has(client.sessionId)) return;
    try {
      client.send("leaderboard", { boards, ranks });
    } catch {
      // Gone meanwhile.
    }
  }

  onJoin(client: Client, options?: { username?: string; userId?: string; pfp?: string; look?: unknown }) {
    const p = new PlayerState();
    p.username = sanitizeName(options?.username);
    p.pfp = sanitizePfp(options?.pfp);
    p.look = sanitizeLook(options?.look);
    this.state.players.set(client.sessionId, p);
    this.setUserId(client, p, typeof options?.userId === "string" ? options.userId : "");
    this.mm.tellCountsTo(client.sessionId); // the mode buttons show who is waiting where
  }

  // A deliberate `room.leave()` closes with CONSENTED -- drop the player at once. Anything
  // else (WiFi blip, backgrounded tab) gets RECONNECT_SECONDS to reconnect with the same session.
  async onLeave(client: Client, code?: number) {
    // A dropped player can't fight on (their fighter would freeze): out of the queue, match and party now.
    this.mm.disconnect(client.sessionId);
    if (code === CloseCode.CONSENTED) {
      void this.stampLastSeen(client.sessionId);
      this.forgetSession(client.sessionId);
      return;
    }
    try {
      await this.allowReconnection(client, RECONNECT_SECONDS);
    } catch {
      void this.stampLastSeen(client.sessionId);
      this.forgetSession(client.sessionId);
    }
  }

  // Server-clock "last seen" for a player who has really gone. Call before forgetSession.
  private async stampLastSeen(sessionId: string) {
    const userId = this.userIds.get(sessionId);
    const players = getPlayers();
    if (!userId || !players) return;
    try {
      await players.updateOne({ _id: userId }, { $set: { lastSeen: Date.now() } });
    } catch (err) {
      console.warn("[WorldRoom] stampLastSeen failed", err);
    }
  }

  // Drops a session's per-connection bookkeeping.
  private forgetSession(sessionId: string) {
    this.mm.disconnect(sessionId);
    this.state.players.delete(sessionId);
    this.userIds.delete(sessionId);
    this.identified.delete(sessionId);
    this.loaded.delete(sessionId);
  }

  // Client-trusted Bloxity user id (guest ids are dropped, see GUEST_ID_PREFIX). A forged id can
  // only read/overwrite the SENDER's own save (there is no cross-player read in `saveProgress`).
  // Called from both onJoin and `identify`; answers with progress / noProgress / serverError.
  private setUserId(client: Client, p: PlayerState, raw: string) {
    let userId = raw.slice(0, 128);
    // Guests (client-made `guest-...` ids) get no identity: nothing is loaded or saved for them.
    if (userId.startsWith(GUEST_ID_PREFIX)) userId = "";
    const prev = this.userIds.get(client.sessionId) || "";
    // No change (e.g. a username-only identify) -- but the very first call must still answer.
    if (userId === prev && this.identified.has(client.sessionId)) return;
    this.identified.add(client.sessionId);
    this.loaded.delete(client.sessionId); // no writes until the new identity's save is read
    p.signedIn = !!userId;

    if (userId) {
      // Evict any OTHER live session already claiming this account, so one account never has
      // two racing Mongo writers (a crashed tab lingers up to RECONNECT_SECONDS via
      // allowReconnection in onLeave).
      for (const [sid, uid] of this.userIds) {
        if (sid === client.sessionId || uid !== userId) continue;
        this.forgetSession(sid);
        const stale = this.clients.find((c) => c.sessionId === sid);
        if (stale) {
          try {
            stale.leave(CloseCode.CONSENTED);
          } catch {
            // Already gone -- nothing to clean up.
          }
        }
      }
      this.userIds.set(client.sessionId, userId);
    } else {
      // No identity: stop persisting for this connection. (The client flushes a final
      // saveProgress under the OLD id before sending `identify`.)
      this.userIds.delete(client.sessionId);
    }

    void this.loadProgress(client, userId, p);
  }

  // Sends the saved doc to just this client so it can hydrate its state ("progress"), or
  // "noProgress" when there is nothing to load (new account, guest, or Mongo unset). A failed read
  // sends "serverError" and keeps saving off, so a save that could not be read is never overwritten.
  private async loadProgress(client: Client, userId: string, p: PlayerState) {
    const players = getPlayers();
    let doc: PlayerDoc | null = null;
    if (userId && players) {
      try {
        doc = await players.findOne({ _id: userId });
      } catch (err) {
        console.warn("[WorldRoom] loadProgress failed", err);
        client.send("serverError", {});
        return;
      }
    }
    // The player may have left, or switched identity again, while the read was in flight.
    if (this.state.players.get(client.sessionId) !== p || (this.userIds.get(client.sessionId) ?? "") !== userId) return;

    this.loaded.add(client.sessionId);
    const now = Date.now();
    if (!doc) client.send("noProgress", { serverTime: now });
    else client.send("progress", { ...(sanitizeProgress(doc) ?? {}), serverTime: now });
    void this.sendLeaderboard(client);
  }
}

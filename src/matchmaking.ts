import {
  COUNTDOWN_MS, EVENT_KINDS, EVENT_MAX_BYTES, EVENTS_PER_SEC, MAP_IDS, MAP_PICK_MS, MAX_HP, PARTY_CODE_CHARS, PARTY_CODE_LEN,
  PARTY_INVITE_MS, PARTY_MAX, ROUND_END_MS, ROUND_MS, ROUNDS_TO_WIN, STATE_MAX_LEN, STATE_PER_SEC, TEAM_SIZES,
} from "./constants.js";

// Matches between real players only (no bots). Players queue for one or more team sizes (Quick Play =
// any size), alone or as a party
// (friends who always end up on the same team); once 2 x teamSize real players wait for the same
// size they are split into two teams, vote on the map, and fight. A party can also play a private
// match: its members pick a side and the leader starts it, no queue.
// The client runs its own fighter (client-authoritative, like the save): this server relays each
// fighter's state and gameplay events to the others in the match, and owns the match flow (rounds,
// score, round timer, leavers), so every client agrees on who won.
//
// Server -> client messages (all private):
//   queue        { teamSize, count, need, sizes }     waiting for real players (count 0 = left the queue);
//                                                     teamSize = the searched size closest to filling
//   queueCounts  { counts: { [size]: n } }            (to everyone in the room) players waiting per size
//   queueHint    { teamSize, waiting, ready }         players wait in a size this group isn't searching;
//                                                     ready = joining it starts a match now (teamSize 0 = no hint)
//   matchFound   { id, teamSize, you, pickMs, private, players: [{ id, name, team, slot, look, pfp }] }
//   matchStart   { id, map }                           the vote is over
//   round        { n, score }                          a round starts (countdown first)
//   roundEnd     { winner, score }                     winner -1 = draw
//   matchEnd     { winner, score, forfeit, private }
//   matchCancelled { private }                         someone left the vote: back in the queue (private: back in the party)
//   left         { id }                                a fighter left the match
//   s            { id, s: number[] }                   another fighter's state
//   e            { id, k, ... }                        another fighter's event
//   party        { id, code, leader, you, members: [{ id, name, pfp, team }] } ("" id = not in a party)
//   partyInvite  { party, from, name, pfp }            someone invited this player
//   partyError   { text }                              a party action was refused (shown as a toast)

export type Send = (sessionId: string, type: string, msg: unknown) => void;
export type Timer = { clear(): void };
export type Clock = { setTimeout(fn: () => void, ms: number): Timer };
export type Profile = { name: string; look: string; pfp?: string };

type Member = { id: string; name: string; look: string; pfp: string; team: number; slot: number; vote: string | null; alive: boolean; hp: number; left: boolean };
type Phase = "vote" | "round" | "roundEnd" | "over";
type Match = {
  id: string; teamSize: number; members: Member[]; phase: Phase; score: [number, number]; round: number; map: string; timer: Timer | null;
  private: boolean; groups: Group[]; // the queue groups it was made of (to re-queue them if the vote falls apart)
};
// One queue entry: a solo player or a whole party (always on one team), waiting in the queue of
// every team size in `sizes` (the same object sits in each). told / hint: the last ticket / hint sent.
type Group = { ids: string[]; sizes: number[]; told: string; hint: string };
// side: each member's team (0 / 1) in a private match.
type Party = { id: string; code: string; leader: string; members: string[]; side: Map<string, number> };

const EVENT_SET = new Set<string>(EVENT_KINDS);
const MAP_SET = new Set<string>(MAP_IDS);
// How many queue entries the team packer looks at (oldest first).
const PACK_WINDOW = 40;

// A queue request: one size, a list of sizes, or 0 / "any" = every size. Valid sizes, ascending.
function parseSizes(raw: unknown): number[] {
  const list = raw === 0 || raw === "any" ? [...TEAM_SIZES] : Array.isArray(raw) ? raw : [raw];
  const ok = new Set<number>();
  for (const v of list.slice(0, 8)) {
    const n = Number(v);
    if (TEAM_SIZES.includes(n as (typeof TEAM_SIZES)[number])) ok.add(n);
  }
  return [...ok].sort((a, b) => a - b);
}

export class Matchmaker {
  private queues = new Map<number, Group[]>(TEAM_SIZES.map((n): [number, Group[]] => [n, []]));
  private matchOf = new Map<string, Match>();
  private rate = new Map<string, { t: number; s: number; e: number }>();
  private nextId = 1;
  private parties = new Map<string, Party>(); // by party id
  private partyOf = new Map<string, Party>(); // by member
  private invites = new Map<string, Map<string, number>>(); // invitee -> party id -> expiry (clock ms)
  private nextParty = 1;
  private countsKey = ""; // the last per-size counts broadcast

  constructor(
    private send: Send,
    private clock: Clock,
    private profile: (sessionId: string) => Profile | null,
    private rand: () => number = Math.random,
    private now: () => number = Date.now,
    // To every player in the room (the per-size queue counts on the mode buttons).
    private broadcast: (type: string, msg: unknown) => void = () => {},
  ) {}

  // --- Queue --------------------------------------------------------------------------------------
  // A player (or their whole party, started by its leader) queues for one or more team sizes at
  // once: `teamSize` is a size, a list of sizes, or 0 / "any" (Quick Play: every size that fits).
  // The group waits in each of those queues and the first one that fills wins. The party must fit
  // one team.
  queue(id: string, teamSize: unknown) {
    if (this.matchOf.has(id)) return;
    const party = this.partyOf.get(id);
    const size = party ? party.members.length : 1;
    const asked = parseSizes(teamSize);
    if (!asked.length) return;
    const sizes = asked.filter((n) => n >= size);
    let ids = [id];
    if (party) {
      if (party.leader !== id) return this.error(id, "Only the party leader can start matchmaking");
      if (!sizes.length) return this.error(id, `Your party has ${size} players: pick ${size}v${size} or bigger, or play a private match`);
      if (party.members.some((m) => this.matchOf.has(m))) return this.error(id, "A party member is still in a match");
      ids = [...party.members];
    }
    if (!sizes.length) return;
    for (const m of ids) this.unqueue(m, false);
    const g: Group = { ids, sizes, told: "", hint: "" };
    for (const n of sizes) this.queues.get(n)!.push(g);
    this.formAll();
  }

  // Adds one more team size to this player's current search (the "also search 2v2" hint button).
  // Only the leader of a party may.
  queueAdd(id: string, teamSize: unknown) {
    const n = Number(teamSize);
    const g = this.groupOf(id);
    if (!g || !TEAM_SIZES.includes(n as (typeof TEAM_SIZES)[number]) || g.sizes.includes(n) || n < g.ids.length) return;
    const party = this.partyOf.get(id);
    if (party && party.leader !== id) return this.error(id, "Only the party leader can change the mode");
    g.sizes = [...g.sizes, n].sort((a, b) => a - b);
    this.queues.get(n)!.push(g);
    this.formAll();
  }

  // Takes this player's whole group (their party) out of the queue.
  unqueue(id: string, tell = true) {
    const g = this.groupOf(id);
    if (!g) return;
    this.dropGroup(g);
    if (tell) for (const m of g.ids) this.send(m, "queue", { teamSize: g.sizes[0], count: 0, need: g.sizes[0] * 2, sizes: [] });
    this.refresh();
  }

  // The smallest team size this player is waiting for (0 = not queued).
  queued(id: string): number {
    return this.groupOf(id)?.sizes[0] ?? 0;
  }

  inMatch(id: string): boolean {
    return this.matchOf.has(id);
  }

  // Players waiting per team size (a Quick Play player counts in every size they wait for).
  counts(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const [n, q] of this.queues) out[n] = q.reduce((s, g) => s + g.ids.length, 0);
    return out;
  }

  // Sends the per-size counts to one player (a player who just joined the room).
  tellCountsTo(id: string) {
    this.send(id, "queueCounts", { counts: this.counts() });
  }

  private groupOf(id: string): Group | undefined {
    for (const q of this.queues.values()) {
      const g = q.find((x) => x.ids.includes(id));
      if (g) return g;
    }
    return undefined;
  }

  private groups(): Group[] {
    const set = new Set<Group>();
    for (const q of this.queues.values()) for (const g of q) set.add(g);
    return [...set];
  }

  private dropGroup(g: Group) {
    for (const n of g.sizes) {
      const q = this.queues.get(n)!;
      const i = q.indexOf(g);
      if (i >= 0) q.splice(i, 1);
    }
  }

  // After any queue change: each group's ticket, everyone's per-size counts, and the hints.
  private refresh() {
    const groups = this.groups();
    for (const g of groups) this.tellGroup(g);
    const counts = this.counts();
    const key = JSON.stringify(counts);
    if (key !== this.countsKey) {
      this.countsKey = key;
      this.broadcast("queueCounts", { counts });
    }
    for (const g of groups) this.hint(g);
  }

  // The group's ticket shows the size closest to filling (ties: the smaller one).
  private tellGroup(g: Group) {
    let best = g.sizes[0];
    let bestLeft = Infinity;
    for (const n of g.sizes) {
      const count = this.queues.get(n)!.reduce((s, x) => s + x.ids.length, 0);
      if (n * 2 - count < bestLeft) {
        best = n;
        bestLeft = n * 2 - count;
      }
    }
    const count = this.queues.get(best)!.reduce((s, x) => s + x.ids.length, 0);
    const msg = { teamSize: best, count, need: best * 2, sizes: [...g.sizes] };
    const key = JSON.stringify(msg);
    if (key === g.told) return;
    g.told = key;
    for (const id of g.ids) this.send(id, "queue", msg);
  }

  // Low player count: players can wait in different modes and never meet. Point each group at a
  // size it is not searching where other players already wait: `ready` = joining it starts a match
  // right now. { teamSize: 0 } clears the hint.
  private hint(g: Group) {
    let best: { teamSize: number; waiting: number; ready: boolean } | null = null;
    for (const n of TEAM_SIZES) {
      if (g.sizes.includes(n) || n < g.ids.length) continue;
      const q = this.queues.get(n)!;
      const waiting = q.reduce((s, x) => s + x.ids.length, 0);
      if (!waiting) continue;
      const ready = !!this.pack([...q, g], n);
      if (!best || (ready && !best.ready) || (ready === best.ready && waiting > best.waiting)) best = { teamSize: n, waiting, ready };
    }
    const msg = best ?? { teamSize: 0, waiting: 0, ready: false };
    const key = JSON.stringify(msg);
    if (key === g.hint) return;
    g.hint = key;
    for (const id of g.ids) this.send(id, "queueHint", msg);
  }

  // Packs whole groups (oldest first) into two teams of exactly n; a group never splits.
  private pack(q: Group[], n: number): [number[], number[]] | null {
    const k = Math.min(q.length, PACK_WINDOW);
    const dead = new Set<number>();
    const a: number[] = [];
    const b: number[] = [];
    const go = (i: number, fa: number, fb: number): boolean => {
      if (fa === n && fb === n) return true;
      if (i >= k) return false;
      const key = (i * 8 + fa) * 8 + fb;
      if (dead.has(key)) return false;
      const s = q[i].ids.length;
      if (fa + s <= n) {
        a.push(i);
        if (go(i + 1, fa + s, fb)) return true;
        a.pop();
      }
      if (fb + s <= n && fa !== fb) {
        b.push(i);
        if (go(i + 1, fa, fb + s)) return true;
        b.pop();
      }
      if (go(i + 1, fa, fb)) return true;
      dead.add(key);
      return false;
    };
    return go(0, 0, 0) ? [a, b] : null;
  }

  // Starts every match that can start (bigger modes first), then tells everyone what changed.
  private formAll() {
    for (let again = true; again; ) {
      again = false;
      for (const n of [...TEAM_SIZES].reverse()) if (this.tryForm(n)) again = true;
    }
    this.refresh();
  }

  // One match of size n, if the queue can fill it.
  private tryForm(n: number): boolean {
    const q = this.queues.get(n)!;
    const picked = this.pack(q, n);
    if (!picked) return false;
    // Shuffle the solo players between the two sides so queue order doesn't fix the teams;
    // parties stay whole. Then a coin flip for which side is blue.
    let [ta, tb] = picked.map((idx) => idx.map((i) => q[i]));
    const solos = [...ta, ...tb].filter((g) => g.ids.length === 1);
    for (let i = solos.length - 1; i > 0; i--) {
      const j = Math.floor(this.rand() * (i + 1));
      [solos[i], solos[j]] = [solos[j], solos[i]];
    }
    let si = 0;
    ta = ta.map((g) => (g.ids.length === 1 ? solos[si++] : g));
    tb = tb.map((g) => (g.ids.length === 1 ? solos[si++] : g));
    if (this.rand() < 0.5) [ta, tb] = [tb, ta];
    const used = [...ta, ...tb];
    for (const g of used) this.dropGroup(g); // out of every queue it waited in
    this.form(n, [ta.flatMap((g) => g.ids), tb.flatMap((g) => g.ids)], false, used);
    return true;
  }

  // teams: the member ids of team 0 and team 1.
  private form(teamSize: number, teams: [string[], string[]], priv: boolean, groups: Group[]) {

    const members: Member[] = teams.flatMap((ids, team) =>
      ids.map((id, slot) => {
        const p = this.profile(id);
        return { id, name: p?.name || "Player", look: p?.look || "", pfp: p?.pfp || "", team, slot, vote: null as string | null, alive: true, hp: MAX_HP, left: false };
      }),
    );
    const m: Match = { id: `m${this.nextId++}`, teamSize, members, phase: "vote", score: [0, 0], round: 0, map: "", timer: null, private: priv, groups };
    for (const x of members) this.matchOf.set(x.id, m);
    const players = members.map(({ id, name, team, slot, look, pfp }) => ({ id, name, team, slot, look, pfp }));
    for (const x of members) this.send(x.id, "matchFound", { id: m.id, teamSize, you: x.id, pickMs: MAP_PICK_MS, private: priv, players });
    m.timer = this.clock.setTimeout(() => this.resolveVote(m), MAP_PICK_MS);
  }

  // --- Parties ------------------------------------------------------------------------------------
  private error(id: string, text: string) {
    this.send(id, "partyError", { text });
  }

  private newCode(): string {
    for (let tries = 0; ; tries++) {
      let c = "";
      for (let i = 0; i < PARTY_CODE_LEN; i++) c += PARTY_CODE_CHARS[Math.floor(Math.random() * PARTY_CODE_CHARS.length)];
      if (tries > 20) c += this.nextParty;
      if (![...this.parties.values()].some((p) => p.code === c)) return c;
    }
  }

  // This player's party, made on the spot (they lead it) when they have none.
  private ensureParty(id: string): Party {
    let p = this.partyOf.get(id);
    if (p) return p;
    p = { id: `p${this.nextParty++}`, code: this.newCode(), leader: id, members: [id], side: new Map([[id, 0]]) };
    this.parties.set(p.id, p);
    this.partyOf.set(id, p);
    return p;
  }

  partyOfMember(id: string): { id: string; leader: string; members: string[] } | null {
    const p = this.partyOf.get(id);
    return p ? { id: p.id, leader: p.leader, members: [...p.members] } : null;
  }

  private tellParty(p: Party) {
    const members = p.members.map((id) => {
      const pr = this.profile(id);
      return { id, name: pr?.name || "Player", pfp: pr?.pfp || "", team: p.side.get(id) ?? 0 };
    });
    for (const id of p.members) this.send(id, "party", { id: p.id, code: p.code, leader: p.leader, you: id, members });
  }

  // A party changed shape: it can't stay in the queue (its size or leader changed).
  private partyChanged(p: Party) {
    if (p.members.length) this.unqueue(p.members[0]);
    this.tellParty(p);
  }

  // Invite another player in this room (by session id) to the sender's party.
  invite(id: string, to: unknown) {
    if (typeof to !== "string" || to === id || !this.profile(to) || !this.profile(id)) return;
    const mine = this.partyOf.get(id);
    if (mine?.members.includes(to)) return;
    if (mine && mine.members.length >= PARTY_MAX) return this.error(id, `A party holds at most ${PARTY_MAX} players`);
    const p = this.ensureParty(id);
    if (!mine) this.tellParty(p);
    let inv = this.invites.get(to);
    if (!inv) this.invites.set(to, (inv = new Map()));
    const now = this.now();
    for (const [pid, at] of inv) if (at <= now) inv.delete(pid);
    if (inv.has(p.id)) return; // already invited: no spam
    inv.set(p.id, now + PARTY_INVITE_MS);
    const me = this.profile(id)!;
    this.send(to, "partyInvite", { party: p.id, from: id, name: me.name || "Player", pfp: me.pfp || "" });
  }

  // Accept an invite (party id) or join by code.
  accept(id: string, partyId: unknown) {
    if (typeof partyId !== "string") return;
    const at = this.invites.get(id)?.get(partyId);
    this.invites.get(id)?.delete(partyId);
    if (at === undefined || at <= this.now()) return this.error(id, "That invite expired");
    this.join(id, this.parties.get(partyId));
  }

  joinCode(id: string, code: unknown) {
    if (typeof code !== "string") return;
    const c = code.trim().toUpperCase();
    const p = [...this.parties.values()].find((x) => x.code === c);
    if (!p) return this.error(id, "No party with that code on this server. Use Bloxity's friend invite to get onto the same server first");
    this.join(id, p);
  }

  decline(id: string, partyId: unknown) {
    if (typeof partyId === "string") this.invites.get(id)?.delete(partyId);
  }

  private join(id: string, p: Party | undefined) {
    if (!p || !this.parties.has(p.id)) return this.error(id, "That party is gone");
    if (p.members.includes(id)) return;
    if (this.matchOf.has(id)) return this.error(id, "Finish your match first");
    if (p.members.length >= PARTY_MAX) return this.error(id, "That party is full");
    this.leaveParty(id);
    this.unqueue(id);
    p.members.push(id);
    // Join the smaller side (for a private match); ties go to orange so a duo starts as a duel.
    const blue = p.members.filter((m) => p.side.get(m) === 0).length;
    const orange = p.members.length - 1 - blue;
    p.side.set(id, blue < orange ? 0 : 1);
    this.partyOf.set(id, p);
    this.partyChanged(p);
  }

  leaveParty(id: string) {
    const p = this.partyOf.get(id);
    if (!p) return;
    this.unqueue(id);
    this.partyOf.delete(id);
    p.side.delete(id);
    p.members = p.members.filter((m) => m !== id);
    this.send(id, "party", { id: "", code: "", leader: "", you: id, members: [] });
    if (p.members.length <= 1) {
      // Nobody left to play with: the party is over.
      for (const m of p.members) {
        this.partyOf.delete(m);
        this.send(m, "party", { id: "", code: "", leader: "", you: m, members: [] });
      }
      this.parties.delete(p.id);
      for (const inv of this.invites.values()) inv.delete(p.id);
      return;
    }
    if (p.leader === id) p.leader = p.members[0];
    this.partyChanged(p);
  }

  kick(id: string, who: unknown) {
    const p = this.partyOf.get(id);
    if (!p || p.leader !== id || typeof who !== "string" || who === id || !p.members.includes(who)) return;
    this.leaveParty(who);
    this.error(who, "You were removed from the party");
  }

  // Pick a side for a private match: the leader may move anyone, others only themselves.
  side(id: string, team: unknown, who?: unknown) {
    const p = this.partyOf.get(id);
    const target = typeof who === "string" && who ? who : id;
    if (!p || (team !== 0 && team !== 1) || !p.members.includes(target) || (target !== id && p.leader !== id)) return;
    if (p.side.get(target) === team) return;
    p.side.set(target, team);
    this.tellParty(p);
  }

  // The leader starts a private match: the party's two sides, equal in size (1v1 to 3v3).
  startPrivate(id: string) {
    const p = this.partyOf.get(id);
    if (!p) return this.error(id, "Invite a friend first");
    if (p.leader !== id) return this.error(id, "Only the party leader can start the match");
    if (p.members.some((m) => this.matchOf.has(m))) return this.error(id, "A party member is still in a match");
    const teams: [string[], string[]] = [p.members.filter((m) => p.side.get(m) === 0), p.members.filter((m) => p.side.get(m) === 1)];
    const n = teams[0].length;
    if (!n || n !== teams[1].length || !TEAM_SIZES.includes(n as (typeof TEAM_SIZES)[number])) {
      return this.error(id, `Sides must be even: ${teams[0].length} vs ${teams[1].length}`);
    }
    this.unqueue(id);
    this.form(n, teams, true, []);
  }

  // --- Map vote -----------------------------------------------------------------------------------
  vote(id: string, map: unknown) {
    const m = this.matchOf.get(id);
    if (!m || m.phase !== "vote" || typeof map !== "string") return;
    const me = m.members.find((x) => x.id === id)!;
    me.vote = MAP_SET.has(map) ? map : "random";
    if (m.members.every((x) => x.left || x.vote)) this.resolveVote(m);
  }

  // The most-voted map (ties broken at random); nobody picked one = a random map.
  private resolveVote(m: Match) {
    if (m.phase !== "vote") return;
    m.timer?.clear();
    const count = new Map<string, number>();
    for (const x of m.members) if (!x.left && x.vote && MAP_SET.has(x.vote)) count.set(x.vote, (count.get(x.vote) ?? 0) + 1);
    const best = Math.max(0, ...count.values());
    const top = best ? [...count].filter(([, c]) => c === best).map(([id]) => id) : [...MAP_IDS];
    m.map = top[Math.floor(this.rand() * top.length)];
    this.toAll(m, "matchStart", { id: m.id, map: m.map });
    this.startRound(m);
  }

  // --- Rounds -------------------------------------------------------------------------------------
  private startRound(m: Match) {
    m.phase = "round";
    m.round++;
    for (const x of m.members) {
      x.alive = !x.left;
      x.hp = MAX_HP;
    }
    this.toAll(m, "round", { n: m.round, score: m.score });
    m.timer?.clear();
    m.timer = this.clock.setTimeout(() => this.timeUp(m), COUNTDOWN_MS + ROUND_MS);
  }

  // Time ran out: more fighters standing wins, then more health left, else a draw.
  private timeUp(m: Match) {
    if (m.phase !== "round") return;
    const alive = [0, 0];
    const hp = [0, 0];
    for (const x of m.members) {
      if (!x.alive) continue;
      alive[x.team]++;
      hp[x.team] += x.hp;
    }
    this.endRound(m, alive[0] !== alive[1] ? (alive[0] > alive[1] ? 0 : 1) : hp[0] !== hp[1] ? (hp[0] > hp[1] ? 0 : 1) : -1);
  }

  private checkRound(m: Match) {
    if (m.phase !== "round") return;
    const alive = [0, 0];
    for (const x of m.members) if (x.alive) alive[x.team]++;
    if (!alive[0] || !alive[1]) this.endRound(m, alive[0] ? 0 : alive[1] ? 1 : -1);
  }

  private endRound(m: Match, winner: number) {
    m.phase = "roundEnd";
    m.timer?.clear();
    if (winner >= 0) m.score[winner]++;
    this.toAll(m, "roundEnd", { winner, score: m.score });
    m.timer = this.clock.setTimeout(() => {
      if (m.score[0] >= ROUNDS_TO_WIN || m.score[1] >= ROUNDS_TO_WIN) this.endMatch(m, m.score[0] >= ROUNDS_TO_WIN ? 0 : 1, false);
      else this.startRound(m);
    }, ROUND_END_MS);
  }

  private endMatch(m: Match, winner: number, forfeit: boolean) {
    m.phase = "over";
    m.timer?.clear();
    m.timer = null;
    this.toAll(m, "matchEnd", { winner, score: m.score, forfeit, private: m.private });
    for (const x of m.members) if (this.matchOf.get(x.id) === m) this.matchOf.delete(x.id);
  }

  // --- Leaving ------------------------------------------------------------------------------------
  // The player is gone from the room (closed tab, lost connection): out of the queue, match and party.
  disconnect(id: string) {
    this.leave(id);
    this.leaveParty(id);
    this.invites.delete(id);
  }

  // A player left the queue or their match (Leave match, closed tab, lost connection). Their party stays.
  leave(id: string) {
    this.unqueue(id); // tells the rest of their party, whose group just left the queue
    this.rate.delete(id);
    const m = this.matchOf.get(id);
    if (!m) return;
    this.matchOf.delete(id);
    const me = m.members.find((x) => x.id === id)!;
    me.left = true;
    me.alive = false;
    this.toAll(m, "left", { id });
    const staying = [0, 0];
    for (const x of m.members) if (!x.left) staying[x.team]++;
    if (m.phase === "vote") {
      if (staying[0] && staying[1]) {
        if (m.members.every((x) => x.left || x.vote)) this.resolveVote(m);
        return;
      }
      // A team emptied before the match began: everyone else goes back to the front of the queue,
      // still grouped with their party (a private match just ends: its party is back in the hub).
      m.phase = "over";
      m.timer?.clear();
      const rest = m.members.filter((x) => !x.left).map((x) => x.id);
      for (const x of rest) {
        this.matchOf.delete(x);
        this.send(x, "matchCancelled", { private: m.private });
      }
      if (m.private) return;
      // Each group goes back to the front of every queue it was waiting in.
      const back = m.groups
        .map((g): Group => ({ ids: g.ids.filter((x) => rest.includes(x)), sizes: [...g.sizes], told: "", hint: "" }))
        .filter((g) => g.ids.length);
      for (const g of [...back].reverse()) for (const n of g.sizes) this.queues.get(n)!.unshift(g);
      this.formAll();
      return;
    }
    if (m.phase === "over") return;
    if (!staying[0] || !staying[1]) this.endMatch(m, staying[0] ? 0 : 1, true);
    else this.checkRound(m);
  }

  // --- Relay --------------------------------------------------------------------------------------
  private allow(id: string, kind: "s" | "e"): boolean {
    const now = Date.now();
    let r = this.rate.get(id);
    if (!r || now - r.t >= 1000) this.rate.set(id, (r = { t: now, s: 0, e: 0 }));
    r[kind]++;
    return kind === "s" ? r.s <= STATE_PER_SEC : r.e <= EVENTS_PER_SEC;
  }

  // Fighter state: a short array of finite numbers (client game.js packState); index 7 is health.
  state(id: string, raw: unknown) {
    const m = this.matchOf.get(id);
    if (!m || (m.phase !== "round" && m.phase !== "roundEnd") || !Array.isArray(raw) || raw.length > STATE_MAX_LEN) return;
    if (!raw.every((v) => typeof v === "number" && Number.isFinite(v)) || !this.allow(id, "s")) return;
    const me = m.members.find((x) => x.id === id)!;
    if (raw.length > 7 && me.alive) me.hp = Math.max(0, Math.min(MAX_HP, raw[7]));
    for (const x of m.members) if (x.id !== id && !x.left) this.send(x.id, "s", { id, s: raw });
  }

  // A gameplay event (shot, projectile, wall, ...). `hit` goes to its target only; `die` reports
  // the sender's own death and may end the round.
  event(id: string, raw: unknown) {
    const m = this.matchOf.get(id);
    if (!m || (m.phase !== "round" && m.phase !== "roundEnd")) return;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const e = raw as Record<string, unknown>;
    if (typeof e.k !== "string" || !EVENT_SET.has(e.k) || !this.allow(id, "e")) return;
    let size = 0;
    try {
      size = JSON.stringify(e).length;
    } catch {
      return;
    }
    if (size > EVENT_MAX_BYTES) return;
    const out = { ...e, id };
    if (e.k === "hit") {
      const target = m.members.find((x) => x.id === e.t);
      if (target && !target.left && target.id !== id && m.phase === "round") this.send(target.id, "e", out);
      return;
    }
    const me = m.members.find((x) => x.id === id)!;
    if (e.k === "die") {
      if (!me.alive) return;
      me.alive = false;
      me.hp = 0;
    }
    for (const x of m.members) if (x.id !== id && !x.left) this.send(x.id, "e", out);
    if (e.k === "die") this.checkRound(m);
  }

  private toAll(m: Match, type: string, msg: unknown) {
    for (const x of m.members) if (!x.left) this.send(x.id, type, msg);
  }
}

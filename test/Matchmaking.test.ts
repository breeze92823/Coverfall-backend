import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { LIVES_PER_ROUND, LOBBY_FILL_MS, MAP_PICK_MS, RESPAWN_MIN_MS, ROUND_END_MS, ROUNDS_TO_WIN } from "../src/constants.js";
import { Matchmaker } from "../src/matchmaking.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

// A Matchmaker on a hand-cranked clock: sent messages are collected per player.
function harness() {
  const inbox = new Map<string, { type: string; msg: any }[]>();
  let timers: { at: number; fn: () => void; dead: boolean }[] = [];
  let now = 0;
  const mm = new Matchmaker(
    (id, type, msg) => {
      if (!inbox.has(id)) inbox.set(id, []);
      inbox.get(id)!.push({ type, msg });
    },
    {
      setTimeout(fn, ms) {
        const t = { at: now + ms, fn, dead: false };
        timers.push(t);
        return { clear: () => (t.dead = true) };
      },
    },
    (id) => ({ name: `name-${id}`, look: "" }),
    () => 0.5,
    () => now,
    (type, msg) => broadcasts.push({ type, msg }),
  );
  const broadcasts: { type: string; msg: any }[] = [];
  const bcast = (type: string) => broadcasts.filter((m) => m.type === type).map((m) => m.msg);
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at;
      due.dead = true;
      due.fn();
    }
    now = end;
    timers = timers.filter((t) => !t.dead);
  };
  const last = (id: string, type: string) => [...(inbox.get(id) ?? [])].reverse().find((m) => m.type === type)?.msg;
  const all = (id: string, type: string) => (inbox.get(id) ?? []).filter((m) => m.type === type).map((m) => m.msg);
  return { mm, inbox, advance, last, all, bcast };
}

describe("matchmaking (real players, no bots)", () => {
  // Two players in the lobby, then the fill time: a 1v1.
  const duel = (h: ReturnType<typeof harness>, a = "a", b = "b") => {
    h.mm.queue(a);
    h.mm.queue(b);
    h.advance(LOBBY_FILL_MS);
  };
  // A fighter uses up every life this round: die, wait, come back, ... die.
  const outOfLives = (h: ReturnType<typeof harness>, id: string, by: string) => {
    for (let i = 0; i < LIVES_PER_ROUND; i++) {
      if (i) {
        h.advance(RESPAWN_MIN_MS);
        h.mm.event(id, { k: "spawn" });
      }
      h.mm.event(id, { k: "die", by });
    }
  };

  it("one lobby: fills for a while, then starts the biggest match it can", () => {
    const { mm, advance, last } = harness();
    mm.queue("a");
    assert.deepStrictEqual(last("a", "queue"), { count: 1, size: 0, startsIn: 0, nextSize: 1, nextNeed: 1 });
    mm.queue("b", 1); // an old client's teamSize is ignored
    assert.deepStrictEqual(last("a", "queue"), { count: 2, size: 1, startsIn: LOBBY_FILL_MS, nextSize: 2, nextNeed: 2 });
    assert.strictEqual(last("a", "matchFound"), undefined, "a 1v1 is possible, but the lobby fills first");
    advance(10_000);
    mm.queue("c");
    assert.deepStrictEqual(last("c", "queue"), { count: 3, size: 1, startsIn: LOBBY_FILL_MS - 10_000, nextSize: 2, nextNeed: 1 }, "a newcomer doesn't restart the timer");
    mm.queue("d");
    assert.strictEqual(last("a", "queue").size, 2);
    advance(LOBBY_FILL_MS - 10_000);
    const found = last("a", "matchFound");
    assert.ok(found, "the fill time is up");
    assert.strictEqual(found.teamSize, 2, "4 players: a 2v2, not a 1v1");
    assert.deepStrictEqual(found.players.map((p: any) => p.team).sort(), [0, 0, 1, 1]);
    assert.ok(found.players.every((p: any) => ["a", "b", "c", "d"].includes(p.id) && p.name === `name-${p.id}`));
    assert.strictEqual(last("d", "matchFound").you, "d");
    assert.ok(mm.inMatch("a") && !mm.queued("a"));
  });

  it("a full 3v3 starts at once; left-over players get the next match", () => {
    const { mm, advance, last } = harness();
    for (const id of ["a", "b", "c", "d", "e", "f", "g"]) mm.queue(id);
    const found = last("a", "matchFound");
    assert.ok(found && found.teamSize === 3, "6 players: a 3v3 right away");
    assert.ok(mm.queued("g") && !mm.inMatch("g"), "the 7th waits");
    assert.deepStrictEqual(last("g", "queue"), { count: 1, size: 0, startsIn: 0, nextSize: 1, nextNeed: 1 });
    mm.queue("h");
    mm.queue("i");
    mm.queue("j");
    mm.queue("k");
    advance(LOBBY_FILL_MS);
    assert.strictEqual(last("g", "matchFound")?.teamSize, 2, "5 players at the end: a 2v2");
    assert.ok(mm.queued("k") || mm.queued("g") || mm.queued("h") || mm.queued("i") || mm.queued("j"), "one is left over");
  });

  it("an odd player out still gets a 1v1 at the end of the fill", () => {
    const { mm, advance, last } = harness();
    mm.queue("a");
    mm.queue("b");
    mm.queue("c");
    advance(LOBBY_FILL_MS);
    assert.strictEqual(last("a", "matchFound")?.teamSize, 1, "the oldest two play");
    assert.strictEqual(last("b", "matchFound")?.teamSize, 1);
    assert.ok(mm.queued("c"));
    assert.deepStrictEqual(last("c", "queue"), { count: 1, size: 0, startsIn: 0, nextSize: 1, nextNeed: 1 }, "the timer stopped: nobody to play");
  });

  it("the timer stops when a match is no longer possible", () => {
    const { mm, advance, last } = harness();
    mm.queue("a");
    mm.queue("b");
    mm.unqueue("b");
    assert.deepStrictEqual(last("b", "queue").count, 0);
    assert.strictEqual(last("a", "queue").startsIn, 0);
    advance(LOBBY_FILL_MS);
    assert.strictEqual(last("a", "matchFound"), undefined);
    mm.queue("c");
    assert.strictEqual(last("a", "queue").startsIn, LOBBY_FILL_MS, "a fresh timer");
  });

  it("tells everyone in the room how many players are in the lobby", () => {
    const h = harness();
    h.mm.queue("a");
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { count: 1 });
    h.mm.queue("b");
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { count: 2 });
    h.mm.unqueue("a");
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { count: 1 });
    h.mm.tellCountsTo("z");
    assert.deepStrictEqual(h.last("z", "queueCounts"), { count: 1 });
  });

  it("runs the vote, rounds and the match end", () => {
    const h = harness();
    const { mm, advance, last, all } = h;
    duel(h);
    const { players } = last("a", "matchFound");
    const blue = players.find((p: any) => p.team === 0).id;
    const orange = players.find((p: any) => p.team === 1).id;
    mm.vote("a", "demolition");
    assert.strictEqual(last("a", "matchStart"), undefined, "waits for every vote");
    mm.vote("b", "demolition");
    assert.deepStrictEqual(last("a", "matchStart").map, "demolition");
    assert.strictEqual(last("b", "round").n, 1);

    for (let r = 0; r < ROUNDS_TO_WIN; r++) {
      outOfLives(h, orange, blue);
      assert.strictEqual(last(blue, "roundEnd").winner, 0);
      advance(ROUND_END_MS);
    }
    assert.deepStrictEqual(last(orange, "matchEnd"), { winner: 0, score: [ROUNDS_TO_WIN, 0], forfeit: false, private: false });
    assert.strictEqual(all(blue, "round").length, ROUNDS_TO_WIN);
    assert.ok(!mm.inMatch(blue) && !mm.inMatch(orange));
  });

  it("a fighter with a life left comes back; the round ends once a team is out of lives", () => {
    const h = harness();
    const { mm, advance, last, all } = h;
    duel(h);
    mm.vote("a", "railyard");
    mm.vote("b", "railyard");
    mm.event("b", { k: "die", by: "a" });
    assert.strictEqual(last("a", "roundEnd"), undefined, "b still has a life left");
    mm.event("b", { k: "spawn" });
    assert.strictEqual(all("a", "e").filter((e: any) => e.k === "spawn").length, 0, "a spawn sooner than the respawn time is dropped");
    advance(RESPAWN_MIN_MS);
    mm.event("b", { k: "spawn" });
    assert.deepStrictEqual(last("a", "e"), { k: "spawn", id: "b" });
    mm.event("b", { k: "spawn" });
    assert.strictEqual(all("a", "e").filter((e: any) => e.k === "spawn").length, 1, "already standing");
    mm.event("b", { k: "die", by: "a" });
    const aTeam = last("a", "matchFound").players.find((p: any) => p.id === "a").team;
    assert.strictEqual(last("a", "roundEnd").winner, aTeam);
    advance(ROUND_END_MS + RESPAWN_MIN_MS);
    mm.event("b", { k: "spawn" });
    assert.strictEqual(all("a", "e").filter((e: any) => e.k === "spawn").length, 1, "lives reset each round, but b is already standing");
  });

  it("time up: more standing wins, then more lives left", () => {
    const h = harness();
    const { mm, advance, last } = h;
    duel(h);
    mm.vote("a", "railyard");
    mm.vote("b", "railyard");
    const aTeam = last("a", "matchFound").players.find((p: any) => p.id === "a").team;
    mm.event("b", { k: "die", by: "a" });
    advance(RESPAWN_MIN_MS);
    mm.event("b", { k: "spawn" });
    advance(200_000);
    assert.strictEqual(last("a", "roundEnd").winner, aTeam, "both standing, a has more lives left");
  });

  it("picks a random map when nobody votes in time", () => {
    const h = harness();
    duel(h);
    h.advance(MAP_PICK_MS);
    assert.ok(h.last("a", "matchStart").map, "a map is chosen after the vote timer");
  });

  it("relays state to the others and hits only to their target", () => {
    const h = harness();
    const { mm, last, all } = h;
    duel(h);
    mm.vote("a", "railyard");
    mm.vote("b", "railyard");
    mm.state("a", [1, 2, 3, 0, 0, 0, 0, 80]);
    assert.deepStrictEqual(last("b", "s"), { id: "a", s: [1, 2, 3, 0, 0, 0, 0, 80] });
    mm.state("a", [1, "x"]);
    mm.state("a", { x: 1 });
    assert.strictEqual(all("b", "s").length, 1, "malformed state is dropped");
    mm.event("a", { k: "hit", t: "b", d: 30 });
    assert.deepStrictEqual(last("b", "e"), { k: "hit", t: "b", d: 30, id: "a" });
    assert.strictEqual(all("a", "e").length, 0);
    mm.event("a", { k: "nope" });
    mm.event("a", { k: "shot", pad: "x".repeat(20000) });
    assert.strictEqual(all("b", "e").length, 1, "unknown or oversized events are dropped");
  });

  it("someone leaving the vote puts the others back in the lobby; leaving mid-match forfeits", () => {
    const h = harness();
    const { mm, last } = h;
    duel(h);
    mm.leave("a");
    assert.ok(last("b", "matchCancelled"));
    assert.ok(mm.queued("b"), "back in the lobby");
    mm.queue("c");
    h.advance(LOBBY_FILL_MS);
    assert.ok(last("c", "matchFound"));
    mm.vote("b", "railyard");
    mm.vote("c", "railyard");
    mm.leave("c");
    const end = last("b", "matchEnd");
    assert.strictEqual(end.forfeit, true);
    assert.strictEqual(end.winner, last("b", "matchFound").players.find((p: any) => p.id === "b").team);
  });
});

describe("parties and private matches", () => {
  // A party led by `lead` with the given members (each invited, then accepting).
  function party(h: ReturnType<typeof harness>, lead: string, ...others: string[]) {
    for (const o of others) {
      h.mm.invite(lead, o);
      h.mm.accept(o, h.last(o, "partyInvite").party);
    }
  }
  const teamOf = (found: any, id: string) => found.players.find((p: any) => p.id === id).team;

  it("invites, accepts and tells every member who is in the party", () => {
    const h = harness();
    party(h, "a", "b");
    const p = h.last("b", "party");
    assert.strictEqual(p.leader, "a");
    assert.deepStrictEqual(p.members.map((m: any) => m.id), ["a", "b"]);
    assert.deepStrictEqual(p.members.map((m: any) => m.team), [0, 1], "a duo starts on opposite sides (a duel)");
    assert.strictEqual(p.code.length, 5);
    h.mm.joinCode("c", p.code.toLowerCase());
    assert.deepStrictEqual(h.last("a", "party").members.map((m: any) => m.id), ["a", "b", "c"]);
    h.mm.accept("d", "p999");
    assert.strictEqual(h.last("d", "partyError").text, "That invite expired");
  });

  it("a queued party always lands on one team", () => {
    for (let i = 0; i < 5; i++) {
      const h = harness();
      party(h, "a", "b");
      h.mm.queue("b");
      assert.ok(h.last("b", "partyError"), "only the leader queues");
      h.mm.queue("a");
      assert.deepStrictEqual(h.last("b", "queue"), { count: 2, size: 0, startsIn: 0, nextSize: 2, nextNeed: 2 }, "a duo can't play 1v1");
      h.mm.queue("x");
      h.mm.queue("y");
      h.advance(LOBBY_FILL_MS);
      const found = h.last("a", "matchFound");
      assert.ok(found);
      assert.strictEqual(found.private, false);
      assert.strictEqual(teamOf(found, "a"), teamOf(found, "b"));
      assert.strictEqual(teamOf(found, "x"), teamOf(found, "y"));
    }
  });

  it("packs parties and solos into full teams", () => {
    const h = harness();
    party(h, "a", "b");
    party(h, "c", "d");
    h.mm.queue("s1");
    h.mm.queue("s2");
    h.mm.queue("a");
    h.mm.queue("c");
    const found = h.last("a", "matchFound");
    assert.ok(found && found.teamSize === 3, "1 + 1 + 2 + 2 fills a 3v3 as 2+1 vs 2+1, at once");
    assert.strictEqual(teamOf(found, "a"), teamOf(found, "b"));
    assert.strictEqual(teamOf(found, "c"), teamOf(found, "d"));
    assert.notStrictEqual(teamOf(found, "a"), teamOf(found, "c"));
  });

  it("refuses a party bigger than a team", () => {
    const h = harness();
    party(h, "a", "b", "c", "d");
    h.mm.queue("a");
    assert.ok(h.last("a", "partyError"));
    assert.ok(!h.mm.queued("a"));
  });

  it("a member leaving takes the party out of the queue", () => {
    const h = harness();
    party(h, "a", "b");
    h.mm.queue("a");
    h.mm.leaveParty("b");
    assert.ok(!h.mm.queued("a"));
    assert.strictEqual(h.last("a", "queue").count, 0);
    assert.strictEqual(h.last("a", "party").id, "", "a party of one is disbanded");
  });

  it("plays a private match between the party's two sides", () => {
    const h = harness();
    party(h, "a", "b", "c"); // sides: a blue, b orange, c orange
    h.mm.startPrivate("a");
    assert.match(h.last("a", "partyError").text, /even/);
    party(h, "a", "d"); // d joins the smaller side: blue
    const sides = () => Object.fromEntries(h.last("a", "party").members.map((m: any) => [m.id, m.team]));
    assert.deepStrictEqual(sides(), { a: 0, b: 1, c: 1, d: 0 });
    h.mm.side("b", 0, "c");
    assert.strictEqual(sides().c, 1, "only the leader moves others");
    h.mm.side("c", 0); // c moves themself
    h.mm.side("a", 1, "d"); // the leader moves d
    assert.deepStrictEqual(sides(), { a: 0, b: 1, c: 0, d: 1 });
    h.mm.startPrivate("b");
    assert.ok(h.last("b", "partyError"), "only the leader starts");
    h.mm.startPrivate("a");
    const found = h.last("d", "matchFound");
    assert.strictEqual(found.private, true);
    assert.strictEqual(found.teamSize, 2);
    assert.strictEqual(teamOf(found, "a"), teamOf(found, "c"));
    assert.strictEqual(teamOf(found, "b"), teamOf(found, "d"));
    // Orange empties during the vote: the private match ends, nobody is queued, the party stays.
    h.mm.leave("b");
    h.mm.leave("d");
    assert.deepStrictEqual(h.last("a", "matchCancelled"), { private: true });
    assert.ok(!h.mm.queued("a"));
    assert.strictEqual(h.last("a", "party").members.length, 4, "leaving a match keeps the party");
  });

  it("disconnecting leaves the party and hands the lead on", () => {
    const h = harness();
    party(h, "a", "b", "c");
    h.mm.disconnect("a");
    const p = h.last("b", "party");
    assert.strictEqual(p.leader, "b");
    assert.deepStrictEqual(p.members.map((m: any) => m.id), ["b", "c"]);
  });
});

describe("matchmaking through the room", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());

  it("matches two connected players and relays their fight", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    const got: Record<string, any[]> = {};
    for (const [n, c] of [["a", a], ["b", b]] as const) {
      for (const t of ["queue", "matchFound", "matchStart", "round", "s", "e", "roundEnd", "matchEnd", "left"]) {
        c.onMessage(t, (m) => (got[`${n}:${t}`] ??= []).push(m));
      }
    }
    a.send("queue", {});
    await sleep(50);
    assert.deepStrictEqual(got["a:queue"].at(-1), { count: 1, size: 0, startsIn: 0, nextSize: 1, nextNeed: 1 });
    b.send("queue", {});
    await sleep(50);
    assert.strictEqual(got["a:queue"].at(-1).size, 1, "a 1v1 once the lobby has filled");
    await sleep(400);
    const found = got["a:matchFound"]?.[0];
    assert.ok(found, "both real players are matched");
    assert.deepStrictEqual(found.players.map((p: any) => p.name).sort(), ["Ann", "Bo"]);
    a.send("vote", { map: "railyard" });
    b.send("vote", { map: "random" });
    await sleep(50);
    assert.strictEqual(got["b:matchStart"][0].map, "railyard");
    a.send("s", [10, 4, 20, 1, 0, 0, 0, 100]);
    b.send("e", { k: "shot", o: [1, 2, 3] });
    await sleep(50);
    assert.deepStrictEqual(got["b:s"][0], { id: a.sessionId, s: [10, 4, 20, 1, 0, 0, 0, 100] });
    assert.strictEqual(got["a:e"][0].id, b.sessionId);
    b.send("e", { k: "die", by: a.sessionId });
    await sleep(50);
    assert.strictEqual(got["a:e"].at(-1).k, "die");
    assert.strictEqual(got["a:roundEnd"], undefined, "b has a life left this round");
    await b.leave();
    await sleep(50);
    assert.strictEqual(got["a:matchEnd"][0].forfeit, true);
  });
});

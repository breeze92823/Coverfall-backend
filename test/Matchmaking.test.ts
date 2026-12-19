import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { MAP_PICK_MS, ROUND_END_MS, ROUNDS_TO_WIN } from "../src/constants.js";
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
  it("waits for enough real players, then splits them into two teams", () => {
    const { mm, last } = harness();
    mm.queue("a", 2);
    mm.queue("b", 2);
    mm.queue("c", 2);
    assert.deepStrictEqual(last("a", "queue"), { teamSize: 2, count: 3, need: 4, sizes: [2] });
    assert.strictEqual(last("a", "matchFound"), undefined, "3 of 4: still waiting, nobody is filled in");
    mm.queue("x", 1); // another size does not count
    assert.strictEqual(last("x", "matchFound"), undefined);
    mm.queue("d", 2);
    const found = last("a", "matchFound");
    assert.ok(found, "the 4th real player starts the match");
    assert.strictEqual(found.players.length, 4);
    assert.deepStrictEqual(found.players.map((p: any) => p.team).sort(), [0, 0, 1, 1]);
    assert.ok(found.players.every((p: any) => ["a", "b", "c", "d"].includes(p.id) && p.name === `name-${p.id}`));
    assert.strictEqual(last("d", "matchFound").you, "d");
    assert.ok(mm.inMatch("a") && mm.queued("a") === 0);
  });

  it("runs the vote, rounds and the match end", () => {
    const { mm, advance, last, all } = harness();
    mm.queue("a", 1);
    mm.queue("b", 1);
    const { players } = last("a", "matchFound");
    const blue = players.find((p: any) => p.team === 0).id;
    const orange = players.find((p: any) => p.team === 1).id;
    mm.vote("a", "swamp");
    assert.strictEqual(last("a", "matchStart"), undefined, "waits for every vote");
    mm.vote("b", "swamp");
    assert.deepStrictEqual(last("a", "matchStart").map, "swamp");
    assert.strictEqual(last("b", "round").n, 1);

    for (let r = 0; r < ROUNDS_TO_WIN; r++) {
      mm.event(orange, { k: "die", by: blue });
      assert.strictEqual(last(blue, "roundEnd").winner, 0);
      advance(ROUND_END_MS);
    }
    assert.deepStrictEqual(last(orange, "matchEnd"), { winner: 0, score: [ROUNDS_TO_WIN, 0], forfeit: false, private: false });
    assert.strictEqual(all(blue, "round").length, ROUNDS_TO_WIN);
    assert.ok(!mm.inMatch(blue) && !mm.inMatch(orange));
  });

  it("picks a random map when nobody votes in time", () => {
    const { mm, advance, last } = harness();
    mm.queue("a", 1);
    mm.queue("b", 1);
    advance(MAP_PICK_MS);
    assert.ok(last("a", "matchStart").map, "a map is chosen after the vote timer");
  });

  it("relays state to the others and hits only to their target", () => {
    const { mm, last, all } = harness();
    mm.queue("a", 1);
    mm.queue("b", 1);
    mm.vote("a", "yard");
    mm.vote("b", "yard");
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

  it("someone leaving the vote puts the others back in the queue; leaving mid-match forfeits", () => {
    const { mm, last } = harness();
    mm.queue("a", 1);
    mm.queue("b", 1);
    mm.leave("a");
    assert.ok(last("b", "matchCancelled"));
    assert.strictEqual(mm.queued("b"), 1, "back in the queue");
    mm.queue("c", 1);
    assert.ok(last("c", "matchFound"));
    mm.vote("b", "yard");
    mm.vote("c", "yard");
    mm.leave("c");
    const end = last("b", "matchEnd");
    assert.strictEqual(end.forfeit, true);
    assert.strictEqual(end.winner, last("b", "matchFound").players.find((p: any) => p.id === "b").team);
  });
});

describe("few players online: Quick Play, several modes, counts and hints", () => {
  it("Quick Play (any size) matches the first players who can play together", () => {
    const { mm, last } = harness();
    mm.queue("a", 0);
    assert.deepStrictEqual(last("a", "queue").sizes, [1, 2, 3]);
    mm.queue("b", 2); // only 2v2: a joins b's 2v2 queue, no match yet
    assert.strictEqual(last("a", "matchFound"), undefined);
    mm.queue("c", "any");
    const found = last("c", "matchFound");
    assert.ok(found, "two Quick Play players start a 1v1");
    assert.strictEqual(found.teamSize, 1);
    assert.deepStrictEqual(found.players.map((p: any) => p.id).sort(), ["a", "c"]);
    assert.ok(!mm.inMatch("b") && mm.queued("b") === 2, "the 2v2-only player keeps waiting");
    assert.strictEqual(mm.queued("a"), 0, "out of every queue it waited in");
  });

  it("several modes at once: the first one that fills wins, bigger modes first", () => {
    const { mm, last } = harness();
    mm.queue("a", [1, 2]);
    mm.queue("b", [2, 1]);
    // a and b could already play 1v1: they do, they do not sit waiting for a 2v2.
    assert.strictEqual(last("a", "matchFound").teamSize, 1);
    mm.queue("c", [1, 2]);
    mm.queue("d", 2);
    mm.queue("e", 2);
    mm.queue("f", [2, 3]);
    // c, d, e, f: the 2v2 fills before any 1v1 pair is taken out of it.
    assert.strictEqual(last("c", "matchFound").teamSize, 2);
    assert.ok(["d", "e", "f"].every((x) => last(x, "matchFound")?.teamSize === 2));
  });

  it("tells everyone how many players wait in each mode", () => {
    const h = harness();
    h.mm.queue("a", 2);
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { counts: { 1: 0, 2: 1, 3: 0 } });
    h.mm.queue("b", "any");
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { counts: { 1: 1, 2: 2, 3: 1 } });
    h.mm.unqueue("a");
    assert.deepStrictEqual(h.bcast("queueCounts").at(-1), { counts: { 1: 1, 2: 1, 3: 1 } });
    h.mm.tellCountsTo("z");
    assert.deepStrictEqual(h.last("z", "queueCounts"), { counts: { 1: 1, 2: 1, 3: 1 } });
  });

  it("hints at the mode where others wait, and joining it from the hint starts the match", () => {
    const { mm, last } = harness();
    mm.queue("a", 1);
    mm.queue("b", 2);
    // b alone in 2v2, a alone in 1v1: they would never meet.
    assert.deepStrictEqual(last("a", "queueHint"), { teamSize: 2, waiting: 1, ready: false });
    assert.deepStrictEqual(last("b", "queueHint"), { teamSize: 1, waiting: 1, ready: true }, "joining 1v1 starts a match now");
    mm.queueAdd("b", 1);
    const found = last("a", "matchFound");
    assert.ok(found && found.teamSize === 1);
    assert.deepStrictEqual(found.players.map((p: any) => p.id).sort(), ["a", "b"]);
  });

  it("clears the hint when nobody waits elsewhere; a party only gets modes that fit it", () => {
    const h = harness();
    h.mm.invite("a", "b");
    h.mm.accept("b", h.last("b", "partyInvite").party);
    h.mm.queue("x", 1);
    h.mm.queue("a", 2);
    assert.deepStrictEqual(h.last("a", "queueHint"), { teamSize: 0, waiting: 0, ready: false }, "a duo can't play 1v1");
    h.mm.queueAdd("a", 1);
    assert.deepStrictEqual(h.last("a", "queue").sizes, [2], "a party of 2 can't add 1v1");
    h.mm.queue("y", 3);
    assert.deepStrictEqual(h.last("b", "queueHint"), { teamSize: 3, waiting: 1, ready: false }, "the whole party sees it");
    h.mm.unqueue("y");
    assert.deepStrictEqual(h.last("a", "queueHint").teamSize, 0);
  });

  it("a vote that falls apart puts the rest back in every mode they searched", () => {
    const { mm, last } = harness();
    mm.queue("a", [1, 2]);
    mm.queue("b", 1);
    mm.leave("b");
    assert.ok(last("a", "matchCancelled"));
    assert.deepStrictEqual(last("a", "queue").sizes, [1, 2]);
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
      h.mm.queue("b", 2);
      assert.ok(h.last("b", "partyError"), "only the leader queues");
      h.mm.queue("a", 2);
      assert.deepStrictEqual(h.last("b", "queue"), { teamSize: 2, count: 2, need: 4, sizes: [2] });
      h.mm.queue("x", 2);
      h.mm.queue("y", 2);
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
    h.mm.queue("s1", 3);
    h.mm.queue("s2", 3);
    h.mm.queue("a", 3);
    h.mm.queue("c", 3);
    const found = h.last("a", "matchFound");
    assert.ok(found, "1 + 1 + 2 + 2 fills a 3v3 as 2+1 vs 2+1");
    assert.strictEqual(teamOf(found, "a"), teamOf(found, "b"));
    assert.strictEqual(teamOf(found, "c"), teamOf(found, "d"));
    assert.notStrictEqual(teamOf(found, "a"), teamOf(found, "c"));
  });

  it("refuses a party bigger than the team size", () => {
    const h = harness();
    party(h, "a", "b", "c");
    h.mm.queue("a", 2);
    assert.ok(h.last("a", "partyError"));
    assert.strictEqual(h.mm.queued("a"), 0);
  });

  it("a member leaving takes the party out of the queue", () => {
    const h = harness();
    party(h, "a", "b");
    h.mm.queue("a", 2);
    h.mm.leaveParty("b");
    assert.strictEqual(h.mm.queued("a"), 0);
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
    assert.strictEqual(h.mm.queued("a"), 0);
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
    a.send("queue", { teamSize: 1 });
    await sleep(50);
    assert.deepStrictEqual(got["a:queue"].at(-1), { teamSize: 1, count: 1, need: 2, sizes: [1] });
    b.send("queue", { teamSize: 1 });
    await sleep(50);
    const found = got["a:matchFound"]?.[0];
    assert.ok(found, "both real players are matched");
    assert.deepStrictEqual(found.players.map((p: any) => p.name).sort(), ["Ann", "Bo"]);
    a.send("vote", { map: "forest" });
    b.send("vote", { map: "random" });
    await sleep(50);
    assert.strictEqual(got["b:matchStart"][0].map, "forest");
    a.send("s", [10, 4, 20, 1, 0, 0, 0, 100]);
    b.send("e", { k: "shot", o: [1, 2, 3] });
    await sleep(50);
    assert.deepStrictEqual(got["b:s"][0], { id: a.sessionId, s: [10, 4, 20, 1, 0, 0, 0, 100] });
    assert.strictEqual(got["a:e"][0].id, b.sessionId);
    b.send("e", { k: "die", by: a.sessionId });
    await sleep(50);
    assert.strictEqual(got["a:roundEnd"][0].winner, found.players.find((p: any) => p.id === a.sessionId).team);
    await b.leave();
    await sleep(50);
    assert.strictEqual(got["a:matchEnd"][0].forfeit, true);
  });
});

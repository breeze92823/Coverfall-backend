import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

describe("roster", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());

  it("relays each player's profile picture and match status, bounded", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann", pfp: "https://static.bloxity.io/img/pfps/3.png" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo", pfp: "javascript:alert(1)" });
    await sleep(50);
    const pa = room.state.players.get(a.sessionId)!;
    const pb = room.state.players.get(b.sessionId)!;
    assert.strictEqual(pa.pfp, "https://static.bloxity.io/img/pfps/3.png");
    assert.strictEqual(pb.pfp, "", "only http(s) pictures are relayed");

    a.send("status", { inMatch: true, teamSize: 2 });
    b.send("status", { inMatch: true, teamSize: 99 });
    await sleep(50);
    assert.strictEqual(pa.inMatch, true);
    assert.strictEqual(pa.teamSize, 2);
    assert.strictEqual(pb.teamSize, 0, "an out-of-range team size reads 0");

    a.send("status", { inMatch: false, teamSize: 3 });
    b.send("identify", { username: "Bo", pfp: "https://static.bloxity.io/img/pfps/7.png" });
    await sleep(50);
    assert.strictEqual(pa.inMatch, false);
    assert.strictEqual(pa.teamSize, 0, "a finished match reads 0");
    assert.strictEqual(pb.pfp, "https://static.bloxity.io/img/pfps/7.png");
  });

  it("relays each player's Bloxity look, whitelisted and bounded", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const look = { equipped: { skinId: 12, hatId: "345", shirtId: "-1", evil: "x", hairId: "<script>" }, proportions: { height: 1.2, headScale: 99, junk: 3 } };
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann", look });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    await sleep(50);
    const pa = room.state.players.get(a.sessionId)!;
    const pb = room.state.players.get(b.sessionId)!;
    assert.deepStrictEqual(JSON.parse(pa.look), { e: { skinId: "12", shirtId: "-1", hatId: "345" }, p: { height: 1.2, headScale: 10 } });
    assert.strictEqual(pb.look, "", "no look = the default Bloxity character");

    b.send("look", { equipped: { faceId: 7 } });
    a.send("look", { equipped: { skinId: "x".repeat(2000) } });
    await sleep(50);
    assert.deepStrictEqual(JSON.parse(pb.look), { e: { faceId: "7" }, p: {} });
    assert.strictEqual(pa.look, "", "an oversized id is dropped");
  });
});

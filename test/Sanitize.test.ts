import assert from "assert";

import { COINS_MAX, COUNTER_MAX } from "../src/constants.js";
import { sanitizeProgress } from "../src/sanitize.js";

describe("sanitizeProgress", () => {
  it("rejects non-objects and bounds numbers", () => {
    assert.strictEqual(sanitizeProgress(null), null);
    assert.strictEqual(sanitizeProgress([1]), null);
    const out = sanitizeProgress({ coins: 1e40, kills: -5, blocks: NaN, matchWins: 3.7, deaths: 1e12, hack: "x" })!;
    assert.strictEqual(out.coins, COINS_MAX);
    assert.strictEqual(out.kills, 0);
    assert.strictEqual(out.blocks, undefined);
    assert.strictEqual(out.matchWins, 3);
    assert.strictEqual(out.deaths, COUNTER_MAX);
    assert.ok(!("hack" in out));
  });

  it("keeps well-formed missions and drops the rest", () => {
    const out = sanitizeProgress({
      missions: {
        walls: { progress: 2.9, done: false },
        tnt: { progress: 3, done: true },
        "Bad Id!": { progress: 1, done: true },
        elims: { progress: "x", done: true },
        blocks: "nope",
      },
    })!;
    assert.deepStrictEqual(out.missions, { walls: { progress: 2, done: false }, tnt: { progress: 3, done: true } });
    assert.deepStrictEqual(sanitizeProgress({ missions: [1] })!.missions, {});
  });

  it("bounds playtime to a year", () => {
    assert.strictEqual(sanitizeProgress({ playtime: 1e12 })!.playtime, 31_536_000);
  });

  it("keeps the gun shop, streaks and gift time in bounds", () => {
    const out = sanitizeProgress({
      items: ["rifle", "smg", "smg", "Bad Id!", 7, "brickwall", "tnt"],
      loadout: { weapon: "smg", ability: "brickwall", utility: "rocket", hack: "x" },
      streak: 4.6,
      bestStreak: 9,
      giftAt: 1e20,
    })!;
    assert.deepStrictEqual(out.items, ["rifle", "smg", "brickwall", "tnt"]);
    assert.deepStrictEqual(out.loadout, { weapon: "smg", ability: "brickwall" }, "unowned items and unknown slots are dropped");
    assert.strictEqual(out.streak, 4);
    assert.strictEqual(out.bestStreak, 9);
    assert.ok(out.giftAt! <= Date.now() + 10 * 60 * 1000);
  });
});

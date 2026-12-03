// Homepage featured players: only genuine, account-owned profiles are shown
// (app/lib/featuredPlayerSelection.ts), and no demo/stand-in player exists
// anywhere in the homepage code. No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { genuineSlotsInOrder, isGenuineSlot } from "../app/lib/featuredPlayerSelection.ts";

const KEYS = ["featured_1", "featured_2", "featured_3", "featured_4"];
const linked = (id) => ({ id, user_id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}` });
const unlinked = (id) => ({ id, user_id: null });
const slot = (slot_key, player, active = true) => ({ slot_key, active, player });

test("a slot is shown only when active, filled, and owned by an account", () => {
  assert.equal(isGenuineSlot(slot("featured_1", linked(29))), true);
  assert.equal(isGenuineSlot(slot("featured_1", linked(29), false)), false, "switched off");
  assert.equal(isGenuineSlot(slot("featured_1", null)), false, "empty, or the profile row is gone");
  assert.equal(isGenuineSlot(slot("featured_1", unlinked(7))), false, "profile without an account");
  assert.equal(isGenuineSlot(slot("featured_1", { id: 7, user_id: "" })), false, "empty user id");
  assert.equal(isGenuineSlot(slot("featured_1", { id: 7 })), false, "user id not loaded");
  assert.equal(isGenuineSlot(null), false);
  assert.equal(isGenuineSlot(undefined), false);
});

test("today's Production slots: only the genuine player (#29) is featured", () => {
  // featured_1 -> #7, featured_2 -> #29, featured_3 -> #4, featured_4 -> #6;
  // #4, #6 and #7 have no account.
  const rows = [slot("featured_1", unlinked(7)), slot("featured_2", linked(29)), slot("featured_3", unlinked(4)), slot("featured_4", unlinked(6))];
  assert.deepEqual(genuineSlotsInOrder(rows, KEYS).map((s) => [s.slotKey, s.displayOrder, s.player.id]), [["featured_2", 2, 29]]);
});

test("genuine slots keep the homepage's slot order, whatever order the rows arrive in", () => {
  const rows = [slot("featured_4", linked(40)), slot("featured_1", linked(10)), slot("featured_3", linked(30))];
  assert.deepEqual(genuineSlotsInOrder(rows, KEYS).map((s) => s.slotKey), ["featured_1", "featured_3", "featured_4"]);
});

test("rows for slots outside the requested keys are ignored", () => {
  assert.deepEqual(genuineSlotsInOrder([slot("hero_spotlight", linked(28))], KEYS), []);
});

test("no genuine players (or no rows at all) gives an empty list, never a stand-in", () => {
  assert.deepEqual(genuineSlotsInOrder([slot("featured_1", unlinked(7)), slot("featured_2", null)], KEYS), []);
  assert.deepEqual(genuineSlotsInOrder([], KEYS), []);
  assert.deepEqual(genuineSlotsInOrder(null, KEYS), []);
});

// --- the homepage code itself ----------------------------------------------

const featuredPlayers = readFileSync("app/lib/featuredPlayers.ts", "utf8");
const heroSection = readFileSync("app/components/homepage/HeroSection.tsx", "utf8");
const featuredSection = readFileSync("app/components/homepage/FeaturedPlayers.tsx", "utf8");

test("no fictional demo player remains in the homepage code", () => {
  for (const source of [featuredPlayers, heroSection, featuredSection]) {
    for (const name of ["Daniel Okafor", "Kwame Asante", "Yao Kouassi", "Moussa Diop"]) {
      assert.ok(!source.includes(name), `${name} still present`);
    }
    assert.ok(!/DEMO_(HERO|FEATURED)/.test(source), "demo constants still present");
  }
});

test("both homepage queries go through the genuine-player rule", () => {
  assert.match(featuredPlayers, /if \(!isGenuineSlot\(data\)\) return null;/);
  assert.match(featuredPlayers, /genuineSlotsInOrder\(data, FEATURED_SLOT_KEYS\)/);
  assert.match(featuredPlayers, /getHeroSpotlightPlayer\(\): Promise<HeroSpotlightPlayer \| null>/);
});

test("the hero shows no spotlight card without a genuine player, keeping its column", () => {
  assert.match(heroSection, /spotlightPlayer: HeroSpotlightPlayer \| null/);
  assert.match(heroSection, /w-\[260px\] shrink-0 lg:-mr-6">\s*\{spotlightPlayer && <HeroSpotlightCard player=\{spotlightPlayer\} \/>\}/);
});

test("the Featured Players section is hidden when there is no genuine player", () => {
  assert.match(featuredSection, /if \(visible\.length === 0\) return null;/);
});

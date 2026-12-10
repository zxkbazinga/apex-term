import test from "node:test";
import assert from "node:assert/strict";
import {
  isHostProfile,
  parseProfiles,
  serializeProfiles,
  recentProfiles,
  favoriteProfiles,
  mergeProfiles,
} from "../src/lib/profiles.ts";

const profile = (overrides = {}) => ({
  id: "host-1",
  name: "web-01",
  host: "10.0.0.1",
  port: 22,
  username: "deploy",
  ...overrides,
});

test("parseProfiles drops invalid and tampered records", () => {
  assert.deepEqual(parseProfiles(null), []);
  assert.deepEqual(parseProfiles("not json"), []);
  assert.deepEqual(parseProfiles(JSON.stringify({ nope: [] })), []);
  const parsed = parseProfiles(JSON.stringify([profile(), { id: "bad", port: 99999 }]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "host-1");
});

test("isHostProfile validates optional fields", () => {
  assert.equal(isHostProfile(profile({ group: "生产", favorite: true, lastUsedAt: 1 })), true);
  assert.equal(isHostProfile(profile({ favorite: "yes" })), false);
  assert.equal(isHostProfile(profile({ lastUsedAt: "today" })), false);
  assert.equal(isHostProfile(profile({ port: 70000 })), false);
});

test("recent and favorite lists are derived, not stored", () => {
  const list = [
    profile({ id: "a", lastUsedAt: 10 }),
    profile({ id: "b", lastUsedAt: 30, favorite: true }),
    profile({ id: "c" }),
  ];
  assert.deepEqual(recentProfiles(list, 2).map((item) => item.id), ["b", "a"]);
  assert.deepEqual(favoriteProfiles(list).map((item) => item.id), ["b"]);
});

test("mergeProfiles keeps existing entries and round-trips through storage", () => {
  const merged = mergeProfiles([profile()], [profile({ name: "overwritten" }), profile({ id: "host-2", name: "db" })]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].name, "web-01", "existing entry must not be overwritten");
  assert.deepEqual(parseProfiles(serializeProfiles(merged)), merged);
});

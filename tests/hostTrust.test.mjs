import test from "node:test";
import assert from "node:assert/strict";
import {
  endpointKey,
  parseTrustMap,
  getTrusted,
  withTrusted,
  withoutTrusted,
  serializeTrustMap,
} from "../src/lib/hostTrust.ts";

const FP = "SHA256:qX9m3Vz8RtY2nW6xZaB9cD1eG4hJ7kM0sU5pQrL";

test("endpointKey normalizes host case and whitespace", () => {
  assert.equal(endpointKey("  Example.COM ", 22), "example.com:22");
  assert.notEqual(endpointKey("example.com", 22), endpointKey("example.com", 2222));
});

test("parseTrustMap rejects corrupt and malformed entries", () => {
  assert.deepEqual(parseTrustMap(null), {});
  assert.deepEqual(parseTrustMap("{broken"), {});
  assert.deepEqual(parseTrustMap("[1,2]"), {});
  assert.deepEqual(parseTrustMap(JSON.stringify({ "a:22": "not-a-fingerprint" })), {});
  assert.deepEqual(parseTrustMap(JSON.stringify({ "a:22": FP })), { "a:22": FP });
});

test("trust is keyed by host:port, not by profile id", () => {
  let map = withTrusted({}, "web-01", 22, FP);
  assert.equal(getTrusted(map, "web-01", 22), FP);
  assert.equal(getTrusted(map, "web-01", 2222), null, "changing port must not inherit trust");
  assert.equal(getTrusted(map, "other-host", 22), null);
  map = withoutTrusted(map, "web-01", 22);
  assert.equal(getTrusted(map, "web-01", 22), null);
  assert.deepEqual(parseTrustMap(serializeTrustMap(map)), {});
});

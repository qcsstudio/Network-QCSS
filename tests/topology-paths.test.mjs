import test from "node:test";
import assert from "node:assert/strict";
import { sample } from "../src/lib/topology/example.ts";
import { traceImpact } from "../src/lib/topology/paths.ts";

test("shortest physical path is reversible, orients port labels and leaves the project untouched", () => {
  const before = structuredClone(sample);
  const analysis = traceImpact(sample, "s1", "r1");
  assert.deepEqual(analysis.result.route.map(h => [h.from,h.fromPort,h.to,h.toPort]), [
    ["s1","eno1","c2","Gi1/2"], ["c2","Te1/1","f1","port2"], ["f1","wan1","r1","Gi0/0"],
  ]);
  assert.deepEqual(sample, before);
});

test("removing one link reroutes through the other core and counts all reachable devices", () => {
  const impact = traceImpact(sample, "r1", "s1", "f1-c2");
  assert.equal(impact.baseline.route.length, 3);
  assert.deepEqual(impact.result.route.map(h => h.link.id), ["r1-f1","f1-c1","c1-c2","c2-s1"]);
  assert.equal(impact.rerouted, true);
  assert.equal(impact.result.reached.size, 9);
  assert.equal(impact.isolated.length, 0);
});

test("only newly disconnected devices count, even when the selected target stays reachable", () => {
  const map = { ...sample, devices:[...sample.devices,{id:"already-alone"}] };
  const impact = traceImpact(map, "r1", "r2", "c2-s1");
  assert.deepEqual(impact.isolated.map(d => d.id), ["s1"]);
  assert.equal(impact.rerouted, false);
  assert.equal(impact.result.route.length, 2);
  assert.equal(traceImpact(map, "r1", "s1", "c2-s1").result.route, null);
});

test("both sides of a comparison use the same evidence filter and exclude logical HA peers", () => {
  const map = { ...sample, links:[...sample.links,
    { id:"logical", protocol:"HA", source:"r1", target:"s1", evidence:"reciprocal" },
    { id:"kind", kind:"HA", protocol:"Manual", source:"r1", target:"s1", evidence:"manual" },
  ] };
  assert.equal(traceImpact(map,"r1","s1").result.route.length, 3);
  const filtered = traceImpact(map,"r1","s1","c2-s1",true);
  assert.equal(filtered.removed, undefined);
  assert.equal(filtered.result.route, null);
  assert.equal(filtered.baseline.reached.size, 7);
  assert.deepEqual(filtered.isolated, []);
});

test("a parallel link preserves the route even when hop count stays the same", () => {
  const cable = { ...sample.links[0], id:"parallel", sourcePort:"Gi0/1", targetPort:"wan3" };
  const impact = traceImpact({ ...sample, links:[...sample.links,cable] }, "r1", "f1", "r1-f1");
  assert.equal(impact.rerouted,true);
  assert.equal(impact.result.route[0].link.id,"parallel");
  assert.equal(impact.isolated.length,0);
});

import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { getNetworkUtilityTool, networkUtilityTools } from "../src/lib/network-tools.ts";
import { filterDirectoryTools } from "../src/lib/tool-directory.ts";
import { sample } from "../src/lib/topology/example.ts";
import { checkTopology, empty, limits, projectFile, readProject, validateProject } from "../src/lib/topology/model.ts";

function fixture() {
  return {
    title: "Building A · 例",
    devices: ["Alpha", "Bravo", "Charlie", "Delta"].map((name, n) => ({
      id: "d" + n, name, role: "switch", ip: n ? "192.0.2." + n : "",
      model: "EX2300", x: n * 200 - 350, y: -20.5
    })),
    links: [{
      id: "l0", source: "d0", sourcePort: "Gi1/1", target: "d1", targetPort: "Gi1/1",
      protocol: "LLDP", evidence: "reciprocal"
    }]
  };
}

test("v1 files retain topology, positions and evidence but omit extra capture fields", () => {
  for (const project of [empty, sample, fixture()]) {
    const input = structuredClone(project);
    input.raw = "sensitive capture";
    if (input.devices.length) input.devices[0].transcript = "sensitive capture";
    if (input.links.length) input.links[0].debug = "sensitive capture";
    const file = projectFile(input);
    assert.equal(JSON.parse(file).format, "qcs-topology-v1");
    assert.ok(!file.includes("sensitive capture"));
    const restored = readProject(file);
    assert.deepEqual(restored, project);
    assert.equal(projectFile(restored), file);
  }
});

test("import rejects malformed files, unknown formats and invalid fields", () => {
  for (const text of ["{", "null", JSON.stringify(sample), JSON.stringify({ format: "future", project: sample })]) {
    assert.throws(() => readProject(text));
  }
  for (const invalid of [
    { id: "../device" }, { role: "unknown" }, { name: "  " }, { name: "A\u202eB" },
    { model: "x".repeat(129) }, { ip: "192.0.2.\n12" }, { x: 100001 }, { y: null }
  ]) {
    const project = fixture();
    Object.assign(project.devices[0], invalid);
    assert.throws(() => readProject(JSON.stringify({ format: "qcs-topology-v1", project })));
  }
  for (const invalid of [{ protocol: "unknown" }, { evidence: "verified" }, { sourcePort: "x".repeat(81) }]) {
    const project = fixture();
    Object.assign(project.links[0], invalid);
    assert.throws(() => projectFile(project));
  }
});

test("device and link identities remain unique and every link names two distinct members", () => {
  for (const invalid of [{ id: "d1" }, { name: " bRaVo " }]) {
    const project = fixture();
    Object.assign(project.devices[0], invalid);
    assert.throws(() => validateProject(project));
  }
  for (const target of ["d0", "nonexistent"]) {
    const project = fixture();
    project.links[0].target = target;
    assert.throws(() => validateProject(project));
  }
  const project = fixture();
  const second = { ...project.links[0], sourcePort: "Gi1/2", targetPort: "Gi1/2" };
  project.links.push(second);
  assert.throws(() => validateProject(project));
  second.id = "l1";
  assert.deepEqual(validateProject(project), project);
  Object.assign(second, { source: "d1", target: "d0", sourcePort: "GI1/1", targetPort: "gi1/1" });
  assert.throws(() => validateProject(project));
});

test("project size limits permit the exact boundary and reject one extra record", () => {
  const seed = fixture();
  const device = i => ({ ...seed.devices[0], id: "d" + i, name: "LAB-" + i });
  const link = i => ({ ...seed.links[0], id: "l" + i, sourcePort: "A" + i, targetPort: "B" + i });
  const max = {
    title: "Large site",
    devices: Array.from({ length: limits.devices }, (_, i) => device(i)),
    links: Array.from({ length: limits.links }, (_, i) => link(i))
  };
  const file = projectFile(max);
  assert.ok(Buffer.byteLength(file) <= limits.bytes);
  assert.deepEqual(readProject(file), max);
  assert.throws(() => validateProject({ ...max, devices: [...max.devices, device(limits.devices)] }));
  assert.throws(() => validateProject({ ...max, links: [...max.links, link(limits.links)] }));
});

test("checks distinguish repeated device ports, unknown labels, one-sided reports and inventory gaps", () => {
  const project = fixture();
  const original = project.links[0];
  project.links.push(
    { ...original, id: "l1", source: "d2", sourcePort: "?", target: "d0", targetPort: "GI1/1", evidence: "single" },
    { ...original, id: "l2", source: "d2", sourcePort: "?", targetPort: "", protocol: "Manual", evidence: "manual" }
  );
  const checks = checkTopology(validateProject(project));
  const ids = values => values.map(item => item.id);
  assert.deepEqual(ids(checks.shared), ["l0", "l1"]);
  assert.deepEqual(ids(checks.missing), ["l1", "l2"]);
  assert.deepEqual(ids(checks.single), ["l1"]);
  assert.deepEqual(ids(checks.isolated), ["d3"]);
  assert.deepEqual(ids(checks.noIp), ["d0"]);
  assert.ok(Object.values(checkTopology(empty)).every(group => !group.length));
});

test("QCS tool directory lists one mapper with a dedicated page and discoverable search terms", async () => {
  const slug = "network-topology-mapper";
  const mapper = getNetworkUtilityTool(slug);
  assert.ok(mapper);
  assert.equal(mapper.title, "Network Topology Mapper");
  assert.equal(mapper.category, "Network automation tools");
  assert.deepEqual(networkUtilityTools.filter(tool => tool.slug === slug), [mapper]);
  for (const query of ["topology", "LLDP cdp", "cable CSV", "draw.io"]) {
    assert.ok(filterDirectoryTools(networkUtilityTools, query, mapper.category, "name").includes(mapper));
  }
  await access(new URL(`../src/app/network-tools/${slug}/page.tsx`, import.meta.url));
});

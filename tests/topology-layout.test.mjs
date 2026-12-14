import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "csv-parse/sync";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { arrange } from "../src/lib/topology/layout.ts";
import { cableCsv, deviceCsv, drawio } from "../src/lib/topology/exports.ts";

function graph(size, edges) {
  const devices = Array.from({ length: size }, (_, n) => ({
    id: "d" + n, name: "S" + n, role: "switch", ip: "", model: "", x: 12, y: -20
  }));
  const links = edges.map(([from, to], i) => ({
    id: "l" + i, source: devices[from].id, target: devices[to].id,
    sourcePort: `Gi1/${i}`, targetPort: `Gi2/${i}`, protocol: "CDP", evidence: "single"
  }));
  return { devices, links };
}

test("hierarchy starts at upstream role and keeps parallel cables from changing layer assignment", () => {
  const network = graph(6, [[1, 3], [1, 4], [2, 5], [0, 1], [0, 2]]);
  network.devices[0].role = "router";
  const { devices } = arrange(network, "layered");
  const [root, a, b, c, d, e] = devices;
  assert.ok(root.y < a.y && a.y === b.y && b.y < c.y && c.y === d.y && d.y === e.y);
  assert.ok(a.x < b.x && Math.max(c.x, d.x) < e.x);
  network.links.push({ ...network.links[0], id: "p", targetPort: "Gi3/4" });
  assert.deepEqual(arrange(network, "layered").devices, devices);
});

for (const mode of ["layered", "radial"]) {
  test(mode + " handles empty, disconnected, dense, chain and star diagrams without overlapping nodes", () => {
    const fixtures = [
      graph(0, []), graph(1, []), graph(18, [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [4, 6], [11, 12]]),
      graph(250, Array.from({ length: 249 }, (_, i) => [i, i + 1])),
      graph(250, Array.from({ length: 249 }, (_, i) => [0, i + 1])),
      graph(250, Array.from({ length: 750 }, (_, i) => [i % 250, (i + 3 + Math.floor(i / 250)) % 250]))
    ];
    for (const fixture of fixtures) {
      const before = structuredClone(fixture);
      const result = arrange(fixture, mode);
      assert.deepEqual(fixture, before);
      assert.deepEqual(result.links, before.links);
      assert.deepEqual(result.devices.map(d => d.id), before.devices.map(d => d.id));
      assert.deepEqual(result, arrange(result, mode));
      result.devices.forEach(({ x, y }, i) => {
        assert.ok(x >= 80 && y >= 34 && x < 100000 && y < 100000);
        for (let j = 0; j < i; j++) {
          const other = result.devices[j];
          assert.ok(Math.abs(x - other.x) >= 160 || Math.abs(y - other.y) >= 68);
        }
      });
    }
  });
}

test("draw.io preserves editable devices, independent ports and reversed parallel connectors", () => {
  const input = graph(2, [[0, 1], [1, 0]]);
  const hostile = '<tag id="&">🚀' + "xyz".repeat(34);
  input.devices[0].name = hostile;
  input.devices[0].model = 'x\u0000\ud800';
  input.links[0].sourcePort = 'A & "B"';
  const xml = drawio(arrange(input, "layered"), 'Site "1" > 2');
  assert.equal(XMLValidator.validate(xml), true);
  assert.doesNotMatch(xml, /<tag|html=1|\u0000|\ud800/u);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });
  const { diagram } = parser.parse(xml).mxfile;
  assert.equal(diagram.name, 'Site "1" > 2');
  const { UserObject: [a, b, first, second], mxCell } = diagram.mxGraphModel.root;
  assert.equal(a.hostname, hostile);
  assert.ok(a.label.startsWith('<tag id="&">🚀') && a.label.includes("…"));
  assert.equal(a.mxCell.vertex, "1");
  assert.equal(first.mxCell.edge, "1");
  assert.equal(first.mxCell.source, a.id);
  assert.equal(first.mxCell.target, b.id);
  assert.equal(second.mxCell.source, b.id);
  assert.equal(second.mxCell.target, a.id);
  assert.match(first.mxCell.style, /exitX=0.3333;/);
  assert.match(second.mxCell.style, /entryX=0.6667;/);
  assert.deepEqual(mxCell.filter(c => c.vertex).map(c => c.parent), [first.id, first.id, second.id, second.id]);
  assert.equal(mxCell.find(c => c.vertex).value, 'A & "B"');
  assert.equal(XMLValidator.validate(drawio(graph(0, []), "Empty")), true);
});

test("CSV keeps columns intact, counts cables, and guards formula-like values", () => {
  const input = graph(3, [[0, 1], [1, 0]]);
  input.devices[0].name = 'HQ, "A"';
  input.devices[1].name = " \t=2+3";
  input.devices[2].model = "＠example";
  input.links[0].targetPort = "@a";
  const devices = parse(deviceCsv(input), { columns: true });
  assert.equal(devices[0].name, input.devices[0].name);
  assert.deepEqual(devices.map(d => d.links), ["2", "2", "0"]);
  assert.ok(devices[1].name.startsWith("'"));
  assert.equal(devices[2].model, "'＠example");
  const cables = parse(cableCsv(input), { columns: true });
  assert.equal(cables.length, 2);
  assert.deepEqual(cables[0], {
    source: devices[0].name, sourcePort: "Gi1/0", target: devices[1].name, targetPort: "'@a",
    protocol: "CDP", evidence: "single"
  });
});

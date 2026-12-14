import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { parse } from "csv-parse/sync";
import { sample } from "../src/lib/topology/example.ts";
import { projectFile, readProject } from "../src/lib/topology/model.ts";
import { cableCsv, deviceCsv, drawio, interfaceCsv, redact } from "../src/lib/topology/exports.ts";
import { vsdx } from "../src/lib/topology/vsdx.ts";
import { reportPdf } from "../src/lib/topology/pdf.ts";

function project() {
  const data = structuredClone(sample);
  data.title = "Alpha (Private) \\ 2026";
  Object.assign(data.devices[0], {
    site: "Client HQ", serial: "SN-123", vendor: "Network Maker", chassis: "01:23:45:67:89:ab", tier: "edge",
    interfaces: [{ name: "Gi0/0", ip: "192.0.2.1", description: "=FIELD", vlan: "200", status: "up" }]
  });
  data.links[0].sources = ["restricted.log"];
  data.links[0].kind = "Private WAN";
  return data;
}

// Read the central directory independently and check its offsets against each
// local header. Validate every stored XML payload and its ZIP checksum.
async function unpack(blob) {
  const buf = Buffer.from(await blob.arrayBuffer());
  const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  const parts = new Map();
  let p = buf.readUInt32LE(end + 16);
  assert.equal(p + buf.readUInt32LE(end + 12), end);
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const off = buf.readUInt32LE(p + 42);
    assert.equal(buf.readUInt32LE(off), 0x04034b50);
    assert.equal(buf.readUInt16LE(off + 8), 0);
    const length = buf.readUInt16LE(p + 28);
    const name = buf.toString("utf8", p + 46, p + 46 + length);
    assert.equal(buf.toString("utf8", off + 30, off + 30 + length), name);
    const start = off + 30 + length;
    const bytes = buf.subarray(start, start + buf.readUInt32LE(p + 24));
    assert.equal(crc32(bytes), buf.readUInt32LE(p + 16));
    assert.equal(crc32(bytes), buf.readUInt32LE(off + 14));
    assert.equal(XMLValidator.validate(bytes.toString()), true);
    parts.set(name, bytes.toString());
    p += 46 + length;
  }
  assert.equal(p, end);
  return parts;
}

test("Visio OPC includes a valid package, editable devices and glued one-dimensional connectors", async () => {
  const data = project();
  data.devices[0].name = 'Router <HQ> & "1"';
  const [first] = data.links;
  data.links.push({ ...first, id: "parallel", source: first.target, target: first.source, sourcePort: "wan9", targetPort: "Gi0/9" });
  const parts = await unpack(vsdx(data));
  assert.equal(parts.size, 7);
  assert.match(parts.get("[Content_Types].xml"), /drawing\.main\+xml/);
  for (const [part, target] of [
    ["_rels/.rels", "visio/document.xml"], ["visio/_rels/document.xml.rels", "pages/pages.xml"],
    ["visio/pages/_rels/pages.xml.rels", "page1.xml"]
  ]) assert.ok(parts.get(part).includes(`Target="${target}"`));
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });
  const page = parser.parse(parts.get("visio/pages/page1.xml")).PageContents;
  const shapes = new Map(page.Shapes.Shape.map(item => [item.ID, item]));
  assert.equal(shapes.size, data.devices.length + data.links.length);
  const connects = page.Connects.Connect;
  assert.equal(connects.length, 2 * data.links.length);
  const read = (shape, key) => Number(shape.Cell.find(c => c.N === key).V);
  for (const join of connects) {
    const edge = shapes.get(join.FromSheet);
    const node = shapes.get(join.ToSheet);
    const point = [node.Section.find(s => s.N === "Connection").Row].flat()[Number(join.ToPart) - 100];
    assert.ok(edge.Text["#text"]);
    assert.equal(join.ToCell, "Connections.X" + (Number(point.IX) + 1));
    for (const axis of ["X","Y"]) {
      const pos = read(node, "Pin" + axis) - read(node, "LocPin" + axis) + read(point, axis);
      assert.ok(Math.abs(pos - read(edge, join.FromCell.slice(0, -1) + axis)) < .000001);
    }
    const length = Math.hypot(read(edge, "EndX") - read(edge, "BeginX"), read(edge, "EndY") - read(edge, "BeginY"));
    assert.ok(Math.abs(length - read(edge, "Width")) < .000001);
  }
  assert.notEqual(connects[0].ToCell, connects.at(-1).ToCell);
  assert.ok(shapes.get("1").Text["#text"].includes(data.devices[0].name));
});

test("redaction omits optional metadata, rekeys records and retains shared interface identity", async () => {
  const data = project();
  data.links.push({ ...data.links[0], id: "private-edge", sourcePort: "GigabitEthernet0/0", targetPort: "wan8" });
  const before = structuredClone(data);
  const clean = redact(data);
  assert.deepEqual(data, before);
  assert.deepEqual(readProject(projectFile(clean)), clean);
  assert.equal(clean.links[0].sourcePort, clean.links.at(-1).sourcePort);
  assert.notEqual(clean.links[0].targetPort, clean.links.at(-1).targetPort);
  const files = [projectFile(clean), drawio(clean, clean.title), deviceCsv(clean), cableCsv(clean), interfaceCsv(clean),
    ...(await unpack(vsdx(clean))).values()];
  const secrets = ["Private", "restricted.log", "Client HQ", "SN-123", "Network Maker", "192.0.2.1",
    "private-edge", "Gi0/0", "FIELD", "WAN-RTR-01", "01:23:45:67:89:ab"];
  for (const value of secrets) assert.ok(!files.some(f => f.includes(value)), value);
  assert.equal(parse(interfaceCsv(data), { columns: true })[0].description, "'=FIELD");
  assert.equal(parse(deviceCsv(data), { columns: true })[0].serial, "SN-123");
  assert.equal(parse(cableCsv(data), { columns: true })[0].sourceSite, "Client HQ");
});

test("PDF report has byte-correct references, binary stream and paginated inventories", async () => {
  const data = project();
  data.devices[0].interfaces = Array.from({ length: 40 }, (_, i) => ({
    name: "GigabitEthernet1/" + i, description: "Port (" + i + ") \\ Test", vlan: "100"
  }));
  const image = await sharp({ create: { width: 400, height: 240, channels: 3, background: "white" } }).jpeg().toBuffer();
  const jpeg = new Blob([image], { type: "image/jpeg" });
  const pdf = reportPdf(data, { data: jpeg, width: 400, height: 240 });
  assert.equal(pdf.type, "application/pdf");
  const bytes = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
  assert.ok(bytes.startsWith("%PDF-1.4"));
  const offset = Number(/startxref\n(\d+)\n%%EOF/.exec(bytes)[1]);
  const [head, range, ...rows] = bytes.slice(offset).split("\n");
  assert.equal(head, "xref");
  for (let i = 1; i < Number(range.split(" ")[1]); i++) {
    const start = Number(rows[i].slice(0,10));
    assert.ok(bytes.slice(start).startsWith(i + " 0 obj"));
  }
  assert.ok(bytes.includes("/DCTDecode"));
  assert.ok(bytes.includes("Device inventory") && bytes.includes("Connections") && bytes.includes("Interfaces"));
  assert.ok(bytes.includes("WAN-RTR-01"));
  assert.ok(bytes.includes("Port \\(39\\) \\\\ Test"));
  assert.ok((bytes.match(/\/Type \/Page /g) ?? []).length >= 6);
  assert.ok(!bytes.includes("restricted.log"));
});

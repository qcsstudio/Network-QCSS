import { anchors, shorten, xml } from "./exports";
import { roleColors, roleNames, type Project } from "./model";

const contentType = "application/vnd.ms-visio.drawing";
const ns = 'xmlns="http://schemas.microsoft.com/office/visio/2012/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xml:space="preserve"';
const encoder = new TextEncoder();

// Store the seven UTF-8 OPC parts in a classic ZIP. No external files, macros,
// compression libraries, linked images or user-controlled package paths.
function archive(files: Record<string, string>) {
  const table = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
  });
  const parts: BlobPart[] = [];
  const directory: BlobPart[] = [];
  let offset = 0, size = 0;
  for (const [path, xml] of Object.entries(files)) {
    const name = encoder.encode(path);
    const data = encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + xml);
    let crc = 0xffffffff;
    for (const byte of data) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(12, 33, true); // DOS epoch
    header.setUint32(14, crc ^ 0xffffffff, true);
    header.setUint32(18, data.length, true);
    header.setUint32(22, data.length, true);
    header.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    new Uint8Array(entry.buffer).set(new Uint8Array(header.buffer, 4), 6);
    entry.setUint32(42, offset, true);
    parts.push(header.buffer, name, data);
    directory.push(entry.buffer, name);
    offset += header.byteLength + name.length + data.length;
    size += entry.byteLength + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Object.keys(files).length, true);
  end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: contentType });
}

function rel(type: string, target: string) {
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.microsoft.com/visio/2010/relationships/${type}" Target="${target}"/></Relationships>`;
}

const num = (v: number) => Number(v.toFixed(7));
function cell(name: string, value: number | string, formula = "") {
  return `<Cell N="${name}" V="${typeof value === "number" ? num(value) : xml(value)}"${formula ? ` F="${xml(formula)}"` : ""}/>`;
}
function text(size: number, color: string, value: string) {
  return '<Section N="Character"><Row IX="0">' + cell("Color", color) + `<Cell N="Size" U="PT" V="${num(size / 72)}"/>` +
    '</Row></Section><Section N="Paragraph"><Row IX="0">' + cell("HorzAlign", 1) +
    '</Row></Section><Text><cp IX="0"/><pp IX="0"/>' + xml(value) + '</Text>';
}
function geometry(w: number, h: number, line = false) {
  const points = line ? [[0, 0], [w, 0]] : [[0, 0], [w, 0], [w, h], [0, h], [0, 0]];
  return '<Section N="Geometry" IX="0">' + cell("NoFill", Number(line)) + cell("NoLine", 0) +
    points.map(([x, y], i) => `<Row T="${i ? "LineTo" : "MoveTo"}" IX="${i + 1}">` +
      cell("X", x, x ? "Width" : "") + cell("Y", y, y ? "Height" : "") + "</Row>").join("") +
    "</Section>";
}

export function vsdx(project: Project): Blob {
  const { devices, links } = project;
  const xs = devices.map(d => d.x), ys = devices.map(d => d.y);
  const left = devices.length ? Math.min(...xs) : 0, bottom = devices.length ? Math.max(...ys) : 0;
  // Visio stores inches from the lower left. The editor uses pixels from the top.
  const w = 160 / 96, h = 68 / 96;
  const shapes = devices.map((d, i) => ({
    device: d, id: i + 1, x: (d.x - left + 128) / 96, y: (bottom - d.y + 82) / 96, rows: [] as string[]
  }));
  const byId = new Map(shapes.map(s => [s.device.id, s]));
  const ports = anchors(project);
  const connects: string[] = [];
  function attach(deviceId: string, index: number, start: boolean) {
    const shape = byId.get(deviceId)!;
    const point = ports.get((start ? "exit" : "entry") + index)!;
    const x = point.x, y = 1 - point.y;
    const n = shape.rows.length;
    shape.rows.push(`<Row IX="${n}" T="Connection">` + cell("X", x * w, "Width*" + num(x)) +
      cell("Y", y * h, "Height*" + num(y)) + cell("Type", 0) + "</Row>");
    const from = start ? "Begin" : "End";
    connects.push(`<Connect FromSheet="${devices.length + index + 1}" FromCell="${from}X" FromPart="${start ? 9 : 12}" ` +
      `ToSheet="${shape.id}" ToCell="Connections.X${n + 1}" ToPart="${100 + n}"/>`);
    const ref = "Sheet." + shape.id + "!Connections.";
    const f = `PAR(PNT(${ref}X${n + 1},${ref}Y${n + 1}))`;
    const px = shape.x + (x - .5) * w, py = shape.y + (y - .5) * h;
    return { x: px, y: py, cells: cell(from + "X", px, f) + cell(from + "Y", py, f) };
  }

  const lines = links.map((link, i) => {
    const a = attach(link.source, i, true), b = attach(link.target, i, false);
    const len = Math.hypot(b.y - a.y, b.x - a.x), angle = Math.atan2(b.y - a.y, b.x - a.x);
    const color = link.evidence === "single" ? "#a85c0c" : link.evidence === "manual" ? "#7251b5" : "#4b6388";
    const limit = Math.min(14, Math.max(4, Math.floor(len * 7)));
    const ends = [link.sourcePort || "?", link.targetPort || "?"];
    // Match the editor's port order on each side. The upper port comes
    // first on a vertical drop, regardless of the direction of capture.
    const horizontal = Math.abs(byId.get(link.source)!.device.y - byId.get(link.target)!.device.y) < 68;
    if (horizontal ? b.x < a.x : b.y > a.y) ends.reverse();
    const label = ends.map(p => shorten(p, limit)).join(" / ");
    const tw = Math.max(.85, label.length * .061 + .08);
    return `<Shape ID="${devices.length + i + 1}" Type="Shape" NameU="Cable.${i + 1}">` +
      cell("PinX", (a.x + b.x) / 2, "(BeginX+EndX)/2") + cell("PinY", (a.y + b.y) / 2, "(BeginY+EndY)/2") +
      cell("Width", len, "SQRT((EndX-BeginX)^2+(EndY-BeginY)^2)") + cell("Height", 0) +
      cell("LocPinX", len / 2, "Width/2") + cell("LocPinY", 0) + cell("Angle", angle, "ATAN2(EndY-BeginY,EndX-BeginX)") +
      a.cells + b.cells + cell("LineColor", color) + cell("LineWeight", .016) + cell("LinePattern", link.evidence === "single" ? 2 : 1) +
      cell("TxtPinX", len / 2, "Width/2") + cell("TxtPinY", 0) + cell("TxtWidth", tw) + cell("TxtHeight", .17) +
      cell("TxtLocPinX", tw / 2, "TxtWidth/2") + cell("TxtLocPinY", .085, "TxtHeight/2") +
      cell("TxtAngle", -angle, "-Angle") + cell("TextBkgnd", "#ffffff") + cell("VerticalAlign", 1) +
      cell("Comment", [link.sourcePort, link.targetPort, link.protocol, link.evidence].join(" · ")) +
      geometry(len, 0, true) + text(7, color, label) + "</Shape>";
  });
  const nodes = shapes.map(({ id, device: d, x, y, rows }) => {
    const label = [shorten(d.name, 19), roleNames[d.role], shorten(d.ip || d.model, 21)].filter(Boolean).join("\n");
    return `<Shape ID="${id}" Type="Shape" NameU="Device.${id}">` +
      cell("PinX", x) + cell("PinY", y) + cell("Width", w) + cell("Height", h) +
      cell("LocPinX", w / 2, "Width/2") + cell("LocPinY", h / 2, "Height/2") +
      cell("LineColor", roleColors[d.role]) + cell("LineWeight", .022) + cell("LinePattern", 1) +
      cell("FillForegnd", "#f8fafc") + cell("FillPattern", 1) + cell("Rounding", .08) + cell("VerticalAlign", 1) +
      cell("Comment", [d.name, d.site, d.vendor, d.model, d.ip, d.serial].filter(Boolean).join(" · ")) +
      geometry(w, h) + (rows.length ? '<Section N="Connection">' + rows.join("") + "</Section>" : "") +
      text(10, "#192943", label) + "</Shape>";
  });
  const width = Math.max(4, ...shapes.map(s => s.x + 128 / 96));
  const height = Math.max(3, ...shapes.map(s => s.y + 82 / 96));
  return archive({
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/visio/document.xml" ContentType="${contentType}.main+xml"/>` +
      '<Override PartName="/visio/pages/pages.xml" ContentType="application/vnd.ms-visio.pages+xml"/>' +
      '<Override PartName="/visio/pages/page1.xml" ContentType="application/vnd.ms-visio.page+xml"/></Types>',
    "_rels/.rels": rel("document", "visio/document.xml"),
    "visio/document.xml": `<VisioDocument ${ns}><StyleSheets><StyleSheet ID="0" NameU="Normal"/></StyleSheets></VisioDocument>`,
    "visio/_rels/document.xml.rels": rel("pages", "pages/pages.xml"),
    "visio/pages/pages.xml": `<Pages ${ns}><Page ID="0" NameU="Topology" Name="Topology"><PageSheet>` +
      cell("PageWidth", width) + cell("PageHeight", height) + cell("PageScale", 1) + cell("DrawingScale", 1) +
      '</PageSheet><Rel r:id="rId1"/></Page></Pages>',
    "visio/pages/_rels/pages.xml.rels": rel("page", "page1.xml"),
    "visio/pages/page1.xml": `<PageContents ${ns}><Shapes>${lines.join("")}${nodes.join("")}</Shapes>` +
      `<Connects>${connects.join("")}</Connects></PageContents>`
  });
}

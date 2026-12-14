import { roleNames, type Project } from "./model";
import { shorten } from "./exports";

type Picture = { data: Blob; width: number; height: number };
type Row = (string | undefined)[];
const ink = ".10 .16 .26", muted = ".29 .37 .46", brand = ".28 .23 .76";
const number = (n: number) => Number(n.toFixed(3));
const ref = (id: number) => id + " 0 R";
const escape = (s: string) => s.replace(/[()\\]/g, "\\$&");

// PDF 1.4 with byte-accurate stream lengths and xref offsets. Keep binary image
// data in Blobs to avoid converting a multi-megabyte map into a JS string.
class Pdf {
  readonly objects = [new Blob(), new Blob()]; // 1 = catalog, 2 = page tree
  readonly pages: number[] = [];

  add(...parts: BlobPart[]) {
    return this.objects.push(new Blob(parts));
  }
  stream(bytes: Blob, properties = "") {
    return this.add(`<< /Length ${bytes.size} ${properties} >>\nstream\n`, bytes, "\nendstream");
  }
  image({ width, height, data }: Picture) {
    return this.stream(data, ` /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
      "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode");
  }
  finish() {
    this.objects[0] = new Blob(["<< /Type /Catalog /Pages 2 0 R >>"]);
    this.objects[1] = new Blob([`<< /Type /Pages /Count ${this.pages.length} /Kids [${this.pages.map(ref).join(" ")}] >>`]);
    const header = new Blob(["%PDF-1.4\n%âãÏÓ\n"]);
    let offset = header.size;
    const records = ["0000000000 65535 f \n"];
    const objects = this.objects.map((body, i) => {
      records.push(String(offset).padStart(10, "0") + " 00000 n \n");
      const object = new Blob([`${i + 1} 0 obj\n`, body, "\nendobj\n"]);
      offset += object.size;
      return object;
    });
    const tail = `xref\n0 ${records.length}\n${records.join("")}trailer\n` +
      `<< /Size ${records.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
    return new Blob([header, ...objects, tail], { type: "application/pdf" });
  }
}

// Core PDF fonts cover the Latin labels used by CLIs. Render other scripts
// with browser font fallback and retain the original text for copying.
function localLabel(value: string, size: number, width: number): Picture {
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * 4);
  canvas.height = Math.ceil(size * 6);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Unable to render the report label.");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#192942";
  ctx.font = `${size * 4}px Arial, sans-serif`;
  ctx.fillText(value, 0, size * 4.5, canvas.width);
  const data = atob(canvas.toDataURL("image/jpeg", .97).split(",")[1]);
  return { width: canvas.width, height: canvas.height, data: new Blob([Uint8Array.from(data, c => c.charCodeAt(0))]) };
}

function wrap(value: string | undefined, width: number) {
  const chars = Array.from(value || "-");
  const count = Math.max(1, Math.floor((width - 12) / 5.1));
  const rows: string[] = [];
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + count, chars.length);
    if (end < chars.length && chars[end] !== " ") {
      const space = chars.lastIndexOf(" ", end);
      if (space > start + count / 2) end = space;
    }
    rows.push(chars.slice(start, end).join(""));
    start = end;
    while (chars[start] === " ") start++;
  }
  return rows;
}

// A4 landscape. Coordinates below are in points from the top left.
export function reportPdf(project: Project, map: Picture): Blob {
  const pdf = new Pdf();
  const fonts = ["Helvetica", "Helvetica-Bold", "Courier"].map((name, index) =>
    ` /F${index} ${ref(pdf.add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`))}`).join("");
  let ops: string[] = [], images: string[] = [];
  const labels = new Map<string, number>();
  function rectangle(x: number, y: number, w: number, h: number, color: string) {
    ops.push(`${color} rg ${x} ${595 - y - h} ${w} ${h} re f`);
  }
  function picture(id: number, x: number, y: number, w: number, h: number) {
    const name = "/Im" + images.length;
    images.push(name + " " + ref(id));
    ops.push(`q ${number(w)} 0 0 ${number(h)} ${number(x)} ${number(595 - y - h)} cm ${name} Do Q`);
  }
  function text(value: string, x: number, y: number, size: number, style = 0, color = ink, width = 740) {
    if (/^[ -\x7e]*$/.test(value)) {
      const ems = style === 2 ? value.length * .6 :
        [...value].reduce((sum, char) => sum + (/[MW@%]/.test(char) ? 1 : /[a-z0-9]/.test(char) ? .61 : .75), 0);
      const scale = Math.min(100, Math.floor(width * 100 / (Math.max(ems, 1) * size)));
      ops.push(`BT /F${style} ${size} Tf ${scale} Tz ${color} rg ${x} ${595 - y} Td (${escape(value)}) Tj ET`);
    } else {
      const key = JSON.stringify([value, size, width]);
      const w = Math.min(width, value.length * size * 1.2);
      if (!labels.has(key)) labels.set(key, pdf.image(localLabel(value, size, w)));
      const hex = value.split("").map(c => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      ops.push(` /Span << /ActualText <FEFF${hex}> >> BDC`);
      picture(labels.get(key)!, x, y - size * 1.125, w, size * 1.5);
      ops.push("EMC");
    }
  }
  function heading(title: string, count: string) {
    rectangle(36, 23, 11, 11, brand);
    text("QCS   /   TOPOLOGY STUDIO", 54, 32, 9, 1, brand);
    text(count, 622, 32, 10, 1, muted, 184);
    text(title, 36, 61, 20, 1, ink, 768);
    rectangle(36, 73, 770, 1, ".84 .87 .93");
  }
  function finishPage() {
    rectangle(36, 549, 770, 1, ".84 .87 .93");
    text(shorten(project.title, 68), 36, 570, 9, 0, muted, 585);
    text("PAGE  " + String(pdf.pages.length + 1).padStart(2, "0"), 748, 570, 9, 1, muted);
    const contents = pdf.stream(new Blob([ops.join("\n")]));
    pdf.pages.push(pdf.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] " +
      ` /Resources << /Font <<${fonts} >> /XObject << ${images.join(" ")} >> >> /Contents ${ref(contents)} >>`));
    ops = [];
    images = [];
  }

  const { devices, links } = project;
  heading(project.title, `${devices.length} devices   /   ${links.length} connections`);
  const ratio = Math.min(762 / map.width, 428 / map.height);
  const w = map.width * ratio, h = map.height * ratio;
  picture(pdf.image(map), 421 - w / 2, 300 - h / 2, w, h);
  const evidence = { reciprocal: "Both ends", single: "One-sided", manual: "Manual" };
  const colors = [".44 .53 .70", ".77 .48 .14", ".45 .39 .77"];
  Object.values(evidence).forEach((label, i) => {
    rectangle(36 + i * 102, 530, 14, 3, colors[i]);
    text(label, 56 + i * 102, 535, 9, 0, muted);
  });
  text("Recorded observations only. Live connectivity has not been verified.", 510, 535, 9, 0, muted);
  finishPage();

  function table(title: string, names: string[], widths: number[], rows: Row[]) {
    if (!rows.length) return;
    let y = 550;
    rows.forEach((row, index) => {
      const lines = row.map((value, i) => wrap(value, widths[i]));
      const height = 10 + Math.max(...lines.map(col => col.length)) * 13;
      if (y + height > 540) {
        if (index) finishPage();
        heading(title, rows.length === 1 ? "1 record" : `${rows.length} records`);
        rectangle(36, 84, 770, 24, ".91 .92 .98");
        let x = 42;
        names.forEach((name, i) => {
          text(name, x, 100, 9, 1);
          x += widths[i];
        });
        y = 108;
      }
      if (index % 2) rectangle(36, y, 770, height, ".969 .976 .992");
      let x = 42;
      lines.forEach((col, i) => {
        col.forEach((value, line) => text(value, x, y + 15 + 13 * line, 8.4, 2, ink, widths[i] - 12));
        x += widths[i];
      });
      y += height;
    });
    finishPage();
  }

  // Row numbers disambiguate repeated device names at different sites.
  const names = new Map(devices.map((d, i) => [d.id, `${i + 1}. ${d.name}`]));
  table("Device inventory", ["Device", "Site", "Role", "Management IP", "Vendor", "Model", "Serial"],
    [148, 93, 85, 122, 86, 130, 106],
    devices.map(d => [names.get(d.id), d.site, roleNames[d.role], d.ip, d.vendor, d.model, d.serial]));
  table("Connections", ["Device A", "Port A", "Device B", "Port B", "Protocol", "Evidence", "Kind"],
    [155, 104, 155, 104, 76, 84, 92],
    links.map(l => [names.get(l.source), l.sourcePort, names.get(l.target), l.targetPort, l.protocol, evidence[l.evidence], l.kind]));
  table("Interfaces", ["Device", "Interface", "IP address", "MAC address", "Status", "VLAN", "Description"],
    [119, 93, 106, 106, 79, 73, 194],
    devices.flatMap(d => (d.interfaces ?? []).map(p => [names.get(d.id), p.name, p.ip, p.mac, p.status, p.vlan, p.description])));
  return pdf.finish();
}

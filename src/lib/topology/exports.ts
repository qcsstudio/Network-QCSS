import { normalizePort, roleColors, roleNames, type Device, type Project, type Topology } from "./model";

// Build a new object from an allowlist. Device names, site names and file paths
// can appear in many fields, including IDs and source references.
export function redact(project: Project): Project {
  const ids = new Map(project.devices.map((d, i) => [d.id, "device-" + (i + 1)]));
  const ports = new Map<string, Map<string, string>>();
  function port(device: string, value: string) {
    if (!value || value === "?") return value;
    const key = normalizePort(value).toLowerCase();
    if (!ports.has(device)) ports.set(device, new Map());
    const local = ports.get(device)!;
    if (!local.has(key)) local.set(key, "P" + (local.size + 1));
    return local.get(key)!;
  }
  return {
    title: "Network diagram",
    devices: project.devices.map(({ id, role, x, y }, i) => ({
      id: ids.get(id)!, name: roleNames[role] + " " + (i + 1), role, x, y, model: "", ip: ""
    })),
    links: project.links.map(({ source, target, sourcePort, targetPort, protocol, evidence }, i) => ({
      id: "cable-" + (i + 1), source: ids.get(source)!, target: ids.get(target)!,
      sourcePort: port(source, sourcePort), targetPort: port(target, targetPort), protocol, evidence
    }))
  };
}

function csv(header: string, rows: string[][]) {
  const field = (raw: string) => {
    // Quote every field, remove hidden line breaks and protect formula-leading
    // cells, including full-width spreadsheet operators.
    const value = raw.replace(/\p{Cc}/gu, " ");
    const prefix = /^[\s\p{Cf}]*[=+@＝＋＠－-]/u.test(value) ? "'" : "";
    return `"${prefix}${value.replaceAll('"', '""')}"`;
  };
  return [header, ...rows.map(row => row.map(field).join(",")), ""].join("\r\n");
}

export function deviceCsv({ devices, links }: Topology): string {
  const counts = new Map<string, number>();
  for (const { source, target } of links) {
    counts.set(source, (counts.get(source) ?? 0) + 1);
    counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  return csv("name,role,ip,model,links,site,vendor,serial,chassis,tier,interfaces", devices.map(d =>
    [d.name, d.role, d.ip, d.model, String(counts.get(d.id) ?? 0), d.site ?? "", d.vendor ?? "",
      d.serial ?? "", d.chassis ?? "", d.tier ?? "", String(d.interfaces?.length ?? 0)]
  ));
}

export function interfaceCsv({ devices }: Topology): string {
  return csv("device,site,interface,ip,mac,status,vlan,description", devices.flatMap(d =>
    (d.interfaces ?? []).map(p => [d.name, d.site ?? "", p.name, p.ip ?? "", p.mac ?? "",
      p.status ?? "", p.vlan ?? "", p.description ?? ""])
  ));
}

export function cableCsv({ devices, links }: Topology): string {
  const nodes = new Map(devices.map(d => [d.id, d]));
  const sites = devices.some(d => d.site);
  const kinds = links.some(l => l.kind);
  const header = "source,sourcePort,target,targetPort,protocol,evidence" +
    (sites ? ",sourceSite,targetSite" : "") + (kinds ? ",kind" : "");
  return csv(header, links.map(link => [
    nodes.get(link.source)?.name ?? link.source, link.sourcePort,
    nodes.get(link.target)?.name ?? link.target, link.targetPort, link.protocol, link.evidence,
    ...(sites ? [nodes.get(link.source)?.site ?? "", nodes.get(link.target)?.site ?? ""] : []),
    ...(kinds ? [link.kind ?? ""] : [])
  ]));
}

export function xml(value: string) {
  return value.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
    .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/\r\n?|\n/g, "&#10;").replaceAll("\t", "&#9;");
}

export function shorten(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

// Each port occupies its own location on the facing side of a device. Sort
// by the other endpoint, breaking ties by cable order on both ends, including
// when the second observation is oriented the other way around.
export function anchors({ devices, links }: Topology) {
  const byId = new Map(devices.map(d => [d.id, d]));
  const sides = new Map<string, { key: string; position: number; axis: "X" | "Y"; fixed: number }[]>();
  function add(device: Device, peer: Device, key: string) {
    const horizontal = Math.abs(peer.y - device.y) < 68;
    const axis = horizontal ? "X" : "Y";
    const fixed = Number(horizontal ? peer.x > device.x : peer.y > device.y);
    const side = `${device.id}:${axis}:${fixed}`;
    if (!sides.has(side)) sides.set(side, []);
    sides.get(side)!.push({ key, position: horizontal ? peer.y : peer.x, axis, fixed });
  }
  links.forEach((link, i) => {
    const from = byId.get(link.source)!;
    const to = byId.get(link.target)!;
    add(from, to, `exit${i}`);
    add(to, from, `entry${i}`);
  });
  const points = new Map<string, { x: number; y: number }>();
  for (const side of sides.values()) {
    side.sort((a, b) => a.position - b.position);
    side.forEach(({ key, axis, fixed }, i) => {
      const offset = (i + 1) / (side.length + 1);
      points.set(key, { x: axis === "X" ? fixed : offset, y: axis === "Y" ? fixed : offset });
    });
  }
  return points;
}

// Uncompressed diagrams.net XML. Plain-text labels keep imported markup inert.
// UserObject properties preserve the full values in Edit Data even when a
// compact display label is needed. Generated IDs never come from captures.
export function drawio(topology: Topology, title: string): string {
  const { devices, links } = topology;
  const ids = new Map(devices.map((d, i) => [d.id, `n${i}`]));
  const ports = anchors(topology);
  function styleAt(prefix: "exit" | "entry", index: number) {
    const { x, y } = ports.get(prefix + index)!;
    return `${prefix}X=${x.toFixed(4)};${prefix}Y=${y.toFixed(4)};`;
  }
  const left = Math.min(...devices.map(d => d.x));
  const top = Math.min(...devices.map(d => d.y));
  const cells = [
    '<mxfile compressed="false">',
    `<diagram id="topology" name="${xml(title)}"><mxGraphModel page="0" grid="1" gridSize="10"><root>`,
    '<mxCell id="0"/><mxCell id="1" parent="0"/>'
  ];
  devices.forEach((device, i) => {
    const { name, ip, model, x, y, role } = device;
    const label = [shorten(name, 21), roleNames[role], shorten(ip || model, 22)].filter(Boolean).join("\n");
    const style = "rounded=1;arcSize=16;html=0;overflow=hidden;fontSize=12;spacing=4;" +
      `fontColor=#17243b;fillColor=#ffffff;strokeColor=${roleColors[role]};strokeWidth=2;`;
    cells.push(
      `<UserObject id="n${i}" label="${xml(label)}" hostname="${xml(name)}" role="${xml(role)}" ip="${xml(ip)}" model="${xml(model)}" site="${xml(device.site ?? "")}" vendor="${xml(device.vendor ?? "")}" serial="${xml(device.serial ?? "")}">`,
      `<mxCell parent="1" vertex="1" style="${style}">`,
      `<mxGeometry x="${Math.round(x - left + 48)}" y="${Math.round(y - top + 48)}" width="160" height="68" as="geometry"/>`,
      "</mxCell></UserObject>"
    );
  });
  links.forEach(({ source, target, sourcePort, targetPort, protocol, evidence }, i) => {
    const style = "edgeStyle=orthogonalEdgeStyle;rounded=1;endArrow=none;startArrow=none;html=0;strokeWidth=2;" +
      (evidence === "single" ? "dashed=1;strokeColor=#aa640d;" : "strokeColor=#58708b;") +
      styleAt("exit", i) + styleAt("entry", i);
    cells.push(
      `<UserObject id="e${i}" label="" sourcePort="${xml(sourcePort)}" targetPort="${xml(targetPort)}" protocol="${xml(protocol)}" evidence="${xml(evidence)}">`,
      `<mxCell parent="1" edge="1" source="${ids.get(source)}" target="${ids.get(target)}" style="${style}">`,
      '<mxGeometry relative="1" as="geometry"/></mxCell></UserObject>'
    );
    [sourcePort, targetPort].forEach((port, j) => {
      if (!port) return;
      cells.push(
        `<mxCell id="p${i}-${j}" parent="e${i}" value="${xml(shorten(port, 16))}" vertex="1" connectable="0"`,
        ' style="edgeLabel;html=0;fontSize=10;fontColor=#36475c;labelBackgroundColor=#ffffff;">',
        `<mxGeometry x="${j ? 0.58 : -0.58}" relative="1" as="geometry"/></mxCell>`
      );
    });
  });
  cells.push("</root></mxGraphModel></diagram></mxfile>");
  return cells.join("\n");
}

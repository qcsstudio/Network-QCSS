import { cableKey, normalizePort as port, type Cable, type Device, type Role, type Topology } from "./model";
import {
  clean, detectVendor, deviceId, hostnamePattern, interfaceId, macAddress, promptPattern,
  readInventory, reference, validIp, warn, type Inventory,
} from "./capture-inventory";
import { attachInferences } from "./capture-inference";

export type Capture = { name: string; text: string; hostname?: string; site?: string; vendor?: string };
export type CaptureReport = { name: string; observations: number; warnings: string[]; devices: number };
type Protocol = "CDP" | "LLDP" | "CSV";
type Neighbor = {
  target: string;
  sourcePort: string;
  targetPort: string;
  model?: string;
  ip?: string;
  chassis?: string;
};
type Observation = Neighbor & {
  source: string; protocol: Protocol; report: CaptureReport; site: string; ref: string; vendor: string;
  targetSite?: string; kind?: string;
};

function role(name: string, model: string): Role {
  const label = name + " " + model;
  if (/(?:^|[-_. ])(?:fw|firewall|asa|fortigate|pa-\d|srx)(?![a-z])/i.test(label)) return "firewall";
  if (/(?:^|[-_. ])(?:core|spine)(?![a-z])/i.test(label)) return "core";
  if (/(?:^|[-_. ])(?:router|rtr|r\d|asr|isr|wan)(?![a-z])/i.test(label)) return "router";
  if (/(?:^|[-_. ])(?:ap|wap|wifi|wireless)(?![a-z])/i.test(label)) return "wireless";
  if (/(?:^|[-_. ])(?:srv|server|esxi|nas)(?![a-z])/i.test(label)) return "server";
  if (/(?:^|[-_. ])(?:phone|pc|laptop|printer|camera|sep)(?![a-z])/i.test(label)) return "endpoint";
  return "switch";
}

// One physical row per connection. Accept quoted labels, escaped quotes and extra export columns.
function csvFields(line: string) {
  const fields: string[] = [];
  const token = /(?:"((?:[^"]|"")*)"|([^,"]*)),/y;
  const row = line + ",";
  while (token.lastIndex < row.length) {
    const match = token.exec(row);
    if (!match) return [];
    fields.push((match[1]?.replaceAll('""', '"') ?? match[2]).trim());
  }
  return fields;
}

function summary(line: string, format: "CDP" | "LLDP" | "Junos" | "EOS" | "Aruba" | "Remote"): Neighbor | undefined {
  const parts = line.split(/\s+/).filter(s => s !== "|");
  if (format === "EOS") {
    if (parts.length !== 4 || !/^\d+$/.test(parts[3])) return;
    return { sourcePort: parts[0], target: parts[1], targetPort: parts[2] };
  }
  if (format === "Junos") {
    if (parts.length !== 5) return;
    return { sourcePort: parts[0], target: parts[4], targetPort: parts[3], chassis: macAddress(parts[2]) };
  }
  if (format === "Aruba" || format === "Remote") {
    if (parts.length < 4 || !macAddress(parts[1])) return;
    return { sourcePort: parts[0], target: format === "Aruba" ? parts.at(-1)! : parts[3],
      targetPort: parts[2], chassis: macAddress(parts[1]) };
  }

  const target = parts.shift() ?? "";
  let sourcePort = parts.shift() ?? "";
  if (/^[a-z-]+$/i.test(sourcePort) && parts.length >= 3) sourcePort += parts.shift();
  const holdTime = parts.shift() ?? "";
  if (!/^\d+$/.test(holdTime) || !/\d/.test(sourcePort) || parts.length === 0) return;
  let targetPort = parts.pop()!;
  if (/^\d/.test(targetPort) && /^(?:Gig|Fa[s]?|Ten|Eth|Gi|Et|Te|Fo|Hu|Po|GigabitEthernet|Ethernet)$/i.test(parts.at(-1) ?? "")) {
    targetPort = parts.pop() + targetPort;
  }
  if (format === "CDP") {
    const model = parts.at(-1);
    if (!model || !/^[\w()+/-]{2,128}$/.test(model)) return;
    return { sourcePort, target, targetPort, model };
  }
  if (/^[A-Z,-]{1,3}$/.test(targetPort) || parts.some((value) => !/^[A-Za-z,-]+$/.test(value))) return;
  return { sourcePort, target, targetPort };
}

const csvLabel = /^[^\p{Cc}\u202a-\u202e\u2066-\u2069<>]+$/u;

function read(input: Capture, observations: Observation[], inventories: Inventory[], includeHosts: boolean): CaptureReport {
  const report: CaptureReport = { name: input.name, observations: 0, warnings: [], devices: 0 };
  const lines = input.text.split(/\r\n?|\n/);
  const site = clean(input.site ?? "");
  const vendor = /^auto(?:matic)?$/i.test(input.vendor ?? "") ? "" : clean(input.vendor ?? "");
  let lineNumber = 0, detailLine = 0;
  const fileHost = /^([\w.-]+)\.(?:log|txt)$/i.exec(input.name)?.[1];
  let source = input.hostname?.trim() || "";
  let format: Parameters<typeof summary>[1] | undefined;
  let detail: Partial<Neighbor> = {};
  let protocol: "LLDP" | "CDP" = "LLDP";
  let wrapped = "";
  let columns: { endpoints: number[]; sourceSite: number; targetSite: number; kind: number } | undefined;

  function record(fields: Partial<Neighbor>, kind: Protocol, local = source,
    metadata?: { sourceSite: string; targetSite: string; kind: string }) {
    if (!local && fileHost && kind !== "CSV") {
      local = fileHost;
      warn(report, "Used the file name as the local hostname. Check the device name.");
    }
    if (!local && kind !== "CSV") {
      warn(report, "Missing local hostname. Include the device prompt or supply a hostname.");
      return;
    }
    const target = (kind === "CDP" ? fields.target?.replace(/\([\w-]+\)$/, "") : fields.target) ?? "";
    const sourcePort = port(fields.sourcePort ?? "");
    const targetPort = port(fields.targetPort ?? "");
    const validRow = kind === "CSV"
      ? [local, target].every(s => s.length <= 128 && csvLabel.test(s))
        && [sourcePort, targetPort].every(s => !s || (s.length <= 80 && csvLabel.test(s)))
      : deviceId.test(local) && deviceId.test(target) && interfaceId.test(sourcePort) && interfaceId.test(targetPort)
        && ![local, target, sourcePort, targetPort].some(s => /^(?:unknown|null|n\/a|none)$/i.test(s));
    if (!validRow) {
      warn(report, "Skipped a row with a missing or unsupported device name or port.");
      return;
    }
    observations.push({ ...fields, source: local, target, sourcePort, targetPort, protocol: kind, report,
      site: metadata?.sourceSite ?? site, targetSite: metadata?.targetSite, kind: metadata?.kind,
      vendor, ref: reference(report, detailLine || lineNumber) });
  }

  function flush() {
    if (detail.sourcePort || detail.target || detail.targetPort) record(detail, protocol);
    detail = {};
    detailLine = 0;
    if (wrapped) warn(report, "Skipped an incomplete table row.");
    wrapped = "";
    format = undefined;
  }

  for (const raw of lines) {
    lineNumber++;
    // Escaped quotes can double the size of a valid exported cable row.
    if (raw.length > (columns ? 2048 : 1024)) {
      warn(report, columns ? "Skipped a CSV row longer than 2,048 characters." : "Skipped a line longer than 1,024 characters.");
      continue;
    }
    const line = raw.trim();
    if (!line) continue;
    if (columns || /^"?source"?\s*,/i.test(line)) {
      const values = csvFields(line);
      if (!columns) {
        flush();
        const header = values.map((field) => field.toLowerCase().replace(/[_ -]/g, ""));
        const endpoints = ["source", "sourceport", "target", "targetport"].map(key => header.indexOf(key));
        columns = { endpoints, sourceSite: header.indexOf("sourcesite"), targetSite: header.indexOf("targetsite"), kind: header.indexOf("kind") };
        if (endpoints.includes(-1)) {
          warn(report, "Expected CSV columns source, sourcePort, target, targetPort.");
          break;
        }
      } else {
        if ([...columns.endpoints, columns.sourceSite, columns.targetSite, columns.kind].some(index => index >= values.length)) {
          warn(report, "Skipped an incomplete CSV row. Include empty fields for unknown ports.");
          continue;
        }
        const [local, sourcePort, target, targetPort] = columns.endpoints.map(index => values[index]);
        // The capture site is a fallback only when a site column is absent.
        // An explicit blank denotes an unassigned endpoint in an exported map.
        const sourceSite = values[columns.sourceSite] ?? site;
        const targetSite = values[columns.targetSite] ?? site;
        const kind = values[columns.kind] ?? "";
        if ([sourceSite, targetSite].some(s => s && (s.length > 128 || !csvLabel.test(s))) ||
          (kind && (kind.length > 64 || !csvLabel.test(kind)))) {
          warn(report, "Skipped a CSV row with an invalid site name or link kind.");
          continue;
        }
        record({ sourcePort, target, targetPort }, "CSV", local, { sourceSite, targetSite, kind });
      }
      continue;
    }
    const prompt = promptPattern.exec(line);
    const hostname = /^(?:system name|sysname)/i.test(line) && (detailLine || detail.targetPort) ? null : hostnamePattern.exec(line);
    if (prompt || hostname || /^(?:sh(?:ow)?|get|diagnose)\s+/i.test(line)) {
      flush();
      source = prompt?.[1] ?? hostname?.[1] ?? source;
      continue;
    }
    if (/^[-=+ |]{3,}$/.test(line)) {
      if (!format) flush();
      continue;
    }
    if (/^total (?:entries|neighbors|devices|cdp|lldp)/i.test(line)) {
      flush();
      continue;
    }
    if (/^device[- ]?id\s+local\s+\S+.*port\s*id/i.test(line)) {
      flush();
      format = /platform/i.test(line) ? "CDP" : "LLDP";
      continue;
    }
    if (/^local interface\s+parent interface\s+chassis id\s+port (?:info|id)\s+system name/i.test(line)) {
      flush();
      format = "Junos";
      continue;
    }
    if (/^port\s+neighbor device id\s+neighbor port id\s+ttl/i.test(line)) {
      flush();
      format = "EOS";
      continue;
    }
    if (/^local[-_ ]?(?:port|interface|intf)\s+.*chassis[-_ ]?id.*port[-_ ]?id.*(?:sys(?:tem)?[-_ ]?name)/i.test(line)) {
      flush();
      format = /port[-_ ]?desc/i.test(line) ? "Aruba" : "Remote";
      continue;
    }

    // Keep details scoped to one advertisement, even across multiple prompts in one file.
    const cdp = /^device[- ]?id\s*:\s*(\S+)/i.exec(line);
    const field = line.replace(/^-\s+/, "").replaceAll('"', "");
    const local = /^local[-_ ]?(?:intf|intrfce|interface|port(?:[-_ ]?id)?)\s*[:=]\s*(.+)/i.exec(field)
      ?? /^interface\s+(\S+)\s+detected\s+\d+\s+lldp/i.exec(field)
      ?? /^(?:port )?([\w./-]+):\s*\d+\s+neighbou?rs?/i.exec(field);
    const chassis = /^(?:remote[-_ ])?chassis[-_ ]?id\s*[:=]\s*(\S+)/i.exec(field);
    if (cdp) {
      flush();
      detailLine = lineNumber;
      protocol = "CDP";
      detail.target = cdp[1];
    } else if (local || chassis) {
      // Junos can present a local port index after the physical interface name.
      if (local && detail.sourcePort && /^local port id\s*:\s*\d+$/i.test(field)) continue;
      if (format || protocol !== "LLDP" || (detail.sourcePort && (local || detail.target))) flush();
      detailLine ||= lineNumber;
      protocol = "LLDP";
      if (local) detail.sourcePort = local[1];
      if (chassis) detail.chassis = macAddress(chassis[1]);
    } else if (format) {
      if (!wrapped && deviceId.test(line) && (format === "LLDP" || format === "CDP")) {
        wrapped = line;
        continue;
      }
      const neighbor = summary(wrapped ? wrapped + " " + line : line, format);
      wrapped = "";
      if (neighbor) record(neighbor, format === "CDP" ? "CDP" : "LLDP");
      else warn(report, "Skipped an unrecognized table row. Check the original column order.");
    } else if (protocol === "CDP" && detail.target) {
      const ports = /^interface\s*:\s*([^,]+),\s*port id(?:\s*\(outgoing port\))?\s*:\s*(.+)/i.exec(line);
      if (ports) {
        detail.sourcePort = ports[1];
        detail.targetPort = ports[2];
      }
      const model = /^platform\s*:\s*([\w .()+/-]{1,128})(?:,|$)/i.exec(line);
      if (model) detail.model = model[1].trim();
    } else if (protocol === "LLDP") {
      const remote = /^(?:remote[-_ ])?port[-_ ]?id\s*[:=]\s*(.+)/i.exec(field);
      const system = /^(?:remote[-_ ])?sys(?:tem)?[-_ ]?name\s*[:=]\s*(.+)/i.exec(field);
      if (remote) detail.targetPort = remote[1];
      if (system) detail.target = system[1];
    }
    const address = /^(?:ip(?:v[46])?(?: address)?|management address|address)\s*:\s*([\da-f:.]{2,64})$/i.exec(line)?.[1];
    if (address && !detail.ip && (detail.target || detail.sourcePort) && validIp(address)) detail.ip = address;
  }
  flush();
  if (!columns) inventories.push(...readInventory(input, report, lines, includeHosts));
  return report;
}

/** Parse saved text in memory. Only structured facts survive the import. */
export function parseCaptures(inputs: Capture[], options: { includeHosts?: boolean } = {}): { topology: Topology; reports: CaptureReport[] } {
  const observations: Observation[] = [];
  const inventories: Inventory[] = [];
  const reports = inputs.map((input) => read(input, observations, inventories, !!options.includeHosts));
  const devices = new Map<string, Device>();
  const links = new Map<string, Cable>();
  const reported = new Map(reports.map(r => [r, new Set<string>()]));
  const scoped = (site: string, name: string) => JSON.stringify([site.toLowerCase(), name.toLowerCase()]);
  // Resolve aliases within a site. Reused names are common across branches.
  const aliases = new Map<string, string | null>();
  function indexName(site: string, name: string) {
    const full = name.toLowerCase();
    if (!/^[\w-]+\.[\w.-]*[a-z][\w-]*$/.test(full)) return;
    const short = scoped(site, full.split(".")[0]);
    aliases.set(short, !aliases.has(short) || aliases.get(short) === full ? full : null);
  }
  for (const row of observations) {
    indexName(row.site, row.source);
    indexName(row.targetSite ?? row.site, row.target);
  }
  for (const inv of inventories) indexName(inv.site, inv.name);
  function identity(site: string, name: string, report: CaptureReport) {
    const key = scoped(site, name);
    if (aliases.get(key) === null) warn(report, "Ambiguous short hostname. Kept the fully qualified names separate.");
    return scoped(site, aliases.get(key) ?? name);
  }
  const byChassis = new Map<string, Device | null>();
  const localDevices = new Map<Inventory, Device>();
  const inventoryByCapture = new Map(reports.map(r => [r, new Map<string, Device>()]));
  function device(key: string, name: string, site: string, report: CaptureReport, facts: Partial<Device> = {}) {
    let item = devices.get(key);
    if (item && ((item.serial && facts.serial && item.serial !== facts.serial) ||
        (item.chassis && facts.chassis && item.chassis !== facts.chassis))) {
      warn(report, "One name has conflicting chassis or serial numbers. Kept separate devices for review.");
      const suffix = facts.chassis || facts.serial!;
      name = name.slice(0, 90) + " [" + suffix.slice(-32) + "]";
      key = scoped(site, name);
      item = devices.get(key);
    }
    if (!item) {
      item = { id: "d" + (devices.size + 1), name, role: "switch", model: "", ip: "", x: 0, y: 0 };
      if (site) item.site = site;
      devices.set(key, item);
    }
    for (const field of ["ip", "vendor", "model", "serial", "chassis"] as const) {
      const value = facts[field];
      if (!value) continue;
      if (field === "model" && item.model) {
        // Summary tables often omit suffixes such as the switch's port count.
        const product = (s: string) => s.toLowerCase().replace(/^cisco\s+/, "").replace(/-$/, "");
        const a = product(item.model), b = product(value);
        if (a === b || a.startsWith(b + "-")) continue;
        if (b.startsWith(a + "-")) { item.model = value; continue; }
      }
      if (item[field] && item[field]?.toLowerCase() !== value.toLowerCase()) {
        warn(report, "Conflicting device " + field + " values. Review the first value shown.");
      } else item[field] = value;
    }
    item.role = role(item.name, item.model);
    if (item.vendor === "Palo Alto" || /fortigate/i.test(item.model)) item.role = "firewall";
    if (item.role === "core") item.tier = "Core";
    else if (/^(?:dist|agg)/i.test(item.name)) item.tier = "Distribution";
    else if (/^(?:acc|leaf)/i.test(item.name)) item.tier = "Access";
    return item;
  }
  for (const inv of inventories) {
    const key = identity(inv.site, inv.name, inv.report);
    const item = device(key, inv.name, inv.site, inv.report, inv);
    localDevices.set(inv, item);
    inventoryByCapture.get(inv.report)!.set(key, item);
    reported.get(inv.report)!.add(item.id);
    if (item.chassis) {
      byChassis.set(item.chassis, byChassis.has(item.chassis) && byChassis.get(item.chassis) !== item ? null : item);
    }
    if (inv.ports.size) {
      const ports = new Map(item.interfaces?.map(p => [p.name.toLowerCase(), p]));
      for (const [id, entry] of inv.ports) ports.set(id, { ...ports.get(id), ...entry });
      if (ports.size > 512) warn(inv.report, "Only the first 512 interfaces per device are included.");
      item.interfaces = [...ports.values()].slice(0, 512);
      const management = item.interfaces.filter(p => p.ip && /^(?:mgmt|management|me0|fxp0|vlan\d)/i.test(p.name));
      if (management.length === 1) item.ip ||= management[0].ip!;
    }
  }
  // A reciprocal port pair can resolve a site boundary. A remote name alone cannot.
  const directions = new Map<string, Set<string>>();
  const direction = (a: string, b: string, p: string, q: string) => JSON.stringify([a,b,p,q]).toLowerCase();
  for (const row of observations) {
    if (!row.site || row.protocol === "CSV") continue;
    const dir = direction(row.source, row.target, row.sourcePort, row.targetPort);
    if (!directions.has(dir)) directions.set(dir, new Set());
    directions.get(dir)!.add(row.site);
  }
  for (const row of observations) {
    const { sourcePort, targetPort, protocol, report, site } = row;
    const from = identity(site, row.source, report);
    let targetSite = row.targetSite ?? site;
    const known = row.chassis && byChassis.get(row.chassis);
    if (known) targetSite = known.site ?? "";
    else if (site && protocol !== "CSV") {
      const matched = directions.get(direction(row.target, row.source, targetPort, sourcePort));
      if (matched?.size === 1) targetSite = [...matched][0];
      if (matched && matched.size > 1) warn(report, "Multiple sites report this port pair. Review local and remote names.");
    }
    const to = identity(targetSite, known ? known.name : row.target, report);
    if (from === to) {
      warn(report, "Skipped a self-link. Check the local hostname.");
      continue;
    }
    const source = (inventoryByCapture.get(report)!.get(from) ??
      device(from, row.source, site, report, {vendor: row.vendor})).id;
    reported.get(report)!.add(source);
    const target = device(to, known ? known.name : row.target, targetSite, report,
      {model: row.model, ip: row.ip, chassis: row.chassis, vendor: detectVendor(row.model ?? "")}).id;
    const cable: Cable = {
      id: "l" + (links.size + 1), source, target, sourcePort, targetPort, protocol,
      evidence: protocol === "CSV" ? "manual" : "single", sources: [row.ref],
      ...(row.kind && { kind: row.kind })
    };
    const key = cableKey(cable);
    report.observations++;
    const existing = links.get(key);
    if (!existing) {
      links.set(key, cable);
      continue;
    }
    if (!existing.sources?.includes(row.ref) && existing.sources!.length < 12) existing.sources!.push(row.ref);
    if (row.kind) {
      if (existing.kind && existing.kind !== row.kind) warn(report, "Conflicting cable kinds. Review the first value shown.");
      else existing.kind = row.kind;
    }
    if (existing.protocol === "CSV" && protocol !== "CSV") {
      links.set(key, { ...existing, ...cable, id: existing.id, sources: existing.sources });
    } else if (protocol !== "CSV") {
      if (existing.source !== source) existing.evidence = "reciprocal";
      if (existing.protocol !== protocol) existing.protocol = "Both";
    } else if (!sourcePort || !targetPort) {
      warn(report, "Repeated cable with unknown ports. Supply distinct port pairs for parallel links.");
    }
  }
  const topology = { devices: [...devices.values()], links: [...links.values()] };
  attachInferences(topology, localDevices);
  for (const report of reports) {
    report.devices = reported.get(report)!.size;
    if (!report.devices && !report.observations && !report.warnings.length) {
      warn(report, "No connections found. Use CDP or LLDP neighbor output with headers, or a cable CSV.");
    }
  }
  return { topology, reports };
}

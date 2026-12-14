import { z } from "zod";
import ipaddr from "ipaddr.js";

export const roleColors = {
  router: "#2563eb", core: "#4f46e5", switch: "#087c72", firewall: "#c04a1a",
  wireless: "#087c72", server: "#7251b5", endpoint: "#516079", cloud: "#1672af",
};

export type Role = keyof typeof roleColors;
export const roleNames: Record<Role, string> = {
  router: "Router", core: "Core switch", switch: "Switch", firewall: "Firewall",
  wireless: "Access point", server: "Server", endpoint: "Endpoint", cloud: "Cloud",
};

export const limits = { devices: 250, links: 750, bytes: 2 * 1024 * 1024, projectBytes: 32 * 1024 * 1024 };
const id = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/);
const label = (max: number) => z.string().trim().max(max).regex(/^[^\p{Cc}\u202a-\u202e\u2066-\u2069]*$/u);
const coord = z.number().finite().min(-100000).max(100000);
const address = label(64).refine(ip => !ip || ipaddr.IPv4.isValidFourPartDecimal(ip) || ipaddr.IPv6.isValid(ip));
const interfaceSchema = z.object({
  name: label(80).min(1), ip: address.optional(), mac: label(64).optional(),
  status: label(64).optional(), description: label(256).optional(), vlan: label(64).optional(),
});
export type DeviceInterface = z.infer<typeof interfaceSchema>;
const deviceSchema = z.object({
  id, name: label(128).min(1), role: z.enum(Object.keys(roleNames) as Role[]),
  ip: address,
  model: label(128), x: coord, y: coord,
  site: label(128).optional(), vendor: label(128).optional(), serial: label(128).optional(),
  chassis: label(128).optional(), stencil: label(128).optional(), tier: label(64).optional(),
  // Only allow inline PNG symbols with the studio's 184 × 128 IHDR. No remote resources.
  symbol: z.string().max(140000).regex(/^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAALgAAACA[A-Za-z0-9+/]+={0,2}$/).optional(),
  interfaces: z.array(interfaceSchema).max(512).optional(),
});
const cableSchema = z.object({
  id, source: id, target: id, sourcePort: label(80), targetPort: label(80),
  protocol: z.enum(["LLDP", "CDP", "Both", "CSV", "Manual", "HA", "MAC/ARP"]),
  evidence: z.enum(["reciprocal", "single", "manual"]),
  kind: label(64).optional(), sources: z.array(label(256)).max(12).optional(),
});
export type Device = z.infer<typeof deviceSchema>;
export type Cable = z.infer<typeof cableSchema>;
export type Topology = { devices: Device[]; links: Cable[] };
export type Project = Topology & { title: string };
export const empty: Project = { title: "Untitled network", devices: [], links: [] };

const projectSchema = z.object({
  title: label(80).min(1),
  devices: z.array(deviceSchema).max(limits.devices),
  links: z.array(cableSchema).max(limits.links),
});

// One identity rule across imported observations, edited labels and restored projects.
export function normalizePort(name: string) {
  return name.trim().replace(/^([a-z-]+)\s+(?=\d)/i, "$1")
    .replace(/^(?:gigabitethernet|gig|gi)(?=\d)/i, "Gi")
    .replace(/^(?:tengigabitethernet|tengige|ten|te)(?=\d)/i, "Te")
    .replace(/^(?:fastethernet|fas|fa)(?=\d)/i, "Fa")
    .replace(/^(?:ethernet|eth|et)(?=\d)/i, "Et")
    .replace(/^(?:fortygigabitethernet|fortygige|fo)(?=\d)/i, "Fo")
    .replace(/^(?:hundredgigabitethernet|hundredgige|hu)(?=\d)/i, "Hu")
    .replace(/^(?:twentyfivegigabitethernet|twentyfivegige|twe)(?=\d)/i, "Twe")
    .replace(/^(?:port-channel|po)(?=\d)/i, "Po");
}

export function cableKey(c: Cable) {
  return JSON.stringify([[c.source, normalizePort(c.sourcePort).toLowerCase()], [c.target, normalizePort(c.targetPort).toLowerCase()]]
    .sort(([a], [b]) => a.localeCompare(b)));
}

export function validateProject(input: unknown): Project {
  // Bound array work before performing per-field validation on untrusted project files.
  if (input && typeof input === "object" &&
    (("links" in input && Array.isArray(input.links) && input.links.length > limits.links) ||
     ("devices" in input && Array.isArray(input.devices) && input.devices.length > limits.devices))) {
    throw new Error("Split the map into smaller projects of up to 250 devices and 750 links each.");
  }
  const parsed = projectSchema.safeParse(input);
  if (!parsed.success) {
    const [area,index,field,port,detail]=parsed.error.issues[0]?.path??[];
    if (area==="devices"&&typeof index==="number") {
      const at="Device "+(index+1)+(field==="interfaces"&&typeof port==="number"?", interface "+(port+1):"");
      const key=field==="interfaces"?detail:field;
      if(key==="ip") throw new Error(at+" needs a valid IPv4 or IPv6 address, or a blank address field.");
      if(key==="name") throw new Error(at+" needs a valid name.");
      throw new Error("Check "+at.toLowerCase()+" and its "+String(field??"details")+".");
    }
    throw new Error("Check project fields and names. The limit is 250 devices and 750 links.");
  }
  const project = parsed.data;
  if (new Blob([JSON.stringify({format:"qcs-topology-v1",project})]).size>limits.projectBytes) {
    throw new Error("This project exceeds 32 MiB. Split the map or remove custom symbols.");
  }
  const devices = new Set(project.devices.map(d => d.id));
  if (devices.size !== project.devices.length ||
    new Set(project.devices.map(d => JSON.stringify([d.site?.toLowerCase() || "", d.name.toLowerCase()]))).size !== devices.size) {
    throw new Error("Use unique device IDs and a distinct device name within each site.");
  }
  if (new Set(project.links.map(l => l.id)).size !== project.links.length ||
      new Set(project.links.map(cableKey)).size !== project.links.length) {
    throw new Error("This connection already exists. Use different ports for a parallel cable.");
  }
  for (const l of project.links) {
    if (["Manual", "CSV"].includes(l.protocol) && l.evidence !== "manual") {
      throw new Error("Manual and CSV links cannot provide discovery evidence.");
    }
    if (!devices.has(l.source) || !devices.has(l.target) || l.source === l.target) {
      throw new Error("Each link needs two different devices in this project.");
    }
  }
  return project;
}

export function readProject(text: string) {
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error("Invalid JSON. Open a project exported by Topology Studio."); }
  if (data?.format !== "qcs-topology-v1") throw new Error("Choose a Topology Studio project file.");
  return validateProject(data.project);
}

export function projectFile(project: Project) {
  return JSON.stringify({ format: "qcs-topology-v1", project: validateProject(project) });
}

export function checkTopology({ devices, links }: Topology) {
  const connected = new Set<string>();
  const ports = new Map<string, string[]>();
  const shared = new Set<string>();
  for (const l of links) {
    connected.add(l.source);
    connected.add(l.target);
    for (const [id, port] of [[l.source, l.sourcePort], [l.target, l.targetPort]]) {
      if (!port || port === "?") continue;
      const key = JSON.stringify([id, normalizePort(port).toLowerCase()]);
      const matches = ports.get(key) ?? [];
      matches.push(l.id);
      ports.set(key, matches);
      if (matches.length > 1) for (const link of matches) shared.add(link);
    }
  }
  return {
    single: links.filter(l => l.evidence === "single"),
    shared: links.filter(l => shared.has(l.id)),
    missing: links.filter(l => !l.sourcePort || !l.targetPort || [l.sourcePort, l.targetPort].includes("?")),
    isolated: devices.filter(d => !connected.has(d.id)),
    noIp: devices.filter(d => !d.ip),
  };
}

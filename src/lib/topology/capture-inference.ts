import { cableKey, limits, normalizePort, type Device, type Topology } from "./model";
import { reference, warn, type Inventory } from "./capture-inventory";

/** Inferences remain one-sided even when multiple files support the same association. */
export function attachInferences(map: Topology, inventory: Map<Inventory, Device>) {
  const portKey = (device: Device, port: string) => device.id + ":" + normalizePort(port).toLowerCase();
  const occupied = new Set<string>();
  for (const link of map.links) {
    occupied.add(link.source + ":" + link.sourcePort.toLowerCase());
    occupied.add(link.target + ":" + link.targetPort.toLowerCase());
  }
  const clusters = new Map<string, Map<Device, Inventory>>();
  const sightings = new Map<string, Map<string, { device: Device; inv: Inventory; learned: Inventory["learned"][number] }>>();
  const addresses = new Map<string, Map<string, string>>();
  const onPort = new Map<string, Set<string>>();
  const known = new Set(map.devices.flatMap(d => [d.chassis, ...(d.interfaces?.map(p => p.mac) ?? [])]));
  for (const [inv, device] of inventory) {
    const site = inv.site.toLowerCase();
    const ha = inv.ha;
    if (ha?.group && ha.id && ha.ports.length && (ha.mode === "a-p" || ha.mode === "a-a")) {
      const key = JSON.stringify([site, ha.group, ha.id, ha.mode]);
      if (!clusters.has(key)) clusters.set(key, new Map());
      clusters.get(key)!.set(device, inv);
    }
    for (const row of inv.arp) {
      const key = site + ":" + row.mac;
      if (!addresses.has(key)) addresses.set(key, new Map());
      addresses.get(key)!.set(row.ip, reference(inv.report, row.line));
    }
    for (const learned of inv.learned) {
      const key = site + ":" + learned.mac;
      const port = portKey(device, learned.port);
      if (!onPort.has(port)) onPort.set(port, new Set());
      onPort.get(port)!.add(learned.mac);
      if (!sightings.has(key)) sightings.set(key, new Map());
      sightings.get(key)!.set(port, { device, inv, learned });
    }
  }
  const keys = new Set(map.links.map(cableKey));
  for (const group of clusters.values()) {
    if (group.size !== 2) {
      for (const inv of group.values()) warn(inv.report, "HA membership is incomplete or ambiguous. No peer relationship inferred.");
      continue;
    }
    const [[a, first], [b, second]] = [...group.entries()];
    const haPort = (inv: Inventory) => inv.ha!.ports.length === 1 ? normalizePort(inv.ha!.ports[0]) : "?";
    const sourcePort = haPort(first), targetPort = haPort(second);
    const cable = {
      id: "l" + (map.links.length + 1), source: a.id, target: b.id, sourcePort, targetPort,
      sources: [reference(first.report, first.ha!.line), reference(second.report, second.ha!.line)],
      kind: "HA", protocol: "HA" as const, evidence: "single" as const
    };
    if (!keys.has(cableKey(cable))) {
      map.links.push(cable);
      occupied.add(portKey(a, sourcePort));
      occupied.add(portKey(b, targetPort));
      warn(first.report, "Inferred logical HA peers from matching group settings. Verify the physical path separately.");
    }
  }
  for (const [key, paths] of sightings) {
    // A forwarding entry alone cannot establish direct attachment. Exclude shared,
    // aggregated and known transit ports, as well as conflicting address bindings.
    const [port, { inv, device, learned }] = [...paths.entries()][0];
    const ips = addresses.get(key);
    if (!ips || known.has(learned.mac)) continue;
    const iface = device.interfaces?.find(p => portKey(device, p.name) === port);
    if (paths.size !== 1 || ips.size !== 1 || onPort.get(port)!.size !== 1 || occupied.has(port)
      || /^(?:po\d|ae\d|lag\d|vlan|trunk|cpu)/i.test(learned.port)
      || (iface?.vlan && iface.vlan !== learned.vlan)) {
      warn(inv.report, "Skipped ambiguous MAC/ARP matches or shared uplink ports.");
      continue;
    }
    if (map.devices.length >= limits.devices || map.links.length >= limits.links) {
      warn(inv.report, "Additional inferred hosts exceed map limits. Split the survey to review them.");
      continue;
    }
    const [[ip, arpSource]] = [...ips];
    const name = "Host " + learned.mac;
    if (map.devices.some(d => (d.site || "").toLowerCase() === inv.site.toLowerCase() &&
      (d.name.toLowerCase() === name.toLowerCase() || d.ip === ip))) {
      warn(inv.report, "Skipped an inferred host whose name or address is already in the map.");
      continue;
    }
    const target = "d" + (map.devices.length + 1);
    map.devices.push({ name, id: target, ip, role: "endpoint", model: "", x: 0, y: 0,
      chassis: learned.mac, ...(inv.site && { site: inv.site }) });
    map.links.push({ id: "l" + (map.links.length + 1), source: device.id, target,
      sourcePort: learned.port, targetPort: "?", protocol: "MAC/ARP", evidence: "single", kind: "Access",
      sources: [reference(inv.report, learned.line), arpSource] });
    warn(inv.report, "Inferred possible endpoints from MAC/ARP tables. Verify direct attachment.");
  }
}

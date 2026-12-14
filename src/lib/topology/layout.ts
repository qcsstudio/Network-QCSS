import type { Device, Role, Topology } from "./model";

// Positions are device centres. Keep extra room between rows for port labels.
const column = 224;
const row = 160;
const priority: Record<Role, number> = {
  cloud: 0, router: 1, firewall: 2, core: 3, switch: 4, wireless: 5, server: 6, endpoint: 7
};
type Graph = Map<Device, Set<Device>>;

function levelsFrom(root: Device, graph: Graph) {
  const visited = new Set([root]);
  const levels = [[root]];
  for (const level of levels) {
    const next: Device[] = [];
    for (const device of level) {
      for (const peer of graph.get(device)!) {
        if (visited.has(peer)) continue;
        visited.add(peer);
        next.push(peer);
      }
    }
    if (next.length) levels.push(next);
  }
  return levels;
}

// Prefer a site's upstream role in a hierarchy and the most connected hub in
// radial mode. If there are ties, the shallowest tree keeps long chains compact.
function rankComponent(first: Device, graph: Graph, radial: boolean) {
  const score = (d: Device) => (radial ? 0 : priority[d.role] * graph.size) - graph.get(d)!.size;
  let levels = levelsFrom(first, graph);
  let best = score(first);
  for (const device of levels.flat()) {
    if (device === first || score(device) > best) continue;
    const candidate = levelsFrom(device, graph);
    if (score(device) < best || candidate.length < levels.length) {
      best = score(device);
      levels = candidate;
    }
  }

  // Alternate down/up sweeps. Place each device near its neighbours' average
  // index on the adjacent level, retaining stable input order for equal scores.
  for (let pass = 0; pass < 4; pass++) {
    const order = pass % 2 ? [...levels].reverse() : levels;
    for (let i = 1; i < order.length; i++) {
      const positions = new Map(order[i - 1].map((d, index) => [d, index]));
      const scores = new Map<Device, number>();
      order[i].forEach((d, index) => {
        const peers = [...graph.get(d)!].filter(p => positions.has(p));
        const mean = peers.reduce((sum, p) => sum + positions.get(p)!, 0) / peers.length;
        scores.set(d, peers.length ? mean : index * positions.size / order[i].length);
      });
      order[i].sort((a, b) => scores.get(a)! - scores.get(b)!);
    }
  }
  return levels;
}

function layered(levels: Device[][], size: number) {
  const span = Math.max(8, Math.ceil(Math.sqrt(size)));
  const rows: Device[][] = [];
  for (const level of levels) {
    // Wrap exceptionally wide layers evenly, without a sparse trailing row.
    const width = Math.ceil(level.length / Math.ceil(level.length / span));
    for (let i = 0; i < level.length; i += width) rows.push(level.slice(i, i + width));
  }
  // Fold tall thin components back alongside themselves at the end of a
  // column. The last rank and first rank at each turn remain neighbours.
  let left = 0;
  for (let start = 0; start < rows.length; start += span) {
    const block = rows.slice(start, start + span);
    const width = Math.max(...block.map(r => r.length));
    block.forEach((line, index) => line.forEach((device, i) => {
      device.x = (left + (width - line.length) / 2 + i) * column;
      device.y = (start / span % 2 ? span - index - 1 : index) * row;
    }));
    left += width;
  }
}

function radial(levels: Device[][], size: number) {
  const [centre, ...rings] = levels;
  centre[0].x = centre[0].y = 0;
  let radius = 1;
  // Long chains have few peers per hop. Fill the available rings rather
  // than allocating a mostly empty orbit for every device.
  const groups = rings.length > Math.max(5, Math.sqrt(size) * 1.5) ? [rings.flat()] : rings;
  for (const group of groups) {
    for (let start = 0; start < group.length; radius++) {
      // At most 6r points gives at least one unit of chord separation.
      const ring = group.slice(start, start + 6 * radius);
      ring.forEach((device, i) => {
        const angle = 2 * Math.PI * i / ring.length - Math.PI / 2;
        device.x = Math.round(Math.cos(angle) * radius * column);
        device.y = Math.round(Math.sin(angle) * radius * row);
      });
      start += ring.length;
    }
  }
}

export function arrange(topology: Topology, mode: "layered" | "radial"): Topology {
  const devices = topology.devices.map(d => ({ ...d }));
  const byId = new Map(devices.map(device => [device.id, device]));
  const graph: Graph = new Map(devices.map(device => [device, new Set<Device>()]));
  for (const link of topology.links) {
    const a = byId.get(link.source);
    const b = byId.get(link.target);
    if (!a || !b || a === b) continue;
    graph.get(a)!.add(b);
    graph.get(b)!.add(a);
  }

  // Pack connected components onto shelves, with isolated devices last.
  const remaining = new Set(devices);
  const boxes = [];
  while (remaining.size) {
    const first = remaining.values().next().value!;
    const levels = rankComponent(first, graph, mode === "radial");
    const group = levels.flat();
    for (const device of group) remaining.delete(device);
    if (mode === "radial") radial(levels, group.length);
    else layered(levels, group.length);
    const xs = group.map(d => d.x);
    const ys = group.map(d => d.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    boxes.push({ group, minX, minY, width: Math.max(...xs) - minX + column, height: Math.max(...ys) - minY + row });
  }
  const area = boxes.reduce((sum, b) => sum + b.width * b.height, 0);
  const width = Math.max(Math.sqrt(area * 1.6), ...boxes.map(b => b.width));
  let x = 0, y = 0, height = 0;
  for (const box of boxes.sort((a, b) => b.group.length - a.group.length)) {
    if (x + box.width > width) {
      x = 0;
      y += height;
      height = 0;
    }
    for (const device of box.group) {
      device.x += x + 96 - box.minX;
      device.y += y + 64 - box.minY;
    }
    x += box.width;
    height = Math.max(height, box.height);
  }
  return { devices, links: topology.links };
}

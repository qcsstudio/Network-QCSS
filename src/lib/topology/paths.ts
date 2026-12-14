import type { Cable, Topology } from "./model.ts";

export type Hop = {
  link: Cable;
  from: string;
  to: string;
  fromPort: string;
  toPort: string;
};

// Every edge represents a particular port pair, including parallel cables.
function traverse(edges: Cable[], source: string, target: string, excluded?: string) {
  const neighbors = new Map<string, Hop[]>();
  function add(hop: Hop) {
    const list = neighbors.get(hop.from) ?? [];
    list.push(hop);
    neighbors.set(hop.from, list);
  }
  for (const link of edges) {
    if (link.id === excluded) continue;
    add({ link, from:link.source, fromPort:link.sourcePort, to:link.target, toPort:link.targetPort });
    add({ link, from:link.target, fromPort:link.targetPort, to:link.source, toPort:link.sourcePort });
  }
  const queue = [source];
  const reached = new Set(queue), previous = new Map<string, Hop>();
  // Continue past the target to measure every device still connected to the source.
  for (let i = 0; i < queue.length; i++) {
    for (const hop of neighbors.get(queue[i]) ?? []) {
      if (reached.has(hop.to)) continue;
      reached.add(hop.to);
      previous.set(hop.to, hop);
      queue.push(hop.to);
    }
  }
  const route: Hop[] = [];
  for (let hop = previous.get(target); hop; hop = previous.get(hop.from)) route.push(hop);
  return { reached, route: reached.has(target) ? route.reverse() : null };
}

export function traceImpact(map: Topology, source: string, target: string, excluded = "", reciprocal = false) {
  const edges = map.links.filter(link =>
    link.protocol !== "HA" && link.kind?.trim().toUpperCase() !== "HA" &&
    (!reciprocal || link.evidence === "reciprocal"));
  const removed = edges.find(edge => edge.id === excluded);
  const baseline = traverse(edges, source, target);
  const result = removed ? traverse(edges, source, target, removed.id) : baseline;
  const isolated = map.devices.filter(d => baseline.reached.has(d.id) && !result.reached.has(d.id));
  const rerouted = Boolean(result.route && removed && baseline.route?.some(hop => hop.link.id === removed.id));
  return { edges, removed, baseline, result, isolated, rerouted };
}

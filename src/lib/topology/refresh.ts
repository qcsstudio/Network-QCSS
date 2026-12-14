import { cableKey, normalizePort, validateProject, type Cable, type Device, type Project } from "./model.ts";

const norm = (s?:string) => s?.trim().toLowerCase() || "";
const describe = (d:Device) => [d.site,d.name].filter(Boolean).join(" / ");
function identity(value?:string) {
  const text = norm(value);
  if (/^(?:unknown|n\/a|none|unavailable|not advertised|[-?]+)$/.test(text)) return "";
  return /^(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}$|^(?:[a-f\d]{4}\.){2}[a-f\d]{4}$/.test(text)
    ? text.replace(/[.:-]/g,"") : text;
}

// Compare within one site. Hardware can survive a rename, but a conflicting
// hardware identifier rules out the weaker hostname match.
function candidate(d:Device, pool:Device[]) {
  const site = pool.filter(p => norm(p.site) === norm(d.site));
  const fields = ["serial","chassis"] as const;
  const hardware = site.filter(p => fields.some(k => identity(d[k]) && identity(d[k]) === identity(p[k])));
  const options = hardware.length ? hardware : site.filter(p => norm(d.name) === norm(p.name));
  if (options.length !== 1) return { ambiguous: options.length > 1 };
  const peer = options[0];
  if (fields.some(k => identity(d[k]) && identity(peer[k]) && identity(d[k]) !== identity(peer[k]))) {
    return { ambiguous: true };
  }
  return { peer };
}

function ends(c:Cable) {
  return [[c.source,c.sourcePort],[c.target,c.targetPort]].map(([id,port]) =>
    !port || port === "?" ? "" : JSON.stringify([id,norm(normalizePort(port))]));
}

export function compareSurveys(before:Project, after:Project) {
  const prior = new Map<string,Device>(), fresh = new Map<string,Device>();
  const conflicts:string[] = [], renamed:string[] = [], missing:string[] = [];
  for (const d of before.devices) {
    const { peer, ambiguous } = candidate(d,after.devices);
    if (peer && candidate(peer,before.devices).peer === d) {
      prior.set(peer.id,d);
      fresh.set(d.id,peer);
      if (norm(peer.name) !== norm(d.name)) renamed.push(describe(d)+" → "+peer.name);
    } else if (peer || ambiguous) conflicts.push(describe(d));
    else missing.push(describe(d));
  }
  const added = after.devices.filter(d => !prior.has(d.id)).map(describe);
  const names = new Map(before.devices.map(d => [d.id,describe(d)]));
  const newNames = new Map(after.devices.map(d => [d.id,describe(d)]));
  const cableName = (c:Cable, labels = names) =>
    [labels.get(c.source),c.sourcePort || "?","↔",labels.get(c.target),c.targetPort || "?"].join(" ");
  const observed = new Map(after.links.map(c => [cableKey(c),c]));
  const occupied = new Set(after.links.flatMap(ends));
  const matched = new Set<string>();
  const candidates:Cable[] = [], absent:string[] = [], moved:string[] = [], skipped:string[] = [];
  const oldUse = new Map<string,number>();
  for (const c of before.links) {
    const a = fresh.get(c.source), b = fresh.get(c.target);
    const manual = c.protocol === "Manual";
    if (!a || !b || ends(c).includes("")) {
      (manual ? skipped : absent).push(cableName(c));
      continue;
    }
    const remapped = {...c, source:a.id, target:b.id};
    const same = observed.get(cableKey(remapped));
    if (same) { matched.add(same.id); continue; }
    const ports = ends(remapped);
    if (ports.some(p => occupied.has(p))) {
      const changes = after.links.filter(l => ends(l).some(p => ports.includes(p)));
      moved.push(cableName(c)+" → "+changes.map(l => cableName(l,newNames)).join(", "));
    } else if (manual) {
      candidates.push(remapped);
      for (const p of ports) oldUse.set(p,(oldUse.get(p) || 0)+1);
    } else absent.push(cableName(c));
  }
  const links = [...after.links];
  const ids = new Set(links.map(l => l.id));
  let serial = 0;
  for (const c of candidates) {
    if (ends(c).some(p => oldUse.get(p) !== 1)) { skipped.push(cableName(c,newNames)); continue; }
    while (ids.has("kept"+serial)) serial++;
    const id = "kept"+serial++;
    ids.add(id);
    links.push({...c,id});
  }
  const newLinks = after.links.filter(c => !matched.has(c.id)).map(c => cableName(c,newNames));
  const placed = [...prior.values()];
  let nextCell = 0;
  const devices = after.devices.map(d => {
    const old = prior.get(d.id);
    if (old) {
      const {name,x,y,role,stencil,tier} = old;
      const symbol = "symbol" in old ? {symbol:old.symbol} : {};
      return {...d, name,x,y,role, ...(stencil ? {stencil} : {}), ...(tier ? {tier} : {}), ...symbol};
    }
    let {x,y} = d;
    while (placed.some(other => Math.abs(other.x-x)<190 && Math.abs(other.y-y)<138)) {
      x = 120 + 240 * (nextCell%6);
      y = 100 + 200 * Math.floor(nextCell++/6);
    }
    const node = {...d,x,y};
    placed.push(node);
    return node;
  });
  const summary = { matched:prior.size, renamed, conflicts, added, missing, moved, absent, skipped, newLinks, kept:links.length-after.links.length };
  try {
    return { ...summary, merged:validateProject({...after,devices,links}), error:"" };
  } catch (e) {
    return { ...summary, merged:null, error:e instanceof Error ? e.message : "Review overlapping names or project limits." };
  }
}

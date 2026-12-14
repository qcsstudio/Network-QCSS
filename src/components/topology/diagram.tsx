import { type Device, type Cable, type Topology, roleNames } from "@/lib/topology/model";
import { Equipment } from "./hardware";
import { siteGroups } from "@/lib/topology/survey";
import s from "./studio.module.css";

export function bounds(devices: Device[]) {
  const xs = devices.map(d => d.x), ys = devices.map(d => d.y);
  if (!xs.length) return { x: 0, y: 0, width: 800, height: 480 };
  const site = devices.some(d=>d.site);
  const pad = site ? 122 : 100;
  const x = Math.min(...xs) - pad, y = Math.min(...ys) - (site?110:68);
  return { x, y, width: Math.max(...xs) + pad - x, height: Math.max(...ys) + (site?94:78) - y };
}
const crop = (text: string, count: number) => text.length <= count ? text : text.slice(0, count - 1) + "…";
export const evidenceLabels = { single: "One-sided", reciprocal: "Both ends", manual: "Manual" };
export const linkColors = { single: "#c78028", reciprocal: "#7288b2", manual: "#7464c5" };

function route(a: Device, b: Device, offset: number) {
  const horizontal = Math.abs(b.y - a.y) < 106;
  const reversed = horizontal ? a.x > b.x : a.y > b.y;
  const [from, to] = reversed ? [b, a] : [a, b];
  const x = (a.x + b.x) / 2;
  if (horizontal) {
    const y1 = from.y - 15 + offset, y2 = to.y - 15 + offset;
    const start = from.x + 43, end = to.x - 43;
    return { x, y: (y1 + y2) / 2, reversed, start, end, y1, y2,
      path: `M${start} ${y1} C${x} ${y1} ${x} ${y2} ${end} ${y2}` };
  }
  const dir = Math.sign(to.x - from.x);
  const start = from.x + offset + dir * 12, end = to.x + offset;
  const y1 = from.y + 52, y2 = to.y - 48;
  const longDrop = y2-y1>205 && Math.abs(end-start)<85;
  const y = (longDrop ? y1+34 : (y1+y2)/2) + offset;
  const dy = Math.min(14, Math.abs(end - start) / 2, Math.max(0, (y2 - y1) / 2));
  const dx = dy * Math.sign(end - start);
  return { x: longDrop ? end : (start + end) / 2, y: longDrop ? y2-42+offset : y, reversed, start, end, y1, y2,
    path: `M${start} ${y1}V${y-dy}Q${start} ${y} ${start+dx} ${y}H${end-dx}Q${end} ${y} ${end} ${y+dy}V${y2}` };
}

export type Selection = { kind: "device" | "link"; id: string };
type Props = {
  map: Topology;
  labels: boolean;
  addresses: boolean;
  highlighted?: string;
  activate?: (selection: Selection) => void;
};
function keyProps(selection: Selection, name: string, activate: Props["activate"]) {
  if (activate) return {
    tabIndex: 0, role: "button", "aria-label": name, className: s.target,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(selection); }
    },
  };
}

export function Diagram({ map, labels, addresses, highlighted, activate }: Props) {
  const nodes = new Map(map.devices.map(d => [d.id, d]));
  const pairs = new Map<string, Cable[]>();
  for (const l of map.links) {
    const key = [l.source, l.target].sort().join("/");
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key)!.push(l);
  }
  return <g fontFamily="Arial, sans-serif" textAnchor="middle">
    {siteGroups(map.devices).map(([site,devices],i)=>{
      if (!site) return null;
      const rect=bounds(devices);
      const color=["#534ac4","#077e76","#94570d"][i%3];
      return <g key={site} data-site={site} pointerEvents="none">
        <rect x={rect.x+12} y={rect.y+12} width={rect.width-24} height={rect.height-24} stroke={color} strokeOpacity=".48" strokeWidth="1.5" strokeDasharray="6 4" fill={color} fillOpacity=".032" rx="16"/>
        <text x={rect.x+29} y={rect.y+37} textAnchor="start" fontSize="13" fontWeight="bold" fill={color}>{crop(site,Math.floor((rect.width-58)/8))}</text>
      </g>;
    })}
    {Array.from(pairs.values()).map(group => group.map((l, i) => {
      const a = nodes.get(l.source)!, b = nodes.get(l.target)!;
      const shift = (i - (group.length - 1) / 2) * Math.min(24, 60 / group.length);
      const r = route(a, b, shift);
      const isActive = highlighted === l.source || highlighted === l.target;
      const color = isActive ? "#5145d9" : linkColors[l.evidence];
      const ends = [l.sourcePort || "?", l.targetPort || "?"];
      if (r.reversed) ends.reverse();
      const ports = group.length>3 ? group.length+" cables" : ends.map(p => crop(p, 12)).join(" · ");
      const width = 14 + ports.length * 6.38;
      const title = [a.name, labels && l.sourcePort, "↔", b.name, labels && l.targetPort, "·", l.protocol, "·", evidenceLabels[l.evidence]].filter(Boolean).join(" ");
      return <g key={l.id} data-link={l.id} {...keyProps({kind:"link",id:l.id}, title, activate)}>
        <title>{title}</title>
        {activate && <path d={r.path} fill="none" stroke="transparent" strokeWidth="20"/>}
        <path d={r.path} stroke={color} strokeWidth={isActive ? 2.8 : 1.9} strokeDasharray={l.evidence === "single" ? "6 5" : l.evidence === "manual" ? "3 4" : undefined} fill="none"/>
        <circle cx={r.start} cy={r.y1} r="3.1" stroke={color} strokeWidth="1.6" fill="white"/>
        <circle cx={r.end} cy={r.y2} r="3.1" stroke={color} strokeWidth="1.6" fill="white"/>
        {labels && (group.length<=3 || i===Math.floor(group.length/2)) && <g transform={`translate(${r.x} ${r.y})`}>
          <rect x={-width/2} y="-10" width={width} height="20" rx="5" fill="#ffffff" stroke={l.evidence === "single" ? "#edd2a9" : "#d6dfea"}/>
          <text fontFamily="Consolas, monospace" fontSize="10.5" y="3.6" fill={l.evidence === "single" ? "#915616" : "#3e5070"}>{ports}</text>
        </g>}
      </g>;
    }))}
    {map.devices.map(d => {
      const active = d.id === highlighted;
      const title = [d.name, d.site, roleNames[d.role], d.model, addresses && d.ip].filter(Boolean).join(" · ");
      return <g key={d.id} data-device={d.id} transform={`translate(${d.x} ${d.y})`}
        {...keyProps({kind:"device", id:d.id}, title, activate)}>
        <title>{title}</title>
        {(active || activate) && <rect x="-83" y="-55" width="166" height="109" rx="12"
          fill={active ? "#efefff" : "transparent"} stroke={active ? "#7369e7" : "none"}/>}
        <ellipse cy="8" rx="35" ry="6" fill="#34487a" opacity=".09"/>
        <g transform="translate(-46 -46)"><Equipment device={d}/></g>
        <text fill="#1f2b45" fontWeight="700" fontSize="13.5" y="29" paintOrder="stroke" stroke="#fafbfe" strokeWidth="4">{crop(d.name, 17)}</text>
        {addresses && d.ip && <text fill="#53637d" y="44" fontFamily="Consolas, monospace" fontSize="11.6" paintOrder="stroke" stroke="#fafbfe" strokeWidth="3">{crop(d.ip,22)}</text>}
      </g>;
    })}
  </g>;
}

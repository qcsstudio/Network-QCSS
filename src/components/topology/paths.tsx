import { useState } from "react";
import { ArrowLeftRight, ArrowRight, CircleAlert, Route, RotateCcw } from "lucide-react";
import type { Device, Project } from "@/lib/topology/model";
import { traceImpact, type Hop } from "@/lib/topology/paths";
import s from "./paths.module.css";

const label = (device: Device) => [device.site, device.name].filter(Boolean).join(" / ");
const lengthLabel = (route: Hop[] | null) => route ? route.length + (route.length === 1 ? " link" : " links") : "No path";
type Analysis = ReturnType<typeof traceImpact>;

function Graph({ map, analysis, source, target }: {map: Project; analysis: Analysis; source: string; target: string}) {
  const { edges, removed, result, isolated } = analysis;
  const route = new Set(result.route?.map(h => h.link.id));
  const nodes = new Set([source, target, ...(result.route?.map(h => h.to) ?? [])]);
  const lost = new Set(isolated.map(d => d.id));
  const positions = new Map(map.devices.map(d => [d.id,d]));
  const xs = map.devices.map(d => d.x), ys = map.devices.map(d => d.y);
  const x = Math.min(...xs), y = Math.min(...ys), width = Math.max(...xs) - x, height = Math.max(...ys) - y;
  const scale = Math.min(336 / (width || 1), 170 / (height || 1));
  const px = (d:Device) => 220 + (d.x - x - width/2) * scale;
  const py = (d:Device) => 114 + (d.y - y - height/2) * scale;
  const pairs = new Map<string,number>();
  const dense = map.devices.length > 18;
  return <div className={s.preview}>
    <svg viewBox="0 0 440 240" role="img" aria-label="Selected path on the project map">
      {edges.map(edge => {
        const pair = [edge.source,edge.target].sort().join("/");
        const index = pairs.get(pair) ?? 0;
        pairs.set(pair,index + 1);
        const a = positions.get(edge.source)!, b = positions.get(edge.target)!;
        const dx = px(a) - px(b), dy = py(a) - py(b);
        const offset = (index % 2 ? -1 : 1) * Math.ceil(index / 2) * 17 / (Math.hypot(dx,dy) || 1) * (a.id < b.id ? 1 : -1);
        const cx = (px(a) + px(b))/2 + dy * offset, cy = (py(a) + py(b))/2 - dx * offset;
        const cut = edge === removed, active = route.has(edge.id);
        return <path key={edge.id} d={`M${px(a)} ${py(a)} Q${cx} ${cy} ${px(b)} ${py(b)}`} fill="none"
          stroke={cut ? "#bb394b" : active ? "#5146d9" : "#bcc9dd"} strokeWidth={cut || active ? 2.7 : 1.35}
          strokeDasharray={cut ? "5 4" : undefined}><title>{label(a)} {edge.sourcePort} ↔ {label(b)} {edge.targetPort}</title></path>;
      })}
      {map.devices.map(d => {
        const selected = d.id === source || d.id === target;
        const color = lost.has(d.id) ? "#bb394b" : nodes.has(d.id) ? "#5146d9" : "#8392ad";
        return <g key={d.id} transform={`translate(${px(d)} ${py(d)})`}>
          <title>{label(d)}</title>
          {selected && <circle r="12" fill={color} opacity=".16"/>}
          <circle r={selected ? 7 : dense ? 3 : 5} stroke="white" strokeWidth="1.5" fill={color}/>
          {(!dense || selected) && <text textAnchor="middle" y="21" fontSize="10.5" fontWeight={nodes.has(d.id) ? "650" : "500"}
            stroke="#f6f8fd" strokeWidth="4" paintOrder="stroke" fill="#394968">{d.name.length > 13 ? d.name.slice(0,11)+"…" : d.name}</text>}
        </g>;
      })}
    </svg>
    <div className={s.legend}><span>Selected path</span>{removed && <span>Excluded link</span>}</div>
  </div>;
}

export function Paths({ map }: {map: Project}) {
  const first = map.devices[0]?.id, last = map.devices.at(-1)?.id ?? "";
  const [source, setSource] = useState(first);
  const [target, setTarget] = useState(last);
  const [excluded, setExcluded] = useState("");
  const [strict, setStrict] = useState(false);
  if (map.devices.length < 2) return <p>Add at least two devices to explore a path.</p>;
  const names = new Map(map.devices.map(d => [d.id,label(d)]));
  const options = map.devices.map(d => <option value={d.id} key={d.id}>{label(d)}</option>);
  const analysis = traceImpact(map,source,target,excluded,strict);
  const { edges, removed, baseline, result, isolated, rerouted } = analysis;
  const status = !baseline.route ? "No baseline path" : !result.route ? "Path interrupted"
    : rerouted ? "Alternate path" : removed ? "Path unchanged" : "Shortest path";
  function swap() { setSource(target); setTarget(source); }
  function reset() { setSource(first); setTarget(last); setExcluded(""); setStrict(false); }
  return <div className={s.panel}>
    <p className={s.note}>Compare paths on this drawing without changing the project. Each link counts as one step in either direction. The model ignores routing, VLANs, forwarding state and logical HA links.</p>
    <div className={s.filters}>
      <label>Source device<select aria-label="Source device" value={source} onChange={e => e.target.value === target ? swap() : setSource(e.target.value)}>{options}</select></label>
      <button title="Swap devices" aria-label="Swap devices" className={s.swap} onClick={swap}><ArrowLeftRight size={15}/></button>
      <label>Target device<select aria-label="Target device" value={target} onChange={e => e.target.value === source ? swap() : setTarget(e.target.value)}>{options}</select></label>
      <label>Exclude link<select aria-label="Exclude link" value={removed?.id ?? ""} onChange={e => setExcluded(e.target.value)}>
        <option value="">None · baseline</option>
        {edges.map(e => <option key={e.id} value={e.id}>{names.get(e.source)} {e.sourcePort || "?"} ↔ {names.get(e.target)} {e.targetPort || "?"}</option>)}
      </select></label>
    </div>
    <div className={s.switches}>
      <label><input type="checkbox" checked={strict} onChange={e => {
        setStrict(e.target.checked);
        if (removed?.evidence !== "reciprocal") setExcluded("");
      }}/>Reciprocal only</label>
      <small>{edges.length} of {map.links.length} links in baseline</small>
      <button onClick={reset}><RotateCcw size={13}/>Reset</button>
    </div>
    <div className={s.summary} role="status">
      <div><small>Baseline</small><b>{lengthLabel(baseline.route)}</b></div>
      <div><small>{removed ? "After exclusion" : "Selected path"}</small><b>{lengthLabel(result.route)}</b></div>
      <div><small>Reachable from source</small><b>{baseline.reached.size - 1} → {result.reached.size - 1}</b></div>
      <div data-warning={isolated.length > 0}><small>Newly isolated</small><b>{isolated.length}</b></div>
    </div>
    {isolated.length > 0 && <div className={s.impact}><CircleAlert size={16}/><p><b>Lost path to {names.get(source)}</b> · {isolated.map(label).join(", ")}</p></div>}
    <div className={s.content}>
      <Graph map={map} analysis={analysis} source={source} target={target}/>
      <div>
        <h3><Route size={16}/>{status}</h3>
        {!result.route && <p className={s.note}>{baseline.route
          ? "No alternate path remains in the drawing. Restore the excluded link to see the original path."
          : strict ? "These endpoints have no path using only links reported by both ends. Try including all links."
          : "No path joins these devices in the current map. Check for missing observations."}</p>}
        {result.route && <ol className={s.hops}>
          {result.route.map((h,i) => <li key={h.link.id}>
            <span>{i+1}</span>
            <div>
              <div className={s.ends}>
                <b>{names.get(h.from)}<code>{h.fromPort || "?"}</code></b>
                <ArrowRight size={14}/>
                <b>{names.get(h.to)}<code>{h.toPort || "?"}</code></b>
              </div>
              <small>{h.link.protocol} · {h.link.protocol === "MAC/ARP" ? "Inferred endpoint" : h.link.evidence === "reciprocal" ? "Both ends" : h.link.evidence === "manual" ? "Documented" : "One-sided"}</small>
            </div>
          </li>)}
        </ol>}
      </div>
    </div>
    <p className={s.note}>Isolation counts only devices that lose their path to the source under the same evidence filter. {strict ? "Both ends must report each link." : "The baseline can include manual, one-sided and inferred endpoint links."} Confirm actual service impact separately.</p>
  </div>;
}

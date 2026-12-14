import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { compareSurveys } from "@/lib/topology/refresh";
import type { Project } from "@/lib/topology/model";
import s from "./studio.module.css";

type Props = {before:Project; after:Project; onChange:(merged:Project|null)=>void};

export function Refresh({before,after,onChange}:Props) {
  const diff = useMemo(() => compareSurveys(before,after), [before,after]);
  const groups = [
    ["New or unmatched devices", diff.added], ["Previous devices unseen",diff.missing],
    ["Hardware conflicts or ambiguous matches",diff.conflicts], ["Name changes",diff.renamed],
    ["New or changed links",diff.newLinks], ["Possible port moves",diff.moved],
    ["Previous links unconfirmed",diff.absent], ["Manual links needing review",diff.skipped],
  ] as const;
  return <details className={s.result}>
    <summary style={{cursor:"pointer",fontWeight:600,color:"var(--accent)"}}>Compare surveys · {diff.matched} matched · {diff.added.length} new or unmatched · {diff.missing.length} unseen</summary>
    <p><b>{before.title}</b> · {before.devices.length} devices and {before.links.length} links → {after.devices.length} devices and {after.links.length} links in this survey.</p>
    <p className={s.hint}>Devices match by site and unique serial or chassis ID, then by name within the site. Missing observations may reflect incomplete captures. Confirm port changes before relying on them.</p>
    <div style={{maxHeight:185,overflowY:"auto"}}>
      {groups.map(([heading,items]) => items.length ? <details key={heading}>
        <summary style={{cursor:"pointer",paddingBlock:3}}>{heading} · {items.length}</summary>
        {items.map((item,i) => <p className={s.hint} key={i}>{item}</p>)}
      </details> : null)}
    </div>
    <p>Keep previous names, roles, symbols and positions on matched devices, plus {diff.kept} compatible manual links. Other unobserved devices and links stay out of the new map.</p>
    {diff.error && <p role="alert" className={s.error}>{diff.error}</p>}
    <div className={s.row}>
      <button type="button" className={s.primary} disabled={!diff.merged || !diff.matched} onClick={()=>onChange(diff.merged)}>Keep previous edits<ArrowRight size={14}/></button>
      <button type="button" onClick={()=>onChange(null)}>Use new survey only</button>
    </div>
  </details>;
}

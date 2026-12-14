import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Cable as Cord, CircleCheck, FileWarning, Pencil, Trash2, X } from "lucide-react";
import ipaddr from "ipaddr.js";
import { checkTopology, roleNames, validateProject, type Project, type Role, type Cable, type Device } from "@/lib/topology/model";
import { evidenceLabels, type Selection } from "./diagram";
import { tiers } from "@/lib/topology/survey";
import { Stencils, Interfaces } from "./device-fields";
import w from "./builder.module.css";
import s from "./studio.module.css";

export function Dialog({title,close,children,wide}:{wide?:boolean;title:string;close:()=>void;children:ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return <dialog className={s.dialog} data-wide={wide} ref={ref} onCancel={close} aria-labelledby="dialog-title"
    onClick={e=>{if(!wide && e.target === ref.current) close();}}>
    <div className={s.sheet}>
      <div className={s.modalTitle}><h2 id="dialog-title">{title}</h2><button aria-label="Close dialog" onClick={close}><X size={20}/></button></div>
      {children}
    </div>
  </dialog>;
}

export type Edit = {kind:"device";device?: Device} | {kind:"link";link?:Cable;from?:string;to?:string} | {kind:"rename"};
type EditorProps = {map:Project; edit:Edit; save:(project:Project,fit?:boolean)=>void; select:(sel:Selection)=>void; connect:(id:string)=>void};
function newId() {
  return "q" + Array.from(crypto.getRandomValues(new Uint32Array(2)), n=>n.toString(36)).join("_");
}
export function Editor({map,edit,save,select,connect}:EditorProps) {
  const d = edit.kind === "device" ? edit.device : undefined;
  const l = edit.kind === "link" ? edit.link : undefined;
  const [error,setError] = useState("");
  const [deleting,setDeleting] = useState(false);
  const [interfaces,setInterfaces] = useState(d?.interfaces??[]);
  const [stencil,setStencil] = useState(d?.stencil??"");
  const [symbol,setSymbol] = useState(d?.symbol);
  const [role,setRole] = useState<Role>(d?.role??"switch");
  const [model,setModel] = useState(d?.model??"");
  const linked = d ? map.links.filter(l=>l.source===d.id||l.target===d.id) : [];
  const deviceLabel = (d:Device) => [d.name,d.site].filter(Boolean).join(" · ");
  const name = (id:string) => {const device=map.devices.find(d=>d.id===id);return device&&deviceLabel(device);};
  const build = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (id:string) => String(form.get(id) ?? "").trim();
    try {
      if (edit.kind === "rename") {
        if (!read("title")) throw new Error("Enter a project name.");
        return save(validateProject({...map,title:read("title")}));
      }
      if (edit.kind === "device") {
        if (!read("name")) throw new Error("Enter a device name.");
        if (read("ip") && !ipaddr.IPv4.isValidFourPartDecimal(read("ip")) && !ipaddr.IPv6.isValid(read("ip"))) {
          throw new Error("Use a valid IPv4 or IPv6 address, or leave it blank.");
        }
        let x=100, y=60;
        while (!d && map.devices.some(item=>Math.abs(item.x-x)<174 && Math.abs(item.y-y)<120)) {
          x+=224;
          if (x>1000) {x=100;y+=160;}
        }
        const device:Device = {...d,site:read("site"),tier:read("tier"),serial:read("serial"),chassis:read("chassis"),vendor:read("vendor"),interfaces,stencil,
          id:d?.id ?? newId(),name:read("name"),ip:read("ip"),model:read("model"),symbol,
          role:read("role") as Role,x:d?.x??x,y:d?.y??y};
        const devices = d ? map.devices.map(item=>item===d?device:item) : [...map.devices,device];
        return save(validateProject({...map,devices}),!d);
      }
      const link:Cable = {id:l?.id??newId(),source:read("source"),target:read("target"),sourcePort:read("sourcePort"),targetPort:read("targetPort"),protocol:"Manual",evidence:"manual"};
      if(read("kind")) link.kind=read("kind");
      if (l && l.source===link.source && l.target===link.target && l.sourcePort===link.sourcePort && l.targetPort===link.targetPort) {
        link.protocol=l.protocol;
        link.evidence=l.evidence;
        link.sources=l.sources;
      }
      const links = l ? map.links.map(item=>item===l?link:item) : [...map.links,link];
      save(validateProject({...map,links}));
    } catch (err) {setError((err as Error).message);}
  };
  function remove() {
    save({...map,devices:map.devices.filter(item=>item!==d),
      links:map.links.filter(item=>item!==l && !linked.includes(item))},true);
  }
  if (deleting) return <div className={s.stack}>
    <p>{d ? `Remove ${d.name} and its connections (${linked.length}) from this map?` : "Remove this connection from the map?"}</p>
    <div className={s.actions}><button onClick={()=>setDeleting(false)}>Cancel</button><button className={s.danger} onClick={remove}>Remove</button></div>
  </div>;
  return <form className={s.stack} onSubmit={build} autoComplete="off">
    {edit.kind==="rename" && <label>Project name<input name="title" required maxLength={80} defaultValue={map.title}/></label>}
    {edit.kind==="device" && <>
      <div className={s.two}>
        <label>Device name<input name="name" required maxLength={128} placeholder="e.g. CORE-01" defaultValue={d?.name}/></label>
        <label>Role<select name="role" value={role} onChange={e=>setRole(e.target.value as Role)}>{Object.entries(roleNames).map(([key,value])=><option value={key} key={key}>{value}</option>)}</select></label>
        <label>Management IP<input name="ip" maxLength={64} placeholder="Optional" defaultValue={d?.ip}/></label>
        <label>Model<input name="model" maxLength={128} placeholder="Optional" value={model} onChange={e=>setModel(e.target.value)}/></label>
        <label>Site<input name="site" maxLength={128} list="known-sites" placeholder="Optional" defaultValue={d?.site}/></label>
        <datalist id="known-sites">{[...new Set(map.devices.map(d=>d.site).filter(Boolean))].map(site=><option key={site} value={site}/>)}</datalist>
        <label>Layout tier<select name="tier" defaultValue={d?.tier??""}><option value="">Automatic</option>
          {[...new Set([...tiers,d?.tier])].filter(Boolean).map(t=><option key={t}>{t}</option>)}</select></label>
      </div>
      <details className={w.details}>
        <summary>Hardware details and stencil</summary>
        <div className={s.stack}>
          <div className={s.two}>
            <label>Vendor<input name="vendor" maxLength={128} defaultValue={d?.vendor}/></label>
            <label>Serial number<input name="serial" maxLength={128} defaultValue={d?.serial}/></label>
            <label>Chassis ID<input name="chassis" maxLength={128} defaultValue={d?.chassis}/></label>
          </div>
          <Stencils device={{id:"preview",name:"",ip:"",model,role,stencil,symbol,x:0,y:0}} onChange={(value,img)=>{setStencil(value);setSymbol(img);}}/>
        </div>
      </details>
      <Interfaces items={interfaces} set={setInterfaces}/>
      {d && <div className={s.result}><h3>Connections ({linked.length})</h3>
        {linked.map(link=>{
          const out=link.source===d.id;
          return <button className={s.line} type="button" key={link.id} onClick={()=>select({kind:"link",id:link.id})}>
            {out?link.sourcePort:link.targetPort}<ArrowRight size={14}/>{name(out?link.target:link.source)} · {(out?link.targetPort:link.sourcePort)||"?"}<Pencil size={13}/>
          </button>;
        })}
        <button type="button" disabled={map.devices.length<2} onClick={()=>connect(d.id)}><Cord size={15}/>Add link</button>
      </div>}
    </>}
    {edit.kind==="link" && <>
      {l && <p className={s.hint}>{l.protocol} · {evidenceLabels[l.evidence]}. Changing a port or endpoint marks this connection as manual.</p>}
      {!!l?.sources?.length && <div className={s.result}><h3>Capture evidence</h3>{l.sources.map((source,i)=><p key={i}>{source}</p>)}</div>}
      {l?.protocol==="HA" && <p className={s.hint}>Inferred heartbeat association. Confirm physical cabling separately.</p>}
      <label>Link type<input name="kind" maxLength={64} list="connection-kinds" defaultValue={l?.kind} placeholder="Optional"/></label>
      <datalist id="connection-kinds">{["Uplink","Trunk","Access","WAN","HA"].map(x=><option key={x}>{x}</option>)}</datalist>
      {(["source","target"] as const).map((key,i)=><div className={s.two} key={key}>
        <label>Device {i?"B":"A"}<select name={key} defaultValue={l?.[key]??(i?edit.to:edit.from)??map.devices[i]?.id}>
          {map.devices.map(d=><option value={d.id} key={d.id}>{deviceLabel(d)}</option>)}
        </select></label>
        <label>Port {i?"B":"A"}<input name={key+"Port"} maxLength={80} placeholder="Optional" defaultValue={i?l?.targetPort:l?.sourcePort}/></label>
      </div>)}
    </>}
    {error && <p className={s.error} role="alert">{error}</p>}
    <div className={s.actions}>
      {(d||l) && <button className={s.danger} type="button" onClick={()=>setDeleting(true)}><Trash2 size={15}/>Delete</button>}
      <button className={s.primary} type="submit">{d||l||edit.kind==="rename"?"Save changes":edit.kind==="device"?"Add device":"Add link"}</button>
    </div>
  </form>;
}

export function Checks({map,select}:{map:Project;select:(sel:Selection)=>void}) {
  const checks = checkTopology(map);
  const names = new Map(map.devices.map(d=>[d.id,[d.name,d.site].filter(Boolean).join(" · ")]));
  const groups:[keyof typeof checks,string,string][] = [
    ["single","One-sided links","Only one end reported this cable. This alone does not indicate a fault."],
    ["shared","Repeated ports","Several links use the same port. Check for shared media or conflicting records."],
    ["missing","Missing port labels","One or both port names are unavailable."],
    ["isolated","Unconnected devices","These devices have no links in this map."],
    ["noIp","Missing management IPs","Add known addresses if the inventory needs them."],
  ];
  return <div className={s.stack}>
    <p className={s.hint}>These checks use the map and imported observations. They cannot verify live connectivity. Select a record to review it.</p>
    {groups.map(([key,title,hint])=><div key={key} className={s.result}>
      <h3>{checks[key].length?<FileWarning size={17} color="#a66211"/>:<CircleCheck size={17} color="#138268"/>}{title} · {checks[key].length}</h3>
      {checks[key].length>0 && <><p className={s.hint}>{hint}</p>
        {checks[key].map(item=>"source" in item ?
          <button className={s.line} key={item.id} onClick={()=>select({kind:"link",id:item.id})}>{names.get(item.source)} {item.sourcePort} ↔ {names.get(item.target)} {item.targetPort}</button>
          : <button className={s.line} key={item.id} onClick={()=>select({kind:"device",id:item.id})}>{names.get(item.id)}</button>)}</>}
    </div>)}
  </div>;
}

export function Guide() {
  return <div className={s.stack}>
    <h3>Map a site</h3>
    <p>Choose New topology to name sites, check captures, edit hardware and assign roles. For a quick map, choose Import data and paste saved CDP or LLDP neighbor output, including table headings and device prompts. Use a cable CSV for other formats. Review the recognized rows before building the map.</p>
    <h3>Check your diagram</h3>
    <p>Both ends means the same port pair was reported in both directions. A dashed amber line means only one end reported it. Purple dotted links come from edits or CSV. Suggested roles come from names and models.</p>
    <h3>Move and edit</h3>
    <p>Drag a device to move it. Drag empty space to pan and scroll to zoom. Select a device or cable to edit it. Use Connect to join two devices. Undo and redo with Ctrl or ⌘ plus Z and Shift + Z.</p>
    <h3>Keep a copy</h3>
    <p>Save a project file from Export and reopen it through Import data. Choose Projects to save a snapshot in this browser. Local storage is unencrypted. Unsaved edits last until the tab closes or reloads. Raw captures stay in memory during import.</p>
    <h3>Share a diagram</h3>
    <p>View options affect the image only. PDF tables, diagram data and project files can still include addresses and identifiers. Choose Redact exports to replace identifiers and omit hardware details in the Export menu. Library backups retain the full project. Check files before sharing.</p>
  </div>;
}

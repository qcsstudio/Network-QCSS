"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import {
  Accessibility as AccessIcon, FileText, FolderOpen, MapPinned, Route, Save, ShieldCheck, ArrowLeft, ArrowRight, ArrowUpFromLine, Cable, Check, ChevronDown, ChevronRight, CircleHelp,
  CirclePlus, ClipboardCheck, Cloud, Download, FileJson, FilePlus2, FileSpreadsheet, Image as Picture, Layers,
  LayoutDashboard, Link2, LockKeyhole, Monitor, MousePointer2, Network, PanelLeft, Pencil,
  Radio, Redo2, Router, Search, Server, Shield, SlidersHorizontal, Undo2, Waypoints, X,
} from "lucide-react";
import { sample, portraitSample } from "@/lib/topology/example";
import { Library } from "./library";
import { Builder } from "./builder";
import { Paths } from "./paths";
import { Accessibility, defaults } from "./accessibility";
import { siteLayout } from "@/lib/topology/survey";
import { redact } from "@/lib/topology/exports";
import { arrange } from "@/lib/topology/layout";
import { checkTopology, empty, roleColors, roleNames, type Project } from "@/lib/topology/model";
import { Canvas } from "./canvas";
import { bounds, Diagram, evidenceLabels, type Selection } from "./diagram";
import { download, type ExportFormat } from "./download";
import { ImportPanel } from "./import-panel";
import { Checks, Dialog, Editor, Guide, type Edit } from "./panels";
import s from "./studio.module.css";

type Modal = Edit | {kind:"guide"|"import"|"review"|"builder"|"accessibility"|"dashboard"|"projects"|"save"|"paths"};
const icons = {router:Router,core:Layers,switch:Network,firewall:Shield,wireless:Radio,server:Server,endpoint:Monitor,cloud:Cloud};
const formats = [
  ["json","Save project","JSON",FileJson],["drawio","Editable diagram","DRAWIO",Waypoints],
  ["pdf","Diagram and report","PDF",FileText],["vsdx","Visio diagram","VSDX",Network],
  ["svg","Vector image","SVG",Picture],["png","High-res image","PNG",Picture],
  ["devices","Device inventory","CSV",FileSpreadsheet],["cables","Cable list","CSV",FileSpreadsheet],
  ["interfaces","Interface inventory","CSV",FileSpreadsheet],
] as const;
function modalName(modal:Modal) {
  switch(modal.kind) {
    case "builder": return "Topology builder";
    case "paths": return "Path and impact";
    case "accessibility": return "Accessibility";
    case "save": case "dashboard": case "projects": return "Local workspace";
    case "import": return "Import data";
    case "review": return "Data check";
    case "guide": return "Using Topology Studio";
    case "rename": return "Rename project";
    case "device": return modal.device?"Edit device":"Add device";
    case "link": return modal.link?"Edit link":"Add link";
  }
}

function Menu({button,children,label,left,primary}:{button:ReactNode;children:ReactNode;label:string;left?:boolean;primary?:boolean}) {
  const root = useRef<HTMLDivElement>(null);
  const [open,setOpen] = useState(false);
  useEffect(()=>{
    if (!open) return;
    const outside=(e:Event)=>{if(!root.current?.contains(e.target as Node)) setOpen(false);};
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"){setOpen(false);root.current?.querySelector("button")?.focus();}};
    document.addEventListener("pointerdown",outside);
    document.addEventListener("focusin",outside);
    document.addEventListener("keydown",escape);
    return ()=>{
      document.removeEventListener("pointerdown",outside);
      document.removeEventListener("focusin",outside);
      document.removeEventListener("keydown",escape);
    };
  },[open]);
  return <div ref={root} className={s.menu}>
    <button className={primary?s.primary:undefined} aria-label={label} aria-expanded={open} title={label} onClick={()=>setOpen(!open)}>
      {button}<ChevronDown size={14}/>
    </button>
    {open && <div className={s.popup} data-left={left} onClick={e=>{if((e.target as Element).closest("button"))setOpen(false);}}>{children}</div>}
  </div>;
}

type InventoryProps = {
  map:Project; select:(sel:Selection)=>void; highlight:(id?:string)=>void; review:()=>void;
  close:()=>void; open:boolean; standalone:boolean; openModal:(value:Modal)=>void;
};
function Inventory({map,select,highlight,review,close,open,standalone,openModal}:InventoryProps) {
  const [tab,setTab] = useState<"devices"|"links">("devices");
  const [search,setSearch] = useState("");
  const find = (value:string) => value.toLowerCase().includes(search.trim().toLowerCase());
  const names = new Map(map.devices.map(d=>[d.id,[d.name,d.site].filter(Boolean).join(" · ")]));
  const issues = Object.values(checkTopology(map)).reduce((total,rows)=>total+rows.length,0);
  const rows = tab==="devices" ? map.devices.filter(d=>find([d.name,d.model,d.site,d.serial,d.vendor,d.ip,d.chassis,d.tier,roleNames[d.role],...(d.interfaces??[]).map(x=>Object.values(x).join(" "))].join(" "))).map(d=>{
    const Icon=icons[d.role], color=roleColors[d.role];
    return <button key={d.id} onClick={()=>select({kind:"device",id:d.id})} onPointerEnter={()=>highlight(d.id)}
      onPointerLeave={()=>highlight()} onFocus={()=>highlight(d.id)} onBlur={()=>highlight()}>
      <span className={s.badge} style={{color,backgroundColor:color+"10"}}><Icon size={18}/></span>
      <span><b>{d.name}</b><small>{[d.site,d.ip||d.model||roleNames[d.role]].filter(Boolean).join(" · ")}</small></span>
      <ChevronRight size={15}/>
    </button>;
  }) : map.links.filter(l=>find([l.sourcePort,l.targetPort,names.get(l.source),names.get(l.target),l.protocol,evidenceLabels[l.evidence]].join(" "))).map(l=>
    <button key={l.id} onClick={()=>select({kind:"link",id:l.id})}>
      <span className={s.pair}><b>{names.get(l.source)} <ArrowRight size={12}/>{names.get(l.target)}</b>
        <small>{l.sourcePort||"?"} · {l.targetPort||"?"} · {evidenceLabels[l.evidence]}</small></span>
      <ChevronRight size={15}/>
    </button>);
  return <>
    {open && <button className={s.scrim} onClick={close} aria-label="Dismiss inventory"/>}
    <aside className={s.rail} data-open={open}>
      <div className={s.railHead}>
        <nav aria-label="Workspace" className={s.navigation}>
          <button onClick={()=>openModal({kind:"dashboard"})}><LayoutDashboard size={15}/>Dashboard</button>
          <button onClick={()=>openModal({kind:"projects"})}><FolderOpen size={15}/>Projects</button>
          <button onClick={()=>openModal({kind:"builder"})}><CirclePlus size={16}/>New topology</button>
        </nav>
        <div className={s.heading}><h2>Inventory</h2><button className={s.mobile} onClick={close} aria-label="Close inventory"><X size={16}/></button></div>
        <div className={s.tabs}>
          {(["devices","links"] as const).map(key=><button key={key} aria-pressed={tab===key} onClick={()=>{setTab(key);setSearch("");}}>
            {key==="devices"?"Devices":"Links"}<span>{map[key].length}</span>
          </button>)}
        </div>
        <label className={s.search}><Search size={16}/><input type="search" aria-label={"Search "+tab} placeholder={"Search "+tab} value={search} onChange={e=>setSearch(e.target.value)}/></label>
      </div>
      <div className={s.items}>{rows.length?rows:<p className={s.hint}>{search?"No matches found.":"No "+tab+" yet."}</p>}</div>
      <div className={s.foot}>
        <button onClick={review}><ClipboardCheck size={17}/>Data check <span data-alert={issues>0}>{issues}</span><ChevronRight size={15}/></button>
        <a href={standalone?"https://www.qcsstudio.com/network-tools":"/network-tools"} target={standalone?"_blank":undefined} rel="noreferrer"><ArrowLeft size={15}/>QCS network tools</a>
      </div>
    </aside>
  </>;
}

const narrow = "(max-width: 620px) and (orientation: portrait)";
function watchWidth(notify:()=>void) {
  const query = window.matchMedia(narrow);
  query.addEventListener("change",notify);
  return ()=>query.removeEventListener("change",notify);
}

export function Studio({standalone=false}:{standalone?:boolean}) {
  const portrait = useSyncExternalStore(watchWidth,()=>window.matchMedia(narrow).matches,()=>false);
  const [prefs,setPrefs] = useState(defaults);
  const [saved,setSaved] = useState<Project>();
  const [collapsed,setCollapsed] = useState(false);
  const [privateExport,setPrivateExport] = useState(false);
  const [current,setMap] = useState<Project>(sample);
  const map = current===sample && portrait ? portraitSample : current;
  const [back,setBack] = useState<Project[]>([]);
  const [forward,setForward] = useState<Project[]>([]);
  const [modal,setModal] = useState<Modal>();
  const [highlight,setHighlight] = useState<string>();
  const [connect,setConnect] = useState<string>();
  const [labels,setLabels] = useState(true);
  const [addresses,setAddresses] = useState(true);
  const [inventory,setInventory] = useState(false);
  const [revision,refresh] = useState(0);
  const [notice,setNotice] = useState("");
  const svg = useRef<SVGSVGElement>(null);
  const output = privateExport?redact(map):map;
  const box = bounds(output.devices);
  function clear() {
    setModal(undefined);setHighlight(undefined);setInventory(false);setConnect(undefined);
  }
  function show(data:Modal) {clear();setModal(data);}
  function save(project:Project,fit=false) {
    setBack([...back.slice(-29),current]);setForward([]);setMap(project);clear();
    if(fit) refresh(r=>r+1);
  }
  function undo() {
    if (!back.length) return;
    setForward([...forward,current]);setMap(back.at(-1)!);setBack(back.slice(0,-1));clear();refresh(r=>r+1);
  }
  function redo() {
    if (!forward.length) return;
    setBack([...back,current]);setMap(forward.at(-1)!);setForward(forward.slice(0,-1));clear();refresh(r=>r+1);
  }
  useEffect(()=>{
    if (!notice) return;
    const timer=setTimeout(()=>setNotice(""),3800);
    return ()=>clearTimeout(timer);
  },[notice]);
  useEffect(()=>{
    if (current === sample || current === empty || current===saved) return;
    const warn = (event:BeforeUnloadEvent) => {event.preventDefault();event.returnValue=true;};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[current,saved]);
  useEffect(()=>{
    const keys=(e:KeyboardEvent)=>{
      if (modal || /INPUT|TEXTAREA|SELECT/.test((e.target as Element).tagName)) return;
      if (e.key==="Escape") clear();
      if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==="s") {
        e.preventDefault();show({kind:"save"});
      }
      if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==="z") {
        e.preventDefault();
        if(e.shiftKey) redo(); else undo();
      }
    };
    window.addEventListener("keydown",keys);
    return ()=>window.removeEventListener("keydown",keys);
  });
  function select(sel:Selection) {
    if (sel.kind==="link") show({kind:"link",link:map.links.find(l=>l.id===sel.id)});
    else if (connect===undefined) show({kind:"device",device:map.devices.find(d=>d.id===sel.id)});
    else if (!connect || connect===sel.id) {setConnect(sel.id);setInventory(false);}
    else show({kind:"link",from:connect,to:sel.id});
  }
  function layout(mode:"layered"|"radial"|"tiers") {
    const positions = mode==="tiers"||map.devices.some(d=>d.site)?siteLayout(map,mode):arrange(map,mode);
    save({...map,...positions},true);
  }
  async function exportFile(format:ExportFormat) {
    try {
      await download(format,output,svg.current!);
      if (format==="json"&&!privateExport) setSaved(current);
    }
    catch {setNotice("Export failed. Try SVG or save the project as JSON.");}
  }
  return <main className={s.studio} data-collapse={collapsed} data-dark={prefs.dark} data-contrast={prefs.contrast}
    data-links={prefs.links} data-readable={prefs.readable} data-spacing={prefs.spacing} data-outline={prefs.focus} data-motion={prefs.motion}
    data-large={prefs.scale>=125} style={{"--size":prefs.scale/100} as CSSProperties}>
    <header className={s.top}>
      <div className={s.brand}><div><Waypoints size={23} strokeWidth={2.3}/></div><h1>Topology Studio</h1></div>
      <div className={s.project}>
        <Menu label="Project options" left button={<><b>{map.title}</b>{current===sample && <span className={s.sample}>Sample</span>}</>}>
          <button onClick={()=>show({kind:"builder"})}><CirclePlus size={15}/>New topology</button>
          <button onClick={()=>show({kind:"dashboard"})}><LayoutDashboard size={15}/>Dashboard</button>
          <button onClick={()=>show({kind:"projects"})}><FolderOpen size={15}/>Projects</button>
          <button onClick={()=>show({kind:"save"})}><Save size={15}/>Save to projects</button>
          <button onClick={()=>show({kind:"rename"})}><Pencil size={15}/>Rename project</button>
          <button onClick={()=>save(empty,true)}><FilePlus2 size={15}/>New blank map</button>
          <button onClick={()=>save(sample,true)}><LayoutDashboard size={15}/>Load sample</button>
          <button onClick={()=>show({kind:"accessibility"})}><AccessIcon size={15}/>Accessibility</button>
        </Menu>
      </div>
      <div className={s.right}>
        <span className={s.privacy}><LockKeyhole size={14}/>Local only</span>
        <button className={s.quickSave} title="Save to projects (Ctrl + S)" aria-label="Save to projects" onClick={()=>show({kind:"save"})}><Save size={17}/></button>
        <button className={s.help} title="Quick guide" aria-label="Quick guide" onClick={()=>show({kind:"guide"})}><CircleHelp size={19}/></button>
        <button className={s.import} onClick={()=>show({kind:"import"})}><ArrowUpFromLine size={16}/>Import<span> data</span></button>
        <Menu label="Export" primary button={<>{privateExport?<ShieldCheck size={16}/>:<Download size={16}/>}Export</>}>
          <button aria-pressed={privateExport} onClick={()=>setPrivateExport(!privateExport)}><ShieldCheck size={16}/>Redact exports{privateExport&&<Check size={15}/>}</button>
          {privateExport&&<p className={s.redaction}>Aliases replace names and ports. Addresses, hardware details and sites are omitted.</p>}
          {formats.map(([key,label,ext,Icon])=><button key={key} disabled={key==="interfaces"&&!output.devices.some(d=>d.interfaces?.length)} onClick={()=>exportFile(key)}><Icon size={16}/>{label}<small>{ext}</small></button>)}
        </Menu>
      </div>
    </header>
    <div className={s.body}>
      <Inventory openModal={show} map={map} select={select} highlight={setHighlight} review={()=>show({kind:"review"})} open={inventory} close={clear} standalone={standalone}/>
      <section className={s.workspace} aria-label="Diagram workspace">
        <div className={s.bar}>
          <button className={s.collapse} onClick={()=>setCollapsed(!collapsed)} title={collapsed?"Expand sidebar":"Collapse sidebar"} aria-label={collapsed?"Expand sidebar":"Collapse sidebar"}><PanelLeft size={17}/></button>
          <button className={s.mobile} aria-label="Open inventory" onClick={()=>setInventory(true)}><PanelLeft size={18}/></button>
          <button className={s.pointer} title="Select and move" aria-label="Select and move" aria-pressed={connect===undefined} onClick={clear}><MousePointer2 size={18} fill="currentColor"/></button>
          <button title="Undo" aria-label="Undo" disabled={!back.length} onClick={undo}><Undo2 size={17}/></button>
          <button title="Redo" aria-label="Redo" disabled={!forward.length} onClick={redo}><Redo2 size={17}/></button>
          <i/>
          <button aria-label="Add device" title="Add device" disabled={map.devices.length>=250} onClick={()=>show({kind:"device"})}><CirclePlus size={17}/><span>Add device</span></button>
          <button aria-label="Connect" title="Connect two devices" disabled={map.devices.length<2 || map.links.length>=750} aria-pressed={connect!==undefined}
            onClick={()=>setConnect(connect===undefined?"":undefined)}><Link2 size={18}/><span>Connect</span></button>
          <button className={s.paths} title="Path and impact" aria-label="Path and impact" disabled={map.devices.length<2} onClick={()=>show({kind:"paths"})}><Route size={17}/><span>Path and impact</span></button>
          <div className={s.spacer}/>
          <Menu label="Auto layout" button={<><Network size={16}/><span>Auto layout</span></>}>
            <button onClick={()=>layout("tiers")}><MapPinned size={16}/>Sites and tiers</button>
            <button onClick={()=>layout("layered")}><Network size={16}/>Layered</button>
            <button onClick={()=>layout("radial")}><Waypoints size={16}/>Radial</button>
          </Menu>
          <i/>
          <Menu label="View options" button={<><SlidersHorizontal size={16}/><span>View</span></>}>
            <button onClick={()=>show({kind:"accessibility"})}><AccessIcon size={16}/>Accessibility</button>
            <button aria-pressed={prefs.dark??false} onClick={()=>setPrefs({...prefs,dark:!prefs.dark})}><PanelLeft size={16}/>Dark sidebar{prefs.dark&&<Check size={16}/>}</button>
            <button aria-pressed={labels} onClick={()=>setLabels(!labels)}><Cable size={16}/>Port labels{labels && <Check size={16}/>}</button>
            <button aria-pressed={addresses} onClick={()=>setAddresses(!addresses)}><Monitor size={16}/>IP addresses{addresses && <Check size={16}/>}</button>
          </Menu>
        </div>
        <Canvas key={revision+"-"+portrait} map={map} labels={labels} addresses={addresses} highlight={highlight} connect={connect} activate={select} cancel={clear}
          move={d=>save({...map,devices:map.devices.map(item=>item.id===d.id?d:item)})}
          importData={()=>show({kind:"import"})} add={()=>show({kind:"device"})}/>
      </section>
    </div>
    {notice && <p className={s.notice} role="alert">{notice}</p>}
    {modal && <Dialog key={modal.kind} title={modalName(modal)} close={clear} wide={["builder","dashboard","projects","save","paths"].includes(modal.kind)}>
      {modal.kind==="builder"?<Builder before={current===sample||!map.devices.length?undefined:map} onBuild={project=>save(project,true)}/>:
       modal.kind==="paths"?<Paths map={map}/>:
       modal.kind==="accessibility"?<Accessibility prefs={prefs} set={setPrefs}/>:
       modal.kind==="projects"||modal.kind==="save"||modal.kind==="dashboard"?
         <Library initial={modal.kind} project={map} onOpen={p=>{save(p,true);setSaved(p);}} onSaved={p=>{setMap(p);setSaved(p);}}
           onCreate={()=>show({kind:"builder"})} onClose={clear}/>:
       modal.kind==="import"?<ImportPanel builder={()=>show({kind:"builder"})} apply={project=>save(project,true)}/>:
       modal.kind==="guide"?<Guide/>:modal.kind==="review"?<Checks map={map} select={select}/>:
       <Editor key={modalName(modal)} map={map} edit={modal as Edit} save={save} select={select} connect={from=>show({kind:"link",from,to:map.devices.find(d=>d.id!==from)?.id})}/>}
    </Dialog>}
    <div hidden>
      <svg ref={svg} width={box.width} height={box.height} viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}>
        <title>{output.title}</title><rect {...box} fill="#fff"/>
        <Diagram map={output} labels={labels} addresses={addresses}/>
      </svg>
    </div>
  </main>;
}

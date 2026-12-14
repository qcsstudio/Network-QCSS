import { useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronRight, Clipboard, FileText, MapPin, Plus, ShieldCheck, Upload, X } from "lucide-react";
import { checkTopology, limits, roleNames, validateProject, type Device, type Project, type Role } from "@/lib/topology/model";
import { parseCaptures, type CaptureReport } from "@/lib/topology/parse";
import { captureGuides, deviceTier, siteLayout, surveyExample, tiers } from "@/lib/topology/survey";
import { Equipment } from "./hardware";
import { Refresh } from "./refresh";
import { Interfaces, Stencils } from "./device-fields";
import { readFile } from "./import-panel";
import { bounds, Diagram, evidenceLabels } from "./diagram";
import s from "./studio.module.css";
import w from "./builder.module.css";

const stages = ["Upload","Data check","Edit details","Stencils","Device roles"];
const vendors = [...new Set(Object.keys(captureGuides).map(v=>v.startsWith("Palo Alto")?"Palo Alto":v.split(" ")[0]))];
type Source = {name:string;text:string;hostname:string;vendor:string};
type Site = {name:string;inputs:Source[]};
const blank=():Site=>({name:"",inputs:[]});
const describe=(cause:unknown)=>cause instanceof Error?cause.message:"Please check these inputs.";
const named=(d:Device)=>[d.name,d.site].filter(Boolean).join(" · ");

function Guide() {
  const [family,set]=useState(Object.keys(captureGuides)[0]);
  const [message,tell]=useState("");
  const lines=captureGuides[family].join("\n");
  return <details className={w.details}>
    <summary>CLI capture guide · 6 vendors</summary>
    <div className={s.stack}>
      <p>Use saved output from equipment you administer. Keep the device prompt and column headings together in one text file per device. Commands vary by release.</p>
      <div className={w.between}>
        <select aria-label="Device family" value={family} onChange={e=>{set(e.target.value);tell("");}}>
          {Object.keys(captureGuides).map(key=><option key={key}>{key}</option>)}
        </select>
        <button onClick={async()=>{
          try {await navigator.clipboard.writeText(lines);tell("Commands copied.");}
          catch {tell("Clipboard unavailable. Select the lines below to copy them.");}
        }}><Clipboard size={15}/>Copy commands</button>
      </div>
      {message && <p role="status">{message}</p>}
      <pre>{lines}</pre>
    </div>
  </details>;
}

function UploadSite({index,site,change,add,disabled}:{index:number;site:Site;change:(site:Site)=>void;add:(files:FileList,index:number)=>void;disabled:boolean}) {
  const input=useRef<HTMLInputElement>(null);
  const [drag,setDrag]=useState(false);
  const update=(n:number,patch:Partial<Source>)=>change({...site,inputs:site.inputs.map((x,i)=>n===i?{...x,...patch}:x)});
  const place="Site "+(index+1);
  return <section className={w.site}>
    <div className={w.between}>
      <h3><MapPin size={15}/>{site.name.trim()||place} <small>{site.inputs.length} {site.inputs.length===1?"capture":"captures"}</small></h3>
      <button disabled={disabled} onClick={()=>change({...site,inputs:[...site.inputs,{name:"Paste "+(site.inputs.length+1),text:"",hostname:"",vendor:""}]})}><Plus size={15}/>Paste text</button>
    </div>
    <input ref={input} type="file" multiple hidden accept=".txt,.log,.csv" aria-label={place+" files"} disabled={disabled}
      onChange={e=>{if(e.target.files?.length)add(e.target.files,index);e.target.value="";}}/>
    <button className={w.drop} data-active={drag} onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)}
      onDrop={e=>{e.preventDefault();setDrag(false);add(e.dataTransfer.files,index);}} disabled={disabled} onClick={()=>input.current?.click()}>
      <Upload size={17}/>Drop TXT, LOG or CSV files here or browse
    </button>
    {site.inputs.map((src,i)=><div key={i} className={w.input}>
      <div className={w.file}><FileText size={15}/><b>{src.name}</b>
        <select aria-label={"Vendor for "+src.name} value={src.vendor} onChange={e=>update(i,{vendor:e.target.value})}>
          <option value="">Auto-detect</option>{vendors.map(v=><option key={v}>{v}</option>)}
        </select>
        <input aria-label={"Hostname for "+src.name} value={src.hostname} maxLength={128} placeholder="Hostname override" onChange={e=>update(i,{hostname:e.target.value})}/>
        <button aria-label={"Remove "+src.name} onClick={()=>change({...site,inputs:site.inputs.filter((_,j)=>j!==i)})}><X size={15}/></button>
      </div>
      {src.name.startsWith("Paste ") && <textarea rows={4} spellCheck={false} aria-label={place+" capture "+(i+1)} value={src.text}
        placeholder="Paste saved neighbor output with headings, or cable CSV" maxLength={limits.bytes} onChange={e=>update(i,{text:e.target.value})}/>}
    </div>)}
  </section>;
}

function Audit({map,reports}:{map:Project;reports:CaptureReport[]}) {
  const checks=checkTopology(map);
  const labels=new Map(map.devices.map(d=>[d.id,named(d)]));
  const name=(id:string)=>labels.get(id);
  const gaps=map.devices.map(device=>{
    const fields = [!device.model&&"model",!device.serial&&"serial number",!device.ip&&"management IP",
      !device.interfaces?.length&&"interface inventory",!device.site&&"site"].filter(Boolean);
    return {device,fields};
  }).filter(item=>item.fields.length);
  return <>
    <div className={w.metrics}>
      {[[map.devices.length,"Devices"],[map.links.length,"Links"],[checks.single.length,"One-sided"],[checks.shared.length,"Shared ports"]].map(([n,label])=>
        <div key={label}><b>{n}</b><span>{label}</span></div>)}
    </div>
    {!map.devices.length && <p role="alert" className={s.error}>No devices recognized. Go back and check the file format and local hostname.</p>}
    <div className={w.records}>
      {reports.map((r,i)=><div key={i}>
        <div className={w.between}><h3><FileText size={15}/>{r.name}</h3><span>{r.devices} local · {r.observations} {r.observations===1?"observation":"observations"}</span></div>
        {r.warnings.map((msg,j)=><p key={j} className={w.warn}>{msg}</p>)}
      </div>)}
    </div>
    <p className={s.hint}>{checks.noIp.length} missing management IPs · {checks.isolated.length} unconnected devices · {checks.missing.length} incomplete port pairs. Verify inferred links before relying on the map.</p>
    {!gaps.length&&!!map.devices.length&&<p className={s.hint}>Inventory fields complete for all {map.devices.length} devices.</p>}
    {!!gaps.length&&<details className={w.details}>
      <summary>Incomplete inventory · {gaps.length} of {map.devices.length} devices</summary>
      <p className={s.hint}>Complete these optional fields in Edit details. Leave unknown values blank.</p>
      <div className={w.records}>{gaps.map(({device,fields})=><div key={device.id}>
        <b>{named(device)}</b><p>Missing {fields.join(", ")}</p>
      </div>)}</div>
    </details>}
    {!!map.links.length && <details className={w.details}>
      <summary>Connection evidence · {map.links.length}</summary>
      <div className={w.records}>{map.links.map(l=><div key={l.id}>
        <b>{name(l.source)} {l.sourcePort||"?"} ↔ {name(l.target)} {l.targetPort||"?"}</b>
        <p>{l.protocol} · {evidenceLabels[l.evidence]} · {l.sources?.join(", ")||"No source reference"}</p>
      </div>)}</div>
    </details>}
  </>;
}

export function Builder({before,onBuild}:{before?:Project;onBuild:(map:Project)=>void}) {
  const [step,setStep]=useState(0);
  const [sites,setSites]=useState<Site[]>([blank()]);
  const [count,setCount]=useState(1);
  const [hosts,setHosts]=useState(false);
  const [confirmed,setConfirmed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [reports,setReports]=useState<CaptureReport[]>([]);
  const [draft,setDraft]=useState<Project>({title:"",devices:[],links:[]});
  const [original,setOriginal]=useState<Project>();
  const [retain,setRetain]=useState(false);
  const [dirty,setDirty]=useState(true);
  const [idx,setIndex]=useState(0);
  const [filter,search]=useState("");
  const panel=useRef<HTMLDivElement>(null);
  const active=sites.slice(0,count);
  const names=active.map(site=>site.name.trim().toLowerCase());
  const valid=names.every(Boolean) && new Set(names).size===count;
  const total=active.reduce((n,x)=>n+x.inputs.length,0);
  const device=draft.devices[idx];
  const preview=step===4?(retain?draft:siteLayout(draft)):undefined;
  const box=preview?bounds(preview.devices):undefined;

  function go(n:number) {
    search("");setStep(n);setError("");
    panel.current?.closest("dialog")?.scrollTo(0,0);
    panel.current?.focus({preventScroll:true});
  }
  function changeSites(next:Site[]) {
    setSites(next);setDirty(true);setConfirmed(false);setError("");
  }
  function update(i:number,x:Site) {
    changeSites(sites.map((site,j)=>i===j?x:site));
  }
  async function add(files:FileList,index:number) {
    if (busy || !files.length) return;
    setBusy(true);
    try {
      const list=Array.from(files);
      if (list.length+total>100) throw new Error("Use up to 100 captures.");
      if (list.some(f=>!(/\.(txt|log|csv)$/i.test(f.name)))) throw new Error("Choose TXT, LOG or CSV files.");
      if (list.reduce((n,f)=>n+f.size,0)+new Blob(active.flatMap(x=>x.inputs.map(f=>f.text))).size>limits.bytes) throw new Error("Keep all captures together within 2 MiB.");
      const inputs=await Promise.all(list.map(async f=>({name:f.name,text:await readFile(f),hostname:"",vendor:""})));
      update(index,{...sites[index],inputs:[...sites[index].inputs,...inputs]});
    } catch(e) {setError(describe(e));}
    finally {setBusy(false);}
  }
  function edit(patch:Partial<Device>) {
    setDraft({...draft,devices:draft.devices.map((d,i)=>i===idx?{...d,...patch}:d)});
  }
  function next() {
    try {
      if(step===0) {
        if(dirty) {
          const captures=active.flatMap(site=>site.inputs.map(src=>({...src,site:site.name.trim(),vendor:src.vendor||undefined,hostname:src.hostname.trim()||undefined})));
          if(captures.length>100||new Blob(captures.map(c=>c.text)).size>limits.bytes) throw new Error("Use up to 100 captures totaling 2 MiB.");
          const result=parseCaptures(captures,{includeHosts:hosts});
          const project=validateProject({...siteLayout(result.topology),title:(draft.title||active.map(site=>site.name.trim()).join(" + ")).slice(0,80)});
          setDraft(project);setOriginal(project);setRetain(false);
          setReports(result.reports);
          setDirty(false);setIndex(0);
        }
      } else if (step>1) {
        const project=validateProject(draft);
        if(step===4) return onBuild(retain?project:validateProject({...project,...siteLayout(project)}));
        setDraft(project);
      }
      go(step+1);
    } catch(e) {setError(describe(e));}
  }
  const disabled=step===0?(!confirmed||busy||!valid||active.some(x=>!x.inputs.length||x.inputs.some(f=>!f.text.trim()))):!device;

  return <div className={w.builder} tabIndex={-1} ref={panel} aria-label="Topology builder">
    <nav className={w.steps} aria-label="Survey steps">
      {stages.map((name,i)=><button key={name} aria-current={step===i?"step":undefined} aria-label={"Step "+(i+1)+" "+name} disabled={i>=step} onClick={()=>go(i)}>
        <span>{i<step?<Check size={14}/>:i+1}</span><b>{name}</b>
      </button>)}
    </nav>
    {step===0 && <>
      <fieldset className={w.fieldset} disabled={busy}>
        <div className={w.between}>
          <h3>Sites in this survey</h3>
          <div className={s.row}>
            {!total&&<button onClick={()=>{
              changeSites(surveyExample.map((src,i)=>({name:i?"Branch":"Head office",inputs:[src]})));setCount(2);
            }}>Try two-site example</button>}
            {[1,2,3].map(n=><button key={n} aria-pressed={n===count} onClick={()=>{
              setCount(n);changeSites([...sites,...Array.from({length:Math.max(0,n-sites.length)},blank)]);
            }}>{n} {n===1?"site":"sites"}</button>)}
          </div>
        </div>
        <div className={w.sites}>
          {active.map((site,i)=><label key={i}>Site {i+1} name<input placeholder={["Head office","Branch","Data center"][i]} maxLength={128} value={site.name}
            onChange={e=>update(i,{...site,name:e.target.value})}/></label>)}
        </div>
        {!valid && <p className={s.hint}>Give each site a unique name to add captures. Sites appear as labeled areas on your map.</p>}
        <Guide/>
        {valid&&active.map((site,i)=><UploadSite key={i} index={i} site={site} change={value=>update(i,value)} add={add} disabled={busy}/>)}
        <p className={s.hint}>{total} of 100 captures · 2 MiB total · Include at least one capture per site. Changing inputs and parsing again resets draft edits.</p>
        <label className={w.option}><input type="checkbox" checked={hosts} onChange={e=>{setHosts(e.target.checked);setDirty(true);}}/>Infer end hosts from matching MAC and ARP records</label>
        <label className={w.option}><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>I can process these captures and have removed secrets.</label>
      </fieldset>
    </>}
    {step===1&&<Audit map={draft} reports={reports}/>}
    {step===1&&before&&original&&device&&<Refresh before={before} after={original} onChange={merged=>{
      setDraft(merged??original);setRetain(!!merged);setIndex(0);go(2);
    }}/>}
    {step===2&&<label>Project name<input maxLength={80} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>}
    {step>=2&&device&&<div className={w.split}>
      <div className={w.selector}>
        <input type="search" placeholder="Find a device" aria-label="Find a survey device" value={filter} onChange={e=>search(e.target.value)}/>
        <div>{draft.devices.map((d,i)=>[named(d),d.model,d.vendor].join(" ").toLowerCase().includes(filter.trim().toLowerCase())&&
          <button key={d.id} aria-pressed={idx===i} onClick={()=>setIndex(i)}>
            <svg viewBox="0 0 92 64" width="36" height="30"><Equipment device={d}/></svg>
            <span><b>{d.name||"Unnamed"}</b><small>{d.site||"No site"} · {step===4?deviceTier(d):d.model||roleNames[d.role]}</small></span>
          </button>)}</div>
      </div>
      <div className={w.edit}>
        <div className={w.between}>
          <h3>{device.name||"Unnamed"}</h3>
          <div className={s.row}>
            <small>{idx+1} / {draft.devices.length}</small>
            <button aria-label="Previous device" disabled={idx===0} onClick={()=>setIndex(idx-1)}><ArrowLeft size={14}/></button>
            <button aria-label="Next device" disabled={idx===draft.devices.length-1} onClick={()=>setIndex(idx+1)}><ArrowRight size={14}/></button>
          </div>
        </div>
        {step===2&&<>
          <div className={s.two}>
            <label>Site<select value={device.site||""} onChange={e=>edit({site:e.target.value})}>
              <option value="">Unassigned</option>{active.map(x=><option key={x.name}>{x.name.trim()}</option>)}
            </select></label>
            {([["name","Device name"],["ip","Management IP"],["vendor","Vendor"],["model","Model"],["serial","Serial number"],["chassis","Chassis ID"]] as const).map(([key,label])=>
              <label key={key}>{label}<input autoComplete="off" spellCheck={false} maxLength={key==="ip"?64:128} value={device[key]??""} onChange={e=>edit({[key]:e.target.value})}/></label>)}
          </div>
          <Interfaces key={device.id} items={device.interfaces??[]} set={interfaces=>edit({interfaces})}/>
        </>}
        {step===3&&<>
          <p className={s.hint}>A suggested symbol follows the model and role. Pick a different symbol to keep that choice when the role changes. Port counts are illustrative.</p>
          <Stencils key={device.id} device={device} onChange={(stencil,symbol)=>edit({stencil,symbol})}/>
          {device.model&&<button onClick={()=>setDraft({...draft,devices:draft.devices.map(d=>d.model===device.model?{...d,stencil:device.stencil,symbol:device.symbol}:d)})}>
            Apply to all {device.model} devices
          </button>}
        </>}
        {step===4&&<>
          {before&&<label className={w.option}><input type="checkbox" checked={retain} onChange={e=>setRetain(e.target.checked)}/>Keep draft positions instead of arranging by tier</label>}
          <div className={s.two}>
            <label>Device role<select value={device.role} onChange={e=>edit({role:e.target.value as Role})}>
              {Object.entries(roleNames).map(([k,v])=><option value={k} key={k}>{v}</option>)}
            </select></label>
            <label>Layout tier<select value={device.tier||""} onChange={e=>edit({tier:e.target.value})}>
              <option value="">Automatic</option>{tiers.map(t=><option key={t}>{t}</option>)}
            </select></label>
          </div>
          {preview&&box&&<svg className={w.preview} aria-label="Map preview" viewBox={[box.x,box.y,box.width,box.height].join(" ")}>
            <Diagram map={preview} addresses labels highlighted={device.id}/>
          </svg>}
          <p className={s.hint}>Build replaces your current map. Undo brings it back. Save the result from Projects or download a project file.</p>
        </>}
      </div>
    </div>}
    {error&&<p className={s.error} role="alert">{error}</p>}
    <div className={w.footer}>
      {step>0?<button onClick={()=>go(step-1)}><ArrowLeft size={15}/>Back</button>:<small><ShieldCheck size={16}/>Processed locally</small>}
      <button className={s.primary} onClick={next} disabled={disabled}>
        {step===0?"Parse captures":step===4?"Build topology":stages[step+1]} <ChevronRight size={15}/>
      </button>
    </div>
  </div>;
}

import { roleNames, type Device, type DeviceInterface } from "@/lib/topology/model";
import { rackProfiles, suggestedStencil } from "@/lib/topology/survey";
import { Equipment } from "./hardware";
import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import s from "./studio.module.css";
import w from "./builder.module.css";

// Decode and re-encode locally. Files, metadata and original dimensions stay out of the project.
async function makeSymbol(file:File) {
  if (file.size>3*1024*1024) throw new Error("Choose a PNG or JPEG under 3 MiB.");
  const signature=new Uint8Array(await file.slice(0,4).arrayBuffer());
  if (!(signature[0]===137&&signature[1]===80&&signature[2]===78&&signature[3]===71) &&
    !(signature[0]===255&&signature[1]===216&&signature[2]===255)) throw new Error("Choose a PNG or JPEG.");
  const image=await createImageBitmap(file);
  try {
    const canvas=document.createElement("canvas");
    canvas.width=184;canvas.height=128;
    const ctx=canvas.getContext("2d");
    if (!ctx) throw new Error("Cannot render this image.");
    const zoom=Math.min(184/image.width,128/image.height);
    const width=image.width*zoom,height=image.height*zoom;
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(image,(184-width)/2,(128-height)/2,width,height);
    return canvas.toDataURL("image/png");
  } finally {image.close();}
}

export function Stencils({device,onChange}:{device:Device;onChange:(value:string,symbol?:string)=>void}) {
  const upload=useRef<HTMLInputElement>(null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const match=suggestedStencil(device);
  const options=[...Object.keys(roleNames),...Object.keys(rackProfiles)];
  return <>
    <div className={w.stencils}>
    <button type="button" aria-pressed={!device.symbol&&!device.stencil} onClick={()=>onChange("")}>
      <svg width="70" height="48" viewBox="0 0 92 64"><Equipment device={{...device,stencil:match,symbol:undefined}}/></svg>
      Suggested
    </button>
    {options.map(stencil=><button type="button" key={stencil} aria-pressed={device.stencil===stencil} onClick={()=>onChange(stencil)}>
      <svg width="70" height="48" viewBox="0 0 92 64"><Equipment device={{...device,stencil,symbol:undefined}}/></svg>
      {Object.hasOwn(roleNames,stencil)?roleNames[stencil as keyof typeof roleNames]:stencil}
    </button>)}
    </div>
    <div className={s.row}>
      <input type="file" hidden ref={upload} accept="image/png,image/jpeg" aria-label="Custom stencil file"
        onChange={async e=>{
          const file=e.target.files?.[0];e.target.value="";
          if(!file)return;
          setBusy(true);setError("");
          try { const result=await makeSymbol(file);if(upload.current)onChange("Custom",result); }
          catch {setError("Choose a readable PNG or JPEG up to 3 MiB.");}
          finally {setBusy(false);}
        }}/>
      {device.symbol&&<svg width="62" height="44" aria-label="Custom symbol" viewBox="0 0 92 64"><Equipment device={device}/></svg>}
      <button type="button" disabled={busy} onClick={()=>upload.current?.click()}>{busy?"Reading…":device.symbol?"Replace image":"Use custom image"}</button>
      <span className={s.hint}>PNG or JPEG · 3 MiB</span>
    </div>
    {error&&<p role="alert" className={s.error}>{error}</p>}
  </>;
}

const fields={name:"Port",ip:"IP address",mac:"MAC address",vlan:"VLAN",status:"Status",description:"Description"};
export function Interfaces({items,set}:{items:DeviceInterface[];set:(items:DeviceInterface[])=>void}) {
  return <details className={w.details}>
    <summary>Interfaces · {items.length}</summary>
    <div className={w.interfaces}>
      {items.map((row,i)=><div key={i} className={s.result}>
        <div className={w.between}><b>Interface {i+1}</b>
          <button type="button" aria-label={"Remove interface "+(i+1)} onClick={()=>set(items.filter((_,j)=>j!==i))}><Trash2 size={14}/></button>
        </div>
        <div className={s.two}>{(Object.keys(fields) as (keyof typeof fields)[]).map(key=>
          <label key={key}>{fields[key]}<input value={row[key]??""} required={key==="name"} autoComplete="off"
            maxLength={key==="name"?80:key==="description"?256:64}
            onChange={e=>set(items.map((r,n)=>i===n?{...r,[key]:e.target.value}:r))}/></label>)}</div>
      </div>)}
      <button type="button" disabled={items.length>=512} onClick={()=>set([...items,{name:""}])}><Plus size={15}/>Add interface</button>
    </div>
  </details>;
}

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Maximize, Minus, Plus, Upload, Waypoints } from "lucide-react";
import type { Device, Project } from "@/lib/topology/model";
import { bounds, Diagram, type Selection } from "./diagram";
import s from "./studio.module.css";

type Point = {x:number; y:number};
type Props = {
  map: Project; labels: boolean; addresses: boolean; highlight?: string;
  connect?: string; activate: (selection: Selection) => void; cancel: () => void;
  move: (device: Device) => void; importData: () => void; add: () => void;
};

export function Canvas({map,labels,addresses,highlight,connect,activate,cancel,move,importData,add}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({width: 1000, height: 640});
  const [initial] = useState(() => bounds(map.devices));
  const [view, setView] = useState<{center:Point;scale:number}>();
  const [preview, setPreview] = useState<Device>();
  const drag = useRef<{ pointer:number; x:number; y:number; center:Point; device?:Device; selection?:Selection; moved:boolean } | null>(null);
  const [panning,setPanning] = useState(false);
  const fit = (box: ReturnType<typeof bounds>) => ({
    center: {x: box.x + box.width / 2, y: box.y + box.height / 2},
    scale: Math.min(1.4, (size.width-14)/box.width, Math.max(120,size.height-82)/box.height),
  });
  const {center,scale} = view ?? fit(initial);
  const cx = size.width/2, cy = size.height/2 - 7;
  const zoom = (delta: number, x = cx, y = cy) => {
    const next = Math.min(4, Math.max(.005, scale * delta));
    setView({scale:next, center:{x:center.x+(x-cx)*(1/scale-1/next),y:center.y+(y-cy)*(1/scale-1/next)}});
  };
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width && entry.contentRect.height) {
        setSize({width:entry.contentRect.width,height:entry.contentRect.height});
      }
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);

  function start(e:PointerEvent<SVGSVGElement>) {
    if (e.button !== 0 || !e.isPrimary) return;
    const item = (e.target as Element).closest<SVGElement>("[data-device],[data-link]")?.dataset;
    const device = map.devices.find(d => d.id === item?.device);
    const selection: Selection | undefined = device ? {kind:"device",id:device.id} : item?.link ? {kind:"link",id:item.link} : undefined;
    drag.current = {pointer:e.pointerId,x:e.clientX,y:e.clientY,center,device,selection,moved:false};
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function update(e:PointerEvent<SVGSVGElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx,dy) < 4) return;
    d.moved = true;
    if (d.device && connect === undefined) {
      const clamp = (n:number) => Math.min(100000, Math.max(-100000, Math.round(n)));
      setPreview({...d.device, x:clamp(d.device.x + dx/scale), y:clamp(d.device.y + dy/scale)});
    } else {
      setPanning(true);
      setView({scale,center:{x:d.center.x - dx/scale, y:d.center.y - dy/scale}});
    }
  }
  function stop(e:PointerEvent<SVGSVGElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    setPanning(false);
    setPreview(undefined);
    if (e.type !== "pointerup") return;
    if (d.moved) { if (preview) move(preview); }
    else if (d.selection) activate(d.selection);
    else cancel();
  }
  const scene = preview ? {...map,devices:map.devices.map(d=>d.id === preview.id ? preview : d)} : map;
  return <div className={s.canvas} ref={root}>
    <svg width="100%" height="100%" className={s.surface} aria-label="Network diagram"
      style={{cursor:panning?"grabbing":connect !== undefined?"crosshair":"grab",backgroundPosition:`${cx-center.x*scale}px ${cy-center.y*scale}px`}}
      onPointerDown={start} onPointerMove={update} onPointerUp={stop} onPointerCancel={stop}
      onWheel={e=>{
        const rect=e.currentTarget.getBoundingClientRect();
        zoom(Math.exp(-Math.min(250, Math.max(-250,e.deltaY))*.0018),e.clientX-rect.left,e.clientY-rect.top);
      }}>
      <g transform={`translate(${cx} ${cy}) scale(${scale}) translate(${-center.x} ${-center.y})`}>
        <Diagram map={scene} labels={labels} addresses={addresses} highlighted={preview?.id ?? (connect || highlight)} activate={activate}/>
      </g>
    </svg>
    {connect !== undefined && <button className={s.tip} onClick={cancel}>{connect ? "Choose a second device" : "Choose the first device"} · Cancel</button>}
    {!map.devices.length && <div className={s.empty}>
      <Waypoints size={42}/><h2>Start a network map</h2><p>Import saved neighbor reports or place your first device.</p>
      <div className={s.row}><button className={s.primary} onClick={importData}><Upload size={16}/>Import data</button><button onClick={add}><Plus size={16}/>Add device</button></div>
    </div>}
    <div className={s.legend} aria-label="Link evidence">
      <span><i/>Both ends</span><span><i/>One-sided</span>{map.links.some(l=>l.evidence==="manual") && <span><i/>Manual</span>}
    </div>
    <div className={s.zoom}>
      <button aria-label="Zoom out" title="Zoom out" onClick={()=>zoom(1/1.25)}><Minus size={16}/></button>
      <button title="Actual size" onClick={()=>zoom(1/scale)}>{Math.round(scale*100)}%</button>
      <button aria-label="Zoom in" title="Zoom in" onClick={()=>zoom(1.25)}><Plus size={16}/></button>
      <button aria-label="Fit to view" title="Fit to view" onClick={()=>setView(fit(bounds(map.devices)))}><Maximize size={16}/></button>
    </div>
  </div>;
}

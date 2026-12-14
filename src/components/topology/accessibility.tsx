import { RotateCcw } from "lucide-react";
import s from "./studio.module.css";

const switches={
  contrast:"High contrast",
  links:"Highlight links",
  readable:"Readable font",
  spacing:"Extra text spacing",
  focus:"Strong focus outline",
  motion:"Stop animations",
  dark:"Dark sidebar",
};
export type DisplayPrefs={ scale:number } & Partial<Record<keyof typeof switches,boolean>>;
export const defaults:DisplayPrefs={scale:100};

export function Accessibility({prefs,set}:{prefs:DisplayPrefs;set:(p:DisplayPrefs)=>void}) {
  return <div className={s.stack}>
    <h3>Text size</h3>
    <div className={s.row}>
      {[100,110,125,140].map(scale=><button key={scale} aria-pressed={prefs.scale===scale} onClick={()=>set({...prefs,scale})}>{scale}%</button>)}
    </div>
    <div className={s.toggles}>
      {(Object.keys(switches) as (keyof typeof switches)[]).map(key=><button role="switch" aria-checked={prefs[key]??false} key={key} onClick={()=>set({...prefs,[key]:!prefs[key]})}>
        {switches[key]}<span/>
      </button>)}
    </div>
    <p className={s.hint}>Display preferences apply to this tab. Zoom the map separately with its controls.</p>
    <div className={s.actions}><button onClick={()=>set(defaults)}><RotateCcw size={15}/>Reset all</button></div>
  </div>;
}

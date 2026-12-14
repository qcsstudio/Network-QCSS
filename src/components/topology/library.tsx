import { useState, type FormEvent } from "react";
import {
  Archive, ArrowRight, Check, ChevronRight, CircleCheck, Copy, Download, FolderOpen, FolderPlus,
  LayoutDashboard, LockKeyhole, Network, Pencil, Plus, RotateCcw, Save, Search, Trash2, UserRound,
} from "lucide-react";
import {
  commitLibrary, findEntry, monthlyTotals, readLibrary, type Entry, type Operation, type Snapshot,
} from "@/lib/topology/library";
import { limits, roleColors, type Project } from "@/lib/topology/model";
import { download } from "./download";
import s from "./library.module.css";

type Props = {
  project: Project;
  initial: "dashboard" | "projects" | "save";
  onOpen: (project: Project) => void;
  onCreate: () => void;
  onClose: () => void;
  onSaved?: (project: Project) => void;
};
type Tab = "dashboard" | "projects" | "archive";
type Edit = { kind: "save" | "profile" } | { kind: "rename" | "duplicate" | "delete" | "update"; item: Entry };
const tabs = [
  ["dashboard", "Dashboard", LayoutDashboard], ["projects", "Projects", FolderOpen], ["archive", "Archive", Archive],
] as const;
const count = (value: number, unit: string) => value + " " + unit + (value === 1 ? "" : "s");
const details = (p: Project) => count(p.devices.length, "device") + " · " + count(p.links.length, "link");
const date = (time: number) => new Date(time).toLocaleDateString(undefined, { day:"numeric", month:"short", year:"numeric" });
const message = (e: unknown) => e instanceof Error ? e.message : "The library is unavailable.";
function load(): { data?: Snapshot; error?: string } {
  try { return { data: readLibrary() }; }
  catch (e) { return { error: message(e) }; }
}

// Draw the current layout without including addresses, port labels or imported text.
function Preview({ project }: { project: Project }) {
  if (!project.devices.length) return <Network size={34}/>;
  const nodes = new Map(project.devices.map(d => [d.id, d]));
  const xs = project.devices.map(d => d.x), ys = project.devices.map(d => d.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const width = Math.max(...xs) - left, height = Math.max(...ys) - top;
  const radius = Math.max(1, width / 42, height / 21);
  return <svg aria-hidden="true" width="100%" height="100%" viewBox={[left - radius * 2, top - radius * 2, width + radius * 4, height + radius * 4].join(" ")}>
    {project.links.map(link => {
      const a = nodes.get(link.source), b = nodes.get(link.target);
      return a && b && <line key={link.id} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
        stroke="#94a4c8" strokeWidth={radius * .35} strokeDasharray={link.evidence === "single" ? radius : undefined}/>;
    })}
    {project.devices.map(d => <circle key={d.id} cx={d.x} cy={d.y} r={radius} fill={roleColors[d.role]} stroke="white" strokeWidth={radius * .27}/>)}
  </svg>;
}

export function Library({ project, initial, onOpen, onCreate, onClose, onSaved }: Props) {
  const [{ data, error: unavailable }, setLibrary] = useState(load);
  const [tab, setTab] = useState<Tab>(initial === "save" ? "projects" : initial);
  const [edit, setEdit] = useState<Edit | undefined>(initial === "save" ? { kind:"save" } : undefined);
  const [name, setName] = useState(project.title);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const entries = data?.entries ?? [];
  const active = entries.filter(e => e.archived === null).sort((a,b) => b.updated - a.updated);
  const archived = entries.filter(e => e.archived !== null).sort((a,b) => b.archived! - a.archived!);
  const month = monthlyTotals(active);
  const dashboard = tab === "dashboard";
  const inArchive = tab === "archive";
  const saving = edit?.kind === "save" || edit?.kind === "update";
  const matches = (inArchive ? archived : active).filter(e => e.project.title.toLowerCase().includes(query.trim().toLowerCase()));
  const rows = dashboard ? active.slice(0, 4) : matches;

  function navigate(to: Tab, next?: Edit) {
    setTab(to); setEdit(next); setQuery(""); setError(""); setSuccess("");
    setName(project.title);
  }
  function begin(next?: Edit, value = "") {
    setEdit(next); setName(value); setSuccess(""); setError("");
  }
  function commit(action: Operation, result: string) {
    if (!data) return;
    let next: Snapshot;
    try { next = commitLibrary(data, action); }
    catch (e) { setError(message(e)); setSuccess(""); return; }
    setLibrary({ data:next });
    setEdit(undefined); setError(""); setQuery(""); setSuccess(result);
    if (action.type === "save" || action.type === "update") onSaved?.(next.entries[0].project);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!edit) return;
    const title = name.trim();
    switch (edit.kind) {
      case "profile": return commit({ type:"profile", name:title }, title ? "Display name saved." : "Display name cleared.");
      case "save": {
        const existing = findEntry(entries, title);
        if (existing && existing.archived === null) return begin({kind:"update", item:existing}, title);
        return commit({ type:"save", project:{ ...project, title } }, "Project saved in this browser.");
      }
      case "update": return commit({ type:"update", project:{ ...project, title } }, "Project updated.");
      case "delete": return commit({ type:"delete", target:edit.item.project.title }, "Project permanently deleted.");
      case "duplicate":
      case "rename": return commit({ type:edit.kind, target:edit.item.project.title, name:title },
        edit.kind === "rename" ? "Project renamed." : "Project duplicated.");
    }
  }
  function form() {
    if (!edit) return null;
    const { kind } = edit;
    const labels = { profile:"Save name", save:"Save project", duplicate:"Duplicate", rename:"Rename", update:"Update project", delete:"Delete permanently" };
    return <form key={kind} onSubmit={submit} className={s.form}>
      {edit.kind === "delete" ? <p role="alert">Permanently delete <b>{edit.item.project.title}</b> from this browser? This cannot be undone.</p>
        : edit.kind === "update" ? <p role="alert">Replace <b>{edit.item.project.title}</b> ({details(edit.item.project)}) with your current map ({details(project)})? This will overwrite the saved copy.</p>
        : <label>{kind === "profile" ? "Local display name" : kind === "save" ? "Project name" : "New project name"}
          <input autoFocus required={kind !== "profile"} maxLength={kind === "profile" ? 48 : 80} autoComplete="off"
            placeholder={kind === "profile" ? "Leave blank to clear" : "Enter a project name"}
            value={name} onChange={e => {setName(e.target.value); setError("");}}/>
        </label>}
      <div className={s.buttons}>
        <button type="button" onClick={() => kind === "update" ? begin({kind:"save"}, name) : begin()}>Cancel</button>
        <button type="submit" className={kind === "delete" ? s.remove : s.primary}
          disabled={kind !== "profile" && kind !== "delete" && !name.trim()}>
          {kind === "delete" ? <Trash2 size={15}/> : <Check size={15}/>}{labels[kind]}
        </button>
      </div>
      {kind === "save" && <p className={s.hint}>Save a copy of “{project.title}” · {details(project)}. Use a saved name to review an update.</p>}
      {error && <p role="alert" className={s.error}>{error}</p>}
    </form>;
  }

  return <div className={s.workspace}>
    <div className={s.header}>
      <div role="group" aria-label="Workspace sections" className={s.tabs}>
        {tabs.map(([to,label,Icon]) => <button key={to} aria-pressed={tab === to} onClick={() => navigate(to)}>
          <Icon size={15}/>{label}
        </button>)}
      </div>
      <button className={s.primary} onClick={onCreate}><Plus size={16}/>New topology</button>
    </div>
    <div className={s.privacy}>
      <LockKeyhole size={15}/>
      <p>Saving keeps project details, including device names and IPs, in this browser profile. Anyone using it can view them. Raw captures stay out of the library. Export a backup before clearing site data.</p>
    </div>
    {unavailable && <div className={s.header}><p role="alert" className={s.error}>{unavailable}</p>
      <button onClick={() => setLibrary(load())}><RotateCcw size={14}/>Retry</button></div>}
    {success && <p role="status" className={s.success}><CircleCheck size={16}/>{success}</p>}
    {error && !edit && <p role="alert" className={s.error}>{error}</p>}
    {data && dashboard && <>
      <div className={s.metrics}>
        <div><span>Saved projects</span><strong>{active.length}</strong></div>
        <div title="Saved projects containing at least one device"><span>Export-ready</span>
          <strong>{active.filter(e => e.project.devices.length > 0).length}</strong></div>
        <div><span>New active projects this month</span>
          <div className={s.month}>
            <span><b>{month.projects}</b> {month.projects === 1 ? "project" : "projects"}</span>
            <span><b>{month.devices}</b> {month.devices === 1 ? "device" : "devices"}</span>
            <span><b>{month.sites}</b> {month.sites === 1 ? "named site" : "named sites"}</span>
          </div>
        </div>
      </div>
      <div className={s.overview}>
        <div className={s.current}>
          <div className={s.preview}><Preview project={project}/></div>
          <div><span>Current map</span><h3>{project.title}</h3><p>{details(project)}</p></div>
          <button onClick={() => navigate("projects", { kind:"save" })}><Save size={15}/>Save current map</button>
        </div>
        <div className={s.recent}>
          <div className={s.header}><h3>Recent projects</h3>
            <button className={s.plain} onClick={() => navigate("projects")}>View all <ArrowRight size={14}/></button></div>
          {rows.map(e => <button key={e.project.title} className={s.recentItem} onClick={() => onOpen(e.project)}>
            <span className={s.icon}><Network size={16}/></span>
            <span><b>{e.project.title}</b><small>{details(e.project)} · {date(e.updated)}</small></span>
            <ChevronRight size={16}/>
          </button>)}
          {!active.length && <div className={s.empty}><FolderPlus size={25}/><h3>No saved projects yet</h3>
            <p>Save the current map to reopen it here later.</p></div>}
        </div>
      </div>
      <p className={s.hint}>Each project supports up to {limits.devices} devices and {limits.links} links. Saved maps with a device are ready for export.</p>
      {edit?.kind === "profile" && form()}
    </>}
    {data && !dashboard && <>
      <div className={s.header}>
        <label className={s.search}><Search size={15}/>
          <input type="search" placeholder={inArchive ? "Search archive" : "Search projects"} aria-label={inArchive ? "Search archive" : "Search projects"}
            value={query} onChange={e => { setQuery(e.target.value); if (!saving) begin(); }}/>
        </label>
        {!inArchive && !saving && <button className={s.primary} onClick={() => begin({ kind:"save" }, project.title)}><Save size={15}/>Save current map</button>}
      </div>
      {inArchive && <p className={s.hint}>Archived maps stay here until you restore or permanently delete them. Clearing site data removes them too.</p>}
      {saving && form()}
      <div className={s.list}>
        {rows.map(item => {
          const p = item.project, target = p.title;
          return <div key={target} className={s.entry}>
            <div className={s.line}>
              <span className={s.icon}><Network size={17}/></span>
              <div className={s.description}><b>{target}</b>
                <small>{details(p)} · {inArchive ? "Archived " : "Saved "}{date(item.archived ?? item.updated)}</small>
              </div>
              <div className={s.tools}>
                {inArchive ? <button onClick={() => commit({ type:"restore", target }, "Restored to Projects.")}><RotateCcw size={14}/>Restore</button>
                  : <button onClick={() => onOpen(p)}>Open<ArrowRight size={14}/></button>}
                {!inArchive && <>
                  <button title="Rename" aria-label={"Rename " + target} onClick={() => begin({kind:"rename", item}, target)}><Pencil size={15}/></button>
                  <button title="Duplicate" aria-label={"Duplicate " + target} onClick={() => begin({kind:"duplicate", item}, target.slice(0,73) + " copy")}><Copy size={15}/></button>
                </>}
                <button title="Export project JSON" aria-label={"Export " + target + " as JSON"}
                  onClick={() => download("json",p).catch(() => setError("Could not download the project. Try opening it and using Export."))}>
                  <Download size={15}/>
                </button>
                {inArchive
                  ? <button className={s.danger} title="Delete permanently" aria-label={"Delete " + target} onClick={() => begin({kind:"delete",item})}><Trash2 size={15}/></button>
                  : <button title="Archive" aria-label={"Archive " + target} onClick={() => commit({ type:"archive", target }, "Moved to Archive. You can restore it at any time.")}><Archive size={15}/></button>}
              </div>
            </div>
            {edit && "item" in edit && edit.kind !== "update" && edit.item === item && form()}
          </div>;
        })}
        {!rows.length && !saving && <div className={s.empty}><FolderOpen size={25}/><h3>
          {query ? "No matching projects" : inArchive ? "Archive is empty" : "No projects saved yet"}
        </h3><p>{query ? "Try a different name." : inArchive ? "Move a project here to keep it out of your active list." : "Save the current map to keep a copy in this browser."}</p></div>}
      </div>
    </>}
    <div className={s.footer}>
      {data && dashboard && <button className={s.plain} onClick={() => begin({kind:"profile"}, data.profile)}>
        <UserRound size={15}/><span>{data.profile || "Set display name"}</span><Pencil size={12}/>
      </button>}
      {error && <button onClick={() => { setLibrary(load()); navigate(tab); }}>Reload library</button>}
      <button onClick={onClose}>Back to editor</button>
    </div>
  </div>;
}

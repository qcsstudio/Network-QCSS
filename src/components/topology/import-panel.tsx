import { ArrowLeft, ArrowRight, FileText, Upload, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { exampleInput } from "@/lib/topology/example";
import { arrange } from "@/lib/topology/layout";
import { siteLayout } from "@/lib/topology/survey";
import { limits, readProject, validateProject, type Project } from "@/lib/topology/model";
import { parseCaptures, type CaptureReport } from "@/lib/topology/parse";
import s from "./studio.module.css";

const projectFile = (file: File) => /\.json$/i.test(file.name);
const projectText = (text: string) => /^\s*\{\s*["}]/.test(text);
type Preview = { project: Project; reports: CaptureReport[]; restored: boolean };

function inputError(files: File[], text: string) {
  if (files.length > 100) return "Choose up to 100 files at a time.";
  if (files.some(file => !/\.(txt|log|csv|json)$/i.test(file.name))) return "Use .txt, .log, .csv or .json files.";
  const project = files.some(projectFile) || projectText(text);
  const max = project?limits.projectBytes:limits.bytes;
  if (text.length > max || files.reduce((size, file) => size + file.size, 0) + new TextEncoder().encode(text).length > max) {
    return project ? "Project files must be 32 MiB or smaller." : "Files and pasted text together must be 2 MiB or smaller.";
  }
  if ((files.some(projectFile) && (files.length !== 1 || text.trim())) || (files.length && projectText(text))) {
    return "Open one JSON project separately from captures and CSV files.";
  }
  return "";
}

export async function readFile(file: File) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (!text.includes("\0")) return text;
  } catch { /* Report a readable file error without including capture contents. */ }
  throw new Error("Could not read " + file.name + ". Use a UTF-8 text file.");
}

export function ImportPanel({ apply, builder }: { apply: (project: Project) => void; builder:()=>void }) {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [text, setText] = useState("");
  const [hostname, setHostname] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [title, setTitle] = useState("");
  const restoring = files.some(projectFile) || projectText(text);

  useEffect(() => { heading.current?.focus(); }, [preview]);

  function addFiles(incoming: FileList | null) {
    if (busy || !incoming?.length) return;
    const next = [...files, ...Array.from(incoming)];
    const problem = inputError(next, text);
    setError(problem);
    if (!problem) setFiles(next);
  }

  async function review() {
    const problem = inputError(files, text);
    if (problem) return setError(problem);
    setBusy(true);
    setError("");
    try {
      const captures = await Promise.all(files.map(async file => ({
        name: file.name, text: await readFile(file),
        hostname: files.length === 1 && !text.trim() ? hostname : ""
      })));
      if (text.trim()) captures.unshift({ name: "Pasted text", text, hostname });
      if (restoring) {
        const project = readProject(captures[0].text);
        setTitle(project.title);
        setPreview({ project, reports: [], restored: true });
      } else {
        const { topology, reports } = parseCaptures(captures);
        const project = validateProject({ ...topology, title: "Imported network" });
        setTitle(project.title);
        const positions=project.devices.some(d=>d.site)?siteLayout(project):arrange(project,"layered");
        setPreview({ project: { ...project, ...positions }, reports, restored: false });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read these inputs. Check the file format.");
    } finally {
      setBusy(false);
    }
  }

  if (preview) {
    const { project, reports, restored } = preview;
    const ready = restored || project.devices.length > 0;
    return <div className={s.stack}>
      <h3 ref={heading} tabIndex={-1}>
        {project.devices.length} {project.devices.length === 1 ? "device" : "devices"} · {project.links.length} {project.links.length === 1 ? "link" : "links"}
      </h3>
      {ready && <label>Project name
        <input value={title} onChange={e => { setTitle(e.target.value); setError(""); }} maxLength={80} autoComplete="off" />
      </label>}
      {restored ? <p className={s.hint}>The saved positions and cable details will be restored.</p> :
        <div className={s.stack} style={{ maxHeight: "35dvh", overflowY: "auto", overflowWrap: "anywhere" }}>
          {reports.map(({ name, observations, warnings }, i) => <div className={s.result} key={i}>
            <strong>{name}</strong> · {observations} {observations === 1 ? "observation" : "observations"}
            {warnings.map(message => <p className={s.hint} key={message}>{message}</p>)}
          </div>)}
        </div>}
      {ready ? <p className={s.hint}>This map will replace the current diagram.{!restored && " Matching port pairs are combined. Check the suggested device roles after import."}</p> :
        <p role="alert" className={s.error}>No links found. Check the messages above and edit your input.</p>}
      {error && <p role="alert" className={s.error}>{error}</p>}
      <div className={s.row} style={{ justifyContent: "space-between" }}>
        <button type="button" onClick={() => { setPreview(undefined); setError(""); }}><ArrowLeft size={15} /> Back</button>
        <button type="button" className={s.primary} disabled={!ready || !title.trim()} onClick={() => {
          try { apply(validateProject({ ...project, title })); }
          catch (cause) { setError(cause instanceof Error ? cause.message : "Check the project name."); }
        }}>Build map <ArrowRight size={15} /></button>
      </div>
    </div>;
  }

  return <div className={s.stack} aria-busy={busy}>
    <button onClick={builder}>Guided builder · Sites, stencils and roles <ArrowRight size={15}/></button>
    <p className={s.hint}>Data stays in this tab. Remove passwords and keys before importing.</p>
    <div className={s.drop} data-drag={drag}
      onDragOver={e => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}>
      <input ref={picker} type="file" hidden multiple aria-label="Import files" accept=".txt,.log,.csv,.json"
        onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
      <button type="button" className={s.subtle} disabled={busy} onClick={() => picker.current?.click()}>
        <Upload size={16} /> Choose files
      </button>
      <p className={s.hint}>Drop up to 100 TXT, LOG or CSV files (2 MiB total) or one JSON project (32 MiB).</p>
    </div>
    {!!files.length && <div style={{ maxHeight: 140, overflowY: "auto" }} aria-live="polite">
      {files.map((file, i) => <div key={i} className={s.row} style={{ flexWrap: "nowrap" }}>
        <FileText size={15} /><span style={{ flex: 1, overflowWrap: "anywhere" }}>{file.name}</span>
        <button type="button" disabled={busy} aria-label={"Remove " + file.name}
          onClick={() => { setFiles(files.filter((_, j) => i !== j)); setError(""); }}><X size={14} /></button>
      </div>)}
    </div>}
    {!files.some(projectFile) && <>
      <div>
        <div className={s.row} style={{ justifyContent: "space-between", marginBottom: 6 }}>
          <label htmlFor={id}>Paste output or CSV</label>
          {!files.length && !text && <button type="button" className={s.subtle} onClick={() => { setText(exampleInput); setError(""); }}>Load example</button>}
          {text && <button type="button" disabled={busy} className={s.subtle} onClick={() => { setText(""); setError(""); }}>Clear text</button>}
        </div>
        <textarea id={id} value={text} rows={5} disabled={busy} onChange={e => { setText(e.target.value); setError(""); }}
          placeholder="CORE-01#show lldp neighbors" spellCheck={false} autoComplete="off" autoCapitalize="off" />
      </div>
      {!restoring && <>
        {(files.length < 2 || text.trim()) && <label>Local hostname (optional)
          <input value={hostname} maxLength={128} autoComplete="off" spellCheck={false} disabled={busy}
            onChange={e => { setHostname(e.target.value); setError(""); }} placeholder="For output without a device prompt" />
        </label>}
        <p className={s.hint}>Keep headers for Cisco CDP or LLDP summaries and details, or Junos and Arista LLDP summaries.
          {files.length > 0 && " For files without prompts, use the hostname as the file name."}
          <br />CSV header <code style={{ overflowWrap: "anywhere" }}>source,sourcePort,target,targetPort</code>
        </p>
      </>}
    </>}
    {error && <p role="alert" className={s.error} style={{ overflowWrap: "anywhere" }}>{error}</p>}
    <button type="button" className={s.primary} onClick={review} disabled={busy || (!files.length && !text.trim())}>
      {busy ? "Reading…" : "Review data"} <ArrowRight size={15} />
    </button>
  </div>;
}

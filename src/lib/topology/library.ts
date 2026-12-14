import { z } from "zod";
import { validateProject, type Project } from "./model.ts";

const key = "qcs-topology-library-v1";
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const workspace = z.object({
  profile: z.string().trim().max(48).regex(/^[^\p{Cc}\u202a-\u202e\u2066-\u2069]*$/u),
  entries: z.array(z.object({
    created: timestamp, updated: timestamp, archived: timestamp.nullable(),
    project: z.unknown().transform(validateProject),
  })),
});
type Workspace = z.infer<typeof workspace>;
export type Entry = Workspace["entries"][number];
export type Snapshot = Workspace & { source: string | null };
type StorageAPI = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type Operation =
  | { type: "profile"; name: string }
  | { type: "save" | "update"; project: Project }
  | { type: "rename" | "duplicate"; target: string; name: string }
  | { type: "archive" | "restore" | "delete"; target: string };

const normalize = (name: string) => name.trim().normalize("NFC").toLowerCase();
export function findEntry(entries: Entry[], name: string) {
  return entries.find(e => normalize(e.project.title) === normalize(name));
}

function getSource(storage: StorageAPI | undefined) {
  try {
    return (storage ?? window.localStorage).getItem(key);
  } catch {
    throw new Error("This browser blocks local storage. Use Export to download a project file instead.");
  }
}

export function readLibrary(storage?: StorageAPI): Snapshot {
  const source = getSource(storage);
  if (source === null) return { source, entries: [], profile: "" };
  try {
    const data = workspace.parse(JSON.parse(source));
    const titles = new Set(data.entries.map(e => normalize(e.project.title)));
    if (titles.size !== data.entries.length) throw new Error();
    return { ...data, source };
  } catch {
    throw new Error("This browser’s project library could not be read. Its contents have been left intact. You can still export the current map.");
  }
}

function change({ entries, profile }: Snapshot, action: Operation, now: number): Workspace {
  if (action.type === "profile") {
    const name = workspace.shape.profile.safeParse(action.name);
    if (!name.success) throw new Error("Use a display name of up to 48 characters.");
    return { entries, profile: name.data };
  }
  const item = findEntry(entries, "project" in action ? action.project.title : action.target);
  const taken = "name" in action ? findEntry(entries, action.name) : item;
  if (taken && (action.type === "duplicate" || action.type === "save" || (action.type === "rename" && item !== taken))) {
    throw new Error(taken.archived !== null
      ? "That name belongs to an archived project. Restore it or use another name."
      : "A project with this name already exists. Choose another name.");
  }
  if (action.type === "save") {
    const project = validateProject(action.project);
    return { entries: [{ created: now, updated: now, archived: null, project }, ...entries], profile };
  }
  const needsArchive = action.type === "restore" || action.type === "delete";
  if (!item || (item.archived !== null) !== needsArchive) throw new Error("This project is unavailable. Reload the library.");
  const others = entries.filter(e => e !== item);
  switch (action.type) {
    case "delete": return { entries: others, profile };
    case "archive": return { entries: [{ ...item, archived: now }, ...others], profile };
    case "restore": return { entries: [{ ...item, archived: null }, ...others], profile };
    case "update": {
      const project = validateProject(action.project);
      return { entries: [{ ...item, project, updated: now }, ...others], profile };
    }
    case "duplicate":
    case "rename": {
      const project = validateProject({ ...item.project, title: action.name });
      const copy = action.type === "duplicate";
      const entry = { ...item, project, created: copy ? now : item.created, updated: now };
      return { entries: [entry, ...(copy ? entries : others)], profile };
    }
  }
}

// Each edit replaces a single key. Check for a stale copy from another tab before writing.
export function commitLibrary(current: Snapshot, action: Operation, storage?: StorageAPI, now = Date.now()): Snapshot {
  const next = change(current, action, now);
  const source = next.entries.length || next.profile ? JSON.stringify(next) : null;
  if (getSource(storage) !== current.source) throw new Error("The library changed in another tab. Reload it before saving.");
  try {
    const target = storage ?? window.localStorage;
    if (source === null) target.removeItem(key);
    else target.setItem(key, source);
  } catch (error) {
    if (error instanceof Error && error.name === "QuotaExceededError") {
      throw new Error("Browser storage is full. Export a backup before removing any projects. Archiving keeps the data.");
    }
    throw new Error("Could not save to this browser. Your previous library is unchanged. Try exporting a project file.");
  }
  return { ...next, source };
}

export function monthlyTotals(entries: Entry[], now = new Date()) {
  const added = entries.filter(entry => {
    const date = new Date(entry.created);
    return entry.archived === null && date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear();
  });
  const devices = added.flatMap(e => e.project.devices);
  const sites = new Set(devices.map(device => normalize(device.site || "")).filter(Boolean));
  return { projects: added.length, devices: devices.length, sites: sites.size };
}

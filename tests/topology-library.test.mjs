import assert from "node:assert/strict";
import test from "node:test";
import { sample } from "../src/lib/topology/example.ts";
import { commitLibrary, findEntry, monthlyTotals, readLibrary } from "../src/lib/topology/library.ts";

function local(source = null) {
  return {
    getItem: () => source,
    setItem: (_, value) => { source = value; },
    removeItem: () => { source = null; },
  };
}
const save = { type: "save", project: sample };
const target = sample.title;

test("reading never saves and opt-in local saves retain only validated project fields", () => {
  const store = local();
  const before = readLibrary(store);
  assert.equal(store.getItem(), null);
  const project = structuredClone(sample);
  project.devices[0].transcript = "secret marker";
  project.raw = "secret marker";
  const after = commitLibrary(before, { type: "save", project }, store);
  assert.ok(!store.getItem().includes("secret marker"));
  assert.deepEqual(readLibrary(store), after);
  assert.deepEqual(after.entries[0].project, sample);
  assert.equal(findEntry(after.entries, "  " + target.toLowerCase()), after.entries[0]);
  assert.throws(() => commitLibrary(after, save, store), /already exists/);
  assert.throws(() => commitLibrary(after, { type: "update", project: { ...sample, links:[{}] } }, store));
  assert.deepEqual(readLibrary(store), after);
});

test("update, duplicate and rename preserve project identity and timestamps", () => {
  const store = local();
  let current = commitLibrary(readLibrary(store), save, store, 1);
  const edited = { ...sample, links: [] };
  current = commitLibrary(current, { type: "update", project: edited }, store, 2);
  assert.equal(current.entries[0].created, 1);
  assert.equal(current.entries[0].updated, 2);
  current = commitLibrary(current, { type: "duplicate", target, name: "Copy" }, store, 3);
  assert.throws(() => commitLibrary(current, { type:"rename", target, name:"copy" }, store));
  current = commitLibrary(current, { type: "rename", target, name: "Original" }, store, 4);
  assert.equal(current.entries.length, 2);
  assert.equal(findEntry(current.entries, "Copy").created, 3);
  assert.equal(findEntry(current.entries, "Original").created, 1);
  assert.deepEqual(findEntry(current.entries, "Original").project.links, []);
  assert.deepEqual(readLibrary(store), current);
});

test("only archived copies can be removed, no archive expiry and no silent overwrite", () => {
  const store = local();
  const apply = (type, at) => commitLibrary(readLibrary(store), { type, target }, store, at);
  commitLibrary(readLibrary(store), save, store, 1);
  assert.throws(() => apply("delete", 2));
  apply("archive", 3);
  assert.throws(() => commitLibrary(readLibrary(store), save, store), /archived/);
  assert.throws(() => commitLibrary(readLibrary(store), { ...save, type:"update" }, store));
  assert.deepEqual(apply("restore", Date.now()).entries[0].project, sample);
  apply("archive", Date.now());
  assert.equal(apply("delete", Date.now()).entries.length, 0);
  assert.equal(store.getItem(), null);
});

test("monthly activity counts active projects by creation month and distinct named sites", () => {
  const store = local();
  const now = new Date(2026, 11, 1);
  const project = structuredClone(sample);
  project.devices[0].site = "North";
  project.devices[1].site = "north";
  project.devices[2].site = "South";
  const older = commitLibrary(readLibrary(store), save, store, now.valueOf() - 1);
  const current = commitLibrary(older, { type:"save", project:{ ...project, title:"New" } }, store, now.valueOf());
  assert.deepEqual(monthlyTotals(current.entries, now), { projects:1, devices:sample.devices.length, sites:2 });
  const archived = commitLibrary(current, {type:"archive", target:"New"}, store);
  assert.deepEqual(monthlyTotals(archived.entries, now), { projects:0, devices:0, sites:0 });
});

test("storage rejection, damaged data, stale tabs and full storage leave the previous value intact", () => {
  assert.throws(() => readLibrary({getItem: () => {throw new Error();}}), /blocks local storage/);
  for (const raw of ["", "{}", '{"profile":"","entries":[{"project":null}]}']) {
    const damaged = local(raw);
    assert.throws(() => readLibrary(damaged), /left intact/);
    assert.equal(damaged.getItem(), raw);
  }
  const store = local(), before = readLibrary(store);
  const current = commitLibrary(before, {type:"profile", name:"Engineer"}, store);
  assert.throws(() => commitLibrary(before, save, store), /another tab/);
  const full = { ...store, setItem: () => { throw new DOMException("full", "QuotaExceededError"); } };
  assert.throws(() => commitLibrary(current, save, full), /storage is full/);
  assert.deepEqual(readLibrary(store), current);
  commitLibrary(current, {type:"profile", name:""}, store);
  assert.equal(store.getItem(), null);
});

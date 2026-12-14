import assert from "node:assert/strict";
import test from "node:test";
import {compareSurveys} from "../src/lib/topology/refresh.ts";

const node = (id,name,extra = {}) => ({id,name,model:"",ip:"",role:"switch",x:0,y:0,...extra});
const link = (source,target,sourcePort="Gi1",targetPort="Gi2",manual=false) => ({
  id:"l1",source,target,sourcePort,targetPort,protocol:manual?"Manual":"LLDP",evidence:manual?"manual":"single"
});
const project = (devices,links=[]) => ({title:"Site",devices,links});
const before = project([node("a","Kitchen",{serial:"abc",x:450,role:"core",stencil:"Rack 48"}),node("b","B")],[link("a","b")]);
const nodes = [node("a","B"),node("b","A",{serial:"ABC",ip:"192.0.2.2"})];

test("reversed IDs and equivalent ports preserve old presentation and fresh observed data",()=>{
  const after = project(nodes,[link("a","b","Gi2","GigabitEthernet1")]);
  const diff = compareSurveys(before,after);
  assert.equal(diff.matched,2);
  assert.equal(diff.renamed.length,1);
  assert.equal(diff.newLinks.length + diff.moved.length + diff.absent.length,0);
  assert.deepEqual(diff.merged.devices[1],{...nodes[1],name:"Kitchen",role:"core",x:450,stencil:"Rack 48"});
  assert.equal(nodes[1].name,"A");
});

test("contradictory hardware, duplicate serials and different sites prevent unsafe matches",()=>{
  const after = project([node("a","Kitchen",{serial:"new"}),node("b","B",{site:"Elsewhere"})]);
  const diff=compareSurveys(before,after);
  assert.equal(diff.matched,0);
  assert.equal(diff.conflicts.length,1);
  assert.equal(diff.missing.length,1);
  assert.equal(diff.added.length,2);
  assert.equal(compareSurveys(before,project([...nodes,node("c","C",{serial:"abc"})])).matched,1);
});

test("unseen links are omitted, unambiguous manual connections use fresh identities",()=>{
  assert.equal(compareSurveys(before,project(nodes)).absent.length,1);
  const old = project(before.devices,[link("a","b","Gi1","Gi2",true)]);
  const diff = compareSurveys(old,project(nodes));
  assert.equal(diff.kept,1);
  assert.deepEqual(diff.merged.links.map(l=>[l.source,l.target]),[["b","a"]]);
  const moved = compareSurveys(old,project(nodes,[link("a","b","Gi2","Gi99")]));
  assert.equal(moved.moved.length,1);
  assert.equal(moved.kept,0);
  assert.equal(compareSurveys(old,project(nodes.slice(0,1))).skipped.length,1);
});

test("name collisions from old labels block the merged copy",()=>{
  const diff=compareSurveys(before,project([...nodes,node("c","Kitchen")]));
  assert.equal(diff.merged,null);
  assert.ok(diff.error);
});

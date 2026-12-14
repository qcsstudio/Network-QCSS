import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCaptures } from "../src/lib/topology/parse.ts";
import { validateProject } from "../src/lib/topology/model.ts";
import { cableCsv } from "../src/lib/topology/exports.ts";
import { exampleInput, sample } from "../src/lib/topology/example.ts";

const cdp = "Device ID Local Intrfce Holdtme Capability Platform Port ID";
const lldp = "Device ID Local Intf Hold-time Capability Port ID";
const csv = "source,sourcePort,target,targetPort";
const paste = (text, hostname) => ({ text, hostname, name: "Pasted output" });

test("one cable per port pair across protocols, wrapped IDs, prompt changes and repeated observations", () => {
  const capture = [
    "CORE01#show cdp neighbors", cdp,
    "access01.lab.example", "Gig 1/0/1 175 S I C9200 Gig 0/1",
    "access01.lab.example Gig 1/0/2 155 S I C9200 Gig 0/2",
    "CORE01#show lldp neighbors", lldp,
    "access01 Gi1/0/1 120 B,R GigabitEthernet0/1",
    "ACCESS01>show lldp neighbors", lldp,
    "core01 Gi0/1 120 B, R Gi1/0/1",
    "Total entries displayed: 1"
  ].join("\r\n");
  const { topology, reports } = parseCaptures([paste(capture), paste(capture)]);
  assert.deepEqual(reports.map(r => r.observations), [4, 4]);
  assert.deepEqual(reports.flatMap(r => r.warnings), []);
  assert.equal(topology.devices.length, 2);
  assert.equal(topology.devices[0].role, "core");
  assert.equal(topology.devices[1].model, "C9200");
  assert.deepEqual(topology.links.map(l => [l.sourcePort, l.targetPort, l.protocol, l.evidence]), [
    ["Gi1/0/1", "Gi0/1", "Both", "reciprocal"],
    ["Gi1/0/2", "Gi0/2", "CDP", "single"]
  ]);
  validateProject({ title: "Lab", ...topology });
});

test("separates Cisco CDP and LLDP detail blocks and enriches device data", () => {
  const { topology, reports } = parseCaptures([paste([
    "SW1# show cdp neighbors detail",
    "Device ID: RTR1", "IP address: 192.0.2.2",
    "Platform: cisco ISR4431, Capabilities: Router",
    "Interface: TenGigabitEthernet1/1, Port ID (outgoing port): GigabitEthernet0/0",
    "RTR1# show lldp neighbors detail",
    "Local Intf: Gi0/0", "Chassis id: 0123.4567.89ab", "Port id: Te1/1",
    "Port Description: uplink", "System Name: sw1", "Management Addresses:", "IP: 192.0.2.1",
    "----------",
    "Chassis id: 0123.4567.89ac", "Port id: Et0",
    "Local Port id: Gi0/2", "System Name: FW01", "Management Address: 2001:db8::2"
  ].join("\n"))]);
  assert.deepEqual(reports[0].warnings, []);
  assert.deepEqual(topology.devices.map(d => [d.role, d.model, d.ip]), [
    ["switch", "", "192.0.2.1"], ["router", "cisco ISR4431", "192.0.2.2"], ["firewall", "", "2001:db8::2"]
  ]);
  assert.deepEqual(topology.links.map(l => l.evidence), ["reciprocal", "single"]);
});

test("Junos and EOS summary columns are interpreted in their respective order", () => {
  const { topology, reports } = parseCaptures([
    paste(["user@EX01> show lldp neighbors",
      "Local Interface Parent Interface Chassis Id Port info System Name",
      "ge-0/0/7 - 00:00:5e:00:53:11 Ethernet1/1 Spine1"].join("\n")),
    paste(["Spine1(config)#show lldp neighbors",
      "Port Neighbor Device ID Neighbor Port ID TTL",
      "Et1/1 ex01 ge-0/0/7 120", "Et1/2 AP-2 1/1 120"].join("\n"))
  ]);
  assert.deepEqual(reports.map(r => r.observations), [1, 2]);
  assert.equal(topology.links[0].evidence, "reciprocal");
  assert.equal(topology.devices[2].role, "wireless");
});

test("fallback names are explicit and superseded by prompts", () => {
  const text = [lldp, "AP1 Gi1/0/10 120 W eth0"].join("\n");
  const { topology, reports } = parseCaptures([
    paste(text), paste(text, "fallback"), { name: "SW1.log", text },
    paste("SW2#show lldp neighbors\n" + text, "wrong-host")
  ]);
  assert.deepEqual(reports.map(r => r.observations), [0, 1, 1, 1]);
  assert.match(reports[0].warnings[0], /hostname/);
  assert.match(reports[2].warnings[0], /file name/);
  assert.deepEqual(topology.devices.map(d => d.name), ["fallback", "AP1", "SW1", "SW2"]);
});

test("CSV describes manual cables, never independent confirmation of a discovery report", () => {
  const text = [csv + ",protocol,evidence",
    '"Core, East",Te0/1,Dist-01,Te0/2,LLDP,reciprocal',
    "Leaf,Gi0/2,Dist-01,Gi1/2,CDP,reciprocal",
    "Leaf,Gi0/3,Leaf,Gi1/5,CDP,single",
    '"unclosed,Gi0/3,Leaf,Gi1/5,CDP,single'].join("\n");
  const captures = [paste(text), paste(lldp + "\nLeaf Gi1/2 120 B Gi0/2", "Dist-01")];
  for (const list of [captures, [...captures].reverse()]) {
    const { topology, reports } = parseCaptures(list);
    assert.equal(topology.links.length, 2);
    assert.equal(topology.links.find(l => l.protocol === "CSV").evidence, "manual");
    assert.equal(topology.links.find(l => l.protocol === "LLDP").evidence, "single");
    assert.equal(reports.flatMap(r => r.warnings).length, 2);
    assert.ok(topology.devices.some(d => d.name === "Core, East"));
  }
});

test("short names never merge two distinct FQDNs", () => {
  const { topology, reports } = parseCaptures([paste([
    lldp, "sw1.example.net Gi0/1 120 B Gi1", "sw1.example.org Gi0/2 120 B Gi1", "sw1 Gi0/3 120 B Gi1"
  ].join("\n"), "Local")]);
  assert.equal(topology.devices.length, 4);
  assert.match(reports[0].warnings[0], /Ambiguous/);
});

test("the built-in example and exported cable CSV load without warnings", () => {
  const example = parseCaptures([paste(exampleInput)]);
  assert.equal(example.topology.devices.length, 3);
  assert.deepEqual(example.topology.links.map(l => l.evidence), ["reciprocal", "single"]);
  const result = parseCaptures([paste(cableCsv(sample))]);
  assert.equal(result.topology.devices.length, sample.devices.length);
  assert.equal(result.topology.links.length, sample.links.length);
  assert.deepEqual(result.reports[0].warnings, []);
  validateProject({ title: "Sample", ...result.topology });
});

test("CSV handles unknown ports, escaped quotes and explicit labels without confusing malformed rows", () => {
  const { topology, reports } = parseCaptures([paste([
    csv, '"Rack ""A""",,Switch (1),', "rack,Gi1/3,incomplete"
  ].join("\n"))]);
  assert.deepEqual(topology.devices.map(d => d.name), ['Rack "A"', "Switch (1)"]);
  assert.equal(topology.links[0].targetPort, "");
  assert.equal(reports[0].warnings.length, 1);
});

test("unsupported input, partial blocks and malformed rows give bounded reports without copying raw text", () => {
  const secret = "unrelated-private-value";
  const { topology, reports } = parseCaptures([
    paste(""), paste("password " + secret), paste("source,wrong,headers"),
    paste("SW#show lldp neighbors detail\nLocal Intf: Gi0/1\nPort id: Gi0/2"),
    paste([cdp, "garbage row " + secret, "n".repeat(1500), "Unknown Gi0/1 120 S C9300 Gi0/2"].join("\n"), "Sw1")
  ]);
  assert.deepEqual(topology, { devices: [], links: [] });
  assert.ok(reports.every(r => r.warnings.length && r.warnings.length <= 8));
  assert.ok(!JSON.stringify(reports).includes(secret));
});

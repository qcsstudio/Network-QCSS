import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCaptures } from "../src/lib/topology/parse.ts";
import { cableCsv } from "../src/lib/topology/exports.ts";
import { checkTopology, projectFile, readProject, validateProject } from "../src/lib/topology/model.ts";

const file = (name, lines, site = "") => ({name, text: lines.join("\n"), site});
const header = "Device ID Local Intf Hold-time Capability Port ID";
const check = topology => validateProject({ title: "Field survey", ...topology });

test("cable CSV round-trip preserves equal device names across sites, blank assignments and cable kinds", () => {
  const devices = ['HQ, "North"', "Branch", ""].map((site, i) => ({
    name: "SW1", id: "d" + i, role: "switch", model: "", ip: "", x: 0, y: 0, site
  }));
  const links = [
    { id: "a", source: "d0", target: "d1", sourcePort: "Gi1", targetPort: "Gi2", protocol: "LLDP", evidence: "reciprocal", kind: "WAN" },
    { id: "b", source: "d1", target: "d2", sourcePort: "Gi1", targetPort: "Gi2", protocol: "HA", evidence: "single", kind: "HA" },
    { id: "c", source: "d2", target: "d0", sourcePort: "Gi1", targetPort: "Gi2", protocol: "CSV", evidence: "manual" }
  ];
  const text = cableCsv(check({ devices, links }));
  const { topology, reports } = parseCaptures([{name: "cables.csv", text, site: "Input default"}]);
  check(topology);
  assert.deepEqual(reports[0].warnings, []);
  assert.deepEqual(topology.devices.map(d => [d.name, d.site ?? ""]), devices.map(d => [d.name, d.site]));
  assert.deepEqual(topology.links.map(l => l.kind), ["WAN", "HA", undefined]);
  assert.ok(topology.links.every(l => l.protocol === "CSV" && l.evidence === "manual"));
  assert.equal(cableCsv(topology), cableCsv({ devices, links: links.map(l => ({ ...l, protocol: "CSV", evidence: "manual" })) }));
});

test("CSV without site columns uses the capture site and preserves kind alongside CLI discovery", () => {
  const cable = file("a.csv", ["source,sourcePort,target,targetPort,kind", "SW1,Gi1,SW2,Gi2,Access"], "West");
  const discovery = file("b.txt", ["SW1#show lldp neighbors", header, "SW2 Gi1 120 B Gi2"], "West");
  for (const captures of [[cable, discovery], [discovery, cable]]) {
    const { topology } = parseCaptures(captures);
    assert.equal(topology.links.length, 1);
    assert.equal(topology.links[0].kind, "Access");
    assert.equal(topology.links[0].protocol, "LLDP");
    assert.ok(topology.devices.every(device => device.site === "West"));
  }
});

test("inventory-only captures produce devices, interfaces and bounded metadata without raw configurations", () => {
  const inputs = [
    file("switch.txt", ["hostname SW1", "Cisco IOS XE Software, Version 17.03", "Model number : C9300-24T",
      "System Serial Number : TEST01", "Base ethernet MAC Address : 00:00:5e:00:53:11",
      "interface GigabitEthernet1/0/1", " description East desk", " switchport access vlan 20",
      "!", "interface GigabitEthernet1/0/2", " description password: never-export",
      "!", "enable secret never-export", "SW1#show ip interface brief",
      "Gi1/0/1 unassigned YES unset up up", "Mgmt0 192.0.2.1 YES manual up up"], "Office"),
    file("pan.txt", ["admin@PA01(active)> show system info", "hostname: PA01", "ip-address: 192.0.2.10",
      "model: PA-440", "serial: PAN12345", "set network interface ethernet ethernet1/3 layer3 ip 192.0.2.19/24"]),
    file("junos.txt", ["admin@EX01> show version", "Hostname: EX01", "Model: ex4300-48p",
      "Junos: 20.4R3", "admin@EX01> show interfaces terse", "ge-0/0/2.0 up up inet 192.0.2.3/24"]),
    file("eos.txt", ["Leaf01# show version", "Arista DCS-7050SX3", "Serial number: TEST45"]),
    file("aos.txt", ["SW-A# show system", "Product Name : Aruba 6300M", "Serial Number : TEST-345"]),
    file("fgt.txt", ["Version: FortiGate-100F v7.2.1", "Serial-Number: TEST100", "Hostname: FW-A",
      "config system interface", 'edit "port1"', "set ip 192.0.2.13 255.255.255.0", "next", "end"])
  ];
  const { topology, reports } = parseCaptures(inputs);
  assert.deepEqual(reports.map(r => r.devices), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(topology.devices.map(d => d.vendor), ["Cisco", "Palo Alto", "Juniper", "Arista", "Aruba", "Fortinet"]);
  const [sw, pan, junos, eos, aruba, forti] = topology.devices;
  assert.deepEqual([sw.name, sw.model, sw.serial, sw.ip, sw.site], ["SW1", "C9300-24T", "TEST01", "192.0.2.1", "Office"]);
  assert.deepEqual(sw.interfaces[0], { name: "Gi1/0/1", vlan: "20", description: "East desk", status: "up" });
  assert.deepEqual([pan.ip, pan.interfaces[0].ip, junos.interfaces[0].ip, forti.interfaces[0].ip],
    ["192.0.2.10", "192.0.2.19", "192.0.2.3", "192.0.2.13"]);
  assert.equal(eos.model, "DCS-7050SX3");
  assert.equal(aruba.serial, "TEST-345");
  const project = check(topology);
  const saved = projectFile(project);
  assert.ok(!saved.includes("never-export"));
  assert.deepEqual(readProject(saved), project);
});

test("site-specific device identities and reciprocal observations link the right branches", () => {
  const { topology } = parseCaptures([
    file("north.txt", ["SW1#show lldp neighbors", header, "AP1 Gi1 120 W Et1"], "North"),
    file("south.txt", ["SW1#show lldp neighbors", header, "AP1 Gi1 120 W Et1"], "South"),
    file("a.txt", ["RTR1#show lldp neighbors", header, "RTR2 Gi1 120 R Gi2"], "North"),
    file("b.txt", ["RTR2#show lldp neighbors", header, "RTR1 Gi2 120 R Gi1"], "South")
  ]);
  assert.equal(topology.devices.length, 6);
  assert.deepEqual(topology.devices.filter(d => d.name === "SW1").map(d => d.site), ["North", "South"]);
  assert.equal(topology.links.length, 3);
  assert.equal(topology.links[2].evidence, "reciprocal");
  assert.deepEqual(topology.links[2].sources, ["a.txt:3", "b.txt:3"]);
  check(topology);
});

test("separate ambiguous same-name neighbors by chassis and report the conflict", () => {
  const { topology, reports } = parseCaptures([
    file("branch.log", ["R1#show lldp neighbors detail",
      "Local Intf: Gi1", "Chassis id: 00:00:5e:00:53:10", "Port id: Et1", "System name: Switch",
      "Local Intf: Gi2", "Chassis id: 00:00:5e:00:53:20", "Port id: Et1", "System name: Switch"])
  ]);
  assert.equal(topology.devices.length, 3);
  assert.match(reports[0].warnings.join(" "), /chassis/i);
  assert.notEqual(topology.links[0].target, topology.links[1].target);
  check(topology);
});

test("Aruba summary, PAN-style neighbor columns, Fortinet fields and EOS detail stay distinct", () => {
  const { topology, reports } = parseCaptures([
    file("a.txt", ["A#show lldp neighbor-info", "LOCAL-PORT CHASSIS-ID PORT-ID PORT-DESC SYS-NAME",
      "1/1/1 00:00:5e:00:53:12 Et1 uplink Switch12"]),
    file("b.txt", ["admin@B(active)> show lldp neighbors all",
      "Local Interface Neighbor Chassis ID Neighbor Port ID Neighbor System Name",
      "ethernet1/1 00:00:5e:00:53:13 Et1 Switch13"]),
    file("c.txt", ["C # diagnose lldprx neighbor summary", "port1: 1 neighbors.",
      "chassis_id: 00:00:5e:00:53:14", "port_id: Ethernet1", "system_name: Switch14"]),
    file("d.txt", ["D#show lldp neighbors detail", "Interface Ethernet4 detected 1 LLDP neighbors:",
      '- Chassis ID : "00:00:5e:00:53:15"', '- Port ID : "Ethernet1"', '- System Name: "Switch15"'])
  ]);
  assert.deepEqual(reports.map(r => r.observations), [1, 1, 1, 1]);
  assert.deepEqual(topology.links.map(l => l.sourcePort), ["1/1/1", "Et1/1", "port1", "Et4"]);
  check(topology);
});

test("logical HA requires both peers and explicit group settings in one site", () => {
  const peer = (name, site) => file(name + ".txt", ["hostname " + name, "config system ha",
    "set mode a-p", 'set group-name "Field"', "set group-id 12", 'set hbdev "ha1" 50', "end"], site);
  const inputs = [peer("FW1", "HQ"), peer("FW2", "HQ")];
  const { topology, reports } = parseCaptures(inputs);
  assert.equal(topology.links[0].kind, "HA");
  assert.equal(topology.links[0].evidence, "single");
  assert.match(reports[0].warnings.join(" "), /logical HA/);
  assert.equal(parseCaptures([inputs[0], peer("FW2", "Field")]).topology.links.length, 0);
  assert.equal(parseCaptures([...inputs, peer("FW3", "HQ")]).topology.links.length, 0);
  check(topology);
});

test("host correlation requires opt-in, a unique address and an unshared edge port", () => {
  const inputs = [file("edges.txt", ["SW#show mac address-table", "Vlan Mac Address Type Ports",
    "20 0011.2233.4455 DYNAMIC Gi1/0/1", "20 0011.2233.4466 DYNAMIC Gi1/0/2",
    "20 0011.2233.4467 DYNAMIC Gi1/0/2", "20 0011.2233.4477 DYNAMIC Po1",
    "20 0011.2233.4488 DYNAMIC Gi1/0/3", "SW#show ip arp", "Protocol Address Age (min) Hardware Addr Type Interface",
    "Internet 192.0.2.80 1 0011.2233.4455 ARPA Vlan20", "Internet 192.0.2.81 1 0011.2233.4466 ARPA Vlan20",
    "Internet 192.0.2.82 1 0011.2233.4477 ARPA Vlan20", "Internet 192.0.2.83 1 0011.2233.4488 ARPA Vlan20",
    "Internet 192.0.2.84 1 0011.2233.4488 ARPA Vlan20"], "Office")];
  assert.equal(parseCaptures(inputs).topology.links.length, 0);
  const { topology } = parseCaptures(inputs, { includeHosts: true });
  assert.equal(topology.links.length, 1);
  assert.equal(topology.links[0].protocol, "MAC/ARP");
  assert.equal(topology.devices[1].ip, "192.0.2.80");
  assert.deepEqual(topology.links[0].sources, ["edges.txt:3", "edges.txt:10"]);
  check(topology);
});

test("manual aliases share a physical port and CSV cannot claim reciprocal discovery", () => {
  const { topology } = parseCaptures([file("links.csv", [
    "source,sourcePort,target,targetPort", "Switch,Gi1/1,A,Et1", "Switch,Gi1/2,B,Et1"
  ])]);
  topology.links[1].sourcePort = "GigabitEthernet1/1";
  assert.equal(checkTopology(topology).shared.length, 2);
  topology.links[1].evidence = "reciprocal";
  assert.throws(() => check(topology));
});

test("full device models take precedence over CDP platform abbreviations in either input order", () => {
  const a = file("core.txt", ["CORE#show cdp neighbors",
    "Device ID Local Intrfce Holdtme Capability Platform Port ID", "Leaf Gi1 120 S C9200 Gi1"], "West");
  const b = file("leaf.txt", ["Leaf#show version", "Model number : C9200-48P",
    "Leaf#show cdp neighbors", "Device ID Local Intrfce Holdtme Capability Platform Port ID",
    "CORE Gi1 120 R C9500 Gi1"], "East");
  for (const list of [[a,b],[b,a]]) {
    const { topology, reports } = parseCaptures(list);
    assert.equal(topology.devices.find(d => d.name === "Leaf").model, "C9200-48P");
    assert.deepEqual(reports.flatMap(r => r.warnings), []);
  }
});

test("same-site captures with conflicting serials keep their respective links", () => {
  const capture = (serial, remote) => file(serial + ".txt", [
    "SW#show version", "System Serial Number : " + serial, "SW#show lldp neighbors",
    header, remote + " Gi1 120 W Et1"
  ]);
  const { topology, reports } = parseCaptures([capture("S0001", "AP1"), capture("S0002", "AP2")]);
  assert.notEqual(topology.links[0].source, topology.links[1].source);
  assert.match(reports[1].warnings.join(" "), /serial/);
  check(topology);
});

test("saved interface output retains labeled MAC addresses and a physical Junos interface over an index", () => {
  const { topology } = parseCaptures([
    file("xr.txt", ["RP/0/RP0/CPU0:XR1#show ipv4 interface brief", "Gi0/1/0/1 192.0.2.4 Up Up default"]),
    file("pan.txt", ["admin@PA1> show interface all", "ethernet1/1 16 1000/full/up 00:11:22:33:44:55"]),
    file("fgt.txt", ["FW1 # get system interface", "name: port1 mode: static ip: 192.0.2.6 255.255.255.0 status: up"]),
    file("aruba.txt", ["A1# show interface brief", "1/1/1 20 access 1GbT yes up"]),
    file("ex.txt", ["user@EX1> show lldp neighbors detail", "Local Interface : ge-0/0/1",
      "Local Port ID : 625", "Chassis ID : 00:00:5e:00:53:01", "Port ID : Gi1", "System name : SW2"])
  ]);
  assert.equal(topology.devices[0].interfaces[0].ip, "192.0.2.4");
  assert.equal(topology.devices[1].interfaces[0].mac, "00:11:22:33:44:55");
  assert.equal(topology.devices[2].interfaces[0].ip, "192.0.2.6");
  assert.equal(topology.devices[3].interfaces[0].vlan, "20");
  assert.equal(topology.links[0].sourcePort, "ge-0/0/1");
  check(topology);
});

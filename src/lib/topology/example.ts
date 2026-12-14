import type { Project, Role, Device, Cable } from "./model";

function node(id: string, name: string, role: Role, model: string, ip: string, x: number, y: number): Device {
  return { id, name, role, model, ip, x, y };
}
function cable(source: string, sourcePort: string, target: string, targetPort: string, single = false): Cable {
  return { id: source + "-" + target, source, sourcePort, target, targetPort,
    protocol: ["c1", "c2"].includes(source) && !single ? "CDP" : "LLDP",
    evidence: single ? "single" : "reciprocal" };
}

export const sample: Project = {
  title: "HQ Campus",
  devices: [
    node("r1", "WAN-RTR-01", "router", "Cisco ISR 4331", "192.0.2.1", 100, 60),
    node("f1", "EDGE-FW-01", "firewall", "FortiGate 200F", "10.0.0.1", 460, 60),
    node("r2", "WAN-RTR-02", "router", "Cisco ISR 4331", "192.0.2.2", 820, 60),
    node("c1", "CORE-SW-01", "core", "Catalyst 9500", "10.0.1.1", 220, 256),
    node("c2", "CORE-SW-02", "core", "Catalyst 9500", "10.0.1.2", 700, 256),
    node("a1", "ACC-SW-01", "switch", "Catalyst 9200", "10.0.2.11", 100, 452),
    node("a2", "ACC-SW-02", "switch", "Catalyst 9200", "10.0.2.12", 340, 452),
    node("w1", "LOBBY-AP", "wireless", "Aruba AP-515", "10.0.3.21", 580, 452),
    node("s1", "APP-SRV-01", "server", "PowerEdge R650", "10.0.4.10", 820, 452),
  ],
  links: [
    cable("r1", "Gi0/0", "f1", "wan1"), cable("f1", "wan2", "r2", "Gi0/0"),
    cable("f1", "port1", "c1", "Te1/1"), cable("f1", "port2", "c2", "Te1/1"),
    cable("c1", "Te1/2", "c2", "Te1/2"),
    cable("c1", "Gi1/1", "a1", "Gi0/1"), cable("c1", "Gi1/2", "a2", "Gi0/1"),
    cable("c2", "Gi1/1", "w1", "eth0", true), cable("c2", "Gi1/2", "s1", "eno1", true),
  ],
};

// The same nine devices and port pairs, in five rows for narrow displays.
const portraitPositions = [
  [-124,60], [0,232], [124,60], [-124,404], [124,404],
  [-176,576], [-76,748], [76,748], [176,576],
];
export const portraitSample: Project = {
  ...sample,
  devices: sample.devices.map((d,i)=>({...d,x:portraitPositions[i][0],y:portraitPositions[i][1]})),
};

export const exampleInput = `CORE-01#show cdp neighbors
Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID
ACCESS-01        Gig 1/0/1         141            S I     C9200     Gig 0/1
ACCESS-02        Gig 1/0/2         128            S I     C9200     Gig 0/1
ACCESS-01#show cdp neighbors
Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID
CORE-01          Gig 0/1           110            R S I   C9500     Gig 1/0/1`;

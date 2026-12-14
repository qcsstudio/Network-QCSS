import type { Device, Role, Topology } from "./model";
import { arrange } from "./layout";

export const tiers = ["WAN", "Perimeter", "Core", "Distribution", "Access", "Hosts"];
export const tierByRole: Record<Role,string> = {
  cloud:"WAN", router:"WAN", firewall:"Perimeter", core:"Core", switch:"Access",
  wireless:"Access", server:"Hosts", endpoint:"Hosts"
};
export const deviceTier = (d:Device) => d.tier || tierByRole[d.role];

export const rackProfiles:Record<string,{ports:number;rows:number;uplinks:number}> = {
  "Compact 8": {ports:8,rows:1,uplinks:2},
  "Compact 12": {ports:12,rows:2,uplinks:2},
  "Rack 24": {ports:24,rows:2,uplinks:4},
  "Rack 48": {ports:48,rows:2,uplinks:4},
  "Fibre 32": {ports:32,rows:2,uplinks:0},
};

export function suggestedStencil(d:Device) {
  const model = d.model.toLowerCase();
  if (/fortigate|pa-\d|palo alto|srx\d|firepower/.test(model)) return "firewall";
  if (/\b(?:aruba )?ap[- ]?\d|air-ap|c91\d\dax/.test(model)) return "wireless";
  if (/\b(?:isr|asr|mx|c8[23])[- ]?\d/.test(model)) return "router";
  if (/switch|catalyst|nexus|fortiswitch|procurve|(?:c9[23]|ex|qfx|ws-c|dcs-|n[3579]k)\d*/.test(model) || ["switch","core"].includes(d.role)) {
    const count = /(?:^|[-\s])(48|24|32|12|8)(?!\d)/.exec(model)?.[1];
    return Object.keys(rackProfiles).find(key=>key.endsWith(" "+count)) ?? (d.role==="core"?"core":"switch");
  }
  return d.role;
}

export function siteGroups(devices:Device[]) {
  const groups = new Map<string,Device[]>();
  for (const device of devices) {
    const key = device.site ?? "";
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(device);
  }
  return [...groups.entries()];
}

// Pack sites independently. Keep long groups within the coordinate range even for
// single-device sites imported from a project file. Links retain their original IDs.
export function siteLayout(map:Topology,mode:"tiers"|"layered"|"radial"="tiers") {
  const boxes = siteGroups(map.devices).map(([,group])=>{
    const ids = new Set(group.map(d=>d.id));
    const links = map.links.filter(l=>ids.has(l.source)&&ids.has(l.target));
    const devices = arrange({devices:group,links},mode==="radial"?"radial":"layered").devices;
    if (mode==="tiers") {
      const rows:Device[][]=[];
      for (const tier of [...new Set([...tiers,...devices.map(deviceTier)])]) {
        const row = devices.filter(d=>deviceTier(d)===tier).sort((a,b)=>a.x-b.x);
        const span = Math.max(6,Math.ceil(Math.sqrt(devices.length)));
        for(let i=0;i<row.length;i+=span) rows.push(row.slice(i,i+span));
      }
      const cols=Math.max(...rows.map(r=>r.length));
      rows.forEach((row,j)=>row.forEach((d,i)=>{
        d.x=(i+(cols-row.length)/2)*246;
        d.y=j*186;
      }));
    }
    const xs=devices.map(d=>d.x), ys=devices.map(d=>d.y);
    const left=Math.min(...xs), top=Math.min(...ys);
    return {devices,left,top,width:Math.max(...xs)-left+288,height:Math.max(...ys)-top+234};
  });
  let x=0, y=0, height=0;
  const wrap = Math.max(...boxes.map(b=>b.width),Math.sqrt(boxes.reduce((s,b)=>s+b.width*b.height,0)*2));
  const placed=new Map<string,Device>();
  boxes.forEach(box=>{
    if(x+box.width>wrap && boxes.length>3) {x=0;y+=height;height=0;}
    box.devices.forEach(d=>placed.set(d.id,{...d,x:d.x-box.left+x+120,y:d.y-box.top+y+110}));
    x+=box.width;
    height=Math.max(height,box.height);
  });
  return {devices:map.devices.map(d=>placed.get(d.id)!),links:map.links};
}

export const captureGuides: Record<string,string[]> = {
  "Cisco IOS / IOS XE":["show version","show ip interface brief","show lldp neighbors detail","show cdp neighbors detail","show mac address-table","show ip arp"],
  "Cisco NX-OS":["show version","show interface status","show lldp neighbors detail","show cdp neighbors detail","show mac address-table","show ip arp"],
  "Cisco IOS XR":["show version","show ipv4 interface brief","show lldp neighbors detail","show arp"],
  "Fortinet FortiGate":["get system status","get system interface","diagnose lldprx neighbor","get sys arp"],
  "Fortinet FortiSwitch":["get system status","get switch physical-port","get switch lldp neighbors-detail","get switch lldp neighbors-summary","diagnose switch mac-address list"],
  "Aruba CX":["show system","show version","show interface brief","show lldp neighbor-info","show mac-address-table","show arp"],
  "Aruba ProCurve":["show system","show version","show interfaces brief","show lldp info remote-device","show mac-address","show arp"],
  "Arista EOS":["show version","show interfaces status","show lldp neighbors","show mac address-table","show ip arp"],
  "Juniper Junos":["show version","show interfaces terse","show lldp neighbors","show ethernet-switching table","show arp no-resolve"],
  "Palo Alto PAN-OS":["show system info","show interface all","show lldp neighbors all","show mac all","show arp all"],
};

const captureExample = (name:string,model:string,serial:string,other:string,port:string,peer:string,ip:string) => ({
  name:name+".txt",hostname:name,vendor:"Cisco",
  text:[
    name+"#show version","Cisco IOS XE Software, Version 17.9.1","Model number : "+model,
    "System Serial Number : "+serial, name+"#show ip interface brief",
    "Interface              IP-Address      OK? Method Status                Protocol",
    "Vlan10                 "+ip+"      YES manual up                    up",name+"#show cdp neighbors",
    "Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID",
    other.padEnd(17)+port.padEnd(18)+"132            S I     "+(name==="HQ-CORE"?"C9200":"C9500")+"     "+peer,
  ].join("\n"),
});
export const surveyExample = [
  captureExample("HQ-CORE","C9500-24Y4C","DEMO1001","BRANCH-SW","Gig 1/0/1","Gig 0/1","192.0.2.10"),
  captureExample("BRANCH-SW","C9200-48P","DEMO1002","HQ-CORE","Gig 0/1","Gig 1/0/1","192.0.2.20"),
];

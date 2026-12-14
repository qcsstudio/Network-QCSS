import { roleNames, type Device, type Role } from "@/lib/topology/model";
import { rackProfiles, suggestedStencil } from "@/lib/topology/survey";

export function Equipment({device}:{device:Device}) {
  if (device.symbol) return <image href={device.symbol} width="92" height="64"/>;
  const profile=device.stencil||suggestedStencil(device);
  if (!Object.hasOwn(rackProfiles,profile)) {
    return <Hardware role={Object.hasOwn(roleNames,profile)?profile as Role:device.role}/>;
  }
  const {ports,rows,uplinks}=rackProfiles[profile];
  const gap=(uplinks?61:74)/(ports/rows);
  const front=device.role==="core"?"#414bac":"#096c6c";
  const top=device.role==="core"?"#8e9afd":"#65ceb9";
  return <>
    <path d="M2 24 14 11H90L78 24Z" fill={top}/>
    <path d="M78 24 90 11V34L78 48Z" fill="#24385e"/>
    <path d="M2 24H78V48H2Z" fill={front}/>
    <path d="M2 24H78L90 11M22 17H50" stroke="#e0f3ff" strokeWidth="1.2" fill="none"/>
    {Array.from({length:ports},(_,i)=><rect key={i} x={5+Math.floor(i/rows)*gap} y={rows===1?32:29+i%2*7} width={Math.min(6,gap-.55)} height={5} fill="#152943" stroke="#a6e6de" strokeWidth=".4"/>)}
    {Array.from({length:uplinks},(_,i)=><rect key={i} x={66+Math.floor(i/2)*5} y={29+i%2*7} width="4" height="5" fill="#bad1ed" stroke="#203858" strokeWidth=".6"/>)}
    <path d="M5 44h5m2 0h2m2 0h2" stroke="#88ffbb" strokeWidth="1.5"/>
  </>;
}

// The same small vector illustrations are embedded in the exported map.
function Rack({ teal = false, server = false }: { teal?: boolean; server?: boolean }) {
  const [light, top, face, side] = server ? ["#cacfeb","#909bca","#425280","#303c67"]
    : teal ? ["#96e5d5","#3cb7a3","#117771","#07545d"] : ["#b7b5ff","#7775f0","#4946b9","#352f91"];
  return <>
    {Array.from({ length: server ? 3 : 2 }, (_, row) => (
      <g key={row} transform={`translate(0 ${(server ? 1 - row : .5 - row) * 13 + 2})`}>
        <path fill={side} d="M4 23 67 26 88 14V29L67 41H4Z"/>
        <path fill={face} stroke={side} strokeWidth=".6" d="M4 26H67V41H4Z"/>
        <path fill={top} d="M4 26 25 14H88L67 26Z"/>
        <path d="M4 26 25 14H88M4 26H67L88 14" fill="none" stroke={light} strokeWidth="1.4"/>
        {server ? <>
          <rect x="9" y="30" width="40" height="7" rx="1.4" fill={side}/>
          {Array.from({length:10},(_,i)=><path key={i} d={`M${12+i*3.7} 31v5`} stroke={top} />)}
        </> : Array.from({length: 8}, (_, i) => (
          <g key={i} transform={`translate(${9+i*5.35} 30)`}>
            <rect width="4" height="7.2" fill={side} stroke={top} strokeWidth=".6" rx=".7"/>
            <path d="M.5 3.6h3" stroke={face}/><path d="M1 1h2" stroke={light} strokeWidth=".7"/>
          </g>
        ))}
        <circle cx="56" cy="33.5" r="1.6" fill="#99ffd6"/><circle cx="61" cy="33.5" r="1.6" fill={light}/>
        <path d="M72 31l11-6m-11 9 11-6" stroke={face} strokeWidth="1.5"/>
      </g>
    ))}
    {!server && <path d="M34 13h23l-2-2m2 2-8 2m5 2H30l8-2m-8 2 2 2" fill="none" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>}
  </>;
}

export function Hardware({role}: {role: Role}) {
  switch (role) {
    case "router": return <>
      <path fill="#1e53bf" d="M10 21v19a36 15 0 0 0 72 0V21Z"/>
      <path fill="#3276e3" d="M13 24v18q7 12 42 11V30Z"/>
      <path d="M10 34a36 15 0 0 0 72 0" fill="none" stroke="#153e94" strokeWidth="1.6"/>
      <ellipse cx="46" cy="21" rx="36" ry="15" stroke="#285dcd" fill="#5b9bfb"/>
      <path d="M10 21a36 15 0 0 0 72 0" fill="none" stroke="#a6d3ff" strokeWidth="1.4"/>
      <path d="m29 13 13 6-8 1m8-1-2-4m22 14-13-6 8-1m-8 1 2 4m-2-8 15-6-2 4m2-4h-9m-13 10-14 6 2-4m-2 4h9" fill="none" stroke="white" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"/>
      <circle cx="55" cy="42" r="1.5" fill="#9efbd6"/><circle cx="61" cy="41" r="1.5" fill="#bfe0ff"/>
    </>;
    case "firewall": return <>
      <path fill="#a63820" d="M15 15 30 6H79V46L64 55H15Z"/>
      <path fill="#ffaf76" d="M15 15 30 6H79L64 15Z"/>
      <path d="M15 15H64V55H15Z" fill="#f27842"/>
      <path d="M15 25h49M15 35h49M15 45h49M31 15v10m16-10v10M23 25v10m16-10v10m16-10v10M31 35v10m16-10v10M23 45v10m16-10v10m16-10v10" stroke="#ffd4ae" strokeWidth="1.5"/>
      <path d="M64 15V55M64 25l15-9M64 35l15-9M64 45l15-9" stroke="#e86334" strokeWidth="1.5"/>
      <path d="M31 15 46 6M47 15 62 6" stroke="#ffdab8" strokeWidth="1.5"/>
      <path d="M52 33q8-1 14-5 6 4 14 5v8q0 11-14 18-14-7-14-18Z" fill="#233c65" stroke="#fff" strokeWidth="2.3"/>
      <path d="m60 42 4 4 8-8" stroke="#fff" strokeWidth="2.8" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
    </>;
    case "core": return <Rack/>;
    case "switch": return <Rack teal/>;
    case "server": return <Rack server/>;
    case "wireless": return <>
      <path d="M12 36v7a34 13 0 0 0 68 0v-7" fill="#197b84"/>
      <ellipse cx="46" cy="36" rx="34" ry="13" fill="#82d6ce" stroke="#158488" strokeWidth="1.4"/>
      <ellipse cx="46" cy="35" rx="27" ry="9" fill="#c5f5ee"/>
      <path d="M27 14q19-17 38 0M33 21q13-12 26 0M39 28q7-7 14 0" fill="none" stroke="#07847d" strokeWidth="4.5" strokeLinecap="round"/>
      <circle cx="46" cy="35" r="3.2" fill="#087c72"/><path d="M42 52h8" stroke="#8afadb" strokeWidth="2.5" strokeLinecap="round"/>
    </>;
    case "cloud": return <path fill="#b5defc" stroke="#217acc" strokeWidth="2.5" d="M20 49a13 13 0 1 1 2-26A20 20 0 0 1 60 19a16 16 0 1 1 9 30Z"/>;
    case "endpoint": return <>
      <rect x="14" y="8" width="64" height="41" rx="4" fill="#334d78"/>
      <rect x="18" y="12" width="56" height="32" rx="1" fill="#8ac9f9"/>
      <path d="M40 49h12v6h10v3H30v-3h10Z" fill="#59729b"/>
    </>;
  }
}

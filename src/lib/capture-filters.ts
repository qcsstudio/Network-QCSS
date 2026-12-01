import { isIP } from "node:net";

export function buildCaptureFilters({ sourceIp, destinationIp, protocol, port }: {
  sourceIp: string;
  destinationIp: string;
  protocol: string;
  port?: number;
}) {
  const sourceFamily = isIP(sourceIp);
  const destinationFamily = isIP(destinationIp);
  if (sourceIp && (!sourceFamily || sourceIp.includes("%"))) throw new Error("Enter a valid source IP without a scope suffix.");
  if (destinationIp && (!destinationFamily || destinationIp.includes("%"))) throw new Error("Enter a valid destination IP without a scope suffix.");
  if (sourceFamily && destinationFamily && sourceFamily !== destinationFamily) throw new Error("Source and destination must use the same IP family.");
  if (!["tcp", "udp", "icmp", "ip"].includes(protocol)) throw new Error("Select TCP, UDP, ICMP, or Any IP.");
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Port must be 1–65535.");
  if (port !== undefined && protocol !== "tcp" && protocol !== "udp") throw new Error("A port requires TCP or UDP.");

  const family = sourceFamily || destinationFamily || 4;
  const ipField = family === 6 ? "ipv6" : "ip";
  const bpfProtocol = protocol === "ip" ? family === 6 ? "ip6" : "ip" : protocol === "icmp" && family === 6 ? "icmp6" : protocol;
  const bpfParts = [family === 6 ? "ip6" : "ip"];
  const displayParts = [ipField];

  if (protocol !== "ip") {
    bpfParts.push(bpfProtocol);
    displayParts.push(bpfProtocol === "icmp6" ? "icmpv6" : bpfProtocol);
  }
  if (sourceIp) {
    bpfParts.push(`src host ${sourceIp}`);
    displayParts.push(`${ipField}.src == ${sourceIp}`);
  }
  if (destinationIp) {
    bpfParts.push(`dst host ${destinationIp}`);
    displayParts.push(`${ipField}.dst == ${destinationIp}`);
  }
  if (port !== undefined) {
    bpfParts.push(`dst port ${port}`);
    displayParts.push(`${protocol}.dstport == ${port}`);
  }

  return {
    family,
    bpf: bpfParts.join(" and "),
    display: displayParts.join(" && "),
    acl: family === 4 ? `permit ${protocol} ${sourceIp ? `host ${sourceIp}` : "any"} ${destinationIp ? `host ${destinationIp}` : "any"}${port === undefined ? "" : ` eq ${port}`}` : undefined
  };
}

import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import ipaddr from "ipaddr.js";

export const propagationRecordTypes = { A: 1, AAAA: 28, CNAME: 5, MX: 15, NS: 2, TXT: 16 } as const;
type PropagationRecordType = keyof typeof propagationRecordTypes;
type DnsRecord = { name: string; data: string; ttl: number | null };
type DnsReply = { code: number; truncated: boolean; authenticated: boolean | null; records: DnsRecord[] };

const recordObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const ipv6UnicastSpace = ipaddr.IPv6.parse("2000::");
const ipv6DocumentationSpace = ipaddr.IPv6.parse("3fff::");

export function normalizePublicUnicast(address: string) {
  if (!isIP(address) || address.includes("%")) return null;
  const numeric = ipaddr.parse(address);
  if (numeric.range() !== "unicast" || (numeric instanceof ipaddr.IPv6 &&
    (!numeric.match(ipv6UnicastSpace, 3) || numeric.match(ipv6DocumentationSpace, 20)))) return null;
  return numeric.toString();
}

export function parsePublicPtrAddress(input: string) {
  const literal = input.trim();
  const bracketed = literal.startsWith("[") && literal.endsWith("]");
  const address = bracketed ? literal.slice(1, -1) : literal;
  const family = isIP(address);
  if (!family || address.includes("%") || (bracketed && family !== 6)) {
    throw new Error("Enter one public IPv4 or IPv6 address for reverse DNS lookup.");
  }
  const publicAddress = normalizePublicUnicast(address);
  if (!publicAddress) {
    throw new Error("Enter a public unicast IP address. Private, multicast and reserved addresses are not supported.");
  }
  return publicAddress;
}

export function parseUnderscoredDnsOwner(input: string) {
  const name = input.trim().replace(/\.$/, "");
  if (!name.includes("_") || /[\s/:\\#?@%]/.test(name)) return null;
  const ascii = domainToASCII(name).toLowerCase();
  const labels = ascii.split(".");
  const suffix = labels.at(-1) ?? "";
  const validLabel = /^_?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  if (ascii.length > 253 || labels.length < 2 || suffix.startsWith("_") ||
    ["local", "internal", "localhost"].includes(suffix) ||
    !labels.every(label => label.length <= 63 && validLabel.test(label))) return null;
  return ascii;
}

export function parseDnsJson(payload: unknown, type: number): DnsReply | null {
  const answer = recordObject(payload);
  if (typeof answer.Status !== "number" || !Number.isInteger(answer.Status) || answer.Status < 0) return null;
  if (answer.Answer !== undefined && !Array.isArray(answer.Answer)) return null;

  const records = [];
  if (answer.Status === 0 && Array.isArray(answer.Answer)) {
    for (const item of answer.Answer) {
      const { name, type: itemType, TTL, data } = recordObject(item);
      if (itemType !== type) continue;
      if (typeof name !== "string" || !name || typeof data !== "string" || !data) return null;
      const ttl = typeof TTL === "number" && Number.isInteger(TTL) && TTL >= 0 ? TTL : null;
      records.push({ name, data, ttl });
    }
  }
  return {
    code: answer.Status,
    truncated: answer.TC === true,
    authenticated: typeof answer.AD === "boolean" ? answer.AD : null,
    records,
  };
}

const wireStatus: Record<number, string> = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED" };

export function dnsReplyStatus(reply: DnsReply | null) {
  if (!reply) return "Resolver unavailable";
  if (reply.truncated) return "Truncated";
  if (reply.code === 0 && reply.records.length === 0) return "NODATA";
  return wireStatus[reply.code] ?? `RCODE ${reply.code}`;
}

function dnsOwner(name: string) {
  return name === "." ? name : name.trim().toLowerCase().replace(/\.$/, "");
}

function equivalentRdata(type: PropagationRecordType, data: string) {
  if (type === "NS" || type === "CNAME") return dnsOwner(data);
  if (type === "MX") {
    const match = data.trim().match(/^(\d+)\s+(.+)$/);
    if (match) return `${Number(match[1])} ${dnsOwner(match[2])}`;
  }
  if (type === "AAAA" && isIP(data) === 6) return new URL(`http://[${data}]`).hostname;
  return data;
}

export function compareDnsReplies(type: PropagationRecordType, replies: readonly { resolver: string; reply: DnsReply | null }[]) {
  const rows = replies.map(({ resolver, reply }) => {
    const outcome = dnsReplyStatus(reply);
    const records = reply?.records ?? [];
    const ttl = records.flatMap(record => record.ttl === null ? [] : [record.ttl]);
    return {
      resolver,
      outcome,
      answers: records.length ? records.map(record => record.data).join(", ") : "—",
      lowestTtl: ttl.length ? Math.min(...ttl) : "—",
      signature: JSON.stringify([...new Set(records.map(record => JSON.stringify([
        dnsOwner(record.name),
        equivalentRdata(type, record.data),
      ])))].sort()),
    };
  });
  const compared = rows.filter(row => ["NOERROR", "NODATA", "NXDOMAIN"].includes(row.outcome));
  const agreements = new Set(compared.map(row => row.outcome + row.signature)).size;
  let status: "ok" | "warning" | "error" = "warning";
  let finding = "No resolver returned a comparable DNS response.";
  if (compared.length < 2) {
    status = compared.length ? "warning" : "error";
    if (compared.length) finding = "Only one resolver returned a comparable DNS response. Agreement is unknown.";
  } else if (agreements > 1) {
    finding = "The checked resolvers returned different DNS outcomes or record sets.";
  } else if (compared[0].outcome !== "NOERROR") {
    finding = `Comparable resolvers returned ${compared[0].outcome}. No requested records were found.`;
  } else if (compared.length !== rows.length) {
    finding = "The comparable answers match. At least one resolver could not be compared.";
  } else {
    status = "ok";
    finding = "The requested record sets match across the checked resolvers.";
  }
  return { status, finding, rows: rows.map(({ resolver, outcome, answers, lowestTtl }) => ({ resolver, outcome, answers, lowestTtl })) };
}

export function parseDsRecords(records: readonly DnsRecord[]) {
  const digestLengths = new Map([[1, 40], [2, 64], [4, 96]]);
  return records.flatMap(({ name, data, ttl }) => {
    const pieces = data.trim().match(/^(\d{1,5})\s+(\d{1,3})\s+(\d{1,3})\s+([\da-f\s]+)$/i);
    if (!pieces) return [];
    const [, keyTag, algorithm, digestType, digestText] = pieces;
    const digest = digestText.replace(/\s/g, "").toUpperCase();
    const expectedLength = digestLengths.get(Number(digestType));
    if (Number(keyTag) > 65535 || Number(algorithm) > 255 || Number(digestType) > 255 || digest.length % 2 ||
      (expectedLength !== undefined && digest.length !== expectedLength)) return [];
    return [{ owner: name, keyTag: Number(keyTag), algorithm: Number(algorithm), digestType: Number(digestType), digest, ttl: ttl ?? "—" }];
  });
}

export function dnsErrorCode(error: unknown) {
  return String(recordObject(error).code ?? "");
}

export function dnsLookupFailure(code: string) {
  if (code === "ENOTFOUND") return "NXDOMAIN";
  if (code === "ENODATA") return "NODATA";
  if (code === "ESERVFAIL") return "SERVFAIL";
  if (code === "EREFUSED") return "REFUSED";
  if (code === "ETIMEOUT") return "Timeout";
  return "Resolver error";
}

export async function readDnsRecords<T>(request: Promise<T[]>) {
  try {
    const records = await request;
    return { records, outcome: records.length ? "NOERROR" : "NODATA" };
  } catch (error) {
    return { records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) };
  }
}

export function hasConclusiveDnsOutcome(outcome: string) {
  return outcome === "NOERROR" || outcome === "NODATA" || outcome === "NXDOMAIN";
}

function mailPolicyFields(parts: string[], separator: "=" | ":") {
  const fields = new Map<string, string[]>();
  for (const item of parts) {
    const part = item.trim();
    const boundary = part.indexOf(separator);
    const name = part.slice(0, boundary);
    const value = part.slice(boundary + 1).trim();
    if (boundary < 1 || !/^[a-z\d][a-z\d_.-]{0,31}$/i.test(name) || !value || /[^\x20-\x7e\t]/.test(value)) {
      return null;
    }
    const existing = fields.get(name);
    if (existing) existing.push(value);
    else fields.set(name, [value]);
  }
  return fields;
}

function classifyReportingDestination(value: string) {
  if (/\s|!|%(?![\da-f]{2})/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.hostname && !url.username && !url.password ? "HTTPS" : null;
    if (url.protocol === "mailto:") return /^[^@]+@[^@]+$/.test(url.pathname) ? "Email" : null;
    return "Unsupported scheme";
  } catch {
    return null;
  }
}

export function inspectMailTransportTxt(records: string[], version: "STSv1" | "TLSRPTv1") {
  const prefix = `v=${version}`;
  const matchingRecords = records.filter(record => record.split(";")[0].trim() === prefix);
  const [record] = matchingRecords;
  const failure = (finding: string) => ({ valid: false, finding, destinations: [] as { uri: string; transport: string }[] });
  if (!record) return failure(`No ${version} TXT record was returned.`);
  if (matchingRecords.length !== 1) return failure(`Multiple ${version} TXT records were returned. Publish one record at this owner.`);
  const variants = record.trim().replace(/;$/, "").split(";").slice(1);
  const fields = mailPolicyFields(variants, "=");
  if (!fields) return failure("The TXT record contains a malformed field.");

  if (version === "STSv1") {
    const id = fields.get("id")?.[0];
    return id && /^[a-z\d]{1,32}$/i.test(id)
      ? { valid: true, finding: `A valid STSv1 discovery id is present (${id}).`, destinations: [] }
      : failure("The STSv1 record needs an id of 1–32 letters or digits.");
  }

  const uriLists = fields.get("rua") ?? [];
  const uris = uriLists.flatMap(list => list.split(",").map(uri => uri.trim()));
  if (!uris.length) return failure("The TLS-RPT record needs a rua reporting destination.");
  const destinations: { uri: string; transport: string }[] = [];
  for (const uri of uris) {
    const transport = classifyReportingDestination(uri);
    if (!transport) return failure("The TLS-RPT record contains an invalid reporting URI.");
    destinations.push({ uri, transport });
  }
  const hasSupportedDestination = destinations.some(({ transport }) => transport !== "Unsupported scheme");
  return {
    valid: hasSupportedDestination,
    finding: hasSupportedDestination ? "A reporting destination is published." : "No mailto or HTTPS reporting destination was found.",
    destinations,
  };
}

function validMxPattern(pattern: string) {
  const hostname = pattern.replace(/^\*\./, "");
  const labels = hostname.split(".");
  return hostname.length <= 253 && labels.length > 1 && labels.every(label =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

export function inspectMtaStsPolicy(text: string) {
  const fields = mailPolicyFields(text.trim().split(/\r?\n/), ":");
  const version = fields?.get("version")?.[0];
  const mode = fields?.get("mode")?.[0];
  const age = fields?.get("max_age")?.[0] ?? "";
  const maxAgeSeconds = /^\d{1,10}$/.test(age) && Number(age) <= 31_557_600 ? Number(age) : null;
  const mxPatterns = fields?.get("mx") ?? [];
  const findings: string[] = [];
  if (!fields) findings.push("The policy file contains malformed or empty fields.");
  if (version !== "STSv1") findings.push("The policy version must be STSv1.");
  if (mode !== "enforce" && mode !== "testing" && mode !== "none") findings.push("Use enforce, testing, or none for the policy mode.");
  if (maxAgeSeconds === null) findings.push("Set max_age to an integer from 0 to 31557600 seconds.");
  if (mode !== "none" && !mxPatterns.length) findings.push("Publish at least one MX pattern for this mode.");
  if (mxPatterns.some(pattern => !validMxPattern(pattern))) findings.push("An MX pattern is not a valid hostname or leading wildcard.");
  return { valid: findings.length === 0, mode, maxAgeSeconds, mxPatterns, findings, version };
}

export function isNullMailExchange(exchange: string) {
  return exchange === "." || exchange === "";
}

export function inspectDkimRecords(records: readonly string[]) {
  const selected = records.filter(record => /(?:^|;)\s*(?:v\s*=\s*dkim1\s*(?:;|$)|p\s*=)/i.test(record));
  const keyRecord = selected[0];
  if (!keyRecord) return { status: "missing", selected } as const;
  if (selected.length !== 1) return { status: "multiple", selected } as const;
  const keyTags = [...keyRecord.matchAll(/(?:^|;)\s*p\s*=\s*([^;]*)/gi)];
  if (keyTags.length !== 1) return { status: "invalid", selected } as const;
  const key = keyTags[0][1].replace(/\s/g, "");
  if (!key) return { status: "revoked", selected } as const;
  const encoding = key.match(/^([a-z0-9+/]+)(={0,2})$/i);
  if (!encoding || encoding[1].length % 4 === 1 || (encoding[2].length > 0 && key.length % 4 !== 0)) {
    return { status: "invalid", selected } as const;
  }
  return { status: "published", selected } as const;
}

export function inspectDmarcRecords(records: readonly string[]) {
  const candidates = records.filter(record => /^v\s*=\s*DMARC1\s*(?:;|$)/.test(record.trim()));
  const tags: Record<string, string> = Object.create(null);
  const duplicateTags = new Set<string>();
  if (candidates.length === 1) {
    for (const part of candidates[0].split(";")) {
      const field = part.match(/^\s*([a-z]+)\s*=\s*(.*?)\s*$/i);
      if (!field) continue;
      const [, name, value] = field;
      const key = name.toLowerCase();
      if (Object.hasOwn(tags, key)) duplicateTags.add(key);
      else tags[key] = value;
    }
  }
  const policy = tags.p ?? "none";
  const testing = tags.t ?? "n";
  const legacyPct = tags.pct;
  const hasLegacySampling = legacyPct !== undefined && (/^\d{1,3}$/.test(legacyPct) ? Number(legacyPct) !== 100 : true);
  const valid = candidates.length === 1 && !duplicateTags.size &&
    ["none", "quarantine", "reject"].includes(policy) && ["y", "n"].includes(testing);
  const requestedTreatment = valid
    ? testing === "y" ? (policy === "reject" ? "quarantine" : "none") : policy
    : "undetermined";
  const warning = candidates.length > 1
    ? "Multiple DMARC TXT records were returned for the queried owner."
    : duplicateTags.size ? `Repeated DMARC tags: ${[...duplicateTags].join(", ")}.`
      : candidates.length === 1 && !valid ? "Review the published p= and t= values." : "";
  return {
    candidates,
    tags,
    valid,
    policy,
    testing,
    legacyPct,
    hasLegacySampling,
    requestedTreatment,
    warning,
    requestsEnforcement: valid && policy !== "none" && testing === "n" && !hasLegacySampling,
  };
}

const reportParser = new XMLParser({
  ignoreAttributes: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  parseTagValue: false,
  processEntities: false,
  removeNSPrefix: true,
  maxNestedTags: 24,
});

const xmlText = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function parseDmarcAggregateXml(xml: string) {
  if (!xml || xml.length > 512000) throw new Error("Paste a DMARC aggregate XML report no larger than 512,000 characters.");
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error("Paste well-formed DMARC aggregate XML without DTD or entity declarations.");
  }
  const root = recordObject(reportParser.parse(xml));
  const report = recordObject(root.feedback);
  const domain = xmlText(recordObject(report.policy_published).domain);
  if (Object.keys(root).length !== 1 || !domain || report.record === undefined) {
    throw new Error("The aggregate report must contain a feedback root, a policy domain, and at least one record.");
  }
  const entries = Array.isArray(report.record) ? report.record : [report.record];
  const rows = entries.map(entry => {
    const row = recordObject(recordObject(entry).row);
    const evaluation = recordObject(row.policy_evaluated);
    const sourceIp = xmlText(row.source_ip);
    const countText = xmlText(row.count);
    const count = Number(countText);
    if (!isIP(sourceIp) || !/^\d+$/.test(countText) || !Number.isSafeInteger(count)) {
      throw new Error("Every aggregate report row must have a source IP and a valid message count.");
    }
    const dkim = xmlText(evaluation.dkim).toLowerCase();
    const spf = xmlText(evaluation.spf).toLowerCase();
    return {
      sourceIp,
      count,
      disposition: xmlText(evaluation.disposition) || "Unknown",
      dkim: dkim === "pass" || dkim === "fail" ? dkim : "unknown",
      spf: spf === "pass" || spf === "fail" ? spf : "unknown",
    };
  });
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  if (!Number.isSafeInteger(total)) throw new Error("The aggregate message count is too large.");
  const failedBoth = rows.reduce((sum, row) => sum + (row.dkim === "fail" && row.spf === "fail" ? row.count : 0), 0);
  const incomplete = rows.reduce((sum, row) => sum + (
    row.dkim !== "pass" && row.spf !== "pass" && (row.dkim === "unknown" || row.spf === "unknown") ? row.count : 0
  ), 0);
  const reporter = xmlText(recordObject(report.report_metadata).org_name) || "Unknown reporter";
  return { reporter, domain, rows, total, failedBoth, incomplete };
}

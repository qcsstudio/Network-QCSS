import { randomInt } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { domainToASCII } from "node:url";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, noStoreHeaders, readJsonBody } from "@/lib/api";
import { getNetworkUtilityTool } from "@/lib/network-tools";
import {
  compareDnsReplies,
  dnsErrorCode,
  dnsLookupFailure,
  dnsReplyStatus,
  hasConclusiveDnsOutcome,
  inspectDkimRecords,
  inspectDmarcRecords,
  inspectMailTransportTxt,
  inspectMtaStsPolicy,
  isNullMailExchange,
  normalizePublicUnicast,
  parseDmarcAggregateXml,
  parseDnsJson,
  parseDsRecords,
  parsePublicPtrAddress,
  parseUnderscoredDnsOwner,
  propagationRecordTypes,
  readDnsRecords,
} from "@/lib/dns-mail-diagnostics";
import { rateLimit } from "@/lib/rate-limit";
import { requestContext } from "@/lib/security";
import { createEvent } from "@/lib/store";
import { formatAddress, parsePrefix } from "@/lib/toolkit/network-core";
import { generateVendorTaskScript } from "@/lib/vendor-task-scripts";
import { buildCaptureFilters } from "@/lib/capture-filters";
import { countCharacterPasswords } from "@/lib/password-search-space";
import { pinDiagnosticAddress, readPublicWeb, resolvePublicAddress, webToolUrl } from "@/lib/web-tool-http";
import {
  advertisesHttp3,
  assessCertificateDates,
  classifyDnsbl,
  inspectEnforcedCsp,
  interpretCors,
  interpretHsts,
  interpretSecurityTxt,
  isUtf8TextContentType,
  reviewFirewallText,
  robotsDirectives,
  socketToolHostInput
} from "@/lib/web-security-results";

export const runtime = "nodejs";

type DetailValue = string | number | boolean | string[] | Record<string, string | number | boolean>[];

type ToolDetail = {
  label: string;
  value: DetailValue;
};

type ToolResult = {
  tool: string;
  title: string;
  target: string;
  status: "ok" | "warning" | "error";
  summary: string;
  details: ToolDetail[];
  generatedAt: string;
};

const networkToolSchema = z.object({
  tool: z.string().trim().min(2).max(80),
  target: z.string().trim().max(500).default(""),
  port: z.number().int().min(1).max(65535).optional(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  sessionId: z.string().trim().max(200).optional().default(""),
  consent: z
    .object({
      necessary: z.boolean().default(true),
      analytics: z.boolean().default(false),
      marketing: z.boolean().default(false),
      personalization: z.boolean().default(false),
      contact: z.boolean().optional()
    })
    .default({
      necessary: true,
      analytics: false,
      marketing: false,
      personalization: false
    })
});

function result(input: Omit<ToolResult, "generatedAt">): ToolResult {
  return { ...input, generatedAt: new Date().toISOString() };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unable to run this network tool.";
}

function ipv4Parts(ip: string) {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return parts;
}

function isPrivateIpv4(ip: string) {
  const parts = ipv4Parts(ip);
  if (!parts) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 2) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

function isPrivateIpv6(ip: string) {
  const value = ip.toLowerCase();
  if (value === "::" || value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value.startsWith("fc") || value.startsWith("fd") || /^fe[89ab]/.test(value)) return true;
  if (value.startsWith("::ffff:")) {
    return isPrivateIpv4(value.replace("::ffff:", ""));
  }
  return false;
}

function isPrivateIp(ip: string) {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true;
}

function normalizeHostname(input: string, options: { allowUrl?: boolean } = {}) {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Enter a public domain, hostname, IP address, or URL.");

  let hostname = "";
  if (options.allowUrl || /^https?:\/\//i.test(trimmed)) {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP and HTTPS URLs are supported.");
    hostname = url.hostname;
  } else {
    hostname = new URL(`http://${trimmed}`).hostname;
  }

  const ascii = domainToASCII(hostname.replace(/\.$/, "").toLowerCase());
  if (!ascii) throw new Error("Enter a valid public hostname.");
  if (ascii === "localhost" || ascii.endsWith(".localhost") || ascii.endsWith(".local") || ascii.endsWith(".internal")) {
    throw new Error("Internal and localhost targets are not supported.");
  }

  if (net.isIP(ascii)) {
    if (isPrivateIp(ascii)) throw new Error("Private, loopback, multicast, and reserved IP targets are blocked.");
    return ascii;
  }

  const labels = ascii.split(".");
  const valid = labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if (!valid || ascii.length > 253) throw new Error("Enter a valid public domain name.");
  return ascii;
}

async function assertPublicResolvedHost(hostname: string) {
  if (net.isIP(hostname)) return;
  const records = await dns.lookup(hostname, { all: true, verbatim: false });
  if (!records.length) throw new Error("The hostname did not resolve to an IP address.");
  if (records.some((record) => isPrivateIp(record.address))) {
    throw new Error("This hostname resolves to a private or reserved IP range and is blocked.");
  }
}

function settledValues<T>(records: PromiseSettledResult<T>) {
  return records.status === "fulfilled" ? records.value : [];
}

function flattenTxt(records: string[][]) {
  return records.map((record) => record.join(""));
}

function intToIpv4(value: number) {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

function ipv4ToInt(parts: number[]) {
  return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
}

function textParam(params: Record<string, string | number | boolean>, key: string, fallback = "") {
  const value = params[key];
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" ? value.trim() : fallback;
}

function validateDnsPrefix(value: string, label: string) {
  const trimmed = value.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || trimmed.length > 190) throw new Error(`Enter a valid ${label}.`);
  const valid = trimmed.split(".").every((part) => /^_?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  if (!valid) throw new Error(`Enter a valid ${label}.`);
  return trimmed;
}

function parseTagRecord(record = "") {
  return Object.fromEntries(
    record
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [key, ...value] = part.split("=");
        return [key.toLowerCase(), value.join("=").trim()];
      })
  );
}

async function fetchWithTimeout(url: URL, init: RequestInit = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "user-agent": "QuantumCrafters-Network-Tool/1.0",
        ...init.headers
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function checkTcpPort(host: string, checkedPort: number, timeoutMs = 5000, pinned?: ReturnType<typeof pinDiagnosticAddress>) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port: checkedPort, timeout: timeoutMs, ...pinned });
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

async function fetchJson(url: string, timeoutMs = 9000) {
  const response = await fetchWithTimeout(new URL(url), { method: "GET" }, timeoutMs);
  if (!response.ok) throw new Error(`Remote data source returned HTTP ${response.status}.`);
  return response.json() as Promise<unknown>;
}

function normalizeAsn(input: string) {
  const match = input.trim().toUpperCase().match(/^(?:AS)?(\d{1,10})$/);
  const number = Number(match?.[1]);
  if (!match || number < 1 || number > 4_294_967_295) throw new Error("Enter a nonzero 32-bit ASN such as AS15169 or 15169.");
  return `AS${number}`;
}

function parseIpv4Cidr(input: string) {
  const match = /^(\S+)\/(0|[1-9]\d?)$/.exec(input.trim());
  if (!match || net.isIP(match[1]) !== 4 || Number(match[2]) > 32) throw new Error("Enter IPv4 CIDR notation such as 192.168.10.0/24.");
  const parts = match[1].split(".").map(Number);
  const prefix = Number(match[2]);
  const ip = ipv4ToInt(parts);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const wildcard = (~mask) >>> 0;
  const start = (ip & mask) >>> 0;
  const end = (start | wildcard) >>> 0;
  const network = intToIpv4(start);
  return { input: input.trim(), canonical: `${network}/${prefix}`, prefix, start, end, network, broadcast: intToIpv4(end), mask: intToIpv4(mask), wildcard: intToIpv4(wildcard) };
}

function parseCidrList(input: string) {
  const cidrs = input
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (!cidrs.length) throw new Error("Enter at least one IPv4 CIDR range.");
  if (cidrs.length > 200) throw new Error("Enter at most 200 IPv4 CIDR ranges per check.");
  return cidrs.map(parseIpv4Cidr);
}

function ipv4InRange(ip: string, cidr: string) {
  const parts = ipv4Parts(ip);
  if (!parts) throw new Error("Enter a valid IPv4 address.");
  const value = ipv4ToInt(parts);
  const range = parseIpv4Cidr(cidr);
  return value >= range.start && value <= range.end;
}

function rangeToCidrs(start: number, end: number) {
  const output: string[] = [];
  let current = start;
  while (current <= end) {
    let prefix = 32;
    while (prefix > 0) {
      const candidatePrefix = prefix - 1;
      const size = 2 ** (32 - candidatePrefix);
      if (current % size !== 0 || current + size - 1 > end) break;
      prefix = candidatePrefix;
    }
    output.push(`${intToIpv4(current)}/${prefix}`);
    current += 2 ** (32 - prefix);
  }
  return output;
}

function parseIpv6Cidr(input: string) {
  const candidate = input.trim();
  if (net.isIP(candidate.split("/")[0]) !== 6) throw new Error("Enter IPv6 CIDR notation such as 2001:db8:100::/48.");
  return parsePrefix(candidate);
}

function textLines(input: string) {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .slice(0, 500);
}

function addressEvidence(records: { address: string; ttl: number }[]) {
  return records.map(({ address, ttl }) => ({ address, ttlSeconds: ttl }));
}

function emptyDnsEvidence(outcome: string) {
  return hasConclusiveDnsOutcome(outcome) ? "No records returned" : `Lookup unavailable (${outcome})`;
}

async function runDnsLookup(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const [a, aaaa, mx, ns, txt] = await Promise.all([
    readDnsRecords(dns.resolve4(host, { ttl: true })),
    readDnsRecords(dns.resolve6(host, { ttl: true })),
    readDnsRecords(dns.resolveMx(host)),
    readDnsRecords(dns.resolveNs(host)),
    readDnsRecords(dns.resolveTxt(host)),
  ]);

  const mxRecords = mx.records
    .sort((left, right) => left.priority - right.priority)
    .map((record) => `${record.priority} ${record.exchange || "."}`);
  const outcomes = [
    { recordType: "A", outcome: a.outcome },
    { recordType: "AAAA", outcome: aaaa.outcome },
    { recordType: "MX", outcome: mx.outcome },
    { recordType: "NS", outcome: ns.outcome },
    { recordType: "TXT", outcome: txt.outcome },
  ];
  const unavailable = outcomes.filter(({ outcome }) => !hasConclusiveDnsOutcome(outcome)).length;
  const total = a.records.length + aaaa.records.length + mx.records.length + ns.records.length + txt.records.length;
  const summary = unavailable === outcomes.length
    ? `The DNS lookups for ${host} did not return usable results.`
    : unavailable
      ? `The resolver returned ${total} records for ${host}. ${unavailable} of ${outcomes.length} record types could not be checked.`
      : `The resolver returned ${total} records for ${host} across the five queried record types.`;

  return result({
    tool,
    title,
    target: host,
    status: unavailable === outcomes.length ? "error" : unavailable || !total ? "warning" : "ok",
    summary,
    details: [
      { label: "Resolver outcomes", value: outcomes },
      { label: "A records", value: a.records.length ? addressEvidence(a.records) : emptyDnsEvidence(a.outcome) },
      { label: "AAAA records", value: aaaa.records.length ? addressEvidence(aaaa.records) : emptyDnsEvidence(aaaa.outcome) },
      { label: "MX records", value: mxRecords.length ? mxRecords : emptyDnsEvidence(mx.outcome) },
      { label: "NS records", value: ns.records.length ? ns.records : emptyDnsEvidence(ns.outcome) },
      { label: "TXT records", value: txt.records.length ? flattenTxt(txt.records).slice(0, 10) : emptyDnsEvidence(txt.outcome) },
    ]
  });
}

async function runDnsRecordLookup(tool: string, title: string, input: string, recordType: "A" | "AAAA" | "CNAME" | "NS" | "TXT"): Promise<ToolResult> {
  const dnsOwner = recordType === "CNAME" || recordType === "TXT" ? parseUnderscoredDnsOwner(input) : null;
  const host = dnsOwner ?? normalizeHostname(input);
  const lookup =
    recordType === "A"
      ? await readDnsRecords(dns.resolve4(host, { ttl: true }).then(addressEvidence))
      : recordType === "AAAA"
        ? await readDnsRecords(dns.resolve6(host, { ttl: true }).then(addressEvidence))
        : recordType === "CNAME"
          ? await readDnsRecords(dns.resolveCname(host))
          : recordType === "NS"
            ? await readDnsRecords(dns.resolveNs(host))
            : await readDnsRecords(dns.resolveTxt(host).then(flattenTxt));
  const { records, outcome } = lookup;
  const conclusive = hasConclusiveDnsOutcome(outcome);

  return result({
    tool,
    title,
    target: host,
    status: records.length ? "ok" : conclusive ? "warning" : "error",
    summary: records.length
      ? `The resolver returned ${records.length} ${recordType} record(s) for ${host}.`
      : `The ${recordType} lookup for ${host} returned ${outcome}.`,
    details: [
      { label: "Resolver outcome", value: outcome },
      { label: `${recordType} records`, value: records.length ? records.slice(0, 20) : emptyDnsEvidence(outcome) },
      {
        label: "Operational note",
        value:
          recordType === "CNAME"
            ? "Confirm the canonical target is expected for your CDN, SaaS, cloud, or migration path."
            : recordType === "TXT"
              ? "Review TXT records for email security, domain verification, and stale ownership proofs."
              : "Compare the result with the intended service, provider, and change record."
      }
    ]
  });
}

async function runSoaLookup(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const { records, outcome } = await readDnsRecords(dns.resolveSoa(host).then(record => [record]));
  const [record] = records;

  return result({
    tool,
    title,
    target: host,
    status: record ? "ok" : hasConclusiveDnsOutcome(outcome) ? "warning" : "error",
    summary: record ? `The resolver returned SOA serial ${record.serial} for ${host}.` : `The SOA lookup for ${host} returned ${outcome}.`,
    details: [
      { label: "Resolver outcome", value: outcome },
      {
        label: "SOA record",
        value: record
          ? [
              {
                nsname: record.nsname,
                hostmaster: record.hostmaster,
                serial: record.serial,
                refresh: record.refresh,
                retry: record.retry,
                expire: record.expire,
                minttl: record.minttl
              }
            ]
          : emptyDnsEvidence(outcome)
      },
      { label: "Operational note", value: "Timer values are in seconds. SOA MINIMUM is used with the SOA TTL for negative caching." }
    ]
  });
}

async function runSrvLookup(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const service = validateDnsPrefix(textParam(params, "service", "_sip"), "service name");
  if (!service.startsWith("_") || service.includes(".") || service.length > 63) {
    throw new Error("Enter one service label beginning with an underscore, such as _sip.");
  }
  const protocol = textParam(params, "protocol", "_tcp");
  if (protocol !== "_tcp" && protocol !== "_udp") throw new Error("Choose TCP or UDP for the SRV protocol.");
  const domain = normalizeHostname(textParam(params, "domain"));
  const lookupName = `${service}.${protocol}.${domain}`;
  if (net.isIP(domain) || lookupName.length > 253) throw new Error("Enter a domain that forms a valid SRV owner name.");
  const { records, outcome } = await readDnsRecords(dns.resolveSrv(lookupName));
  const rootTargets = records.filter(({ name }) => name === "." || !name).length;
  const observation = !records.length ? `The SRV lookup for ${lookupName} returned ${outcome}.`
    : rootTargets && records.length === 1 ? "The SRV record uses the root target, which declares the service unavailable."
      : rootTargets ? "The SRV answer mixes a root target with other records. Review the published configuration."
        : `The resolver returned ${records.length} SRV record(s) for ${lookupName}.`;

  return result({
    tool,
    title,
    target: lookupName,
    status: !hasConclusiveDnsOutcome(outcome) ? "error" : records.length && !rootTargets ? "ok" : "warning",
    summary: observation,
    details: [
      { label: "Resolver outcome", value: outcome },
      {
        label: "SRV records",
        value: records.length
          ? records
              .sort((left, right) => left.priority - right.priority)
              .map((record) => ({
                priority: record.priority,
                weight: record.weight,
                port: record.port,
                name: record.name || "."
              }))
          : emptyDnsEvidence(outcome)
      },
      { label: "Verification scope", value: "Rows are grouped by priority. Clients choose among equal priorities using the relative weights. This lookup does not connect to targets." },
    ]
  });
}

async function runDnssecDsCheck(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const reply = await readDnsJson("https://dns.google/resolve", host, 43);
  const outcome = dnsReplyStatus(reply);
  const rows = reply?.truncated ? [] : parseDsRecords(reply?.records ?? []);
  const parsedAll = rows.length > 0 && rows.length === reply?.records.length;
  const noRecord = outcome === "NODATA" || outcome === "NXDOMAIN";

  return result({
    tool,
    title,
    target: host,
    status: parsedAll ? "ok" : noRecord || rows.length ? "warning" : "error",
    summary: rows.length
      ? `Google Public DNS returned ${rows.length} readable DS record(s) for ${host}.`
      : noRecord
        ? `Google Public DNS returned ${outcome} for the DS query for ${host}.`
        : `The DS lookup for ${host} did not return a usable answer.`,
    details: [
      { label: "Resolver outcome", value: outcome },
      { label: "DS records", value: rows.length ? rows : "No readable DS records" },
      { label: "Resolver AD flag", value: reply?.authenticated ?? "Not reported" },
      {
        label: "Verification scope",
        value: "This lookup inspects parent-side DS responses. Verify the active DNSKEY and full authentication chain separately."
      }
    ]
  });
}

async function runMxLookup(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const lookup = await dns
    .resolveMx(host)
    .then((items) => ({ records: items.sort((left, right) => left.priority - right.priority), outcome: items.length ? "NOERROR" : "NODATA" }))
    .catch((error: unknown) => ({ records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) }));
  const { records, outcome } = lookup;
  const emptyExchanges = records.filter(record => isNullMailExchange(record.exchange));
  const nullMx = records.length === 1 && emptyExchanges[0]?.priority === 0;
  const badMxSet = !nullMx && emptyExchanges.length > 0;
  const queryFailed = !["NOERROR", "NODATA", "NXDOMAIN"].includes(outcome);

  return result({
    tool,
    title,
    target: host,
    status: queryFailed ? "error" : records.length === 0 || badMxSet ? "warning" : "ok",
    summary: nullMx
      ? `${host} publishes a null MX and declares that it accepts no email.`
      : badMxSet
        ? `${host} returned an invalid null MX configuration.`
        : records.length
          ? `${host} has ${records.length} MX record(s) in preference order.`
          : `The MX lookup for ${host} returned ${outcome}.`,
    details: [
      { label: "Resolver outcome", value: outcome },
      {
        label: "Mail exchangers",
        value: records.length
          ? records.map((record) => ({ priority: record.priority, exchange: record.exchange || "." }))
          : "No MX records returned"
      },
      { label: "Delivery note", value: outcome === "NODATA"
        ? "SMTP may fall back to the domain’s address records when there is no MX. This lookup does not verify delivery."
        : "This lookup shows DNS records only. An ordinary MX record does not prove that mail is accepted." },
    ]
  });
}

async function runSpfDmarc(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const [txt, dmarcTxt] = await Promise.allSettled([dns.resolveTxt(host), dns.resolveTxt(`_dmarc.${host}`)]);
  const spf = flattenTxt(settledValues(txt)).filter(record => /^v=spf1(?:\s|$)/i.test(record));
  const dmarc = inspectDmarcRecords(flattenTxt(settledValues(dmarcTxt)));
  const spfOutcome = txt.status === "fulfilled" ? "NOERROR" : dnsLookupFailure(dnsErrorCode(txt.reason));
  const dmarcOutcome = dmarcTxt.status === "fulfilled" ? "NOERROR" : dnsLookupFailure(dnsErrorCode(dmarcTxt.reason));
  const status = spf.length === 1 && dmarc.requestsEnforcement ? "ok" : spf.length || dmarc.candidates.length ? "warning" : "error";

  return result({
    tool,
    title,
    target: host,
    status,
    summary: `Found ${spf.length} SPF and ${dmarc.candidates.length} DMARC candidate record(s) for ${host}.`,
    details: [
      { label: "TXT resolver outcomes", value: [{ spf: spfOutcome, dmarc: dmarcOutcome }] },
      { label: "SPF records", value: spf.length ? spf : "None returned" },
      { label: "SPF observation", value: spf.length > 1 ? "Multiple SPF records were returned. Publish one SPF record for this owner." : "This check does not evaluate SPF mechanisms against a sending IP." },
      { label: "DMARC records", value: dmarc.candidates.length ? dmarc.candidates : "None returned at the queried owner" },
      { label: "Requested DMARC treatment", value: dmarc.requestedTreatment },
      { label: "DMARC observation", value: dmarc.warning || (
        dmarc.hasLegacySampling
          ? "A legacy pct= value was published. Receiver treatment may vary."
          : "The lookup checks the exact DNS owner. Verify policy discovery and message alignment separately."
      ) },
    ]
  });
}

async function runDkimCheck(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const selector = validateDnsPrefix(textParam(params, "selector", "default"), "DKIM selector");
  const domain = normalizeHostname(textParam(params, "domain"));
  const lookupName = `${selector}._domainkey.${domain}`;
  const lookup = await dns.resolveTxt(lookupName)
    .then(records => ({ records: flattenTxt(records), outcome: records.length ? "NOERROR" : "NODATA" }))
    .catch((error: unknown) => ({ records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) }));
  const { status, selected } = inspectDkimRecords(lookup.records);
  const findings = {
    published: "A DKIM key is published. Validate a signed message to confirm signing and alignment.",
    revoked: "The selector has an empty p= value and explicitly revokes its key.",
    multiple: "Multiple candidate DKIM records were returned. Publish one key record per selector.",
    invalid: "The DKIM candidate has a missing, duplicate, or invalidly encoded p= value.",
    missing: "No candidate DKIM key was returned for this selector.",
  };
  const queryFailed = !["NOERROR", "NODATA", "NXDOMAIN"].includes(lookup.outcome);

  return result({
    tool,
    title,
    target: lookupName,
    status: queryFailed ? "error" : status === "published" ? "ok" : "warning",
    summary: queryFailed ? `The DKIM lookup for ${lookupName} returned ${lookup.outcome}.` : findings[status],
    details: [
      { label: "Resolver outcome", value: lookup.outcome },
      { label: "DKIM candidate records", value: selected.length ? selected.slice(0, 5) : "None returned" },
      { label: "TXT records", value: lookup.records.length ? lookup.records.slice(0, 5) : "No TXT records returned" },
    ]
  });
}

async function runDmarcAnalyzer(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const lookupName = `_dmarc.${host}`;
  const lookup = await dns.resolveTxt(lookupName)
    .then(records => ({ records: flattenTxt(records), outcome: records.length ? "NOERROR" : "NODATA" }))
    .catch((error: unknown) => ({ records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) }));
  const dmarc = inspectDmarcRecords(lookup.records);
  const { tags, policy, testing, legacyPct } = dmarc;

  return result({
    tool,
    title,
    target: lookupName,
    status: dmarc.requestsEnforcement ? "ok" : dmarc.candidates.length ? "warning" : "error",
    summary: dmarc.warning || (dmarc.valid
      ? `${lookupName} requests ${dmarc.requestedTreatment} under RFC 9989.`
      : `The lookup at ${lookupName} returned ${lookup.outcome} with no usable DMARC record.`),
    details: [
      { label: "Resolver outcome", value: lookup.outcome },
      { label: "DMARC records", value: dmarc.candidates.length ? dmarc.candidates : "None returned at the queried owner" },
      {
        label: "Parsed policy",
        value: dmarc.valid
          ? [
              {
                policy: tags.p === undefined ? "none (default)" : policy,
                testMode: testing === "y" ? "Requested" : "Off",
                requestedTreatment: dmarc.requestedTreatment,
                subdomainPolicy: String(tags.sp || "not set"),
                nonExistentSubdomainPolicy: String(tags.np || "not set"),
                legacyPct: legacyPct ?? "not published",
                aggregateReports: String(tags.rua || "not set"),
                failureReports: String(tags.ruf || "not set"),
                dkimAlignment: tags.adkim === "s" ? "strict" : "relaxed",
                spfAlignment: tags.aspf === "s" ? "strict" : "relaxed",
              }
            ]
          : "No single usable policy was returned"
      },
      {
        label: "Interpretation",
        value: legacyPct === undefined
          ? "The RFC 9989 test flag reduces the requested assessment by one level. Receiving systems can apply local policy."
          : "The published pct= tag is legacy sampling. RFC 9989 uses t= for test mode. Receiver behavior can vary."
      },
      { label: "Verification scope", value: "This tool checks the exact DNS owner. It does not discover inherited policy or evaluate individual messages." },
    ]
  });
}

async function runBimiCheck(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  if (net.isIP(host)) throw new Error("Enter a domain name for the BIMI lookup.");
  const lookupName = `default._bimi.${host}`;
  const { records, outcome } = await readDnsRecords(dns.resolveTxt(lookupName).then(flattenTxt));
  const candidates = records.filter(record => /^v=bimi1(?:\s*;|$)/i.test(record.trim()));
  const single = candidates.length === 1;
  const declarationFields = single
    ? candidates[0].split(";").map(part => part.split("=")[0].trim().toLowerCase())
    : [];
  const duplicateField = ["v", "l", "a"].some(name => declarationFields.filter(field => field === name).length > 1);
  const tags = single ? parseTagRecord(candidates[0]) : {};
  const httpsAsset = (value: string) => {
    if (!/^https:\/\//i.test(value) || /\s/.test(value)) return false;
    try {
      const url = new URL(value);
      return Boolean(url.hostname && !url.username && !url.password && !url.hash);
    } catch {
      return false;
    }
  };
  const validLogo = httpsAsset(tags.l ?? "");
  const validCertificate = !tags.a || httpsAsset(tags.a);
  const conclusive = hasConclusiveDnsOutcome(outcome);
  const observation = !candidates.length ? `The BIMI lookup returned ${outcome} without a matching default record.`
    : !single ? "Multiple default BIMI records were returned."
      : duplicateField ? "The BIMI record repeats a version, logo or certificate field."
        : !validLogo ? "The record has no usable HTTPS logo URL."
          : !validCertificate ? "The record has an HTTPS logo URL and an invalid certificate URL."
            : "The default BIMI record declares an HTTPS logo URL.";

  return result({
    tool,
    title,
    target: lookupName,
    status: !conclusive ? "error" : single && !duplicateField && validLogo && validCertificate ? "ok" : "warning",
    summary: observation,
    details: [
      { label: "BIMI record", value: candidates.length === 1 ? candidates[0] : candidates.length ? candidates : emptyDnsEvidence(outcome) },
      {
        label: "Parsed BIMI",
        value: single && !duplicateField
          ? [
              {
                version: String(tags.v || "BIMI1"),
                logo: String(tags.l || "not set"),
                authorityCertificate: String(tags.a || "not set")
              }
            ]
          : "No unambiguous BIMI declaration returned"
      },
      { label: "Resolver outcome", value: outcome },
      { label: "Verification scope", value: "This checks the declaration and URL syntax. It does not retrieve assets, verify certificates or DMARC, or predict inbox display." },
    ]
  });
}

async function runReverseDns(tool: string, title: string, input: string): Promise<ToolResult> {
  const ip = parsePublicPtrAddress(input);
  const { records, outcome } = await dns.reverse(ip)
    .then(records => ({ records, outcome: records.length ? "NOERROR" : "NODATA" }))
    .catch((error: unknown) => ({ records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) }));
  const noRecord = outcome === "NXDOMAIN" || outcome === "NODATA";

  return result({
    tool,
    title,
    target: ip,
    status: records.length ? "ok" : noRecord ? "warning" : "error",
    summary: records.length ? `${ip} has ${records.length} PTR record(s).` : `The PTR lookup for ${ip} returned ${outcome}.`,
    details: [
      { label: "IP address", value: ip },
      { label: "PTR records", value: records.length ? records : "No PTR records returned" },
      { label: "Resolver outcome", value: outcome },
      {
        label: "Operational note",
        value: records.length
          ? "Reverse DNS is present. Confirm it matches the service, mail, or provider ownership expectation."
          : noRecord
            ? "A missing PTR can affect mail reputation. Ask the address provider which reverse name it publishes."
            : "Retry the lookup before treating PTR as missing."
      }
    ]
  });
}

async function runCaaCheck(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const { records, outcome } = await readDnsRecords(dns.resolveCaa(host));
  const rows = records.flatMap(({ critical, ...properties }) => Object.entries(properties)
    .flatMap(([tag, value]) => typeof value === "string" ? [{ tag, value, critical }] : []));

  return result({
    tool,
    title,
    target: host,
    status: rows.length ? "ok" : hasConclusiveDnsOutcome(outcome) ? "warning" : "error",
    summary: rows.length
      ? `The resolver returned ${rows.length} CAA property value(s) for ${host}.`
      : `The CAA lookup for ${host} returned ${outcome} without readable property values.`,
    details: [
      { label: "Resolver outcome", value: outcome },
      { label: "CAA records", value: rows.length ? rows : emptyDnsEvidence(outcome) },
      {
        label: "Verification scope",
        value: "This shows the queried owner’s CAA properties. The effective issuance policy can depend on inherited records and how issuers handle each property."
      }
    ]
  });
}

async function runRedirectChain(tool: string, title: string, input: string): Promise<ToolResult> {
  const { response, hops, end } = await readPublicWeb(webToolUrl(input), { follow: true });
  const rows = hops.map(({ url, status, headers }, index) => ({
    hop: index + 1,
    status,
    url: url.href,
    location: headers.get("location") || "No Location header"
  }));
  const downgraded = hops.some(({ url }, index) => hops[index - 1]?.url.protocol === "https:" && url.protocol === "http:");
  const hostnameChanged = hops.some(({ url }) => url.hostname !== hops[0].url.hostname);
  const finalUrl = response.url.href;
  const failure = end !== "response" || (response.status >= 300 && response.status !== 304);
  const longChain = hops.length > 4;
  const endDescription = {
    response: `HTTP ${response.status}`,
    loop: "Repeated redirect destination",
    "redirect-limit": "Redirect limit reached before a final response",
    "invalid-redirect": "Unsupported redirect destination",
    "insecure-redirect": "Redirect left HTTPS"
  }[end];
  return result({
    tool,
    title,
    target: finalUrl,
    status: failure || downgraded || longChain ? "warning" : "ok",
    summary: `Observed ${hops.length} HTTP response(s). ${endDescription}.`,
    details: [
      { label: "Redirect hops", value: rows },
      { label: "Last observed URL", value: finalUrl },
      { label: "End of chain", value: endDescription },
      { label: "Long chain", value: longChain },
      { label: "Hostname changed", value: hostnameChanged },
      { label: "HTTPS to HTTP downgrade", value: downgraded },
      {
        label: "Recommendation",
        value: downgraded
          ? "Remove HTTPS-to-HTTP downgrades and keep the landing path encrypted."
          : longChain
            ? "Shorten redirects to reduce latency, crawl waste, and troubleshooting ambiguity."
            : failure
              ? "Review the last response and its Location header."
              : "Confirm any hostname changes against the intended destination."
      }
    ]
  });
}

async function runSubnetCalculator(tool: string, title: string, input: string): Promise<ToolResult> {
  const range = parseIpv4Cidr(input);
  const { prefix } = range;
  const total = 2 ** (32 - prefix);
  const usable = prefix === 32 ? 1 : prefix === 31 ? 2 : Math.max(total - 2, 0);
  const firstHost = prefix >= 31 ? range.start : range.start + 1;
  const lastHost = prefix >= 31 ? range.end : range.end - 1;

  return result({
    tool,
    title,
    target: range.canonical,
    status: "ok",
    summary: `${range.input} maps to ${range.canonical} with ${usable} usable host address(es).`,
    details: [
      { label: "Network address", value: range.network },
      { label: "Subnet mask", value: range.mask },
      { label: "Wildcard mask", value: range.wildcard },
      { label: "Broadcast address", value: prefix >= 31 ? "No dedicated subnet broadcast address" : range.broadcast },
      { label: "Usable host range", value: `${intToIpv4(firstHost)} - ${intToIpv4(lastHost)}` },
      { label: "Total addresses", value: total },
      { label: "Usable host addresses", value: usable },
      { label: "Network address is private, loopback, multicast, or reserved", value: isPrivateIpv4(range.network) },
      ...(prefix === 31 ? [{ label: "Usage", value: "Both addresses are usable on RFC 3021 point-to-point links." }] : [])
    ]
  });
}

async function runHttpHeaders(tool: string, title: string, input: string): Promise<ToolResult> {
  const inputUrl = webToolUrl(input);
  const { response, end } = await readPublicWeb(inputUrl, { follow: true });
  const wanted = [
    "strict-transport-security",
    "content-security-policy",
    "x-frame-options",
    "x-content-type-options",
    "referrer-policy",
    "permissions-policy"
  ];
  const observed = wanted.map(name => ({ header: name, value: response.headers.get(name) || "Missing" }));
  const missing = observed.filter(item => item.value === "Missing").length;

  const complete = end === "response" && response.status >= 200 && response.status < 300;
  return result({
    tool,
    title,
    target: inputUrl.href,
    status: !complete || missing ? "warning" : "ok",
    summary: !complete ? "Review these headers on the observed response. A successful final document was not reached."
      : missing ? `${missing} configured header(s) were not observed.` : "All headers in this checklist were observed.",
    details: [
      { label: "HTTP status", value: response.status },
      { label: "Observed response URL", value: response.url.href },
      { label: "Security headers", value: observed },
      { label: "Scope", value: "Header presence is a checklist. This check does not validate directive values or browser enforcement." },
      { label: "Server", value: response.headers.get("server") || "Not disclosed" }
    ]
  });
}

async function runHttpStatus(tool: string, title: string, input: string): Promise<ToolResult> {
  const inputUrl = webToolUrl(input);
  const { response } = await readPublicWeb(inputUrl);
  const redirectLocation = response.headers.get("location") || "";

  return result({
    tool,
    title,
    target: inputUrl.href,
    status: response.status < 400 ? "ok" : response.status < 500 ? "warning" : "error",
    summary: `${inputUrl.href} returned HTTP ${response.status}.`,
    details: [
      { label: "HTTP status", value: response.status },
      { label: "Status text", value: response.statusText || "No status text" },
      { label: "Response URL", value: response.url.href },
      { label: "Redirect location", value: redirectLocation || "No redirect location" },
      { label: "Server", value: response.headers.get("server") || "Not disclosed" },
      { label: "Cache-Control", value: response.headers.get("cache-control") || "Not set" },
      { label: "Scope", value: "Single HTTP response. Redirects are not followed." }
    ]
  });
}

async function runWebsiteAvailability(tool: string, title: string, input: string): Promise<ToolResult> {
  const inputUrl = webToolUrl(input);
  const started = performance.now();
  const { response, hops, end } = await readPublicWeb(inputUrl, { follow: true });
  const elapsedMs = Math.round(performance.now() - started);
  const available = end === "response" && response.status >= 200 && response.status < 300;

  return result({
    tool,
    title,
    target: inputUrl.href,
    status: available ? "ok" : response.status < 500 ? "warning" : "error",
    summary: available ? `${inputUrl.href} responded in ${elapsedMs} ms.` : `${inputUrl.href} returned HTTP ${response.status} in ${elapsedMs} ms.`,
    details: [
      { label: "HTTP status", value: response.status },
      { label: "Time to final response headers (ms)", value: elapsedMs },
      { label: "Observed response URL", value: response.url.href },
      { label: "Responses observed", value: hops.length },
      { label: "Content-Type", value: response.headers.get("content-type") || "Not disclosed" },
      { label: "Availability signal", value: available ? "The endpoint returned a successful response from this location." : "The endpoint returned a response that needs review." },
      { label: "Scope", value: "One observation from the QCS edge. Page rendering and ongoing uptime are not measured." }
    ]
  });
}

async function runHstsReadiness(tool: string, title: string, input: string): Promise<ToolResult> {
  const url = webToolUrl(input, "/", true);
  const { response } = await readPublicWeb(url, { secureOnly: true });
  const hsts = response.headers.get("strict-transport-security") || "";
  const { valid, maxAge, includeSubDomains, preload } = interpretHsts(hsts);
  const ready = valid && maxAge >= 31_536_000 && includeSubDomains;

  return result({
    tool,
    title,
    target: url.href,
    status: ready ? "ok" : hsts ? "warning" : "error",
    summary: valid ? `${url.hostname} sends HSTS with max-age ${maxAge} seconds.`
      : hsts ? "The observed HSTS header has invalid or ambiguous directives." : "The HTTPS response did not include an HSTS header.",
    details: [
      { label: "Initial HTTPS status", value: response.status },
      { label: "Redirect location", value: response.headers.get("location") || "No Location header" },
      { label: "HSTS header", value: hsts || "Missing" },
      { label: "Max age seconds", value: valid ? maxAge : "Unverified" },
      { label: "includeSubDomains", value: includeSubDomains },
      { label: "preload flag", value: preload },
      { label: "Scope", value: "Only the requested host’s initial HTTPS response is assessed. A preload flag does not establish browser preload-list membership." },
      {
        label: "Recommendation",
        value: ready ? "HSTS is strong enough for many production baselines." : "Use HTTPS everywhere first, then set long max-age with includeSubDomains when safe."
      }
    ]
  });
}

async function runRobotsTxt(tool: string, title: string, input: string): Promise<ToolResult> {
  const url = webToolUrl(input, "/robots.txt");
  const { response, end } = await readPublicWeb(url, { follow: true, readText: true });
  const text = response.body?.toString("utf8") ?? "";
  const plainText = isUtf8TextContentType(response.headers.get("content-type")) && !text.includes("\ufffd");
  const { userAgents, allows, disallows, sitemaps } = robotsDirectives(plainText ? text : "");
  const usable = end === "response" && response.status === 200 && plainText;

  return result({
    tool,
    title,
    target: url.href,
    status: usable ? "ok" : "warning",
    summary: usable ? `Observed a plain-text robots.txt with ${disallows} nonempty Disallow line(s).`
      : `The robots.txt request returned HTTP ${response.status} without a confirmed plain-text file.`,
    details: [
      { label: "HTTP status", value: response.status },
      { label: "Observed response URL", value: response.url.href },
      { label: "File size bytes", value: response.body?.length ?? 0 },
      { label: "User-agent lines", value: userAgents },
      { label: "Allow lines", value: allows },
      { label: "Nonempty Disallow lines", value: disallows },
      { label: "Sitemap references", value: sitemaps },
      { label: "Scope", value: "Counts displayed directives. User-agent selection and path precedence determine how individual crawlers apply them." }
    ]
  });
}

async function runSecurityTxt(tool: string, title: string, input: string): Promise<ToolResult> {
  const base = webToolUrl(input, "/", true);
  const candidates = [new URL("/.well-known/security.txt", base), new URL("/security.txt", base)];
  const attempts = [];
  let found: { url: URL; bytes: number; report: ReturnType<typeof interpretSecurityTxt> } | undefined;

  for (const candidate of candidates) {
    const observation = await readPublicWeb(candidate, { follow: true, secureOnly: true, readText: true }).catch(() => null);
    const response = observation?.response;
    attempts.push({ url: candidate.href, status: response?.status || "fetch failed", outcome: observation?.end || "request unsuccessful" });
    if (observation?.end === "response" && response?.status === 200 && response.body) {
      const report = interpretSecurityTxt(response.body.toString("utf8"), response.headers.get("content-type"), response.url);
      found = { url: response.url, bytes: response.body.length, report };
      break;
    }
  }
  const warnings = found?.report.warnings ?? [];
  const legacy = found?.url.pathname === "/security.txt";
  if (legacy) warnings.push("Publish the file at the well-known path for standard clients.");
  if (found && found.url.origin !== base.origin) warnings.push("The file came from a different origin. Confirm that the destination belongs to your organization.");

  return result({
    tool,
    title,
    target: found?.url.href ?? candidates[0].href,
    status: found && !warnings.length ? "ok" : "warning",
    summary: !found ? "A security.txt document was not confirmed at the paths checked."
      : warnings.length ? "The retrieved security.txt needs review." : "The retrieved security.txt met these metadata checks.",
    details: [
      { label: "Checked paths", value: attempts },
      { label: "Security.txt fields", value: found?.report.fields.length ? found.report.fields : "No fields found" },
      { label: "File size bytes", value: found?.bytes ?? 0 },
      { label: "Findings", value: warnings.length ? warnings : "None in these metadata checks" },
      { label: "Scope", value: "File contents only. Contact reachability, PGP signatures, and linked resources are not verified." }
    ]
  });
}

async function runSslCertificate(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(socketToolHostInput(input, true));
  const pinned = pinDiagnosticAddress(await resolvePublicAddress(host));

  const certificate = await new Promise<tls.PeerCertificate & { protocol: string; cipher: string; authorized: boolean; authorizationError: string }>((resolve, reject) => {
    const socket = tls.connect({
      host,
      port: 443,
      servername: net.isIP(host) ? undefined : host,
      ...pinned,
      rejectUnauthorized: false,
      timeout: 8000
    });

    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const cipher = socket.getCipher();
      resolve({
        ...cert,
        protocol: socket.getProtocol() || "",
        cipher: cipher?.name || "",
        authorized: socket.authorized,
        authorizationError: String(socket.authorizationError ?? "")
      });
      socket.end();
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error("TLS connection timed out."));
    });
    socket.once("error", reject);
  });

  if (!certificate.valid_to) throw new Error("No peer certificate was returned.");
  const { state, daysRemaining } = assessCertificateDates(certificate.valid_from, certificate.valid_to);
  const hostnameError = tls.checkServerIdentity(host, certificate);
  const currentAndTrusted = state === "current" && certificate.authorized && !hostnameError;
  const altNames =
    certificate.subjectaltname
      ?.split(",")
      .map((item) => item.trim().replace(/^DNS:/, ""))
      .slice(0, 12) || [];

  return result({
    tool,
    title,
    target: host,
    status: !currentAndTrusted ? "error" : daysRemaining !== null && daysRemaining > 30 ? "ok" : "warning",
    summary: !currentAndTrusted ? "The observed certificate did not pass the date, name, or trust checks."
      : `The observed certificate passed these checks and expires in ${daysRemaining} day(s).`,
    details: [
      { label: "Subject", value: certificate.subject?.CN || host },
      { label: "Issuer", value: certificate.issuer?.CN || "Unknown issuer" },
      { label: "Valid from", value: certificate.valid_from || "Unknown" },
      { label: "Valid to", value: certificate.valid_to || "Unknown" },
      { label: "Validity window", value: state },
      { label: "Days remaining", value: daysRemaining ?? "Unknown" },
      { label: "Hostname verification", value: hostnameError ? "Name mismatch" : "Name matched" },
      { label: "TLS peer authorization", value: certificate.authorized ? "Accepted by the diagnostic runtime" : certificate.authorizationError || "Not accepted by the diagnostic runtime" },
      { label: "TLS protocol", value: certificate.protocol || "Unknown" },
      { label: "Cipher", value: certificate.cipher || "Unknown" },
      { label: "Subject alternative names", value: altNames.length ? altNames : "Not available" },
      { label: "Scope", value: "Certificate trust is evaluated from this diagnostic runtime. Browser trust, revocation, and transparency policies may differ." }
    ]
  });
}

async function testTlsVersion(host: string, version: tls.SecureVersion, pinned: ReturnType<typeof pinDiagnosticAddress>) {
  return new Promise<Record<string, string | number | boolean>>((resolve) => {
    const socket = tls.connect({
      host,
      port: 443,
      servername: net.isIP(host) ? undefined : host,
      ...pinned,
      minVersion: version,
      maxVersion: version,
      ALPNProtocols: ["h2", "http/1.1"],
      rejectUnauthorized: false,
      timeout: 8000
    });

    socket.once("secureConnect", () => {
      const cipher = socket.getCipher();
      resolve({
        version,
        supported: true,
        negotiatedProtocol: socket.getProtocol() || version,
        alpn: socket.alpnProtocol || "not negotiated",
        cipher: cipher?.name || "not disclosed"
      });
      socket.end();
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve({ version, supported: false, error: "timeout" });
    });
    socket.once("error", (error) => {
      resolve({ version, supported: false, error: error.message.slice(0, 120) });
    });
  });
}

async function runTlsVersionCheck(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(socketToolHostInput(input, true));
  const pinned = pinDiagnosticAddress(await resolvePublicAddress(host));
  const checks = await Promise.all([testTlsVersion(host, "TLSv1.3", pinned), testTlsVersion(host, "TLSv1.2", pinned)]);
  const supports13 = checks.some((check) => check.version === "TLSv1.3" && check.supported);
  const supports12 = checks.some((check) => check.version === "TLSv1.2" && check.supported);

  return result({
    tool,
    title,
    target: `${host}:443`,
    status: supports13 ? "ok" : supports12 ? "warning" : "error",
    summary: supports13 ? `This edge negotiated TLS 1.3 with ${host}.` : supports12 ? "TLS 1.2 negotiated. TLS 1.3 was not confirmed."
      : "TLS 1.2 or TLS 1.3 could not be confirmed from this edge.",
    details: [
      { label: "TLS checks", value: checks },
      { label: "Scope", value: "A failed attempt is inconclusive about server support. This check does not verify certificate trust or inventory older protocols." },
      { label: "Recommendation", value: supports13 ? "Modern TLS support is present. Review certificate, ciphers, and headers for the full exposure picture." : "Review TLS configuration and platform support for modern protocol readiness." }
    ]
  });
}

async function runPortCheck(tool: string, title: string, input: string, port?: number): Promise<ToolResult> {
  const host = normalizeHostname(socketToolHostInput(input));
  const checkedPort = port || 443;
  const pinned = pinDiagnosticAddress(await resolvePublicAddress(host));
  const open = await checkTcpPort(host, checkedPort, 5000, pinned);

  return result({
    tool,
    title,
    target: `${host}:${checkedPort}`,
    status: open ? "ok" : "warning",
    summary: open ? `${host}:${checkedPort} is reachable over TCP.` : `${host}:${checkedPort} was not reachable over TCP.`,
    details: [
      { label: "Host", value: host },
      { label: "Port", value: checkedPort },
      { label: "Reachable from QCS edge", value: open },
      { label: "Scope", value: "A socket result from this location cannot identify the application, authentication, or the cause of a failed connection." }
    ]
  });
}

async function runCommonPortExposure(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(socketToolHostInput(input));
  const pinned = pinDiagnosticAddress(await resolvePublicAddress(host));
  const ports = [
    { port: 21, service: "FTP" },
    { port: 22, service: "SSH" },
    { port: 25, service: "SMTP" },
    { port: 53, service: "DNS" },
    { port: 80, service: "HTTP" },
    { port: 110, service: "POP3" },
    { port: 143, service: "IMAP" },
    { port: 443, service: "HTTPS" },
    { port: 445, service: "SMB" },
    { port: 3389, service: "RDP" },
    { port: 8080, service: "HTTP alternate" },
    { port: 8443, service: "HTTPS alternate" }
  ];
  const rows = await Promise.all(
    ports.map(async (item) => ({
      ...item,
      reachable: await checkTcpPort(host, item.port, 1800, pinned)
    }))
  );
  const openRows = rows.filter((item) => item.reachable);
  const highRiskOpen = rows.filter((item) => item.reachable && [21, 22, 25, 445, 3389].includes(item.port));

  return result({
    tool,
    title,
    target: host,
    status: highRiskOpen.length || !openRows.length ? "warning" : "ok",
    summary: openRows.length ? `${host} has ${openRows.length} common TCP port(s) reachable from QCS edge.` : `${host} did not respond on the common TCP ports checked.`,
    details: [
      { label: "Port checks", value: rows },
      { label: "Reachable ports to review", value: highRiskOpen.length ? highRiskOpen.map((item) => `${item.port}/${item.service}`) : "None observed" },
      { label: "Scope", value: "Service labels indicate customary assignments. The tool does not identify the listening application or establish that an endpoint with no response is protected." }
    ]
  });
}

async function runWildcardCalculator(tool: string, title: string, input: string): Promise<ToolResult> {
  const range = parseIpv4Cidr(input);
  const { prefix } = range;
  const firstHost = prefix >= 31 ? range.start : range.start + 1;
  const lastHost = prefix >= 31 ? range.end : range.end - 1;

  return result({
    tool,
    title,
    target: range.canonical,
    status: "ok",
    summary: `${range.canonical} uses wildcard mask ${range.wildcard}.`,
    details: [
      { label: "Network address", value: range.network },
      { label: "Subnet mask", value: range.mask },
      { label: "Wildcard mask", value: range.wildcard },
      { label: "Usable host range", value: `${intToIpv4(firstHost)} - ${intToIpv4(lastHost)}` },
      { label: "Cisco ACL address match", value: `${range.network} ${range.wildcard}` },
      { label: "Broadcast address", value: prefix >= 31 ? "No dedicated subnet broadcast address" : range.broadcast }
    ]
  });
}

async function runRpkiValidator(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const prefix = parseIpv4Cidr(textParam(params, "prefix")).canonical;
  const asn = normalizeAsn(textParam(params, "asn"));
  const url = `https://stat.ripe.net/data/rpki-validation/data.json?resource=${encodeURIComponent(asn)}&prefix=${encodeURIComponent(prefix)}`;
  const payload = (await fetchJson(url).catch((error) => ({ error: errorMessage(error) }))) as { data?: Record<string, unknown>; error?: string };
  const data = payload?.data || {};
  const rawStatus = data.status ?? data.validation_status;
  const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "";
  const valid = status === "valid";
  const invalid = status === "invalid" || status === "invalid_asn" || status === "invalid_length";
  const known = valid || invalid || status === "unknown";
  const rows = [
    {
      prefix,
      asn,
      validation: known ? status : "unavailable",
      checkedBy: "RIPEstat RPKI validation API"
    }
  ];
  return result({
    tool,
    title,
    target: `${prefix} ${asn}`,
    status: invalid ? "error" : valid ? "ok" : "warning",
    summary: known ? `RIPEstat reports ${status} for ${prefix} and ${asn}.` : `RIPEstat did not return a recognized validation state for ${prefix} and ${asn}.`,
    details: [
      { label: "Route-origin validation", value: rows },
      { label: "Remote source note", value: payload?.error || (typeof data.description === "string" ? data.description : "RIPEstat reports route-origin authorization from its RPKI validator.") },
      { label: "Next action", value: invalid ? "Verify the expected origin ASN and ROA maximum prefix length before changing a route." : status === "unknown" ? "No covering ROA was found. Review expected ROA coverage with the prefix owner." : "RPKI validates the origin and prefix length. Review route visibility and path evidence separately." }
    ]
  });
}

async function runAsnIntelligence(tool: string, title: string, input: string): Promise<ToolResult> {
  const isAsn = /^(?:AS)?\d+$/i.test(input.trim());
  const resource = isAsn ? normalizeAsn(input) : input.trim();
  if (!isAsn && (!net.isIP(resource) || resource.includes("%"))) throw new Error("Enter an ASN or an IPv4 or IPv6 address.");
  const encoded = encodeURIComponent(resource);
  const endpoint = isAsn ? "as-overview" : "network-info";
  const [networkInfo, prefixes] = await Promise.all([
    fetchJson(`https://stat.ripe.net/data/${endpoint}/data.json?resource=${encoded}`).catch((error) => ({ error: errorMessage(error) })),
    isAsn ? fetchJson(`https://stat.ripe.net/data/announced-prefixes/data.json?resource=${encoded}`).catch((error) => ({ error: errorMessage(error) })) : null
  ]);
  const infoData = (networkInfo as { data?: Record<string, unknown> } | null)?.data ?? {};
  const prefixResponse = (prefixes as { data?: Record<string, unknown> } | null)?.data;
  const readable = z.string().trim().min(1);
  const providerAsn = z.union([z.number().int().min(1).max(4_294_967_295), z.string().regex(/^(?:AS)?[1-9]\d{0,9}$/i)]);
  const prefixRecord = z.object({ prefix: readable, timelines: z.array(z.object({ starttime: readable, endtime: readable })).catch([]) });
  const prefixData = (Array.isArray(prefixResponse?.prefixes) ? prefixResponse.prefixes : []).flatMap((entry) => {
    const parsed = prefixRecord.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const rows = prefixData.slice(0, 12).map(({ prefix, timelines }) => ({
    prefix,
    reportingIntervals: timelines.length,
    firstIntervalStart: timelines.map(({ starttime }) => starttime).sort()[0] ?? "Not returned",
    lastIntervalEnd: timelines.map(({ endtime }) => endtime).sort().at(-1) ?? "Not returned"
  }));
  const holder = readable.safeParse(infoData.holder).data;
  const announced = z.boolean().safeParse(infoData.announced).data;
  const prefix = readable.safeParse(infoData.prefix).data;
  const origins = z.array(providerAsn).safeParse(infoData.asns).data ?? [];
  const observations: Record<string, string | boolean>[] = isAsn
    ? [...(holder ? [{ holder }] : []), ...(announced !== undefined ? [{ announced }] : [])]
    : [...(prefix ? [{ containingPrefix: prefix }] : []), ...(origins.length ? [{ originAsns: origins.join(", ") }] : [])];
  const hasEvidence = observations.length > 0 || rows.length > 0;

  return result({
    tool,
    title,
    target: resource,
    status: hasEvidence ? "ok" : "warning",
    summary: prefixData.length ? `RIPEstat recorded ${prefixData.length} prefix announcement(s) for ${resource} in its default reporting window.` : hasEvidence ? `Collected RIPEstat routing context for ${resource}.` : `RIPEstat did not return routing evidence for ${resource}.`,
    details: [
      { label: "Network context", value: observations.length ? observations : "No network context returned" },
      { label: "Announced prefixes sample", value: isAsn ? rows.length ? rows : "No announced prefix sample returned" : "Look up an origin ASN separately to see its announced prefixes." },
      ...(isAsn && (typeof prefixResponse?.query_starttime === "string" || typeof prefixResponse?.query_endtime === "string") ? [{
        label: "Reported prefix window",
        value: [{ from: typeof prefixResponse.query_starttime === "string" ? prefixResponse.query_starttime : "Not returned", to: typeof prefixResponse.query_endtime === "string" ? prefixResponse.query_endtime : "Not returned" }]
      }] : []),
      { label: "Evidence links", value: [`https://stat.ripe.net/${encoded}`, `https://bgp.he.net/${encoded}`] }
    ]
  });
}

async function runBgpRouteAnomaly(tool: string, title: string, input: string): Promise<ToolResult> {
  const target = input.trim().toUpperCase();
  if (!target) throw new Error("Enter an ASN or prefix.");
  const resource = target.includes("/") ? parseIpv4Cidr(target).canonical : normalizeAsn(target);
  const encoded = encodeURIComponent(resource);
  const visibility = await fetchJson(`https://stat.ripe.net/data/routing-status/data.json?resource=${encoded}`).catch((error) => ({ error: errorMessage(error) }));
  const data = (visibility as { data?: Record<string, unknown> } | null)?.data ?? {};
  const routeObservation = z.object({ origin: z.union([z.number(), z.string()]), prefix: z.string() });
  const sighting = routeObservation.extend({ time: z.string() }).optional().catch(undefined);
  const familyVisibility = z.object({ ris_peers_seeing: z.number(), total_ris_peers: z.number() }).optional().catch(undefined);
  const evidence = z.object({
    query_time: z.string().optional().catch(undefined),
    first_seen: sighting,
    last_seen: sighting,
    visibility: z.object({ v4: familyVisibility, v6: familyVisibility }).optional().catch(undefined),
    origins: z.array(z.object({ origin: z.union([z.number(), z.string()]), route_objects: z.array(z.string()).catch([]) })).catch([]),
    less_specifics: z.array(routeObservation).catch([]),
    more_specifics: z.array(routeObservation).catch([]),
    observed_neighbours: z.number().optional().catch(undefined)
  }).safeParse(data).data;
  const peerCounts = Object.entries(evidence?.visibility ?? {}).flatMap(([family, counts]) => counts ? [{
    family: family === "v4" ? "IPv4" : "IPv6",
    visiblePeers: counts.ris_peers_seeing,
    totalPeers: counts.total_ris_peers
  }] : []);
  const seen = [["First seen", evidence?.first_seen], ["Last seen", evidence?.last_seen]] as const;
  const sightings = seen.flatMap(([scope, observation]) => observation ? [{ scope, ...observation }] : []);
  const origins = evidence?.origins.map(({ origin, route_objects }) => ({ origin, registrySources: route_objects.join(", ") || "None returned" })) ?? [];
  const lessSpecifics = evidence?.less_specifics ?? [];
  const moreSpecifics = evidence?.more_specifics ?? [];
  const hasEvidence = Boolean(peerCounts.length || sightings.length || origins.length || lessSpecifics.length || moreSpecifics.length || evidence?.observed_neighbours !== undefined);

  return result({
    tool,
    title,
    target: resource,
    status: hasEvidence ? "ok" : "warning",
    summary: hasEvidence ? `Prepared a BGP evidence review for ${resource}.` : `RIPEstat did not return routing status for ${resource}.`,
    details: [
      { label: "Collector snapshot time", value: evidence?.query_time ?? "Not returned" },
      { label: "Reported origin ASNs", value: origins.length ? origins : "No exact-prefix origins returned" },
      { label: "RIS peer visibility", value: peerCounts.length ? peerCounts : "No peer counts returned" },
      { label: "First and last sightings", value: sightings.length ? sightings : "No sightings returned" },
      ...(lessSpecifics.length ? [{ label: "Less-specific announcements", value: lessSpecifics }] : []),
      ...(moreSpecifics.length ? [{ label: "More-specific announcements", value: moreSpecifics }] : []),
      ...(evidence?.observed_neighbours !== undefined ? [{ label: "Observed ASN neighbors", value: evidence.observed_neighbours }] : []),
      { label: "Scope", value: "Routing status is a collector view. Compare it with the expected origin and historical observations before classifying a route leak or hijack." },
      {
        label: "Review checklist",
        value: [
          "Compare current origin ASN with expected origin and ROA.",
          "Check recent path changes, new upstreams, and unexpected more-specific announcements.",
          "Validate route filters, IRR objects, RPKI maxLength, and provider announcements.",
          "Escalate with prefix, ASN, first-seen time, affected regions, and traceroute evidence."
        ]
      },
      { label: "Evidence links", value: [`https://stat.ripe.net/${resource}`, `https://radar.cloudflare.com/routing/${resource}`] }
    ]
  });
}

async function runGlobalTraceroutePlanner(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  await assertPublicResolvedHost(host);
  const probes = [
    { region: "India", city: "Mumbai / Delhi", command: `traceroute ${host}` },
    { region: "Singapore", city: "Singapore", command: `traceroute ${host}` },
    { region: "Middle East", city: "Dubai", command: `traceroute ${host}` },
    { region: "Europe", city: "Frankfurt / London", command: `traceroute ${host}` },
    { region: "US", city: "Ashburn / Dallas", command: `traceroute ${host}` }
  ];

  return result({
    tool,
    title,
    target: host,
    status: "ok",
    summary: `Created a multi-region traceroute evidence plan for ${host}.`,
    details: [
      { label: "Regional probes", value: probes },
      { label: "Linux/macOS command", value: [`traceroute ${host}`, `mtr -rwzc 100 ${host}`] },
      { label: "Windows command", value: [`tracert ${host}`, `pathping ${host}`] },
      { label: "Scope", value: "This is a measurement plan. QCS has not run regional traces. Compare loss at the destination before interpreting slow or silent intermediate hops." },
      { label: "Evidence to capture", value: ["source region", "source ISP/cloud", "timestamp with timezone", "packet loss per hop", "last responding hop", "application symptom"] }
    ]
  });
}

async function runGlobalLatencyPlanner(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  await assertPublicResolvedHost(host);
  const regions = [
    { region: "India", target: host, threshold: "Use the application owner's delay and loss targets" },
    { region: "Singapore", target: host, threshold: "APAC SaaS and cloud benchmark" },
    { region: "Europe", target: host, threshold: "EU user and CDN path benchmark" },
    { region: "US East", target: host, threshold: "US SaaS/cloud benchmark" },
    { region: "Middle East", target: host, threshold: "Gulf user and branch benchmark" }
  ];

  return result({
    tool,
    title,
    target: host,
    status: "ok",
    summary: `Created a global latency measurement plan for ${host}.`,
    details: [
      { label: "Regional latency plan", value: regions },
      { label: "Commands", value: [`ping -c 20 ${host}`, `mtr -rwzc 100 ${host}`, `curl -w '%{time_connect} %{time_starttransfer} %{time_total}\\n' -o /dev/null -s https://${host}`] },
      { label: "Scope", value: "No regional measurements were run. Record which region, source network, protocol, and time window produced each sample." },
      { label: "Interpretation", value: ["Track latency, jitter, loss, DNS time, TCP connect, TLS handshake, and first byte separately.", "Compare user regions against cloud/SASE/VPN egress location."] }
    ]
  });
}

async function readDnsJson(endpoint: string, hostname: string, type: number) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ name: hostname, type: String(type) }).toString();
  try {
    const response = await fetchWithTimeout(url, { redirect: "error", headers: { accept: "application/dns-json" } });
    return response.ok ? parseDnsJson(await response.json(), type) : null;
  } catch {
    return null;
  }
}

async function runDnsPropagation(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const domain = normalizeHostname(textParam(params, "domain"));
  const requestedType = textParam(params, "recordType", "A").toUpperCase();
  if (!Object.hasOwn(propagationRecordTypes, requestedType)) throw new Error("Choose A, AAAA, CNAME, MX, NS, or TXT.");
  const recordType = requestedType as keyof typeof propagationRecordTypes;
  const resolvers = [
    { name: "Google Public DNS", endpoint: "https://dns.google/resolve" },
    { name: "Cloudflare DNS", endpoint: "https://cloudflare-dns.com/dns-query" },
  ];
  const replies = await Promise.all(resolvers.map(async ({ name, endpoint }) => ({
    resolver: name,
    reply: await readDnsJson(endpoint, domain, propagationRecordTypes[recordType]),
  })));
  const { status, finding, rows } = compareDnsReplies(recordType, replies);

  return result({
    tool,
    title,
    target: `${domain} ${recordType}`,
    status,
    summary: finding,
    details: [
      { label: "Resolver comparison", value: rows },
      { label: "Verification scope", value: "This compares the two public resolver views. Check authoritative answers, TTLs, and traffic steering before attributing differences to a change." },
    ]
  });
}

async function runStartTlsMail(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const { records, outcome } = await dns.resolveMx(host)
    .then(records => ({ records: records.sort((left, right) => left.priority - right.priority), outcome: records.length ? "NOERROR" : "NODATA" }))
    .catch((error: unknown) => ({ records: [], outcome: dnsLookupFailure(dnsErrorCode(error)) }));
  const hasRootExchange = records.some(record => isNullMailExchange(record.exchange));
  const nullMx = records.length === 1 && hasRootExchange && records[0].priority === 0;
  const checks = hasRootExchange ? [] : await Promise.all(
    records.slice(0, 3).map(async ({ exchange, priority }) => {
      const skipped = { mx: exchange, priority, port25Reachable: "Not checked" };
      try {
        const hostname = normalizeHostname(exchange);
        if (net.isIP(hostname) || hostname !== exchange.toLowerCase().replace(/\.$/, "")) {
          return { ...skipped, observation: "The MX target was not a valid hostname." };
        }
        const addresses = await dns.lookup(hostname, { all: true, order: "ipv4first" });
        const candidates = addresses.map(({ address }) => normalizePublicUnicast(address));
        const checkedAddress = candidates[0];
        if (!checkedAddress || candidates.some(address => !address)) {
          return { ...skipped, observation: "The MX target did not resolve exclusively to public addresses." };
        }
        // The checked address is already validated. Use it on the socket so it cannot be resolved again.
        const port25Reachable = await checkTcpPort(checkedAddress, 25, 4000);
        return { mx: exchange, priority, port25Reachable, observation: `Checked address ${checkedAddress}` };
      } catch {
        return { ...skipped, observation: "The MX target could not be checked." };
      }
    })
  );
  const attempted = checks.filter(check => typeof check.port25Reachable === "boolean").length;
  const reachable = checks.filter(check => check.port25Reachable === true).length;
  const observation = nullMx
    ? "The domain publishes a null MX and declares that it accepts no email."
    : hasRootExchange ? "The domain publishes an invalid null MX configuration."
      : attempted ? `TCP port 25 was reachable on ${reachable} of ${attempted} checked mail exchangers.`
        : checks.length ? "No mail exchanger could be checked. Review the skipped target observations."
        : `The MX lookup returned ${outcome}. No mail exchangers were checked.`;

  return result({
    tool,
    title,
    target: host,
    status: !hasConclusiveDnsOutcome(outcome) ? "error" : attempted > 0 && reachable === checks.length ? "ok" : "warning",
    summary: observation,
    details: [
      { label: "MX resolver outcome", value: outcome },
      { label: "TCP port 25 reachability", value: checks.length ? checks : "No TCP checks performed" },
      { label: "Verification scope", value: "This is a TCP reachability pre-check. It does not send an SMTP greeting or verify STARTTLS, certificates, or delivery." },
      { label: "Next step", value: "Use approved mail-server diagnostics to confirm STARTTLS and certificate behavior." },
    ]
  });
}

async function runDaneTlsa(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const host = normalizeHostname(textParam(params, "hostname"));
  const portText = textParam(params, "port", "25");
  const port = Number(portText);
  const protocol = textParam(params, "protocol", "_tcp");
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error("Enter a TLS port from 1 to 65535.");
  if (protocol !== "_tcp" && protocol !== "_udp") throw new Error("Choose TCP or UDP for the TLSA protocol.");
  const lookupName = `_${port}.${protocol}.${host}`;
  if (net.isIP(host) || lookupName.length > 253) throw new Error("Enter a hostname that forms a valid TLSA owner name.");
  const { records, outcome } = await readDnsRecords(dns.resolveTlsa(lookupName));
  const rows = records.map(({ certUsage, selector, match, data }) => {
    const associationHex = (ArrayBuffer.isView(data)
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(data)).toString("hex");
    return { certUsage, selector, match, associationHex };
  });
  const requiresReview = rows.some(row => ![0, 1, 2, 3].includes(row.certUsage) || ![0, 1].includes(row.selector) ||
    (row.match === 0 ? !row.associationHex.length : row.match === 1 ? row.associationHex.length !== 64 :
      row.match === 2 ? row.associationHex.length !== 128 : true));

  return result({
    tool,
    title,
    target: lookupName,
    status: !hasConclusiveDnsOutcome(outcome) ? "error" : rows.length && !requiresReview ? "ok" : "warning",
    summary: rows.length
      ? `The resolver returned ${rows.length} TLSA record(s) for ${lookupName}.`
      : `The TLSA lookup for ${lookupName} returned ${outcome}.`,
    details: [
      { label: "TLSA records", value: rows.length ? rows : emptyDnsEvidence(outcome) },
      { label: "Resolver outcome", value: outcome },
      { label: "Association observation", value: !rows.length ? "No association data was returned."
        : requiresReview ? "A returned association has an unexpected field or data length." : "The result shows published TLSA data in hexadecimal." },
      { label: "Verification scope", value: "Published TLSA records do not establish DNSSEC validation or certificate matching." },
    ]
  });
}

async function runMtaStsTlsRpt(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  if (net.isIP(host)) throw new Error("Enter an email domain for the MTA-STS and TLS-RPT checks.");
  const policyUrl = new URL(`https://mta-sts.${host}/.well-known/mta-sts.txt`);
  const [mtaTxt, tlsRptTxt, policy] = await Promise.all([
    readDnsRecords(dns.resolveTxt(`_mta-sts.${host}`).then(flattenTxt)),
    readDnsRecords(dns.resolveTxt(`_smtp._tls.${host}`).then(flattenTxt)),
    readPublicWeb(policyUrl, { secureOnly: true, follow: false, readText: true, timeoutMs: 8000 })
      .then(({ response }) => response, () => null),
  ]);
  const discovery = inspectMailTransportTxt(mtaTxt.records, "STSv1");
  const reporting = inspectMailTransportTxt(tlsRptTxt.records, "TLSRPTv1");
  const contentType = policy?.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const policyText = policy?.status === 200 && contentType === "text/plain" ? policy.body?.toString("utf8") : undefined;
  const parsed = policyText === undefined ? null : inspectMtaStsPolicy(policyText);
  const policyObservation = !policy
    ? "The HTTPS policy could not be retrieved."
    : policy.status >= 300 && policy.status < 400
      ? `HTTP ${policy.status} redirect. The redirect was not followed.`
      : policy.status !== 200
        ? `The policy endpoint returned HTTP ${policy.status}. Expect HTTP 200.`
        : contentType !== "text/plain"
          ? "The policy response was not served as text/plain."
          : parsed?.valid ? "The HTTPS policy passed the field checks." : "The HTTPS policy has missing or invalid fields.";
  const discoveryVerdict = hasConclusiveDnsOutcome(mtaTxt.outcome) ? discovery.finding : emptyDnsEvidence(mtaTxt.outcome);
  const reportingVerdict = hasConclusiveDnsOutcome(tlsRptTxt.outcome) ? reporting.finding : emptyDnsEvidence(tlsRptTxt.outcome);
  const complete = discovery.valid && reporting.valid && parsed?.valid;
  const mode = parsed?.valid ? parsed.mode : null;
  const summary = mode ? `The HTTPS policy for ${host} declares ${mode} mode.` : `A usable HTTPS policy was not confirmed for ${host}.`;

  return result({
    tool,
    title,
    target: host,
    status: complete && mode !== "none" ? "ok" : "warning",
    summary,
    details: [
      { label: "MTA-STS TXT", value: mtaTxt.records.length ? mtaTxt.records : emptyDnsEvidence(mtaTxt.outcome) },
      { label: "MTA-STS discovery", value: discoveryVerdict },
      { label: "TLS-RPT TXT", value: tlsRptTxt.records.length ? tlsRptTxt.records : emptyDnsEvidence(tlsRptTxt.outcome) },
      { label: "TLS-RPT discovery", value: reportingVerdict },
      { label: "TLS-RPT destinations", value: reporting.destinations.length ? reporting.destinations : "No usable reporting destinations returned" },
      { label: "Policy URL", value: policyUrl.href },
      { label: "HTTPS policy response", value: policyObservation },
      { label: "Policy file", value: policyText?.slice(0, 1200) || "No policy content displayed" },
      { label: "Policy fields", value: parsed?.valid ? [{ version: parsed.version ?? "Unknown", mode: parsed.mode ?? "Unknown", maxAgeSeconds: parsed.maxAgeSeconds ?? "Unknown" }]
        : parsed?.findings ?? "No policy fields parsed" },
      { label: "MX policy rules", value: parsed?.mxPatterns.length ? parsed.mxPatterns : "No MX patterns returned" },
      { label: "Verification scope", value: "These checks inspect TXT and the published HTTPS policy. They do not verify MX coverage, SMTP TLS, report delivery, or sender enforcement." },
    ]
  });
}

async function runDeepMxHealth(tool: string, title: string, input: string): Promise<ToolResult> {
  const host = normalizeHostname(input);
  const [mx, txt, dmarcTxt, mtaTxt, tlsRptTxt] = await Promise.all([
    readDnsRecords(dns.resolveMx(host)),
    readDnsRecords(dns.resolveTxt(host).then(flattenTxt)),
    readDnsRecords(dns.resolveTxt(`_dmarc.${host}`).then(flattenTxt)),
    readDnsRecords(dns.resolveTxt(`_mta-sts.${host}`).then(flattenTxt)),
    readDnsRecords(dns.resolveTxt(`_smtp._tls.${host}`).then(flattenTxt)),
  ]);
  const mailExchanges = mx.records.filter(record => !isNullMailExchange(record.exchange)).sort((left, right) => left.priority - right.priority);
  const hasRootExchange = mailExchanges.length !== mx.records.length;
  const nullMx = mx.records.length === 1 && hasRootExchange && mx.records[0].priority === 0;
  const spf = txt.records.filter(record => /^v=spf1(?:\s|$)/i.test(record));
  const dmarc = inspectDmarcRecords(dmarcTxt.records);
  const mtaSts = mtaTxt.records.filter(record => /^v=STSv1\s*(?:;|$)/.test(record));
  const tlsRpt = tlsRptTxt.records.filter(record => /^v=TLSRPTv1\s*(?:;|$)/.test(record));
  const mxRows = hasRootExchange ? [] : await Promise.all(
    mailExchanges.slice(0, 5).map(async (record) => {
      const addresses = await dns.lookup(record.exchange, { all: true }).catch(() => []);
      const ptr = addresses[0]?.address ? await dns.reverse(addresses[0].address).catch(() => []) : [];
      return { priority: record.priority, exchange: record.exchange, address: addresses[0]?.address || "unresolved", ptr: ptr[0] || "missing" };
    })
  );
  const published = [mailExchanges.length > 0 && !hasRootExchange, spf.length === 1, dmarc.valid, mtaSts.length === 1, tlsRpt.length === 1]
    .filter(Boolean).length;
  const outcomes = [
    { signal: "MX", outcome: mx.outcome },
    { signal: "SPF TXT", outcome: txt.outcome },
    { signal: "DMARC TXT", outcome: dmarcTxt.outcome },
    { signal: "MTA-STS TXT", outcome: mtaTxt.outcome },
    { signal: "TLS-RPT TXT", outcome: tlsRptTxt.outcome },
  ];
  const unavailable = outcomes.filter(({ outcome }) => !hasConclusiveDnsOutcome(outcome)).length;
  const mxNote = nullMx ? "Null MX published. The domain declares that it accepts no email."
    : hasRootExchange ? "An invalid null MX configuration was returned."
      : mailExchanges.length ? "Ordinary MX records were returned." : emptyDnsEvidence(mx.outcome);

  return result({
    tool,
    title,
    target: host,
    status: unavailable === outcomes.length ? "error" : published === 5 ? "ok" : "warning",
    summary: `${host} returned ${published} of 5 mail DNS publication signals.` +
      (unavailable ? ` ${unavailable} DNS source(s) were unavailable.` : ""),
    details: [
      { label: "MX observation", value: mxNote },
      { label: "MX hosts and sample PTR", value: mxRows.length ? mxRows : "No ordinary MX hosts to inspect" },
      { label: "SPF candidate records", value: spf.length ? spf : "None returned" },
      { label: "DMARC candidate records", value: dmarc.candidates.length ? dmarc.candidates : "None returned at the queried owner" },
      { label: "MTA-STS discovery records", value: mtaSts.length ? mtaSts : "None returned with the expected version" },
      { label: "TLS-RPT discovery records", value: tlsRpt.length ? tlsRpt : "None returned with the expected version" },
      { label: "Resolver outcomes", value: outcomes },
      { label: "Verification scope", value: "These are DNS publication observations. SMTP reachability, mail delivery, and policy enforcement are not tested." },
    ]
  });
}

async function runIpReputation(tool: string, title: string, input: string): Promise<ToolResult> {
  if (net.isIP(input.trim()) !== 4) throw new Error("Enter one public IPv4 address. This tool checks the supported IPv4 blocklists.");
  const ip = normalizeHostname(input);
  const reversed = ip.split(".").reverse().join(".");
  const lists = [
    { name: "Spamhaus ZEN", query: `${reversed}.zen.spamhaus.org` },
    { name: "Spamcop", query: `${reversed}.bl.spamcop.net` }
  ] as const;
  const rows = await Promise.all(
    lists.map(async (list) => {
      try {
        const answers = await dns.resolve4(list.query);
        return { list: list.name, observation: classifyDnsbl(list.name, answers) };
      } catch (error) {
        return { list: list.name, observation: classifyDnsbl(list.name, [], (error as NodeJS.ErrnoException).code) };
      }
    })
  );
  const listed = rows.filter(row => row.observation === "listed").length;
  const inconclusive = rows.filter(row => row.observation === "inconclusive").length;

  return result({
    tool,
    title,
    target: ip,
    status: listed || inconclusive ? "warning" : "ok",
    summary: listed ? `Observed ${listed} listing(s) and ${inconclusive} inconclusive check(s) for ${ip}.`
      : inconclusive ? "No listing was confirmed, and one or more providers did not return a conclusive result."
      : "No listing was observed on these providers at the time of the check.",
    details: [
      { label: "DNSBL-style checks", value: rows },
      { label: "Evidence links", value: [`https://check.spamhaus.org/listed/?searchterm=${ip}`, `https://www.abuseipdb.com/check/${ip}`] },
      { label: "Scope", value: "Provider errors and unrecognized answers are inconclusive. These blocklists do not assess general IP safety." }
    ]
  });
}

type CloudRange = {
  provider: string;
  cidr: string;
  service: string;
  region: string;
};

async function loadCloudRanges(provider: string): Promise<CloudRange[]> {
  if (provider === "aws") {
    const data = (await fetchJson("https://ip-ranges.amazonaws.com/ip-ranges.json")) as { prefixes?: { ip_prefix?: string; service?: string; region?: string }[] };
    return (data.prefixes || []).map((item) => ({
      provider: "AWS",
      cidr: item.ip_prefix || "",
      service: item.service || "unknown",
      region: item.region || "GLOBAL"
    })).filter((item) => item.cidr);
  }

  if (provider === "gcp") {
    const data = (await fetchJson("https://www.gstatic.com/ipranges/cloud.json")) as { prefixes?: { ipv4Prefix?: string; service?: string; scope?: string }[] };
    return (data.prefixes || []).map((item) => ({
      provider: "Google Cloud",
      cidr: item.ipv4Prefix || "",
      service: item.service || "cloud",
      region: item.scope || "GLOBAL"
    })).filter((item) => item.cidr);
  }

  if (provider !== "cloudflare") throw new Error("Choose AWS, Google Cloud, or Cloudflare.");
  const response = await fetchWithTimeout(new URL("https://www.cloudflare.com/ips-v4"));
  if (!response.ok) throw new Error(`The Cloudflare ranges source returned HTTP ${response.status}.`);
  return textLines(await response.text()).map((cidr) => ({ provider: "Cloudflare", cidr, service: "Cloudflare edge", region: "GLOBAL" }));
}

async function runCloudIpRangeLookup(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const provider = textParam(params, "provider", "aws");
  const ip = textParam(params, "ip");
  if (net.isIP(ip) !== 4) throw new Error("Enter a public IPv4 address for cloud range lookup.");
  const ranges = await loadCloudRanges(provider);
  if (!ranges.length) throw new Error("The provider returned no published IPv4 ranges. Check the source and try again.");
  const matches = ranges.filter((range) => ipv4InRange(ip, range.cidr));

  return result({
    tool,
    title,
    target: `${provider} ${ip}`,
    status: matches.length ? "ok" : "warning",
    summary: matches.length ? `${ip} matched ${matches.length} ${matches[0].provider} public range(s).` : `${ip} did not match the selected provider ranges.`,
    details: [
      { label: "First 20 matching ranges", value: matches.length ? matches.slice(0, 20) : "No provider range match" },
      { label: "Ranges checked", value: ranges.length },
      { label: "Scope", value: "These matches describe published IPv4 ranges. They do not establish an individual tenant's identity, authorization, or completeness across private and customer-owned ranges." }
    ]
  });
}

function formatAllowlist(vendor: string, ranges: CloudRange[]) {
  if (vendor === "cisco") {
    return ["object-group network QCS_CLOUD_ALLOWLIST", ...ranges.map((range) => {
      const prefix = parseIpv4Cidr(range.cidr);
      return ` network-object ${prefix.network} ${prefix.mask}`;
    })];
  }
  if (vendor === "fortigate") {
    const objects = ranges.flatMap((range, index) => {
      const prefix = parseIpv4Cidr(range.cidr);
      return [` edit "qcs_cloud_${index + 1}"`, `  set subnet ${prefix.network} ${prefix.mask}`, " next"];
    });
    return ["config firewall address", ...objects, "end"];
  }
  if (vendor === "paloalto") {
    return ranges.map((range, index) => `<entry name="qcs-cloud-${index + 1}"><ip-netmask>${range.cidr}</ip-netmask></entry>`);
  }
  return ranges.map((range) => `${range.cidr} # ${range.provider} ${range.service} ${range.region}`);
}

async function runCloudAllowlist(tool: string, title: string, params: Record<string, string | number | boolean>): Promise<ToolResult> {
  const provider = textParam(params, "provider", "aws");
  const region = textParam(params, "region").toLowerCase();
  const service = textParam(params, "service").toLowerCase();
  const vendor = textParam(params, "vendor", "generic");
  const limit = Number(textParam(params, "limit", "12"));
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Choose a maximum of 1 to 50 ranges.");
  if (!["generic", "cisco", "fortigate", "paloalto"].includes(vendor)) throw new Error("Choose a supported firewall format.");
  const source = await loadCloudRanges(provider);
  if (!source.length) throw new Error("The provider returned no published IPv4 ranges. Check the source and try again.");
  const matches = source
    .filter((range) => !region || range.region.toLowerCase().includes(region))
    .filter((range) => !service || range.service.toLowerCase().includes(service));
  const unique = new Map<string, CloudRange>();
  for (const range of matches) {
    const cidr = parseIpv4Cidr(range.cidr).canonical;
    if (!unique.has(cidr)) unique.set(cidr, { ...range, cidr });
  }
  const ranges = [...unique.values()].slice(0, limit);

  return result({
    tool,
    title,
    target: `${provider} ${region || "all-regions"} ${service || "all-services"}`,
    status: ranges.length && unique.size <= limit ? "ok" : "warning",
    summary: ranges.length ? `Generated ${ranges.length} ${vendor} allowlist item(s).` : "No matching cloud ranges found for the selected filters.",
    details: [
      { label: "Matched ranges", value: ranges.length ? ranges : "No ranges matched" },
      { label: "Coverage", value: `${ranges.length} of ${unique.size} unique matching IPv4 ranges included${unique.size > limit ? ". Result is truncated." : "."}` },
      { label: "Generated allowlist", value: ranges.length ? formatAllowlist(vendor, ranges) : "Adjust provider, region, or service filters." },
      { label: "Change-control note", value: "Validate provider JSON timestamp, object naming, rule direction, and business owner before deploying." }
    ]
  });
}

function runCidrOverlap(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const ranges = parseCidrList(textParam(params, "cidrs"));
  const overlaps: Record<string, string | number | boolean>[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      const left = ranges[i];
      const right = ranges[j];
      if (left.start <= right.end && right.start <= left.end) {
        overlaps.push({ left: left.input, right: right.input, overlapStart: intToIpv4(Math.max(left.start, right.start)), overlapEnd: intToIpv4(Math.min(left.end, right.end)) });
      }
    }
  }

  return result({
    tool,
    title,
    target: `${ranges.length} CIDR ranges`,
    status: overlaps.length ? "warning" : "ok",
    summary: overlaps.length ? `Found ${overlaps.length} overlapping CIDR pair(s).` : "No overlapping IPv4 CIDR ranges were found.",
    details: [
      { label: "Normalized ranges", value: ranges.map((range) => ({ cidr: range.canonical, start: range.network, end: range.broadcast })) },
      { label: "Overlaps", value: overlaps.length ? overlaps : "No overlaps detected" },
      { label: "Planning note", value: "Resolve overlaps before VPN, VPC/VNet peering, route exchange, or firewall object migration." }
    ]
  });
}

function runCidrSummarizer(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const ranges = parseCidrList(textParam(params, "cidrs")).sort((left, right) => left.start - right.start);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push({ start: range.start, end: range.end });
  }
  const summarized = merged.flatMap((range) => rangeToCidrs(range.start, range.end));

  return result({
    tool,
    title,
    target: `${ranges.length} input ranges`,
    status: "ok",
    summary: `Reduced ${ranges.length} input range(s) into ${summarized.length} summarized CIDR range(s).`,
    details: [
      { label: "Summarized CIDRs", value: summarized },
      { label: "Unique addresses covered", value: merged.reduce((count, range) => count + range.end - range.start + 1, 0) },
      { label: "Merged ranges", value: merged.map((range) => ({ start: intToIpv4(range.start), end: intToIpv4(range.end) })) },
      { label: "Review note", value: "Only deploy summaries when every address in the aggregate is owned and intended for the same route or policy." }
    ]
  });
}

function runIpv6Subnet(tool: string, title: string, input: string): ToolResult {
  const parsed = parseIpv6Cidr(input);
  const count = parsed.count.toString();

  return result({
    tool,
    title,
    target: parsed.canonical,
    status: "ok",
    summary: `IPv6 prefix /${parsed.bits} contains ${count} address(es).`,
    details: [
      { label: "Network address", value: formatAddress(parsed.first, parsed.width) },
      { label: "Last address", value: formatAddress(parsed.last, parsed.width) },
      { label: "Prefix length", value: parsed.bits },
      { label: "Address count", value: count },
      { label: "Planning note", value: parsed.bits < 64 ? "This range can contain multiple /64 subnets." : parsed.bits === 64 ? "A /64 is commonly used for an IPv6 LAN subnet." : "Verify the intended link or assignment. IPv6 SLAAC commonly expects a /64." }
    ]
  });
}

function runMtuMss(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const baseMtu = Number(textParam(params, "baseMtu", "1500"));
  const encapsulation = textParam(params, "encapsulation", "ipsec-nat-t");
  const extra = Number(textParam(params, "extraOverhead", "0"));
  const overheads: Record<string, number> = {
    "ipsec-nat-t": 74,
    ipsec: 58,
    "gre-ipsec": 82,
    vxlan: 50,
    wireguard: 80,
    pppoe: 8,
    custom: 0
  };
  if (!Number.isInteger(baseMtu) || baseMtu < 576 || baseMtu > 9216) throw new Error("Enter a base MTU from 576 to 9216 bytes.");
  if (!Number.isInteger(extra) || extra < 0 || extra > 400) throw new Error("Enter extra overhead from 0 to 400 bytes.");
  if (!Object.hasOwn(overheads, encapsulation)) throw new Error("Choose a supported encapsulation or Custom.");
  const overhead = overheads[encapsulation] + extra;
  const effectiveMtu = baseMtu - overhead;
  const tcpMss = effectiveMtu - 40;

  return result({
    tool,
    title,
    target: `${baseMtu} MTU ${encapsulation}`,
    status: effectiveMtu >= 1280 ? "ok" : "warning",
    summary: `Estimated effective MTU is ${effectiveMtu} bytes and estimated IPv4 TCP MSS is ${tcpMss} bytes.`,
    details: [
      { label: "Calculation", value: [{ baseMtu, encapsulation, overheadBytes: overhead, effectiveMtu, recommendedTcpMss: tcpMss }] },
      { label: "Scope", value: "Encapsulation presets are estimates. The TCP MSS uses fixed IPv4 and TCP headers. Check the actual outer header, encryption padding, and tunnel parameters before applying a setting." },
      ...(effectiveMtu < 1280 ? [{ label: "MTU review", value: "The estimate falls below the 1280-byte IPv6 minimum link MTU. Recheck the planned path and tunnel overhead." }] : []),
      { label: "Troubleshooting note", value: "Confirm the measured path MTU and tunnel vendor overhead before changing the MSS clamp." }
    ]
  });
}

async function runHttp3Quic(tool: string, title: string, input: string): Promise<ToolResult> {
  const url = webToolUrl(input);
  const { response, end } = await readPublicWeb(url, { follow: true });
  const host = response.url.hostname;
  const altSvc = response.headers.get("alt-svc") || "";
  const dnsReply = net.isIP(host.replace(/^\[|\]$/g, "")) ? null : await readDnsJson("https://dns.google/resolve", host, 65);
  const records = dnsReply?.code === 0 && !dnsReply.truncated ? dnsReply.records : [];
  const advertisement = advertisesHttp3(response.url.protocol === "https:" ? altSvc : "", records.map(record => record.data));
  const advertised = advertisement.header || advertisement.dns;

  return result({
    tool,
    title,
    target: url.href,
    status: advertised && end === "response" ? "ok" : "warning",
    summary: advertised ? "An HTTP/3 advertisement was observed." : "No HTTP/3 advertisement was confirmed in the available evidence.",
    details: [
      { label: "Observed response URL", value: response.url.href },
      { label: "Alt-Svc header", value: altSvc || "Missing" },
      { label: "Header advertises HTTP/3", value: advertisement.header },
      { label: "DNS advertises HTTP/3", value: advertisement.dns },
      { label: "DNS HTTPS records", value: records.length ? records.map(({ name, data, ttl }) => ({ name, data, ttl: ttl ?? "Unknown" }))
        : dnsReply && !dnsReply.truncated && [0, 3].includes(dnsReply.code) ? "No HTTPS record observed" : "Lookup unavailable or not applicable" },
      { label: "Scope", value: "Reads Alt-Svc and a Google Public DNS HTTPS answer for the observed hostname. This does not establish a QUIC connection." }
    ]
  });
}

async function runCspAnalyzer(tool: string, title: string, input: string): Promise<ToolResult> {
  const url = webToolUrl(input);
  const { response, end } = await readPublicWeb(url, { follow: true });
  const csp = response.headers.get("content-security-policy") || "";
  const reportOnly = response.headers.get("content-security-policy-report-only");
  const findings = inspectEnforcedCsp(csp);
  if (end !== "response" || response.status < 200 || response.status >= 300) findings.push("A successful final response was not observed.");

  return result({
    tool,
    title,
    target: url.href,
    status: !csp || findings.length ? "warning" : "ok",
    summary: csp ? `Observed an enforced policy with ${findings.length} review finding(s).` : "No enforcing CSP header was observed.",
    details: [
      { label: "Observed response URL", value: response.url.href },
      { label: "CSP header", value: csp || "Missing" },
      { label: "Report-only CSP", value: reportOnly || "Not observed" },
      { label: "Findings", value: findings.length ? findings : "No common CSP issues detected" },
      { label: "Scope", value: "Policy lint only. Browser enforcement, document meta policies, delivered reports, and effective restrictions across multiple policies require separate validation." }
    ]
  });
}

async function runCorsChecker(tool: string, title: string, input: string): Promise<ToolResult> {
  const url = webToolUrl(input);
  const testOrigin = "https://qcs-cors-test.example";
  const { response } = await readPublicWeb(url, { origin: testOrigin });
  const { allowOrigin, allowCredentials, vary, findings } = interpretCors(response.headers, testOrigin, response.status);

  return result({
    tool,
    title,
    target: url.href,
    status: findings.length ? "warning" : "ok",
    summary: findings.length ? "The observed CORS headers have review items." : "No listed CORS header finding was observed in this response.",
    details: [
      { label: "HTTP status", value: response.status },
      { label: "CORS headers", value: [{ allowOrigin: allowOrigin || "missing", allowCredentials: allowCredentials || "missing", vary: vary || "missing" }] },
      { label: "Findings", value: findings.length ? findings : "None in these header checks" },
      { label: "Scope", value: "One unauthenticated response. Redirects, preflight responses, and API authorization behavior were not tested." }
    ]
  });
}

function runFirewallShadow(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const mode = textParam(params, "vendor", "generic");
  const supplied = typeof params.rules === "string" ? params.rules : "";
  if (!["generic", "fortigate", "paloalto"].includes(mode)) throw new Error("Choose Generic, FortiGate, or Palo Alto rule text.");
  if (!supplied.trim()) throw new Error("Paste sanitized firewall rules to review.");
  const { inspected, findings } = reviewFirewallText(supplied, mode);

  return result({
    tool,
    title,
    target: `${inspected} rule line(s)`,
    status: findings.length || !inspected ? "warning" : "ok",
    summary: `Reviewed ${inspected} line(s) and found ${findings.length} heuristic finding(s).`,
    details: [
      { label: "Findings", value: !inspected ? "No nonempty rule statements were found."
        : findings.length ? findings : "No duplicate or broad-rule patterns detected" },
      { label: "Scope", value: "A line-level review of at most 500 entries. Exact repeats are recognized in Generic mode. Object expansion, ordering, and vendor-specific shadowing are not evaluated." },
      { label: "Cleanup priorities", value: ["Review broad allow rules first.", "Group duplicate objects and services.", "Confirm hit counts before removal.", "Keep rollback and evidence for every policy change."] }
    ]
  });
}

function runVpnIpsec(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const ikeVersion = textParam(params, "ikeVersion", "ikev2");
  const encryption = textParam(params, "encryption", "aes-256").toLowerCase();
  const integrity = textParam(params, "integrity", "sha256").toLowerCase();
  const dhGroup = Number(textParam(params, "dhGroup", "14"));
  const pfs = textParam(params, "pfs", "yes");
  const lifetime = Number(textParam(params, "lifetimeSeconds", "3600"));
  if (!new Set(["ikev1", "ikev2"]).has(ikeVersion)) throw new Error("Choose an IKE version.");
  if (!Number.isInteger(dhGroup) || dhGroup < 1 || dhGroup > 31) throw new Error("Enter a DH group from 1 to 31.");
  if (pfs !== "yes" && pfs !== "no") throw new Error("Choose whether PFS is enabled.");
  if (!Number.isInteger(lifetime) || lifetime < 300 || lifetime > 86_400) throw new Error("Enter a Phase 2 lifetime from 300 to 86400 seconds.");
  const authenticatedEncryption = /gcm|ccm|chacha20.poly1305/.test(encryption);
  const noIntegrity = !integrity || /^(?:none|null|n\/a)$/.test(integrity);
  const findings = [
    ikeVersion === "ikev1" && "IKEv1 is legacy; use IKEv2 where possible.",
    /3des|des|md5|sha1/.test(`${encryption} ${integrity}`) && "Legacy crypto detected.",
    dhGroup < 14 && "DH group below 14 should be reviewed.",
    pfs !== "yes" && "PFS is disabled.",
    authenticatedEncryption && !noIntegrity && "Check the vendor proposal syntax. AEAD algorithms such as AES-GCM do not use a separate integrity transform for the same proposal.",
    !authenticatedEncryption && noIntegrity && "This encryption value is not recognized as AEAD. Review the missing integrity setting with the peer and vendor documentation.",
    (lifetime < 900 || lifetime > 28800) && "Phase 2 lifetime is outside common operational ranges."
  ].filter(Boolean) as string[];

  return result({
    tool,
    title,
    target: `${ikeVersion} ${encryption} ${integrity} DH${dhGroup}`,
    status: findings.length ? "warning" : "ok",
    summary: findings.length ? `Found ${findings.length} VPN/IPsec proposal review item(s).` : "The submitted proposal passed the covered checks.",
    details: [
      { label: "Proposal", value: [{ ikeVersion, encryption, integrity, dhGroup, pfs, lifetimeSeconds: lifetime }] },
      { label: "Findings", value: findings.length ? findings : "No common proposal risks detected" },
      { label: "Scope", value: "This reviews the supplied values. Confirm the peer proposal, IKE PRF, negotiated algorithms, and vendor support separately." },
      { label: "Evidence to collect", value: ["IKE SA details", "IPsec SA counters", "NAT-T status", "proxy IDs/selectors", "logs around negotiation time", "packet capture if selectors or NAT are suspected"] }
    ]
  });
}

function runPacketCaptureFilter(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const sourceIp = textParam(params, "sourceIp");
  const destinationIp = textParam(params, "destinationIp");
  const protocol = textParam(params, "protocol", "tcp");
  const portRaw = textParam(params, "port");
  if (portRaw && !/^\d{1,5}$/.test(portRaw)) throw new Error("Port must be 1–65535.");
  const iface = textParam(params, "interfaceName");
  if (iface && !/^[a-zA-Z0-9_./:][a-zA-Z0-9_./:-]{0,63}$/.test(iface)) throw new Error("Enter one valid interface name.");
  const { bpf, display, acl, family } = buildCaptureFilters({ sourceIp, destinationIp, protocol, port: portRaw ? Number(portRaw) : undefined });

  return result({
    tool,
    title,
    target: bpf,
    status: !sourceIp && !destinationIp ? "warning" : "ok",
    summary: `Generated IPv${family} filter syntax.`,
    details: [
      { label: "BPF / Wireshark capture filter", value: bpf },
      { label: "Wireshark display filter", value: display },
      ...(family === 6 && protocol !== "ip" ? [{
        label: "IPv6 extension headers",
        value: "The generated capture filter may skip packets with IPv6 extension headers. The display filter can match those headers' payloads in an existing capture."
      }] : []),
      ...(iface ? [
        { label: "tcpdump command", value: [`tcpdump -ni ${iface} '${bpf}'`] },
        { label: "FortiGate sniffer command", value: [`diagnose sniffer packet ${iface} '${bpf}' 4 100 a`] }
      ] : []),
      ...(acl ? [{ label: "Cisco IPv4 ACL capture filter", value: acl }] : []),
      { label: "Safety note", value: "Keep filters narrow and treat packet captures as sensitive evidence." }
    ]
  });
}

function runSdwanSla(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const app = textParam(params, "appProfile", "voice");
  const measurement = (key: string, fallback: string) => {
    const value = textParam(params, key, fallback);
    return /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : Number.NaN;
  };
  const latency = measurement("latencyMs", "80");
  const jitter = measurement("jitterMs", "10");
  const loss = measurement("lossPercent", "0.5");
  const profiles: Record<string, { latency: number; jitter: number; loss: number }> = {
    voice: { latency: 150, jitter: 30, loss: 1 },
    video: { latency: 180, jitter: 40, loss: 1 },
    saas: { latency: 250, jitter: 80, loss: 2 },
    erp: { latency: 180, jitter: 50, loss: 1 },
    bulk: { latency: 400, jitter: 150, loss: 3 }
  };
  if (!Object.hasOwn(profiles, app)) throw new Error("Choose a supported application profile.");
  if (!Number.isFinite(latency) || latency < 0 || latency > 1000) throw new Error("Enter latency from 0 to 1000 ms.");
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 500) throw new Error("Enter jitter from 0 to 500 ms.");
  if (!Number.isFinite(loss) || loss < 0 || loss > 100) throw new Error("Enter packet loss from 0 to 100 percent.");
  const target = profiles[app];
  const score = Math.max(0, Math.round(100 - (latency / target.latency) * 35 - (jitter / target.jitter) * 30 - (loss / target.loss) * 35));

  return result({
    tool,
    title,
    target: app,
    status: score >= 75 ? "ok" : score >= 50 ? "warning" : "error",
    summary: `${app.toUpperCase()} path score is ${score}/100.`,
    details: [
      { label: "Measured metrics", value: [{ latencyMs: latency, jitterMs: jitter, lossPercent: loss, score }] },
      { label: "Reference thresholds", value: [{ latencyMs: target.latency, jitterMs: target.jitter, lossPercent: target.loss }] },
      { label: "Scope", value: "The app-fit score uses QCS reference thresholds and weights. Verify the actual application and appliance SLA policy separately." },
      { label: "Recommended policy", value: score >= 75 ? "Eligible for preferred path." : score >= 50 ? "Use as secondary path or monitor closely." : "Avoid for this application unless no better path exists." },
      { label: "Tuning notes", value: ["Measure both directions if possible.", "Separate underlay loss from tunnel loss.", "Track DNS, TCP, TLS, and application response separately for SaaS."] }
    ]
  });
}

function runDmarcXmlAnalyzer(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const { reporter, domain, rows, total, failedBoth, incomplete } = parseDmarcAggregateXml(textParam(params, "xml"));

  return result({
    tool,
    title,
    target: domain,
    status: failedBoth || incomplete ? "warning" : "ok",
    summary: `Parsed ${rows.length} DMARC row(s) from ${reporter}. ${failedBoth} of ${total} messages failed both alignment checks.`,
    details: [
      { label: "Report summary", value: [{ reporter, domain, rows: rows.length, totalMessages: total, failedBoth, incomplete }] },
      { label: "Source rows", value: rows.slice(0, 30) },
      { label: "Rows displayed", value: `${Math.min(30, rows.length)} of ${rows.length}. Totals include all rows in the report.` },
      { label: "Recommendation", value: failedBoth || incomplete
        ? "Review failing sources and incomplete alignment evidence before changing enforcement."
        : "Compare aggregate report trends before changing enforcement." },
    ]
  });
}

const passwordWords = [
  "atlas",
  "brisk",
  "cipher",
  "delta",
  "ember",
  "frost",
  "harbor",
  "ion",
  "juniper",
  "kernel",
  "lumen",
  "matrix",
  "nebula",
  "orbit",
  "packet",
  "quartz",
  "relay",
  "signal",
  "tunnel",
  "uplink",
  "vector",
  "warden",
  "zenith",
  "anchor",
  "bridge",
  "cobalt",
  "domain",
  "fabric",
  "gateway",
  "helium",
  "isotope",
  "keystone",
  "lattice",
  "meridian",
  "nimbus",
  "operator",
  "prefix",
  "radius",
  "segment",
  "topology"
];

function chooseRandom(chars: string) {
  return chars[randomInt(0, chars.length)];
}

function runStrongPasswordGenerator(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const mode = textParam(params, "mode", "password");
  if (mode !== "password" && mode !== "passphrase") throw new Error("Choose password or passphrase.");
  function integerOption(key: string, fallback: number, min: number, max: number) {
    const value = textParam(params, key, String(fallback));
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new Error(`${key} must be a whole number.`);
    return Math.min(max, Math.max(min, parsed));
  }
  function enabled(key: string) {
    const value = textParam(params, key, "yes").toLowerCase();
    if (["yes", "true"].includes(value)) return true;
    if (["no", "false"].includes(value)) return false;
    throw new Error(`${key} must be yes or no.`);
  }
  const quantity = integerOption("quantity", 5, 1, 20);
  const includeSymbols = enabled("includeSymbols");
  const excludeAmbiguous = enabled("excludeAmbiguous");
  const lower = excludeAmbiguous ? "abcdefghijkmnopqrstuvwxyz" : "abcdefghijklmnopqrstuvwxyz";
  const upper = excludeAmbiguous ? "ABCDEFGHJKLMNPQRSTUVWXYZ" : "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const numbers = excludeAmbiguous ? "23456789" : "0123456789";
  const symbols = "!@#$%^&*()-_=+[]{};:,.?";
  const pools = [lower, upper, numbers, includeSymbols ? symbols : ""].filter(Boolean);
  const fullPool = pools.join("");

  if (mode === "passphrase") {
    const words = integerOption("words", 5, 4, 8);
    const outputs = Array.from({ length: quantity }, () => {
      const selected = Array.from({ length: words }, () => passwordWords[randomInt(0, passwordWords.length)]);
      return `${selected.join("-")}-${randomInt(10, 100)}${includeSymbols ? chooseRandom(symbols) : ""}`;
    });
    const entropy = Math.round(words * Math.log2(passwordWords.length) + Math.log2(90) + (includeSymbols ? Math.log2(symbols.length) : 0));
    return result({
      tool,
      title,
      target: `Generated ${quantity} passphrase(s)`,
      status: entropy >= 70 ? "ok" : "warning",
      summary: `Generated ${quantity} memorable passphrase(s) with about ${entropy} bits of estimated entropy each.`,
      details: [
        { label: "Generated passphrases", value: outputs },
        { label: "Estimated entropy bits", value: entropy },
        { label: "Safe handling notes", value: ["Generate passwords only on trusted devices.", "Use a password manager.", "Do not reuse generated passwords across accounts.", "Rotate shared handover credentials after first use."] }
      ]
    });
  }

  const length = integerOption("length", 20, 12, 80);
  const outputs = Array.from({ length: quantity }, () => {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const candidate = Array.from({ length }, () => chooseRandom(fullPool));
      if (pools.every(pool => candidate.some(character => pool.includes(character)))) return candidate.join("");
    }
    throw new Error("Could not generate a password with the requested character classes. Try again.");
  });
  const searchSpace = countCharacterPasswords(length, fullPool.length, pools.map(pool => pool.length), false);
  const entropy = Math.round(Math.log2(Number(searchSpace)));

  return result({
    tool,
    title,
    target: `Generated ${quantity} password(s)`,
    status: entropy >= 90 ? "ok" : entropy >= 70 ? "warning" : "error",
    summary: `Generated ${quantity} strong random password(s) with about ${entropy} bits of estimated entropy each.`,
    details: [
      { label: "Generated passwords", value: outputs },
      { label: "Character pool size", value: fullPool.length },
      { label: "Estimated entropy bits", value: entropy },
      { label: "Safe handling notes", value: ["Generate passwords only on trusted devices.", "Use a password manager.", "Do not send passwords over chat or email.", "Use unique passwords for every account, VPN, Wi-Fi, and service credential."] }
    ]
  });
}

function runVendorTaskGenerator(tool: string, title: string, params: Record<string, string | number | boolean>): ToolResult {
  const generated = generateVendorTaskScript(params);
  return result({
    tool,
    title,
    target: generated.target,
    status: generated.status,
    summary: generated.summary,
    details: generated.details
  });
}

async function runTool(tool: string, title: string, target: string, port?: number, params: Record<string, string | number | boolean> = {}) {
  switch (tool) {
    case "vendor-task-script-generator":
      return runVendorTaskGenerator(tool, title, params);
    case "strong-password-generator":
      return runStrongPasswordGenerator(tool, title, params);
    case "rpki-roa-validator":
      return runRpkiValidator(tool, title, params);
    case "asn-intelligence-tool":
      return runAsnIntelligence(tool, title, target);
    case "bgp-route-anomaly-check":
      return runBgpRouteAnomaly(tool, title, target);
    case "global-traceroute-planner":
      return runGlobalTraceroutePlanner(tool, title, target);
    case "global-latency-map-planner":
      return runGlobalLatencyPlanner(tool, title, target);
    case "dns-propagation-checker":
      return runDnsPropagation(tool, title, params);
    case "starttls-mail-checker":
      return runStartTlsMail(tool, title, target);
    case "dane-tlsa-checker":
      return runDaneTlsa(tool, title, params);
    case "mta-sts-tls-rpt-checker":
      return runMtaStsTlsRpt(tool, title, target);
    case "deep-mx-health-analyzer":
      return runDeepMxHealth(tool, title, target);
    case "ip-reputation-abuse-check":
      return runIpReputation(tool, title, target);
    case "cloud-ip-range-lookup":
      return runCloudIpRangeLookup(tool, title, params);
    case "cloud-allowlist-generator":
      return runCloudAllowlist(tool, title, params);
    case "cidr-overlap-checker":
      return runCidrOverlap(tool, title, params);
    case "cidr-summarizer":
      return runCidrSummarizer(tool, title, params);
    case "ipv6-subnet-calculator":
      return runIpv6Subnet(tool, title, target);
    case "mtu-mss-vpn-calculator":
      return runMtuMss(tool, title, params);
    case "http3-quic-checker":
      return runHttp3Quic(tool, title, target);
    case "csp-analyzer":
      return runCspAnalyzer(tool, title, target);
    case "cors-misconfiguration-checker":
      return runCorsChecker(tool, title, target);
    case "firewall-rule-shadow-analyzer":
      return runFirewallShadow(tool, title, params);
    case "vpn-ipsec-config-checker":
      return runVpnIpsec(tool, title, params);
    case "packet-capture-filter-generator":
      return runPacketCaptureFilter(tool, title, params);
    case "sdwan-sla-calculator":
      return runSdwanSla(tool, title, params);
    case "dmarc-xml-report-analyzer":
      return runDmarcXmlAnalyzer(tool, title, params);
    case "dns-lookup":
      return runDnsLookup(tool, title, target);
    case "a-record-lookup":
      return runDnsRecordLookup(tool, title, target, "A");
    case "aaaa-record-lookup":
      return runDnsRecordLookup(tool, title, target, "AAAA");
    case "cname-lookup":
      return runDnsRecordLookup(tool, title, target, "CNAME");
    case "ns-lookup":
      return runDnsRecordLookup(tool, title, target, "NS");
    case "txt-record-lookup":
      return runDnsRecordLookup(tool, title, target, "TXT");
    case "soa-lookup":
      return runSoaLookup(tool, title, target);
    case "srv-record-lookup":
      return runSrvLookup(tool, title, params);
    case "dnssec-ds-check":
      return runDnssecDsCheck(tool, title, target);
    case "mx-lookup":
      return runMxLookup(tool, title, target);
    case "spf-dmarc-check":
      return runSpfDmarc(tool, title, target);
    case "dkim-record-check":
      return runDkimCheck(tool, title, params);
    case "dmarc-policy-analyzer":
      return runDmarcAnalyzer(tool, title, target);
    case "bimi-record-check":
      return runBimiCheck(tool, title, target);
    case "reverse-dns-lookup":
      return runReverseDns(tool, title, target);
    case "caa-record-check":
      return runCaaCheck(tool, title, target);
    case "http-redirect-chain":
      return runRedirectChain(tool, title, target);
    case "ipv4-subnet-calculator":
      return runSubnetCalculator(tool, title, target);
    case "ipv4-wildcard-mask-calculator":
      return runWildcardCalculator(tool, title, target);
    case "http-header-check":
      return runHttpHeaders(tool, title, target);
    case "hsts-readiness-check":
      return runHstsReadiness(tool, title, target);
    case "http-status-check":
      return runHttpStatus(tool, title, target);
    case "website-availability-check":
      return runWebsiteAvailability(tool, title, target);
    case "robots-txt-check":
      return runRobotsTxt(tool, title, target);
    case "security-txt-check":
      return runSecurityTxt(tool, title, target);
    case "ssl-certificate-check":
      return runSslCertificate(tool, title, target);
    case "tls-version-check":
      return runTlsVersionCheck(tool, title, target);
    case "port-check":
      return runPortCheck(tool, title, target, port);
    case "common-port-exposure-check":
      return runCommonPortExposure(tool, title, target);
    default:
      throw new Error("Unsupported network tool.");
  }
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const limited = rateLimit(request, { keyPrefix: "network-tools", max: 30, windowMs: 60_000 });
  if (limited) return limited;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = networkToolSchema.safeParse(body.data);
  if (!parsed.success) {
    return jsonError(parsed.error.flatten(), 400);
  }

  const payload = parsed.data;
  const tool = getNetworkUtilityTool(payload.tool);
  if (!tool) return jsonError("Unknown network tool.", 404);
  const { slug, category, title } = tool;

  async function recordEvent(name: "network_tool_run" | "network_tool_error", status?: ToolResult["status"]) {
    if (!payload.consent.analytics) return;
    try {
      await createEvent(
        {
          name,
          sessionId: payload.sessionId,
          metadata: {
            tool: slug,
            category,
            ...(status ? { status } : {}),
            durationMs: Date.now() - startedAt
          },
          consent: payload.consent
        },
        await requestContext()
      );
    } catch {
      console.warn("Network tool usage analytics could not be recorded.");
    }
  }

  try {
    const output = await runTool(slug, title, payload.target, payload.port, payload.params);
    await recordEvent("network_tool_run", output.status);
    return NextResponse.json({ ok: true, result: output }, { headers: noStoreHeaders });
  } catch (error) {
    await recordEvent("network_tool_error");
    return jsonError(errorMessage(error), 400);
  }
}

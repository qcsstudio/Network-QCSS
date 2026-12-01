import { isIP } from "node:net";

export function socketToolHostInput(input: string, tlsEndpoint = false) {
  const text = input.trim();
  if (tlsEndpoint) {
    const explicitHttps = /^https:\/\//i.test(text);
    if (!text || /[\\\s]/.test(text) || !explicitHttps && /[\/@?#]/.test(text)) throw new Error("Enter a hostname or a standard HTTPS URL.");
    const authority = explicitHttps ? text.slice(8).split(/[/?#]/, 1)[0] : text;
    const url = new URL(explicitHttps ? text : `https://${text}`);
    if (url.port || authority.includes("@")) throw new Error("This check uses HTTPS port 443. Remove custom ports or credentials.");
    if (isIP(url.hostname) === 4 && authority.replace(/:\d+$/, "") !== url.hostname) {
      throw new Error("Enter the IPv4 address in dotted decimal form.");
    }
    return url.hostname;
  }
  if (!text || /[:\/\\@?#\[\]\s]/.test(text)) throw new Error("Enter a hostname or public IPv4 address without a URL, path, or port.");
  const parsed = new URL(`http://${text}`).hostname;
  if (isIP(parsed) === 4 && text !== parsed) throw new Error("Enter the IPv4 address in dotted decimal form.");
  return text;
}

export function interpretHsts(header: string) {
  const directives = new Map<string, string | undefined>();
  const invalid = { valid: false, maxAge: 0, includeSubDomains: false, preload: false };
  for (const item of header.split(";")) {
    if (!item.trim()) continue;
    const directive = /^([a-z0-9!#$%&'*+.^_|~-]+)(?:\s*=\s*([a-z0-9!#$%&'*+.^_|~-]+|"[^"\r\n]*"))?$/i.exec(item.trim());
    if (!directive || directives.has(directive[1].toLowerCase())) return invalid;
    directives.set(directive[1].toLowerCase(), directive[2]);
  }
  const rawAge = directives.get("max-age")?.replace(/^"|"$/g, "") ?? "";
  const maxAge = Number(rawAge);
  if (!/^\d+$/.test(rawAge) || !Number.isSafeInteger(maxAge) || directives.get("includesubdomains") !== undefined) return invalid;
  return { valid: true, maxAge, includeSubDomains: directives.has("includesubdomains"), preload: directives.has("preload") && directives.get("preload") === undefined };
}

function rfc3339Time(value: string | undefined) {
  if (!value) return NaN;
  const fields = /^(\d{4})-(\d{2})-(\d{2})t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!fields) return NaN;
  const [, year, month, day] = fields.map(Number);
  const monthEnd = new Date(0);
  monthEnd.setUTCFullYear(year, month, 0);
  return month >= 1 && month <= 12 && day >= 1 && day <= monthEnd.getUTCDate() ? Date.parse(value) : NaN;
}

function isDisclosureContact(value: string) {
  try {
    const uri = new URL(value);
    return !/\s/.test(value) && uri.protocol !== "http:" && (
      uri.protocol === "https:" ? Boolean(uri.hostname) && !uri.username && !uri.password : Boolean(uri.pathname)
    );
  } catch {
    return false;
  }
}

export function isUtf8TextContentType(contentType: string | null) {
  const [mediaType, ...parameters] = (contentType ?? "").split(";").map(part => part.trim().toLowerCase());
  const charset = parameters.filter(parameter => /^charset\s*=/.test(parameter))
    .map(parameter => parameter.slice(parameter.indexOf("=") + 1).trim().replace(/^"|"$/g, ""));
  return mediaType === "text/plain" && (charset.length === 0 || (charset.length === 1 && charset[0] === "utf-8"));
}

export function interpretSecurityTxt(text: string, contentType: string | null, source: URL, now = Date.now()) {
  const fields: { field: string; value: string }[] = [];
  const recognizable = new Set(["contact", "expires", "encryption", "policy", "hiring", "preferred-languages", "canonical", "acknowledgments"]);
  for (const line of text.split(/\r?\n/)) {
    if (line === "-----BEGIN PGP SIGNATURE-----") break;
    const match = /^([a-z-]+):[\t ]*(.+)$/i.exec(line);
    if (match && recognizable.has(match[1].toLowerCase()) && match[2].trim()) {
      fields.push({ field: match[1], value: match[2].trim() });
    }
  }
  const values = (field: string) => fields.filter(item => item.field.toLowerCase() === field).map(item => item.value);
  const warnings: string[] = [];
  const expires = values("expires");
  const expiryTime = rfc3339Time(expires[0]);
  const canonical = values("canonical");
  if (source.protocol !== "https:") warnings.push("The file was not served over HTTPS.");
  if (!isUtf8TextContentType(contentType)) warnings.push("The response should be text/plain with UTF-8 encoding.");
  if (text.includes("\ufffd")) warnings.push("The body contains characters that did not decode cleanly as UTF-8.");
  if (!values("contact").length || !values("contact").every(isDisclosureContact)) warnings.push("Provide valid Contact URIs.");
  if (expires.length !== 1 || !Number.isFinite(expiryTime)) warnings.push("Provide exactly one valid Expires timestamp.");
  else if (expiryTime <= now) warnings.push("The Expires timestamp is in the past.");
  if (canonical.length && !canonical.includes(source.href)) warnings.push("No Canonical field matches the retrieved document URL.");
  return { fields: fields.slice(0, 30).map(({ field, value }) => ({ field, value: value.slice(0, 180) })), warnings };
}

export function classifyDnsbl(list: "Spamhaus ZEN" | "Spamcop", records: string[], errorCode?: string) {
  if (errorCode === "ENOTFOUND") return "not listed";
  if (errorCode || !records.length || records.some(record => record.startsWith("127.255.255."))) return "inconclusive";
  if (list === "Spamhaus ZEN" ? records.some(record => /^127\.0\.0\.(?:[2349]|10|11)$/.test(record)) : records.includes("127.0.0.2")) return "listed";
  return "inconclusive";
}

export function assessCertificateDates(validFrom: string | undefined, validTo: string | undefined, now = Date.now()) {
  const from = Date.parse(validFrom ?? "");
  const to = Date.parse(validTo ?? "");
  const daysRemaining = Number.isFinite(to) ? Math.ceil((to - now) / 86_400_000) : null;
  const state = !Number.isFinite(from) || !Number.isFinite(to) || to <= from ? "unreadable"
    : now < from ? "not yet valid"
    : now >= to ? "expired"
    : "current";
  return { state, daysRemaining };
}

export function robotsDirectives(text: string) {
  const lines = text.split(/\r?\n/).map(line => line.split("#", 1)[0].trim());
  const count = (field: RegExp) => lines.filter(line => field.test(line)).length;
  return {
    userAgents: count(/^user-agent[\t ]*:[\t ]*\S/i),
    allows: count(/^allow[\t ]*:[\t ]*\//i),
    disallows: count(/^disallow[\t ]*:[\t ]*\//i),
    sitemaps: count(/^sitemap[\t ]*:[\t ]*https?:\/\//i),
  };
}

export function advertisesHttp3(altSvc: string, recordData: string[]) {
  const alternatives = altSvc.matchAll(/(?:^|,)\s*h3\s*=\s*"[^"\s,]*:([1-9]\d{0,4})"/g);
  const header = [...alternatives].some(match => Number(match[1]) <= 65_535);
  const dns = recordData.some(data => {
    if (!/^[1-9]\d*\s+\S+\s/.test(data)) return false;
    const alpn = /(?:^|\s)alpn=(?:"([^"]+)"|([^\s]+))/.exec(data);
    return (alpn?.[1] ?? alpn?.[2] ?? "").split(",").includes("h3");
  });
  return { header, dns };
}

export function inspectEnforcedCsp(header: string) {
  if (!header.trim()) return ["An enforcing Content-Security-Policy header was not observed."];
  const policies = header.split(",").map(serialized => {
    const directives = new Map<string, string[]>();
    for (const field of serialized.split(";")) {
      const [name, ...values] = field.trim().split(/[\t ]+/);
      const key = name.toLowerCase();
      if (key && !directives.has(key)) directives.set(key, values);
    }
    return directives;
  });
  const findings: string[] = [];
  for (const [index, policy] of policies.entries()) {
    const prefix = policies.length > 1 ? `Policy ${index + 1}. ` : "";
    const scripts = policy.get("script-src") ?? policy.get("default-src") ?? [];
    const elements = policy.get("script-src-elem") ?? scripts;
    const attributes = policy.get("script-src-attr") ?? scripts;
    if ([elements, attributes].some(sources => sources.includes("'unsafe-inline'") && !sources.some(source => /^'(?:nonce|sha(?:256|384|512))-[a-z0-9+/_-]+={0,2}'$/i.test(source)))) {
      findings.push(prefix + "An effective script source list contains an inline script allowance.");
    }
    if (scripts.includes("'unsafe-eval'")) findings.push(prefix + "The script policy permits string evaluation.");
    if (policy.get("default-src")?.includes("*")) findings.push(prefix + "The default source list contains an unrestricted wildcard.");
    if (!policy.has("frame-ancestors")) findings.push(prefix + "Review the intended framing policy. This header contains no frame-ancestors directive.");
    if (!policy.get("report-to")?.length && !policy.get("report-uri")?.length) findings.push(prefix + "No policy reporting directive was observed.");
  }
  return findings;
}

export function interpretCors(headers: Headers, sampleOrigin: string, status: number) {
  const allowOrigin = headers.get("access-control-allow-origin");
  const allowCredentials = headers.get("access-control-allow-credentials");
  const vary = headers.get("vary");
  const findings: string[] = [];
  if (status < 200 || status >= 300) findings.push("The observed response was not successful. Review the final endpoint separately.");
  if (allowCredentials && allowCredentials !== "true") findings.push("The credentials header does not contain the recognized exact value.");
  if (allowOrigin === "*" && allowCredentials === "true") findings.push("Browsers reject credentialed CORS with a wildcard origin.");
  if (allowOrigin === sampleOrigin) {
    findings.push("The diagnostic origin was echoed in this response. Review the intended origin policy.");
    if (!vary?.split(",").some(field => field.trim().toLowerCase() === "origin")) findings.push("If the response varies by Origin, include Origin in Vary.");
  }
  if (allowOrigin?.includes(",")) findings.push("The origin header contains multiple values. A browser expects one origin or a wildcard.");
  return { allowOrigin, allowCredentials, vary, findings };
}

export function reviewFirewallText(source: string, style: string) {
  const lines = source.split(/\r?\n/).map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter(({ line }) => line && !/^(?:#|!|\/\/)/.test(line)).slice(0, 500);
  const seen = new Map<string, number>();
  const findings: { line: number; severity: string; finding: string }[] = [];
  for (const { line, lineNumber } of lines) {
    if (style === "generic" && /^(?:permit|deny|allow|drop)\s/i.test(line)) {
      const original = seen.get(line);
      if (original !== undefined) findings.push({ line: lineNumber, severity: "medium", finding: `Exact repeat of line ${original}` });
      else seen.set(line, lineNumber);
    }
    const allow = /^(?:permit|allow)\s+([^#]+)$/i.exec(line);
    if (allow && /(?:^all$|\bany\s+any\b|\b0\.0\.0\.0\/0\b)/i.test(allow[1].trim())) {
      findings.push({ line: lineNumber, severity: "high", finding: "Explicit broad allow pattern" });
    }
    if (/^\[disabled\]|^set\s+(?:status\s+disable|disabled\s+yes)(?:\s|$)/i.test(line)) {
      findings.push({ line: lineNumber, severity: "low", finding: "Disabled marker found" });
    }
  }
  return { inspected: lines.length, findings };
}

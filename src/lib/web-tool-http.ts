import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";

const redirects = new Set([301, 302, 303, 307, 308]);
const maxTextBytes = 512 * 1024;

type ResolvedAddress = { address: string; family: number };
type WebHop = {
  url: URL;
  status: number;
  statusText: string;
  headers: Headers;
  body?: Buffer;
};
type RequestOptions = { signal: AbortSignal; origin?: string; readText: boolean };

function isPublicAddress(address: string) {
  if (!ipaddr.isValid(address)) return false;
  const numeric = ipaddr.parse(address);
  if (numeric.range() !== "unicast") return false;
  if (numeric.kind() === "ipv4") return true;
  const [first, second, third] = numeric.toByteArray();
  const documentation = first === 0x3f && second === 0xff && (third & 0xf0) === 0;
  return (first & 0xe0) === 0x20 && !documentation;
}

// All resolved addresses must be public. Use the validated result in the socket
// lookup so a later DNS answer cannot replace it before the connection.
export async function resolvePublicAddress(hostname: string) {
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true, order: "ipv4first" });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("The web hostname did not resolve exclusively to public addresses.");
  }
  return addresses[0];
}

export function pinDiagnosticAddress(resolved: ResolvedAddress) {
  const lookup: LookupFunction = (_hostname, _options, callback) => callback(null, resolved.address, resolved.family);
  return { family: resolved.family, lookup };
}

function normalizeWebHop(input: URL) {
  const url = new URL(input);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only public HTTP and HTTPS endpoints are supported.");
  if (url.username || url.password || url.port) throw new Error("Use a standard HTTP or HTTPS URL without credentials or a custom port.");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!isIP(hostname) && (!hostname.includes(".") || /\.(?:localhost|local|internal)$/.test(hostname))) {
    throw new Error("Internal and localhost web targets are not supported.");
  }
  url.hash = "";
  return { url, hostname };
}

export function webToolUrl(input: string, requiredPath?: string, useHttps = false) {
  const text = input.trim();
  if (!text) throw new Error("Enter a public HTTP or HTTPS URL.");
  const { url } = normalizeWebHop(new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`));
  if (requiredPath) {
    url.pathname = requiredPath;
    url.search = "";
  }
  if (useHttps) url.protocol = "https:";
  return url;
}

async function readBoundedText(response: IncomingMessage) {
  const encoding = response.headers["content-encoding"]?.toLowerCase();
  const decoder = encoding === "gzip" ? createGunzip()
    : encoding === "deflate" ? createInflate()
    : encoding === "br" ? createBrotliDecompress()
    : null;
  if (encoding && encoding !== "identity" && !decoder) {
    response.destroy();
    throw new Error("The metadata file used an unsupported content encoding.");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of decoder ? response.compose(decoder) : response) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maxTextBytes) throw new Error("The metadata file exceeds the supported size.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

function requestWebHop(url: URL, resolved: ResolvedAddress, options: RequestOptions): Promise<WebHop> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET",
      ...pinDiagnosticAddress(resolved),
      agent: false,
      signal: options.signal,
      headers: {
        "user-agent": "QuantumCrafters-Network-Tool/1.0",
        "accept-encoding": "identity",
        ...(options.origin ? { origin: options.origin } : {}),
      },
    }, response => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (value?.length) headers.set(key, value.join(", "));
      }
      const status = response.statusCode ?? 0;
      const observation = { url, status, statusText: response.statusMessage ?? "", headers };
      if (options.readText && status >= 200 && status < 300) {
        void readBoundedText(response).then(body => resolve({ ...observation, body }), reject);
      } else {
        resolve(observation);
        response.destroy();
      }
    });
    request.once("error", reject);
    request.end();
  });
}

type WebOptions = { follow?: boolean; secureOnly?: boolean; readText?: boolean; origin?: string; timeoutMs?: number };

export async function readPublicWeb(
  input: URL,
  options: WebOptions = {},
  resolveAddress = resolvePublicAddress,
  requestHop = requestWebHop,
) {
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const hops: WebHop[] = [];
  const visited = new Set<string>();
  let current = input;
  let end: "response" | "loop" | "redirect-limit" | "insecure-redirect" | "invalid-redirect" = "response";

  while (hops.length < 8) {
    const { url, hostname } = normalizeWebHop(current);
    if (visited.has(url.href)) {
      end = "loop";
      break;
    }
    if (options.secureOnly && url.protocol !== "https:") {
      if (!hops.length) throw new Error("This metadata check requires an HTTPS URL.");
      end = "insecure-redirect";
      break;
    }
    visited.add(url.href);
    const resolved = await resolveAddress(hostname);
    signal.throwIfAborted();
    const response = await requestHop(url, resolved, { signal, origin: options.origin, readText: options.readText === true });
    hops.push(response);
    const location = response.headers.get("location");
    if (!options.follow || !redirects.has(response.status) || !location) break;
    try {
      current = normalizeWebHop(new URL(location, url)).url;
    } catch {
      end = "invalid-redirect";
      break;
    }
    if (hops.length === 8) end = "redirect-limit";
  }
  return { response: hops[hops.length - 1], hops, end };
}

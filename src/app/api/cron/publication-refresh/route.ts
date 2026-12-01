import { timingSafeEqual } from "node:crypto";
import { isAutomationRequest } from "@/lib/automation-auth";
import { retryScopedPublication } from "@/lib/prisma";
import { logScopedPublicationFailure, scopedPublicationEnabled } from "@/lib/qcs-publication/scoped-publication";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow, noarchive" };
const eventPattern = /^qcs-xid-[1-9][0-9]{0,19}-[a-f0-9]{16}$/;

function isPublicationController(request: Request) {
  const value = request.headers.get("x-qcs-publication-controller") ?? "";
  const secret = process.env.QCS_SCOPED_PUBLICATION_CONTROL_TOKEN ?? "";
  const hex = /^[a-f0-9]{64}$/;
  return hex.test(value) && hex.test(secret) && timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(secret, "hex"));
}

export async function POST(request: Request) {
  if (!scopedPublicationEnabled()) return Response.json({ ok: false, error: "Not found." }, { status: 404, headers });
  if (!isPublicationController(request) && !await isAutomationRequest(request)) {
    return Response.json({ ok: false, error: "Unauthorized." }, { status: 401, headers });
  }

  const entries = [...new URL(request.url).searchParams];
  const eventId = entries[0]?.[1];
  const contentLength = request.headers.get("content-length");
  const hasBody = (contentLength !== null && contentLength !== "0") || request.headers.has("transfer-encoding");
  if (hasBody || (entries.length && (entries.length !== 1 || entries[0][0] !== "eventId" || !eventPattern.test(eventId ?? "")))) {
    return Response.json({ ok: false, error: "Use an empty request with an optional publication event ID." }, { status: 400, headers });
  }
  try {
    const result = await retryScopedPublication(eventId);
    return result.status === "waiting-for-commit"
      ? Response.json({ ok: true, result }, { status: 202, headers: { ...headers, "Retry-After": "5" } })
      : Response.json({ ok: true, result }, { headers });
  } catch (error) {
    logScopedPublicationFailure({ code: error instanceof Error ? error.name : undefined, id: eventId });
    return Response.json({ ok: false, error: "The publication refresh is awaiting recovery." }, { status: 503, headers });
  }
}

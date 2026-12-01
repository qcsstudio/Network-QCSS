import { NextResponse, type NextRequest } from "next/server";
import { publicationPrivateHeaders, publicationRenderHeader, verifyPublicationRender }
  from "@/lib/publication-render-auth.mjs";

export function proxy(request: NextRequest) {
  const header = request.headers.get(publicationRenderHeader);
  if (header === null) return NextResponse.next();
  const claim = verifyPublicationRender({ url: request.url, method: request.method, header });
  if (claim?.kind !== "html" || request.headers.has("rsc") || request.headers.has("next-router-state-tree")
    || request.headers.has("next-router-prefetch") || request.headers.has("next-router-segment-prefetch")) {
    return new NextResponse(null, { status: 404, headers: publicationPrivateHeaders });
  }
  return NextResponse.next({ headers: { ...publicationPrivateHeaders, "X-QCS-Source-Proof": claim.sourceIdentity } });
}

export const config = {
  matcher: "/security-advisories/google-cloud-advisory-437a7efc603f4ba6"
};

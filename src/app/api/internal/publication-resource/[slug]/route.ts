import { getPublicationResourceArtworkSource } from "@/lib/content-posts";
import {
  isPublicationResourceSlug,
  publicationPrivateHeaders,
  publicationRenderHeader,
  publicationResourceProof,
  verifyPublicationRender
} from "@/lib/publication-render-auth.mjs";
import { renderResourceArtwork } from "@/lib/resource-artwork";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const claim = verifyPublicationRender({
    url: request.url, method: request.method, header: request.headers.get(publicationRenderHeader)
  });
  if (claim?.kind !== "hero-image" || !isPublicationResourceSlug(slug) || claim.path !== `/resources/${slug}/visual`) {
    return new Response(null, { status: 404, headers: publicationPrivateHeaders });
  }
  const source = await getPublicationResourceArtworkSource(slug);
  if (!source) return new Response(null, { status: 409, headers: publicationPrivateHeaders });
  const proof = publicationResourceProof(claim.path, source.post, source.revision, source.updatedAt);
  if (proof !== claim.sourceIdentity) return new Response(null, { status: 409, headers: publicationPrivateHeaders });
  return renderResourceArtwork(source.post, { ...publicationPrivateHeaders, "X-QCS-Source-Proof": proof });
}

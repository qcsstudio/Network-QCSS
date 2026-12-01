import { getPublishedBlogPost } from "@/lib/content-posts";
import { getContextualEditorialImage } from "@/lib/editorial-image-generation";
import { renderResourceArtwork } from "@/lib/resource-artwork";

export const runtime = "nodejs";
export const revalidate = 3600;

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPublishedBlogPost(slug);
  const generated = await getContextualEditorialImage("content_post", slug, "hero");
  if (generated) {
    return new Response(generated.image, {
      headers: {
        "Cache-Control": "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400",
        "Content-Type": generated.mimeType
      }
    });
  }
  return renderResourceArtwork(post, {
    "Cache-Control": "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400"
  });
}

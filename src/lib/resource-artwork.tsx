import { ImageResponse } from "next/og";
import { EditorialArtwork } from "@/components/editorial-artwork";
import type { BlogPost } from "@/lib/blog";
import { qcsEditorialLogo } from "@/lib/editorial-logo";
import { fallbackVisualProfile, resourceVisualProfile } from "@/lib/editorial-visuals";

export async function renderResourceArtwork(post: BlogPost | undefined, headers: HeadersInit) {
  const title = post?.title || "QCS Network Intelligence";
  const logo = await qcsEditorialLogo();
  const profile = post ? resourceVisualProfile(post) : fallbackVisualProfile(title);
  return new ImageResponse(
    <EditorialArtwork format="hero" logoUrl={logo} profile={profile} title={title} />,
    { width: 1440, height: 810, headers }
  );
}

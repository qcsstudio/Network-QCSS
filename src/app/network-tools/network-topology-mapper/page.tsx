import { Studio } from "@/components/topology/studio";
import { StructuredData } from "@/components/structured-data";
import { siteConfig } from "@/lib/content";
import { getNetworkUtilityTool } from "@/lib/network-tools";
import { createPageMetadata } from "@/lib/seo";

const tool = getNetworkUtilityTool("network-topology-mapper")!;
const path = "/network-tools/" + tool.slug;

export const metadata = createPageMetadata({
  title: tool.title + " | Topology Studio",
  description: tool.description,
  path,
  keywords: tool.searchIntent,
});

export default function TopologyPage() {
  return <>
    <StructuredData data={{
      "@context": "https://schema.org", "@type":"WebApplication",
      name:"QCS Topology Studio", applicationCategory:"NetworkApplication", operatingSystem:"Web",
      url: siteConfig.url + path, description:tool.description, offers:{ "@type":"Offer", price:"0", priceCurrency:"INR" },
    }}/>
    <Studio/>
  </>;
}

// Build the same editor for a workstation without a web server or an internet connection.
import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const bundle = await build({
  stdin: {
    contents: `import {createRoot} from "react-dom/client";
      import {Studio} from "./src/components/topology/studio";
      createRoot(document.getElementById("root")).render(<Studio standalone/>);`,
    resolveDir: process.cwd(), loader:"tsx"
  },
  bundle:true, write:false, platform:"browser", target:"es2022", jsx:"automatic",
  define:{"process.env.NODE_ENV":'"production"'}, minify:true, legalComments:"inline",
  outfile:"studio.js"
});

const source = ext => bundle.outputFiles.find(f=>f.path.endsWith(ext)).text;
const fontLicense = await readFile("public/brand/consulting/OFL.txt","utf8");
const font = async name => (await readFile("public/brand/consulting/geist-"+name+"latin.woff2")).toString("base64");
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>Topology Studio | QCS network tools</title>
<script type="text/plain" id="geist-license">${fontLicense}</script>
<style>
@font-face {font-family:Geist;font-weight:100 900;src:url(data:font/woff2;base64,${await font("")})}
@font-face {font-family:GeistMono;font-weight:100 900;src:url(data:font/woff2;base64,${await font("mono-")})}
body{margin:0;--font-qcs-sans:Geist;--font-qcs-mono:GeistMono}
${source(".css")}</style>
</head><body><div id="root"></div><script>${source(".js").replace(/<\/script/gi,"<\\/script")}</script></body></html>`;
await mkdir("artifacts",{recursive:true});
await writeFile("artifacts/QCS-Topology-Studio.html",html);
console.log("Offline HTML built", Buffer.byteLength(html),"bytes");

// The static tools host serves a standalone document at this same public path.
const slug = "network-topology-mapper";
const url = "https://www.qcsstudio.com/network-tools/" + slug;
const description = "Build editable network diagrams from saved CDP, LLDP or CSV reports. Compare site surveys, check link impact and export Visio, PDF and draw.io files locally.";
const schema = {
  "@context": "https://schema.org", "@type": "WebApplication", name: "QCS Topology Studio",
  url, description, applicationCategory: "NetworkApplication", operatingSystem: "Any",
  offers: { "@type": "Offer", price: "0", priceCurrency: "INR" }
};
const page = html.replace(/<title>.*?<\/title>/, `<title>Network Topology Mapper · Topology Studio | QCS</title>
<link rel="canonical" href="${url}"><meta name="description" content="${description}">
<meta name="robots" content="index, follow"><meta property="og:title" content="Network Topology Mapper | QCS"><meta property="og:url" content="${url}">
<script type="application/ld+json">${JSON.stringify(schema)}</script>`)
  .replace('<div id="root"></div>', `<div id="root"><h1>QCS Topology Studio</h1><p>${description}</p><noscript>Enable JavaScript to build a network diagram. <a href="/network-tools">All network tools</a></noscript></div>`);
await mkdir("artifacts/network-tools", { recursive: true });
await writeFile(`artifacts/network-tools/${slug}.html`, page);
console.log("Static tools HTML built", Buffer.byteLength(page), "bytes");

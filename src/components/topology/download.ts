import { cableCsv, deviceCsv, drawio, interfaceCsv } from "@/lib/topology/exports";
import { projectFile, type Project } from "@/lib/topology/model";
import { vsdx } from "@/lib/topology/vsdx";
import { reportPdf } from "@/lib/topology/pdf";

export type ExportFormat = "drawio" | "png" | "svg" | "devices" | "cables" | "interfaces" | "json" | "vsdx" | "pdf";

async function raster(svg: SVGSVGElement, source: Blob, print: boolean) {
  const width = Number(svg.getAttribute("width"));
  const height = Number(svg.getAttribute("height"));
  if (!(width > 0 && height > 0 && Number.isFinite(width * height))) {
    throw new Error("The map has no printable area.");
  }
  // Keep even a very wide or tall map within browser canvas limits.
  const scale = print ? Math.min(3400 / width, 2000 / height)
    : Math.min(2, 8192 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const url = URL.createObjectURL(source);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unable to render the map. Export as SVG instead.");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob) resolve(blob);
        else reject(new Error("Image conversion failed. Export the map as SVG instead."));
      }, print ? "image/jpeg" : "image/png", .96);
    });
    return { data, width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export async function download(format: ExportFormat, project: Project, svg?: SVGSVGElement | null): Promise<void> {
  const slug = project.title.normalize("NFC").replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/^-|-$/g, "");
  const base = "qcs-" + (Array.from(slug).slice(0, 50).join("") || "topology");
  let filename = `${base}.${format}`;
  let file: Blob;
  switch (format) {
    case "vsdx":
      file = vsdx(project);
      break;
    case "drawio":
      file = new Blob([drawio(project, project.title)], { type: "application/vnd.jgraph.mxfile" });
      break;
    case "json":
      file = new Blob([projectFile(project)], { type: "application/json" });
      break;
    case "cables":
    case "interfaces":
    case "devices":
      filename = `${base}-${format}.csv`;
      file = new Blob([{ cables: cableCsv, devices: deviceCsv, interfaces: interfaceCsv }[format](project)], { type: "text/csv;charset=utf-8" });
      break;
    case "svg":
    case "pdf":
    case "png":
      if (!svg) throw new Error("A full map is required for this format.");
      file = new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml;charset=utf-8" });
      if (format === "png") file = (await raster(svg, file, false)).data;
      if (format === "pdf") file = reportPdf(project, await raster(svg, file, true));
      break;
  }

  const anchor = document.createElement("a");
  anchor.download = filename;
  anchor.href = URL.createObjectURL(file);
  anchor.hidden = true;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Revoking in the click handler can cancel a download in some browsers.
    window.setTimeout(() => URL.revokeObjectURL(anchor.href), 30_000);
  }
}

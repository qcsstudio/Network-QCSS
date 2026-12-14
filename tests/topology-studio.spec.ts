import { expect, test } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { networkUtilityTools } from "../src/lib/network-tools";
import { readFile } from "node:fs/promises";
import { XMLValidator } from "fast-xml-parser";
import { readProject } from "../src/lib/topology/model";

const offline = !!process.env.TOPOLOGY_OFFLINE;
const url = offline ? pathToFileURL("artifacts/QCS-Topology-Studio.html").href : "/network-tools/network-topology-mapper";
test.use({channel:"chromium",viewport:{width:1440,height:900}});
test.setTimeout(120000);

test("generated directory opens the hydrated QCS mapper without third-party scripts",async ({page})=>{
  const build=process.env.TOPOLOGY_STATIC_BUILD;
  test.skip(!build,"Set TOPOLOGY_STATIC_BUILD to the Next.js build directory to inspect production output.");
  const errors:string[]=[];
  const external:string[]=[];
  page.on("pageerror",e=>errors.push(e.message));
  // Serve the generated HTML and client chunks entirely from the build folder.
  await page.route("**/*",async route=>{
    const {pathname,hostname}=new URL(route.request().url());
    if(hostname!=="studio.invalid") {external.push(hostname); return route.abort();}
    if(pathname.startsWith("/_next/static/")) {
      return route.fulfill({path:build+decodeURIComponent(pathname.slice(6))});
    }
    if(route.request().isNavigationRequest() && ["/network-tools","/network-tools/network-topology-mapper"].includes(pathname)){
      return route.fulfill({path:build+"/server/app"+pathname+".html"});
    }
    return route.fulfill({status:204});
  });
  await page.goto("https://studio.invalid/network-tools");
  const count = networkUtilityTools.length;
  await expect(page).toHaveTitle(new RegExp(`${count + 1} Free Network Tools`));
  await expect(page.locator("a.directory-tool")).toHaveCount(count);
  await expect(page.locator('a[href="/network-tools/toolkit"]')).toHaveCount(1);
  const link=page.locator('a.directory-tool[href="/network-tools/network-topology-mapper"]');
  await expect(link).toBeVisible();
  await page.getByRole("searchbox",{name:"Search tools"}).fill("Topology Studio");
  await expect(page.locator("a.directory-tool")).toHaveCount(1);
  await link.click();
  await expect(page.getByRole("heading",{name:"Topology Studio"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Import data"})).toBeVisible();
  await expect(page.getByRole("searchbox",{name:"Search devices"})).toHaveCSS("padding-left","33px");
  await page.evaluate(()=>document.fonts.ready);
  await page.getByRole("button",{name:"Import data"}).click();
  await expect(page.getByRole("button",{name:"Review data"})).toBeDisabled();
  await page.getByRole("button",{name:"Close dialog"}).click();
  await page.screenshot({path:"artifacts/topology-qcs.png"});
  await page.getByRole("button",{name:"New topology"}).click();
  await page.getByRole("button",{name:"Try two-site example"}).click();
  await page.getByLabel(/I can process/).check();
  await page.screenshot({path:"artifacts/topology-builder-qcs.png"});
  await page.getByRole("button",{name:"Parse captures"}).click();
  await expect(page.getByRole("dialog")).toContainText("Connection evidence");
  await page.getByRole("button",{name:"Close dialog"}).click();
  await page.getByRole("button",{name:"Dashboard"}).click();
  await expect(page.getByRole("dialog")).toContainText("Saved projects");
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

test("open the sample, navigate the inventory, and use small screens", async ({page})=>{
  const errors:string[]=[];
  page.on("pageerror", e=>errors.push(e.message));
  await page.goto(url);
  await expect(page.getByRole("heading",{name:"Topology Studio"})).toBeVisible();
  await expect(page.locator("main svg[aria-label='Network diagram'] [data-device]")).toHaveCount(9);
  await page.evaluate(()=>document.fonts.ready);
  await page.screenshot({path:"artifacts/topology-studio.png"});
  await page.getByRole("searchbox").fill("LOBBY");
  await expect(page.locator("aside button").filter({hasText:"ACC-SW-01"})).toHaveCount(0);
  await page.getByRole("searchbox").clear();
  await page.getByRole("button",{name:"Data check",exact:false}).click();
  await expect(page.getByRole("dialog")).toContainText("One-sided links · 2");
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole("button",{name:"Open inventory"})).toBeVisible();
  await page.screenshot({path:"artifacts/topology-mobile.png"});
  await page.getByRole("button",{name:"Open inventory"}).click();
  await page.getByRole("button",{name:/Links 9/}).click();
  await expect(page.locator("aside")).toContainText("One-sided");
  await page.getByRole("button",{name:"Close inventory"}).click();
  await page.getByRole("button",{name:"Import data",exact:false}).or(page.getByRole("button",{name:"Import",exact:true})).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(errors).toEqual([]);
});

test("review imports, edit the graph, export full map and reopen", async ({page})=>{
  const requests:string[]=[];
  await page.goto(url);
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  await expect(button("Export")).toBeVisible();
  page.on("request", req=>requests.push(req.url()+" "+req.postData()));
  if(offline) await page.context().setOffline(true);
  await button("Import data").click();
  const input=page.getByLabel("Paste output or CSV");
  await input.fill("unrecognized raw capture sentinel-qcs-73");
  await button("Review data").click();
  await expect(button("Build map")).toBeDisabled();
  await button("Back").click();
  await button("Clear text").click();
  await button("Load example").click();
  await page.screenshot({path:"artifacts/topology-import.png"});
  await button("Review data").click();
  await expect(page.getByRole("dialog")).toContainText("3 devices · 2 links");
  await button("Build map").click();
  const device=page.locator("svg[aria-label='Network diagram'] [data-device]").first();
  const before=await device.getAttribute("transform");
  const b=await device.boundingBox();
  await page.mouse.move(b!.x+80,b!.y+45);
  await page.mouse.down();
  await page.mouse.move(b!.x+170,b!.y+55,{steps:8});
  await page.mouse.up();
  await expect(device).not.toHaveAttribute("transform",before!);
  await device.click();
  await page.getByLabel("Device name").fill("SITE-CORE");
  await button("Save changes").click();
  await expect(device).toContainText("SITE-CORE");
  await button("Zoom in").click();
  let file="";
  for(const [item,suffix] of [["Save project",".json"],["Editable diagram",".drawio"],["Vector image",".svg"],["High-res image",".png"],["Device inventory","-devices.csv"],["Cable list","-cables.csv"]]) {
    await button("Export").click();
    const event=page.waitForEvent("download",{timeout:15000});
    await page.getByRole("button",{name:new RegExp(item)}).click();
    const download=await event;
    expect(download.suggestedFilename().endsWith(suffix)).toBeTruthy();
    const content=await readFile((await download.path())!);
    if(suffix===".png"){
      expect(content.subarray(1,4).toString()).toBe("PNG");
      expect(content.length).toBeGreaterThan(5000);
      await download.saveAs("artifacts/topology-export.png");
    } else {
      expect(content.toString()).toContain("SITE-CORE");
      if (suffix===".drawio" || suffix===".svg") expect(XMLValidator.validate(content.toString())).toBe(true);
      if(suffix===".json"){
        file=content.toString();
        expect(readProject(file).links).toHaveLength(2);
        expect(file).not.toContain("show cdp");
      }
    }
  }
  await button("Project options").click();
  await button("New blank map").click();
  await button("Add device").first().click();
  await page.getByLabel("Device name").fill("SW01");
  await page.getByRole("dialog").getByRole("button",{name:"Add device"}).click();
  await expect(device).toContainText("SW01");
  await button("Undo").click();
  await expect(device).toHaveCount(0);
  await button("Redo").click();
  await expect(device).toContainText("SW01");
  await button("Import data").click();
  await page.locator('input[type="file"]').setInputFiles({name:"site.json",mimeType:"application/json",buffer:Buffer.from(file)});
  await button("Review data").click();
  await button("Build map").click();
  await expect(device).toContainText("SITE-CORE");
  expect(requests.join("")).not.toContain("sentinel-qcs-73");
  // PNG rendering decodes a local SVG blob. No network requests should occur.
  if (offline) expect(requests.filter(request=>!request.startsWith("blob:"))).toEqual([]);
});

test("connect, correct a port, undo removal and change layout", async ({page})=>{
  await page.goto(url);
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  const dialog=page.getByRole("dialog");
  const map=page.getByLabel("Network diagram",{exact:true});
  const links=map.locator("[data-link]");
  await button("Connect").click();
  await map.locator("[data-device=r1]").click();
  await map.locator("[data-device=r2]").click();
  await dialog.getByLabel("Port A").fill("Gi9/1");
  await dialog.getByLabel("Port B").fill("Gi9/2");
  await dialog.getByRole("button",{name:"Add link"}).click();
  await expect(links).toHaveCount(10);
  await expect(links.last()).toHaveAccessibleName(/Gi9\/1.*Gi9\/2.*Manual/);
  const existing=map.locator("[data-link='c1-c2']");
  await existing.press("Enter");
  await dialog.getByLabel("Port A").fill("Gi9/3");
  await button("Save changes").click();
  await expect(existing).toHaveAccessibleName(/Gi9\/3.*Manual/);
  await links.last().press("Enter");
  await button("Delete").click();
  await button("Remove").click();
  await expect(links).toHaveCount(9);
  await button("Undo").click();
  await expect(links).toHaveCount(10);
  for (const mode of ["Radial","Layered"]) {
    await button("Auto layout").click();
    await button(mode).click();
    await expect(links).toHaveCount(10);
  }
  await button("View options").click();
  await button("Port labels").click();
  await button("View options").click();
  await button("IP addresses").click();
  await expect(map).not.toContainText("Gi9/3");
  await expect(map).not.toContainText("10.0.1.1");
  await expect(page.locator("main [hidden] svg").first()).not.toContainText("10.0.1.1");
});

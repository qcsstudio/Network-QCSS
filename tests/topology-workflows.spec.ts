import { expect, test, type Page } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { readProject } from "../src/lib/topology/model";
import { surveyExample } from "../src/lib/topology/survey";

const url = process.env.TOPOLOGY_OFFLINE ? pathToFileURL("artifacts/QCS-Topology-Studio.html").href : "/network-tools/network-topology-mapper";
test.use({channel:"chromium",viewport:{width:1440,height:900},actionTimeout:10000});
test.setTimeout(90000);
const button=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
async function exportMap(page:Page,pattern:RegExp) {
  await button(page,"Export").click();
  const waiting=page.waitForEvent("download",{timeout:18000});
  await page.getByRole("button",{name:pattern}).click();
  const file=await waiting;
  return {name:file.suggestedFilename(),data:await readFile((await file.path())!)};
}
test("guided two-site survey retains edited details, source lines, symbols, roles and interfaces",async({page})=>{
  const errors:string[]=[];
  const external:string[]=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.goto(url);
  await expect(button(page,"New topology")).toBeVisible();
  page.on("request",r=>{if(/^https?:/.test(r.url()))external.push(r.url());});
  const dialog=page.getByRole("dialog");
  const click=async(name:string)=>button(page,name).click({timeout:6000});
  await click("New topology");
  await click("3 sites");
  await page.getByLabel("Site 1 name").fill("HQ");
  await page.getByLabel("Site 2 name").fill("hq");
  await page.getByLabel("Site 3 name").fill("Lab");
  await expect(dialog).toContainText("unique name");
  await dialog.getByText(/CLI capture guide/).click();
  await page.getByLabel("Device family").selectOption("Juniper Junos");
  await expect(dialog).toContainText("show interfaces terse");
  await dialog.getByText(/CLI capture guide/).click();
  await click("Try two-site example");
  await expect(button(page,"Parse captures")).toBeDisabled();
  await dialog.getByLabel(/I can process/).check();
  await page.screenshot({path:"artifacts/topology-builder.png"});
  await click("Parse captures");
  await expect(dialog).toContainText("Inventory fields complete");
  await dialog.getByText(/Connection evidence/).click();
  await expect(dialog).toContainText("HQ-CORE.txt:10");
  await expect(dialog).toContainText("Both ends");
  await click("Edit details");
  await dialog.getByLabel("Device name",{exact:true}).fill("OFFICE-HUB");
  await dialog.getByLabel("Management IP").fill("192.0.2.111");
  await dialog.getByLabel("Serial number").fill("QCS-SYNTHETIC");
  await dialog.getByText("Interfaces · 1").click();
  await dialog.getByLabel("Description").fill("Lab link");
  await click("Stencils");
  await click("Fibre 32");
  await page.screenshot({path:"artifacts/topology-stencils.png"});
  await click("Device roles");
  await dialog.getByLabel("Layout tier").selectOption("Distribution");
  await dialog.getByRole("combobox",{name:"Device role",exact:true}).selectOption("core");
  await click("Build topology");
  const map=page.getByLabel("Network diagram",{exact:true});
  await expect(map.locator("[data-site]")).toHaveCount(2);
  await expect(map.locator("[data-link]")).toHaveCount(1);
  await map.locator("[data-link]").first().press("Enter");
  await expect(dialog).toContainText("BRANCH-SW.txt:10");
  await click("Close dialog");
  const file=await exportMap(page,/Save project/);
  const project=readProject(file.data.toString());
  expect(project.devices[0]).toMatchObject({name:"OFFICE-HUB",stencil:"Fibre 32",tier:"Distribution",site:"Head office",serial:"QCS-SYNTHETIC"});
  expect(project.devices[0].interfaces?.[0].description).toBe("Lab link");
  expect(file.data.toString()).not.toContain("show version");
  const csv=await exportMap(page,/Interface inventory/);
  expect(csv.data.toString()).toContain("Lab link");
  const pdf=await exportMap(page,/Diagram and report/);
  expect(pdf.data.toString("ascii",0,5)).toBe("%PDF-");
  const vsdx=await exportMap(page,/Visio diagram/);
  expect(vsdx.data.toString("ascii",0,2)).toBe("PK");
  await click("Export");
  await click("Redact exports");
  for(const format of [/Save project/,/Vector image/,/Visio diagram/,/Diagram and report/,/Device inventory/,/Cable list/,/Editable diagram/]) {
    const result=await exportMap(page,format);
    expect(result.name+" "+result.data.toString("latin1")).not.toMatch(/OFFICE-HUB|HQ-CORE|BRANCH-SW|QCS-SYNTHETIC|Head office|192\.0\.2\.111|Lab link/);
  }
  await expect(map).toContainText("OFFICE-HUB");
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

test("save, duplicate, archive, restore, reopen and update a local project",async({page})=>{
  await page.goto(url);
  const dialog=page.getByRole("dialog");
  const click=async(name:string)=>dialog.getByRole("button",{name,exact:true}).click({timeout:6000});
  await button(page,"Save to projects").click();
  await dialog.getByLabel("Project name").fill("Office lab");
  await click("Save project");
  await expect(dialog).toContainText("Project saved in this browser");
  await click("Duplicate Office lab");
  await click("Duplicate");
  await click("Archive Office lab copy");
  await click("Archive");
  await click("Restore");
  await click("Dashboard");
  await page.screenshot({path:"artifacts/topology-dashboard.png"});
  await click("Back to editor");
  await page.reload();
  await button(page,"Projects").click();
  await dialog.getByLabel("Search projects").fill("copy");
  await click("Open");
  await expect(button(page,"Project options")).toContainText("Office lab copy");
  await page.keyboard.press("Control+s");
  await click("Save project");
  await click("Update project");
  await expect(dialog).toContainText("Project updated");
});

test("path impact, display preferences and sidebar controls",async({page})=>{
  await page.goto(url);
  const dialog=page.getByRole("dialog");
  const click=async(name:string)=>button(page,name).click({timeout:6500});
  await click("Path and impact");
  await dialog.getByLabel("Exclude link").selectOption("c2-s1");
  await expect(dialog).toContainText("No alternate path");
  await expect(dialog.getByRole("status")).toContainText("8 → 7");
  await page.screenshot({path:"artifacts/topology-impact.png"});
  await dialog.getByLabel("Reciprocal only").check();
  await expect(dialog).toContainText("7 of 9 links");
  await click("Close dialog");
  await click("Collapse sidebar");
  await expect(page.locator("aside")).toBeHidden();
  await click("Expand sidebar");
  await click("View options");
  await click("Accessibility");
  await click("125%");
  await dialog.getByRole("switch",{name:"High contrast"}).click();
  await dialog.getByRole("switch",{name:"Dark sidebar"}).click();
  await expect(page.locator("main")).toHaveAttribute("data-contrast","true");
  await click("Close dialog");
  await expect(page.locator("aside")).toHaveCSS("background-color","rgb(27, 36, 59)");
  await click("View options");
  await click("Accessibility");
  await click("Reset all");
  await click("Close dialog");
  await expect(page.locator("main")).not.toHaveAttribute("data-dark","true");
});

test("mobile survey reads local files and validates names and IP data",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto(url);
  const dialog=page.getByRole("dialog");
  const click=async(name:string)=>button(page,name).click({timeout:6500});
  await click("Open inventory");
  await click("New topology");
  await dialog.getByLabel("Site 1 name").fill("Office");
  await dialog.getByLabel("Site 1 files").setInputFiles(surveyExample.map(x=>({name:x.name,mimeType:"text/plain",buffer:Buffer.from(x.text)})));
  await dialog.getByLabel(/I can process/).check();
  await expect(dialog).toContainText("2 of 100");
  await page.screenshot({path:"artifacts/topology-builder-mobile.png"});
  for (const stage of ["Parse captures","Edit details","Stencils","Device roles","Build topology"]) {
    expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThan(3);
    if(stage==="Stencils") {
      await dialog.getByLabel("Management IP").fill("not-an-address");
      await click(stage);
      await expect(dialog.getByRole("alert")).toBeVisible();
      await dialog.getByLabel("Management IP").fill("192.0.2.25");
    }
    await click(stage);
  }
  await expect(page.getByLabel("Network diagram",{exact:true})).toContainText("Office");
});

test("custom symbols persist across a survey refresh and disappear in redacted output",async({page})=>{
  await page.goto(url);
  const dialog=page.getByRole("dialog");
  const click=async(name:string)=>button(page,name).click();
  async function captures() {
    await click("New topology");
    await click("Try two-site example");
    await dialog.getByLabel(/I can process/).check();
    await click("Parse captures");
  }
  await captures();
  await click("Edit details");
  await dialog.getByLabel("Device name",{exact:true}).fill("CUSTOM-CORE");
  await click("Stencils");
  const file=dialog.getByLabel("Custom stencil file");
  await file.setInputFiles({name:"skip.svg",mimeType:"image/svg+xml",buffer:Buffer.from("<svg/>")});
  await expect(dialog.getByRole("alert")).toContainText("PNG or JPEG");
  await file.setInputFiles({name:"icon.png",mimeType:"image/png",buffer:Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64")});
  await expect(dialog.getByLabel("Custom symbol")).toBeVisible();
  await click("Device roles");
  await click("Build topology");
  const map=page.getByLabel("Network diagram",{exact:true});
  await expect(map.locator("image")).toHaveCount(1);
  await captures();
  await dialog.getByText(/Compare surveys · 2 matched/).click();
  await click("Keep previous edits");
  await expect(dialog.getByLabel("Device name",{exact:true})).toHaveValue("CUSTOM-CORE");
  await click("Stencils");
  await click("Device roles");
  await expect(dialog.getByLabel(/Keep draft positions/)).toBeChecked();
  await click("Build topology");
  const project=readProject((await exportMap(page,/Save project/)).data.toString());
  expect(project.devices[0].symbol).toMatch(/^data:image\/png;base64,/);
  expect((await exportMap(page,/Vector image/)).data.toString()).toContain("data:image/png;base64,");
  await click("Export");
  await click("Redact exports");
  expect((await exportMap(page,/Vector image/)).data.toString()).not.toContain("data:image/png;");
  await expect(map.locator("image")).toHaveCount(1);
});

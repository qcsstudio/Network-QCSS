import assert from "node:assert/strict";
import { test } from "node:test";
import { networkUtilityTools } from "../src/lib/network-tools.ts";
import { filterDirectoryTools } from "../src/lib/tool-directory.ts";

const slug = "network-topology-mapper";

test("the mapper has one card and is searchable by title, file type and diagram format", () => {
  const entries = networkUtilityTools.filter(tool => tool.slug === slug);
  assert.equal(entries.length, 1);
  const [mapper] = entries;
  assert.equal(mapper.title, "Network Topology Mapper");
  assert.equal(mapper.category, "Network automation tools");
  for (const query of ["Topology Studio", "network diagram", "VSDX", "CDP LLDP", "cable CSV"]) {
    const results = filterDirectoryTools(networkUtilityTools, query, mapper.category, "priority");
    assert.ok(results.some(tool => tool.slug === slug), query);
  }
  assert.equal(filterDirectoryTools(networkUtilityTools, "topology studio", "DNS tools", "name").length, 0);
});

test("catalog slugs stay unique and the standalone toolkit is counted separately", () => {
  const slugs = new Set(networkUtilityTools.map(tool => tool.slug));
  assert.equal(slugs.size, networkUtilityTools.length);
  assert.ok(!slugs.has("toolkit"));
  assert.ok(slugs.has("network-configuration-explainer"));
});

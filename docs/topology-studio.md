# QCS Topology Studio

[Open the mapper](https://www.qcsstudio.com/network-tools/network-topology-mapper) or search for **Topology Studio** in the [tools directory](https://www.qcsstudio.com/network-tools).

Use **New topology → Try two-site example** to explore the editor with fictional reports. For a real project use saved neighbor reports or cable CSV files that you have permission to process. Check links against the source lines before exporting a diagram. A missing observation can mean an incomplete report.

## Source and privacy

- The shared client editor lives in `src/components/topology`. Parsing, layout, comparison, local projects and exports live in `src/lib/topology`.
- Register the mapper once in `src/lib/network-tools.ts`. The directory and sitemap use this list. The Toolkit has a separate link and contributes one additional entry to the directory metadata.
- Keep the dedicated mapper page out of the generic tool route's static parameters. The directory uses a normal anchor so the editor starts in a new document without the site's marketing, consent and theme scripts.
- Captures are processed in the browser. Saved projects use browser storage. Back up a project as JSON before clearing site data or switching browsers. Treat exported reports and diagrams as potentially sensitive.

## Build and test

Use Node 24 with the repository lockfile. From the repository root run the following commands.

```sh
npm ci
npm run test:topology
npm run build:topology
npm run build
```

The Next.js build includes the directory and mapper. The standalone build writes the offline app to `artifacts/QCS-Topology-Studio.html` and the static host page to `artifacts/network-tools/network-topology-mapper.html`. Both include their scripts, styles and licensed fonts.

For browser checks install Playwright Chromium, then run the two UI suites. On PowerShell use the environment settings below to load the standalone HTML and replay the generated directory and mapper from the local Next.js build.

```powershell
npx playwright install chromium
$env:FRONTEND_QA_EXTERNAL = "1"
$env:TOPOLOGY_OFFLINE = "1"
$env:TOPOLOGY_STATIC_BUILD = (Resolve-Path .next).Path
npm run test:topology-ui
```

## Release checks

The website validates files through `scripts/scoped-publisher-release-check.mjs`. Keep the reviewed file hashes and sorted additions in `config/releases/scoped-publication-20261202.json` synchronized with the committed bytes. For a production build, the existing release process must supply the reviewed manifest's SHA-256 as `QCS_SCOPED_RELEASE_MANIFEST_SHA256`. The separate baseline manifest remains pinned.

The public tools host can serve a static release ahead of the Next.js origin. When refreshing that release, carry forward the mapper path and its strict document policy, publish the rebuilt directory with its matching assets, and verify that searching for **topology** opens the mapper. A Git push alone does not refresh the separate static host.

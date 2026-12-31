import { mkdir, readFile, rm, writeFile } from "fs/promises";
import path from "path";
import { build, createServer, type UserConfig } from "vite";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import jspmPlugin from "../../plugin/dist/index.js";
import {
  extractImportMap,
  getFileFromOutput,
  loadURLAndParseContent,
  mockImportMap,
  __dirname,
  type BuildOutput,
} from "./utils";

const buildPath = path.resolve(__dirname, "build");
const importMapPath = path.resolve(__dirname, "importmap.json");
const config: UserConfig = {
  root: __dirname,
  clearScreen: true,
  // The fixture is written for the classic `React.createElement` transform. Without
  // this, Vite picks the automatic dev runtime because vitest sets NODE_ENV=test.
  esbuild: {
    jsx: "transform",
  },
  build: {
    outDir: buildPath,
    rollupOptions: {
      output: {
        chunkFileNames: "[name].js",
        entryFileNames: "[name].js",
      },
    },
  },
  plugins: [],
};

describe("build", () => {
  beforeEach(async () => {
    await rm(buildPath, { recursive: true, force: true });
    await rm(importMapPath, { force: true });
  });

  afterAll(async () => {
    await rm(importMapPath, { force: true });
  });

  test("Parses vite-build, and generates importmap", async () => {
    config.plugins = [jspmPlugin()];
    const { output } = (await build(config)) as BuildOutput;

    const indexHTML = getFileFromOutput(output, "index.html");
    const indexJS = getFileFromOutput(output, "index.js");

    expect(output).toBeDefined();
    expect(indexHTML).toBeDefined();
    expect(indexHTML).toContain(`npm:es-module-shims`);
    expect(indexHTML).toContain("importmap");
    expect(indexHTML).toContain(`https://ga.jspm.io/npm:react`);
    expect(indexJS).toContain(`from"react"`);

    // The import map is persisted to importmap.json and matches what is injected.
    const savedImportMap = JSON.parse(await readFile(importMapPath, "utf8"));
    expect(savedImportMap.imports.react).toContain("ga.jspm.io/npm:react@");
    expect(extractImportMap(indexHTML)).toEqual(savedImportMap);
  });

  test("Loads importmap.json from the repo on start, pins versions and re-maps to build mode", async () => {
    // A previously saved import map with dev urls and React pinned to 17.0.2.
    await writeFile(importMapPath, JSON.stringify(mockImportMap(), null, 2));

    config.plugins = [jspmPlugin()];
    const { output } = (await build(config)) as BuildOutput;

    const indexHTML = getFileFromOutput(output, "index.html");
    const indexJS = getFileFromOutput(output, "index.js");
    const content = await loadURLAndParseContent(buildPath, 3001);

    expect(indexHTML).toContain(`npm:es-module-shims`);
    expect(indexHTML).toContain("importmap");
    expect(indexJS).toContain(`from"react"`);

    // Versions come from importmap.json (17.0.2), while `env` conditions follow
    // the build mode (production `index.js` rather than `dev.index.js`).
    expect(indexHTML).toContain(
      '"react": "https://ga.jspm.io/npm:react@17.0.2/index.js'
    );
    expect(extractImportMap(indexHTML)).toEqual(
      JSON.parse(await readFile(importMapPath, "utf8"))
    );
    expect(content).toContain(`<h1>Hello, world!</h1>`);
    expect(content).toContain(`<p>Loading 17.0.2</p>`);
  });

  test("Ignores an invalid importmap.json and resolves from scratch", async () => {
    await writeFile(importMapPath, JSON.stringify({ not: "an import map" }));

    config.plugins = [jspmPlugin({ resolutions: { react: "17.0.2", "react-dom": "17.0.2" } })];
    const { output } = (await build(config)) as BuildOutput;

    expect(getFileFromOutput(output, "index.html")).toContain(`npm:es-module-shims`);
    // The invalid file was replaced by the freshly resolved map.
    const savedImportMap = JSON.parse(await readFile(importMapPath, "utf8"));
    expect(savedImportMap.imports.react).toContain("npm:react@17.0.2/");
  });

  test("Fails with a clear error when importmap.json can't be loaded", async () => {
    await writeFile(
      importMapPath,
      JSON.stringify({
        imports: {
          react: "https://ga.jspm.io/npm:vite-plugin-jspm-does-not-exist@1.0.0/index.js",
        },
      })
    );

    config.plugins = [jspmPlugin()];
    await expect(build(config)).rejects.toThrow(/Fix or delete the file/);
  });

  test("Prunes the build import map but keeps every entry in importmap.json", async () => {
    const fixtureRoot = path.join(__dirname, ".tmp-prune-fixture");
    const html = (script: string) => `<!DOCTYPE html>
<html lang="en">
  <body>
    <div id="root"></div>
    <script type="module" src="./${script}"></script>
  </body>
</html>
`;
    await rm(fixtureRoot, { recursive: true, force: true });
    await mkdir(fixtureRoot, { recursive: true });
    await writeFile(
      path.join(fixtureRoot, "importmap.json"),
      JSON.stringify(mockImportMap(), null, 2)
    );
    // The dev page imports react-dom; the build page only imports react.
    await writeFile(path.join(fixtureRoot, "index.html"), html("main.jsx"));
    await writeFile(
      path.join(fixtureRoot, "main.jsx"),
      `import React from "react";\nimport ReactDOM from "react-dom";\nReactDOM.render(React.version, document.getElementById("root"));\n`
    );
    await writeFile(path.join(fixtureRoot, "prune.html"), html("prune.jsx"));
    await writeFile(
      path.join(fixtureRoot, "prune.jsx"),
      `import React from "react";\ndocument.getElementById("root").textContent = React.version;\n`
    );

    try {
      const pruneConfig: UserConfig = {
        root: fixtureRoot,
        logLevel: "error",
        build: {
          outDir: path.join(fixtureRoot, "build"),
          rollupOptions: { input: path.join(fixtureRoot, "prune.html") },
        },
        plugins: [jspmPlugin()],
      };
      const { output } = (await build(pruneConfig)) as BuildOutput;

      const prunedHTML = getFileFromOutput(output, "prune.html")!;
      const htmlMap = extractImportMap(prunedHTML);
      expect(Object.keys(htmlMap.imports)).toEqual(["react"]);
      expect(htmlMap.imports.react).toContain("npm:react@17.0.2/");

      // importmap.json keeps the unused entry so dev still uses the same version.
      const savedImportMap = JSON.parse(
        await readFile(path.join(fixtureRoot, "importmap.json"), "utf8")
      );
      expect(savedImportMap.imports.react).toContain("npm:react@17.0.2/");
      expect(savedImportMap.imports["react-dom"]).toContain("npm:react-dom@17.0.2/");

      const devServer = await createServer({
        root: fixtureRoot,
        mode: "development",
        logLevel: "error",
        server: { port: 5201, host: "127.0.0.1", strictPort: true },
        plugins: [jspmPlugin()],
      });
      await devServer.listen();
      try {
        const devHTML = await (await fetch(devServer.resolvedUrls!.local[0])).text();
        expect(extractImportMap(devHTML).imports["react-dom"]).toContain(
          "npm:react-dom@17.0.2/"
        );
      } finally {
        await devServer.close();
      }
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  test("Parses vite-build and download the deps too into local and add them to build", async () => {
    config.plugins = [jspmPlugin({ downloadDeps: true, resolutions: { react: "17.0.2", "react-dom": "17.0.2" } })];
    const { output } = (await build(config)) as BuildOutput;

    const indexHTML = getFileFromOutput(output, "index.html");
    const indexJS = getFileFromOutput(output, "index.js");
    // Block every external request: the page must render fully offline from CDN.
    const content = await loadURLAndParseContent(buildPath, 3002, true);

    expect(indexHTML).toBeDefined();
    expect(indexHTML).not.toContain(`es-module-shims`);
    expect(indexHTML).not.toContain("importmap");
    expect(indexHTML).not.toContain(`ga.jspm.io`);
    expect(indexJS).not.toContain(`from"react"`);
    expect(indexJS).not.toContain(`ga.jspm.io`);
    expect(content).toContain(`<h1>Hello, world!</h1>`);
    expect(content).toContain(`<p>Loading 17.0.2</p>`);
  });

  test("Parses vite-build, but uses input import-map and adds them to the build", async () => {
    config.plugins = [
      jspmPlugin({ inputMap: mockImportMap(), downloadDeps: true }),
    ];
    const { output } = (await build(config)) as BuildOutput;

    const indexHTML = getFileFromOutput(output, "index.html");
    const indexJS = getFileFromOutput(output, "index.js");
    const content = await loadURLAndParseContent(buildPath, 3003, true);

    expect(indexHTML).toBeDefined();
    expect(indexHTML).not.toContain(`es-module-shims`);
    expect(indexHTML).not.toContain("importmap");
    expect(indexHTML).not.toContain(`https://ga.jspm.io/npm:react`);
    expect(indexJS).not.toContain(`from"react"`);
    expect(content).toContain(`<h1>Hello, world!</h1>`);
    expect(content).toContain(`<p>Loading 17.0.2</p>`);
  });

  test("Parses vite-build always resolves react and react-dom to 17.0.2", async () => {
    config.plugins = [
      jspmPlugin({
        resolutions: { react: "17.0.2", "react-dom": "17.0.2" },
      }),
    ];
    const { output } = (await build(config)) as BuildOutput;

    const indexHTML = getFileFromOutput(output, "index.html");
    const indexJS = getFileFromOutput(output, "index.js");
    const content = await loadURLAndParseContent(buildPath, 3004);

    expect(output).toBeDefined();
    expect(indexHTML).toBeDefined();
    expect(indexHTML).toContain(`npm:es-module-shims`);
    expect(indexHTML).toContain("importmap");
    expect(indexHTML).toContain(`https://ga.jspm.io/npm:react`);
    expect(indexJS).toContain(`from"react"`);
    expect(content).toContain(`<h1>Hello, world!</h1>`);
    expect(content).toContain(`<p>Loading 17.0.2</p>`);
  });
});

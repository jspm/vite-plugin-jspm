import { access, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import jspmPlugin from "../../plugin/dist/index.js";
import { extractImportMap, __dirname, launchBrowser, renderText } from "./utils";

const importMapPath = path.resolve(__dirname, "importmap.json");
const jspmCacheDir = path.join(__dirname, "node_modules", ".jspm");

const startServer = async (
  port: number,
  mode = "development",
  options: Parameters<typeof jspmPlugin>[0] = {
    resolutions: { react: "17.0.2", "react-dom": "17.0.2" },
  }
) => {
  const server = await createServer({
    root: __dirname,
    mode,
    logLevel: "error",
    server: { port, host: "127.0.0.1", strictPort: true },
    plugins: [jspmPlugin(options)],
  });
  await server.listen();
  return server;
};

const exists = async (target: string) => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

describe("dev", () => {
  let server: ViteDevServer;
  let url: string;

  beforeAll(async () => {
    await rm(importMapPath, { force: true });
    await rm(jspmCacheDir, { recursive: true, force: true });
    server = await startServer(5199);
    url = server.resolvedUrls!.local[0];
  });

  afterAll(async () => {
    await server?.close();
    await rm(importMapPath, { force: true });
    await rm(jspmCacheDir, { recursive: true, force: true });
  });

  test("Serves index.html with the import map and the polyfill", async () => {
    const html = await (await fetch(url)).text();

    expect(html).toContain(`type="importmap"`);
    expect(html).toContain(`npm:es-module-shims`);
    expect(html).toMatch(/"react": "https:\/\/ga\.jspm\.io\/npm:react@17\.0\.2\//);
    // The map is emitted before any module script, as the browser requires.
    expect(html.indexOf(`type="importmap"`)).toBeLessThan(
      html.indexOf(`type="module"`)
    );
  });

  test("Serves dependencies locally through the dev server", async () => {
    const result = await server.transformRequest("/index.jsx");

    expect(result).toBeDefined();
    const localImports = result!.code.match(/\/@id\/virtual:jspm\/[^\s"']+\.js/g) ?? [];
    expect(localImports.length).toBeGreaterThan(0);
    expect(localImports).toContainEqual(
      expect.stringMatching(/npm\/react@17\.0\.2\//)
    );
    expect(result!.code).not.toContain("https://ga.jspm.io");

    // The served module is downloaded and rewritten by Vite.
    const moduleCode = await (
      await fetch(new URL(localImports[0]!, url))
    ).text();
    expect(moduleCode.length).toBeGreaterThan(0);
  });

  test("Renders the app with dependencies served locally", async () => {
    const browser = await launchBrowser();
    const page = await browser.newPage();
    const cdnModuleRequests: string[] = [];
    const devServerOrigin = new URL(url).origin;
    page.on("request", (request) => {
      const requestUrl = request.url();
      if (new URL(requestUrl).origin === devServerOrigin) {
        return;
      }
      if (requestUrl.includes("es-module-shims")) {
        return;
      }
      cdnModuleRequests.push(requestUrl);
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (error: unknown) => pageErrors.push(String(error)));

    await page.goto(url, { waitUntil: "networkidle0" });
    const text = await page.$eval("#root", (el) => el.textContent ?? "");
    await browser.close();

    expect(pageErrors).toEqual([]);
    expect(cdnModuleRequests).toEqual([]);
    expect(text).toContain("Hello, world!");
    expect(text).toContain("Loading 17.0.2");
  });

  test("Writes importmap.json matching the import map injected into index.html", async () => {
    const html = await (await fetch(url)).text();
    const savedImportMap = JSON.parse(await readFile(importMapPath, "utf8"));

    expect(savedImportMap.imports.react).toContain("npm:react@17.0.2/");
    expect(extractImportMap(html)).toEqual(savedImportMap);

    // An unchanged map isn't rewritten on the next page load.
    const before = (await stat(importMapPath)).mtimeMs;
    await fetch(url);
    expect((await stat(importMapPath)).mtimeMs).toBe(before);
  });

  test("Caches downloaded modules in node_modules/.jspm with readable paths", async () => {
    const browser = await launchBrowser();
    await renderText(browser, url, "#root");
    await browser.close();

    const manifest = JSON.parse(
      await readFile(path.join(jspmCacheDir, "manifest.json"), "utf8")
    ) as Record<string, string>;

    const reactEntry = Object.entries(manifest).find(
      ([url, relativePath]) =>
        url.includes("npm:react@17.0.2/") &&
        relativePath === `ga.jspm.io/npm/react@17.0.2/${path.posix.basename(relativePath)}`
    );
    expect(reactEntry).toBeDefined();

    const relativePath = reactEntry![1];
    const cachedSource = await readFile(path.join(jspmCacheDir, relativePath), "utf8");
    expect(cachedSource.length).toBeGreaterThan(0);
  });

  test("Loads a new dependency with sub-dependencies mid-session without a reload", async () => {
    const fileName = "jspm-mid-session.js";
    const filePath = path.join(__dirname, fileName);
    // prop-types has its own bare sub-dependencies (e.g. loose-envify, react-is).
    await writeFile(
      filePath,
      'import PropTypes from "prop-types";\nexport default PropTypes.string != null ? "mid-session-ok" : "broken";\n'
    );

    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error: unknown) => pageErrors.push(String(error)));
      await page.goto(url, { waitUntil: "networkidle0" });
      await page.evaluate(() => {
        (window as unknown as Record<string, string>).__noReloadMarker = "kept";
      });

      // `new Function` avoids vitest rewriting `import()` into an SSR helper.
      const value = await page.evaluate(async (fileName) => {
        const dynamicImport = new Function("specifier", "return import(specifier)") as (
          specifier: string
        ) => Promise<{ default: string }>;
        const mod = await dynamicImport(`/${fileName}`);
        return mod.default;
      }, fileName);
      const marker = await page.evaluate(
        () => (window as unknown as Record<string, string>).__noReloadMarker
      );
      await browser.close();

      expect(value).toBe("mid-session-ok");
      expect(marker).toBe("kept");
      expect(pageErrors).toEqual([]);
    } finally {
      await rm(filePath, { force: true });
    }
  });

  test("On restart: re-downloads from scratch, loads versions from importmap.json and respects mode", async () => {
    // Simulate a previous session's leftover download.
    await writeFile(
      path.join(jspmCacheDir, "stale-from-previous-run.js"),
      "// stale"
    );

    // No `resolutions` here: the version (17.0.2) must come from importmap.json,
    // while `mode: "production"` must switch to production module files.
    const prodServer = await startServer(5200, "production", {});
    try {
      const prodUrl = prodServer.resolvedUrls!.local[0];
      const html = await (await fetch(prodUrl)).text();
      const savedImportMap = JSON.parse(await readFile(importMapPath, "utf8"));

      // Old downloads were removed on start.
      expect(await exists(path.join(jspmCacheDir, "stale-from-previous-run.js"))).toBe(false);
      expect(await exists(path.join(jspmCacheDir, "ga.jspm.io/npm/react@17.0.2/dev.index.js"))).toBe(false);
      // Current mode's files were downloaded fresh.
      expect(await exists(path.join(jspmCacheDir, "ga.jspm.io/npm/react@17.0.2/index.js"))).toBe(true);

      // Versions stayed pinned to 17.0.2, with production URLs for this mode.
      expect(savedImportMap.imports.react).toBe(
        "https://ga.jspm.io/npm:react@17.0.2/index.js"
      );
      expect(extractImportMap(html)).toEqual(savedImportMap);
    } finally {
      await prodServer.close();
    }
  });
});

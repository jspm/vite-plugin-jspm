import { isBuiltin } from "node:module";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Generator, clearCache, type GeneratorOptions } from "@jspm/generator";
import { parse as parseHtml } from "node-html-parser";
import sanitizeFilename from "sanitize-filename";
import type { HtmlTagDescriptor, Logger, Plugin, ResolvedConfig, ViteDevServer } from "vite";

/**
 * Provider for the `es-module-shims` polyfill script.
 *
 * The `pollyfillProvider` name is kept for backwards compatibility.
 */
export type PolyfillProvider = ((version: string) => string) | string;

export interface PluginOptions extends GeneratorOptions {
  /**
   * Download the dependencies from the CDN at build time and bundle them
   * into the output using Vite, instead of leaving them to an import map.
   *
   * When enabled for `vite build`, nothing is loaded from the CDN at runtime
   * (no import map and no `es-module-shims` script are injected). Dev always
   * serves dependencies locally through the dev server.
   * @default false
   */
  downloadDeps?: boolean;
  /**
   * Print resolution and installation logs.
   * @default false
   */
  debug?: boolean;
  /**
   * Use a custom provider for the `es-module-shims` polyfill instead of
   * `https://ga.jspm.io/npm:es-module-shims@{version}/dist/es-module-shims.js`.
   *
   * When it is a function, it receives the resolved `es-module-shims` version
   * and must return the full URL of the script. Only used when an import map
   * is injected.
   */
  pollyfillProvider?: PolyfillProvider;
  /**
   * Bare import specifiers that the plugin must leave alone, e.g. aliases or
   * packages that should be bundled by Vite instead of being resolved through
   * the import map.
   */
  exclude?: string | RegExp | Array<string | RegExp>;
  /**
   * In a production build, inject into `index.html` only the import map
   * entries that this build actually uses. `importmap.json` still keeps every
   * resolved entry, so versions remain available for later runs.
   *
   * Not applied when `inputMap` is passed explicitly.
   * @default true
   */
  prune?: boolean;
}

type ImportMap = NonNullable<GeneratorOptions["inputMap"]>;
/** What the plugin answers a `resolveId` with. */
type ResolvedModule = string | { id: string; external?: boolean } | null;

const shimsVersionUrl = "https://ga.jspm.io/npm:es-module-shims";
const importMapFileName = "importmap.json";
/** Dev modules served as Vite virtual modules so their sub-dependencies resolve at transform time. */
const localModulePrefix = "virtual:jspm/";

/** Generator of the most recently configured plugin instance. */
let generator: Generator;

const isHttpUrl = (id: string) => {
  return id.startsWith("http://") || id.startsWith("https://");
};

/** The package name of a bare specifier: `react/jsx-runtime` -> `react`. */
const packageName = (specifier: string) => {
  if (specifier.startsWith("@")) {
    return specifier.split("/").slice(0, 2).join("/");
  }
  return specifier.split("/")[0];
};

/** Whether an import should be resolved through the import map. */
const isBareSpecifier = (id: string) => {
  if (id === "") {
    return false;
  }
  if (id[0] === "." || id[0] === "/" || id[0] === "\\" || id[0] === "\0" || id[0] === "#") {
    return false;
  }
  if (id.includes(":")) {
    return false;
  }
  if (id.includes("?") || id.includes("#")) {
    return false;
  }
  if (id.endsWith(".css") || id.endsWith(".html")) {
    return false;
  }
  if (id.startsWith("vite/") || id.startsWith("@vite/")) {
    return false;
  }
  return !isBuiltin(id);
};

const matches = (id: string, patterns: Array<string | RegExp> | string | RegExp | undefined) => {
  if (!patterns) {
    return false;
  }
  const list = Array.isArray(patterns) ? patterns : [patterns];
  return list.some((pattern) => {
    if (typeof pattern === "string") {
      return id === pattern || id.startsWith(pattern + "/");
    }
    pattern.lastIndex = 0;
    return pattern.test(id);
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

/** Whether a parsed `importmap.json` has the shape of an import map. */
const isImportMap = (value: unknown): value is ImportMap => {
  if (!isRecord(value)) {
    return false;
  }
  const isSpecifierMap = (map: unknown) => {
    return isRecord(map) && Object.values(map).every((url) => typeof url === "string");
  };
  if (value.imports === undefined && value.scopes === undefined) {
    return false;
  }
  if (value.imports !== undefined && !isSpecifierMap(value.imports)) {
    return false;
  }
  if (
    value.scopes !== undefined &&
    !(isRecord(value.scopes) && Object.values(value.scopes).every(isSpecifierMap))
  ) {
    return false;
  }
  return true;
};

const toSafeFileName = (name: string) => sanitizeFilename(name, { replacement: "_" });

/** Mirrors a CDN url into a readable, platform-safe path under `node_modules/.jspm`. */
const toCacheRelativePath = (url: string) => {
  const { host, pathname, search } = new URL(url);
  const segments = pathname
    .split("/")
    .filter((part) => part !== "" && part !== "." && part !== "..")
    .flatMap((part) => part.split(":"))
    .filter(Boolean)
    .map(toSafeFileName);
  let relative = segments.join("/") || "index.js";
  const ext = path.extname(relative);
  if (search) {
    const suffix = createHash("sha256").update(url).digest("hex").slice(0, 8);
    relative = `${relative.slice(0, relative.length - ext.length)}__q${suffix}${ext}`;
  }
  if (path.extname(relative) === "") {
    relative += ".js";
  }
  return path.posix.join(toSafeFileName(host), relative);
};

const countImports = (map: ImportMap) => Object.keys(map.imports ?? {}).length;

/** Dev only: transforms the page's module graph so its import map is complete before serving HTML. */
const warmup = async (devServer: ViteDevServer, html: string, pagePath: string) => {
  const { base } = devServer.config;
  const directory = pagePath.endsWith("/") ? pagePath : pagePath.slice(0, pagePath.lastIndexOf("/") + 1);
  const origin = `http://localhost${base}${directory.slice(base.length)}`;
  const queue: string[] = [];

  for (const script of parseHtml(html).querySelectorAll("script")) {
    if (script.getAttribute("type")?.toLowerCase() !== "module") {
      continue;
    }
    const src = script.getAttribute("src");
    if (src && !isHttpUrl(src)) {
      queue.push(new URL(src, origin).pathname);
    }
  }

  const moduleGraph = devServer.environments.client.moduleGraph;
  const visited = new Set<string>();
  while (queue.length > 0) {
    const url = queue.shift();
    if (url === undefined) {
      break;
    }
    if (visited.has(url)) {
      continue;
    }
    visited.add(url);

    try {
      await devServer.transformRequest(url);
    } catch {
      continue;
    }

    const module = await moduleGraph.getModuleByUrl(url);
    for (const dep of module?.importedModules ?? []) {
      if (dep.url && !isHttpUrl(dep.url) && !dep.url.includes("/@vite/")) {
        queue.push(dep.url);
      }
    }
  }
};

/**
 * Resolves bare imports through `@jspm/generator`, persists versions to
 * `importmap.json`, and injects the import map into HTML entry points.
 */
function plugin(pluginOptions: PluginOptions = {}): Plugin[] {
  const {
    downloadDeps = false,
    debug = false,
    prune = true,
    pollyfillProvider,
    exclude,
    ...generatorOptions
  } = pluginOptions;

  let env!: NonNullable<GeneratorOptions["env"]>;
  let currentGenerator!: Generator;
  let isBuild = false;
  let aliases: Array<string | RegExp> = [];
  let logger!: Logger;
  let importMapPath = "";
  let localCacheDir = "";
  const resolved = new Map<string, string | null>();
  const pendingInstalls = new Set<Promise<void>>();
  const usedPackages = new Set<string>();
  const localModuleUrls = new Map<string, string>();
  const moduleSource = new Map<string, string>();
  let manifest: Record<string, string> = {};
  let fileWrites = Promise.resolve();
  let installQueue = Promise.resolve();
  let writtenImportMap: string | undefined;
  let shimsVersionPromise: Promise<string> | undefined;

  const log = (msg: string) => {
    if (debug) {
      console.log(`[vite-plugin-jspm]: ${msg}`);
    }
  };

  const settleInstalls = async () => {
    while (pendingInstalls.size > 0) {
      await Promise.allSettled([...pendingInstalls]);
    }
  };

  /** Narrows the map injected into built HTML to used packages, keeping versions and rebuilding scopes. */
  const pruneImportMap = async (map: ImportMap): Promise<ImportMap> => {
    const imports: Record<string, string> = {};
    for (const [key, url] of Object.entries(map.imports ?? {})) {
      if (usedPackages.has(packageName(key))) {
        imports[key] = url;
      }
    }
    if (Object.keys(imports).length === 0) {
      return { imports };
    }
    const pruned = new Generator({ ...generatorOptions, inputMap: { imports }, env });
    await pruned.reinstall();
    return pruned.getMap();
  };

  /** Writes `importmap.json`, unless it already holds the current map. */
  const persistImportMap = () => {
    const content = JSON.stringify(currentGenerator.getMap(), null, 2) + "\n";
    if (content === writtenImportMap) {
      return fileWrites;
    }
    fileWrites = fileWrites.then(async () => {
      try {
        await writeFile(importMapPath, content, "utf8");
        writtenImportMap = content;
      } catch (error) {
        log(`could not write ${importMapFileName}: ${(error as Error).message}`);
      }
    });
    return fileWrites;
  };

  const toLocalModuleId = (url: string) => {
    const id = `${localModulePrefix}${toCacheRelativePath(url)}`;
    localModuleUrls.set(id, url);
    return id;
  };

  const persistManifest = () => {
    const entries = Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const content = JSON.stringify(Object.fromEntries(entries), null, 2) + "\n";
    fileWrites = fileWrites.then(async () => {
      try {
        await mkdir(localCacheDir, { recursive: true });
        await writeFile(path.join(localCacheDir, "manifest.json"), content, "utf8");
      } catch (error) {
        log(`could not write manifest.json: ${(error as Error).message}`);
      }
    });
    return fileWrites;
  };

  /** Downloads fresh from the CDN and, in dev, caches a copy in `node_modules/.jspm`. */
  const downloadModule = async (url: string): Promise<string> => {
    const inMemory = moduleSource.get(url);
    if (inMemory !== undefined) {
      return inMemory;
    }

    log(`downloading ${url}`);
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`[vite-plugin-jspm]: Failed to download ${url} (${response.status})`);
    }
    const code = await response.text();
    moduleSource.set(url, code);

    if (!isBuild) {
      const relativePath = toCacheRelativePath(url);
      manifest[url] = relativePath;
      fileWrites = fileWrites.then(async () => {
        try {
          const filePath = path.join(localCacheDir, relativePath);
          await mkdir(path.dirname(filePath), { recursive: true });
          await writeFile(filePath, code, "utf8");
        } catch (error) {
          log(`could not write ${url} into .jspm: ${(error as Error).message}`);
        }
      });
      await persistManifest();
    }
    return code;
  };

  const installDependency = async (id: string, cacheKey: string) => {
    const install = installQueue.then(async () => {
      try {
        log(`installing ${id}`);
        await currentGenerator.install(id);
        resolved.set(cacheKey, currentGenerator.resolve(id));
        await persistImportMap();
      } catch (error) {
        log(`could not install ${id}: ${(error as Error).message}`);
        resolved.set(cacheKey, null);
      }
    });
    installQueue = install.catch(() => {});
    pendingInstalls.add(install);
    try {
      await install;
    } finally {
      pendingInstalls.delete(install);
    }
  };

  /** Resolves a bare specifier to a CDN url, respecting scoped mappings for CDN sub-dependencies. */
  const resolveDependency = async (id: string, parentCdnUrl?: string) => {
    const cacheKey = `${parentCdnUrl ?? ""}\n${id}`;
    if (resolved.has(cacheKey)) {
      return resolved.get(cacheKey)!;
    }

    if (parentCdnUrl) {
      const scoped = currentGenerator.importMap.resolve(id, parentCdnUrl);
      if (scoped) {
        resolved.set(cacheKey, scoped);
        return scoped;
      }
    }

    try {
      const url = currentGenerator.resolve(id);
      resolved.set(cacheKey, url);
      return url;
    } catch {
      // Not in the import map yet; install it below.
    }

    await installDependency(id, cacheKey);
    return resolved.get(cacheKey)!;
  };

  const fetchShimsVersion = async () => {
    const response = await fetch(shimsVersionUrl);
    return (await response.text()).trim();
  };

  const getShimsVersion = async () => {
    if (!shimsVersionPromise) {
      shimsVersionPromise = fetchShimsVersion().catch((error) => {
        shimsVersionPromise = undefined;
        throw error;
      });
    }
    return shimsVersionPromise;
  };

  const getShimsUrl = async () => {
    if (typeof pollyfillProvider === "string") {
      return pollyfillProvider;
    }

    const version = await getShimsVersion();
    if (typeof pollyfillProvider === "function") {
      return pollyfillProvider(version);
    }
    return `https://ga.jspm.io/npm:es-module-shims@${version}/dist/es-module-shims.js`;
  };

  const readSavedImportMap = async (): Promise<ImportMap | undefined> => {
    let text: string;
    try {
      text = await readFile(importMapPath, "utf8");
    } catch {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log(`${importMapFileName} is not valid JSON, ignoring it`);
      return undefined;
    }

    if (!isImportMap(parsed)) {
      log(`${importMapFileName} is not a valid import map, ignoring it`);
      return undefined;
    }
    return parsed;
  };

  const streamLogs = async () => {
    for await (const { type, message } of currentGenerator.logStream()) {
      console.log(`[vite-plugin-jspm]: ${type}: ${message}`);
    }
  };

  /** `configResolved`: starts every session from scratch and respects the Vite mode. */
  const initialize = async (config: ResolvedConfig) => {
    await settleInstalls();
    await fileWrites;

    resolved.clear();
    pendingInstalls.clear();
    usedPackages.clear();
    localModuleUrls.clear();
    moduleSource.clear();
    manifest = {};
    fileWrites = Promise.resolve();
    installQueue = Promise.resolve();
    writtenImportMap = undefined;
    shimsVersionPromise = undefined;

    isBuild = config.command === "build";
    aliases = config.resolve.alias.map(({ find }) => find);
    logger = config.logger;
    localCacheDir = path.resolve(config.root, "node_modules", ".jspm");
    importMapPath = path.resolve(config.root, importMapFileName);

    clearCache();
    if (!isBuild) {
      await rm(localCacheDir, { recursive: true, force: true });
    }

    env = (generatorOptions.env ?? ["browser", "module"]).filter((condition) => {
      return condition !== "development" && condition !== "production";
    });
    env.push(config.mode === "development" ? "development" : "production");

    const inputMap = generatorOptions.inputMap ?? (await readSavedImportMap());
    currentGenerator = generator = new Generator({ ...generatorOptions, inputMap, env });

    if (debug) {
      void streamLogs().catch((error) => {
        console.log(`[vite-plugin-jspm]: log stream error: ${(error as Error).message}`);
      });
    }

    if (inputMap) {
      try {
        await currentGenerator.reinstall();
      } catch (error) {
        throw new Error(
          `[vite-plugin-jspm]: Could not load the import map${generatorOptions.inputMap ? "" : ` from ${importMapFileName}`}. ` +
            `Fix or delete the file to resolve dependencies again.\n${(error as Error).message}`
        );
      }
    }
    await persistImportMap();
  };

  const resolveModule = async (
    id: string,
    importer: string | undefined,
    ssr: boolean | undefined
  ): Promise<ResolvedModule> => {
    if (ssr) {
      return null;
    }

    const cleanId = id.split("?")[0];
    if (cleanId.startsWith(localModulePrefix)) {
      return localModuleUrls.has(cleanId) ? { id: cleanId } : null;
    }

    // Relative imports inside a CDN module resolve against that module's CDN url.
    const localImporterUrl = importer ? localModuleUrls.get(importer.split("?")[0]) : undefined;
    const importerUrl =
      localImporterUrl ?? (importer && isHttpUrl(importer) ? importer : undefined);
    if (importerUrl && (id.startsWith(".") || id.startsWith("/"))) {
      const url = new URL(id, importerUrl).href;
      if (!isBuild) {
        return { id: toLocalModuleId(url) };
      }
      if (downloadDeps) {
        return url;
      }
      return { id: url, external: true };
    }

    if (!isBareSpecifier(id) || matches(id, exclude) || matches(id, aliases)) {
      return null;
    }

    const url = await resolveDependency(id, importerUrl);
    if (!url) {
      return null;
    }
    if (!importerUrl) {
      usedPackages.add(packageName(id));
    }

    if (!isBuild) {
      return { id: toLocalModuleId(url) };
    }
    if (downloadDeps) {
      return { id: url };
    }
    return { id, external: true };
  };

  const loadModule = async (id: string): Promise<string | null> => {
    const localId = id.split("?")[0];
    if (localId.startsWith(localModulePrefix)) {
      const url = localModuleUrls.get(localId);
      if (!url) {
        return null;
      }
      return downloadModule(url);
    }

    if (!downloadDeps || !isBuild || !isHttpUrl(id)) {
      return null;
    }
    return downloadModule(id);
  };

  return [
    {
      name: "vite-plugin-jspm",
      enforce: "pre",

      config() {
        return {
          build: { modulePreload: false },
          server: {
            watch: {
              ignored: ["**/.jspm/**", `**/${importMapFileName}`],
            },
          },
        };
      },

      configResolved(config) {
        return initialize(config);
      },

      resolveId(id, importer, ctx) {
        return resolveModule(id, importer, ctx?.ssr);
      },

      load(id) {
        return loadModule(id);
      },

      transformIndexHtml: {
        order: "post",
        async handler(html, ctx) {
          if (ctx.server) {
            await warmup(ctx.server, html, ctx.path ?? "/index.html");
          }
          await settleInstalls();
          await persistImportMap();

          if (downloadDeps && isBuild) {
            return html;
          }

          const fullMap = currentGenerator.getMap();
          let htmlMap = fullMap;
          if (isBuild && prune && !generatorOptions.inputMap) {
            htmlMap = await pruneImportMap(fullMap);
            const fullCount = countImports(fullMap);
            const htmlCount = countImports(htmlMap);
            if (htmlCount < fullCount) {
              const entry = (count: number) => (count === 1 ? "entry" : "entries");
              logger.info(
                `index.html uses ${htmlCount} import map ${entry(htmlCount)}; ${importMapFileName} keeps ${fullCount} ${entry(fullCount)} (including ${fullCount - htmlCount} not used in this build).`
              );
            }
          }

          const tags: HtmlTagDescriptor[] = [
            {
              tag: "script",
              attrs: { type: "importmap" },
              children: JSON.stringify(htmlMap, null, 2),
              injectTo: "head-prepend",
            },
            {
              tag: "script",
              attrs: { src: await getShimsUrl(), async: true },
              injectTo: "head-prepend",
            },
          ];

          return { html, tags };
        },
      },

      async closeBundle() {
        await settleInstalls();
        await persistImportMap();
      },
    },
  ];
}

export default plugin;
export { generator };

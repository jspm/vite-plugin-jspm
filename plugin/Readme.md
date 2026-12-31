# vite-plugin-jspm

> Import maps: a way to control the behavior of JavaScript imports. [WICG/import-maps](https://github.com/WICG/import-maps)

A Vite plugin which externalizes your dependencies and resolves them from **CDN (Content Delivery Network) providers** using [import maps](https://github.com/WICG/import-maps) and [es-module-shims](https://github.com/guybedford/es-module-shims).

The plugin resolves every bare import of your app with [@jspm/generator](https://github.com/jspm/generator). In `vite dev`, dependencies are downloaded fresh and served locally through the dev server. In `vite build`, dependencies stay external and the resulting import map is injected into your HTML entry points. By default, your bundles stay small because dependencies are never included in them.

> **`importmap.json` keeps package versions consistent between runs.**
> The plugin writes its resolved import map to `importmap.json` in your project root and reuses its versions on later runs, in both dev and build. For production builds, only the entries your app uses are injected into `index.html`.

Requires Vite 7 or 8 and Node `^20.19.0 || >=22.12.0`.

## Usage

```ts
import { defineConfig } from "vite";
import jspmPlugin from "vite-plugin-jspm";

export default defineConfig({
  plugins: [jspmPlugin()],
});
```

With the setup above, a production build injects an import map for your dependencies into `index.html` (dev downloads and serves them locally instead):

```html
<script src="https://ga.jspm.io/npm:es-module-shims@2.8.4/dist/es-module-shims.js" async></script>
<script type="importmap">
  {
    "imports": {
      "react": "https://ga.jspm.io/npm:react@17.0.2/index.js",
      "react-dom": "https://ga.jspm.io/npm:react-dom@17.0.2/index.js"
    },
    "scopes": {
      "https://ga.jspm.io/": {
        "scheduler": "https://ga.jspm.io/npm:scheduler@0.20.2/index.js"
      }
    }
  }
</script>
```

Dependencies don't need to be installed in `node_modules`; they are resolved from the [default providers](https://jspm.org/docs/faq#what-is-a-provider) of `@jspm/generator` (_jspm_, _skypack_, _unpkg_ and _jsdelivr_).

## How it works

### Fresh start on every run

Every time the plugin starts (each `vite` server start or `vite build`), it clears `@jspm/generator`'s cache and, in dev, deletes `node_modules/.jspm`. Modules are always downloaded fresh from the CDN for the current run and Vite mode — nothing is reused from a previous session's downloads.

### `importmap.json`

To keep versions consistent between restarts, the resolved import map is written to `importmap.json` in your project root (`vite.config` root). On every start, if `importmap.json` exists (and you didn't pass `inputMap` yourself), it is loaded and its versions are reused.

- **Versions stay on what `importmap.json` records** (e.g. `react@17.0.2` stays `17.0.2`).
- **Entries are never removed automatically.** A package you no longer use stays in `importmap.json` until you delete its entry. Unused entries are never fetched by the browser.

| | `importmap.json` | `<script type="importmap">` injected into `index.html` |
| --- | --- | --- |
| What it contains | Every resolved entry | Entries your app uses |
| Pruned on build? | No | Yes, unless `prune: false` or `inputMap` is passed |
| Commit to git? | Yes, to share versions | No, generated |

Commit `importmap.json` to your repository if you want all developers and deployments to resolve identical versions.

### `vite dev`

- `index.html` is served with the import map (same map as `importmap.json`) and the `es-module-shims` script. Dependencies themselves are downloaded and served locally rather than loaded through the map. Before serving the HTML, the plugin warms up the page's module graph so the map is complete.
- Dependencies are downloaded fresh into `node_modules/.jspm` (using the URL path as the file path, plus `manifest.json` listing every downloaded URL) and served by the dev server as virtual modules.
- Each module's imports, including bare sub-dependencies of CDN modules (e.g. `scheduler/tracing` imported by `react-dom`), are resolved through the generator's import map relative to that module (`importMap.resolve(specifier, parentUrl)`), so browser scope timing never matters and new dependencies discovered mid-session load without a page reload.

### `vite build` (default, `downloadDeps` off)

- Dependencies stay external (`import ... from "react"`), and the import map + `es-module-shims` are injected into `index.html` at the end of the build. The browser loads dependencies from the CDN and resolves sub-dependencies through the import map's scopes.
- Only the entries used by the build are injected into `index.html`. `importmap.json` keeps every resolved entry, including ones not used in this build, so their versions stay available for dev and later runs. Set `prune: false` to inject the full map.

### `vite build` with `downloadDeps: true`

- Dependencies are downloaded from the CDN at build time and bundled into your app with Vite.
- **No import map and no `es-module-shims`** are injected into `index.html`, and no code reaches `ga.jspm.io` (or any other CDN) at runtime.

## Custom options

All options of [`@jspm/generator`](https://jspm.org/packages/generator) are passed through to the generator, in addition to the following.

### `inputMap`

`inputMap` is a `@jspm/generator` option. When passed, the plugin takes it as source of truth and resolves the imports against it.

### `downloadDeps`

When passed, downloads the dependencies at build time and bundles them into the build with Vite, so nothing is loaded from the CDN at runtime. No import map and no `es-module-shims` script are injected. In dev mode (`vite dev`), dependencies are served locally through the dev server (downloaded fresh on each server start).

### prune

In a production build, inject only the import map entries that the build actually uses into `index.html`. `importmap.json` still keeps every resolved entry. Defaults to `true`. Not applied when `inputMap` is passed explicitly.

### env

`env` is a `@jspm/generator` option. Users don't need to pass `production` or `development` option. The env is applied according to the vite mode.

### debug

`debug` let's you skim through the logs during resolution and downloading pahses.

### pollyfillProvider

`pollyfillProvider` allow users to define their own pollyfill provider instead of `ga.jspm.io`, it can be a function `(version: string) => string` or a `string`. For function,  the parameter `version` is `es-module-shims`'s version, user should return a complete url like `https://ga.jspm.io/npm:es-module-shims@1.8.0/dist/es-module-shims.js`.

### exclude

Bare imports that the plugin must leave alone, so Vite handles them as usual. It can be a string (a package name, matched with its subpaths too), a `RegExp`, or an array of them.

```ts
jspmPlugin({
  // keep `@internal/*` in the bundle, load everything else from the CDN
  exclude: "@internal",
});
```

Imports that match a `resolve.alias` entry are always left to Vite.

## FAQ

### Why does `importmap.json` have entries that aren't in my production build?

`importmap.json` keeps every entry resolved across dev and build, and entries are never removed automatically. A package used only in dev, or a dependency you removed from the code, stays there until you delete its entry by hand. Unused entries are never fetched by the browser.

### Can I serve `importmap.json` directly instead of the injected map?

Yes. It is a standard import map and contains everything the injected map does.

# Contribution

Feel free to open issues and PRs!

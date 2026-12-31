import { fileURLToPath } from "url";
import puppeteer, { type Browser } from "puppeteer";
import { preview } from "vite";

/** Minimal shape of a `vite build` result, shared by the Vite 7 and 8 types. */
export interface BuildOutput {
  output: Array<{
    fileName: string;
    type: "chunk" | "asset";
    code?: string;
    source?: string | Uint8Array;
  }>;
}

export const __dirname = fileURLToPath(new URL(".", import.meta.url));

export const launchBrowser = () =>
  puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

/** Renders `url` in headless Chrome and returns the text content of `selector`. */
export const renderText = async (browser: Browser, url: string, selector: string) => {
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error: unknown) => pageErrors.push(String(error)));
  await page.goto(url, { waitUntil: "networkidle0" });
  const text = await page.$eval(selector, (el) => el.textContent ?? "");
  await page.close();
  return { text, pageErrors };
};

export const loadURLAndParseContent = async (
  folder = "build",
  port = 3001,
  blockExternal = false
): Promise<string> => {
  const server = await preview({
    root: __dirname,
    build: {
      outDir: folder,
    },
    base: "/",
    preview: { port, open: false, strictPort: true },
  });

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    if (blockExternal) {
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const isLocal = request.url().startsWith(`http://localhost:${port}`);
        return isLocal ? request.continue() : request.abort();
      });
    }
    await page.goto(`http://localhost:${port}`);
    await page.waitForNetworkIdle();
    return await page.content();
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) =>
      server.httpServer.close((error) => (error ? reject(error) : resolve()))
    );
  }
};

/** Extracts the parsed `<script type="importmap">` JSON from an HTML string. */
export const extractImportMap = (html: string | null) => {
  const startTag = `<script type="importmap">`;
  const start = html!.indexOf(startTag) + startTag.length;
  const end = html!.indexOf(`</script>`, start);
  return JSON.parse(html!.slice(start, end));
};

export const getFileFromOutput = (
  output: BuildOutput["output"],
  fileName: string
): string | null => {
  const file = output.find((file) => file.fileName.includes(fileName));

  if (!file) {
    return null;
  }

  if (file.type === "asset") {
    return file.source instanceof Uint8Array
      ? file.source.toString()
      : file.source ?? null;
  }

  return file.code ?? null;
};

export const mockImportMap = () => ({
  imports: {
    react: "https://ga.jspm.io/npm:react@17.0.2/dev.index.js",
    "react-dom": "https://ga.jspm.io/npm:react-dom@17.0.2/dev.index.js",
  },
  scopes: {
    "https://ga.jspm.io/": {
      "object-assign": "https://ga.jspm.io/npm:object-assign@4.1.1/index.js",
      scheduler: "https://ga.jspm.io/npm:scheduler@0.20.2/dev.index.js",
      "scheduler/tracing":
        "https://ga.jspm.io/npm:scheduler@0.20.2/dev.tracing.js",
    },
  },
});

import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

function utf8ContentTypePlugin(): Plugin {
  return {
    name: "course-ai-utf8-content-type",
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        const setHeader = res.setHeader.bind(res);
        res.setHeader = (name, value) => {
          if (
            typeof name === "string" &&
            name.toLowerCase() === "content-type" &&
            typeof value === "string" &&
            /^(text|application\/javascript|application\/json)/i.test(value) &&
            !/charset=/i.test(value)
          ) {
            return setHeader(name, `${value}; charset=utf-8`);
          }
          return setHeader(name, value);
        };
        next();
      });
    },
  };
}

/**
 * pdf.js 读 PDF 要的几样数据文件：中文 PDF 常用的预定义 CMap、没嵌字体时的标准字体、
 * 解 JPEG2000 / JBIG2 图和色彩配置的 wasm。开发时从 node_modules 直接给，打包时原样拷进
 * `dist/pdfjs/`（只拷读和画要的，不拷 PDF 脚本用的 quickjs）。
 */
const PDFJS_ROOT = path.resolve(__dirname, "node_modules/pdfjs-dist");
const PDFJS_DIRS = ["cmaps", "standard_fonts", "wasm", "iccs"];
const PDFJS_SKIP = /quickjs/i;
const PDFJS_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".ttf": "font/ttf",
};

function pdfjsAssetsPlugin(): Plugin {
  const files = () =>
    PDFJS_DIRS.flatMap((dir) =>
      fs
        .readdirSync(path.join(PDFJS_ROOT, dir))
        .filter((name) => !PDFJS_SKIP.test(name))
        .map((name) => `${dir}/${name}`),
    );
  return {
    name: "course-ai-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\/+/, "");
        const [dir, name, ...rest] = rel.split("/");
        if (!PDFJS_DIRS.includes(dir) || !name || rest.length > 0 || name.startsWith(".") || PDFJS_SKIP.test(name)) {
          next();
          return;
        }
        const file = path.join(PDFJS_ROOT, dir, name);
        if (!fs.existsSync(file)) {
          next();
          return;
        }
        res.setHeader("Content-Type", PDFJS_TYPES[path.extname(name)] ?? "application/octet-stream");
        res.end(fs.readFileSync(file));
      });
    },
    generateBundle() {
      for (const rel of files()) {
        this.emitFile({
          type: "asset",
          fileName: `pdfjs/${rel}`,
          source: fs.readFileSync(path.join(PDFJS_ROOT, rel)),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [utf8ContentTypePlugin(), pdfjsAssetsPlugin(), react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "0.0.0.0",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});

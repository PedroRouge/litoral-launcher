/** Writes `public/art/<scene>.svg` from `draw.tsx`. Run with `npm run scenes`. */
import { writeFile } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({ appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
try {
  const { Scene } = await server.ssrLoadModule("/scripts/scenes/draw.tsx");
  for (const scene of ["atm", "forest", "castle", "gear", "plain"]) {
    const svg = renderToStaticMarkup(createElement(Scene, { scene }));
    await writeFile(new URL(`../../public/art/${scene}.svg`, import.meta.url), `${svg}\n`);
    process.stdout.write(`${scene}.svg ${svg.length} bytes\n`);
  }
} finally {
  await server.close();
}

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const rootDir = process.cwd();
const publicDir = path.join(rootDir, ".output", "public");
const serverEntry = path.join(rootDir, ".output", "server", "index.mjs");
const distDir = path.join(rootDir, "dist");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate a free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function fetchRootHtml(port) {
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return await res.text();
      }
      lastError = new Error(`HTTP ${res.status} from ${url}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw lastError ?? new Error("Timed out waiting for Nitro server");
}

async function main() {
  if (!fs.existsSync(publicDir) || !fs.existsSync(serverEntry)) {
    throw new Error("Missing .output build artifacts; run vite build first.");
  }

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.cpSync(publicDir, distDir, { recursive: true });

  const port = await getFreePort();
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      NITRO_PORT: String(port),
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
    },
    stdio: "pipe",
  });

  try {
    const html = await fetchRootHtml(port);
    if (!html.includes("<html")) {
      throw new Error("Rendered root response is not valid HTML.");
    }
    fs.writeFileSync(path.join(distDir, "index.html"), html, "utf8");
    // Also mirror 200.html / 404.html for static hosts that look for SPA fallback files
    fs.writeFileSync(path.join(distDir, "200.html"), html, "utf8");
    console.log(`[sync-dist] Wrote dist/index.html (${html.length} bytes) and synced assets.`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

main().catch((err) => {
  console.error("[sync-dist] Failed:", err);
  process.exit(1);
});

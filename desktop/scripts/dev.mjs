// Dev runner: start the Vite dev server (React with HMR), then launch Electron pointed at it.
// Restart this script after editing files in electron/ (main/preload are not hot-reloaded).
import { spawn } from "node:child_process";
import { createServer } from "vite";
import electronPath from "electron";

const server = await createServer();
await server.listen();
const url = server.resolvedUrls.local[0];
console.log(`vite: ${url}`);

const child = spawn(electronPath, ["."], {
  stdio: "inherit",
  env: { ...process.env, VITE_DEV_SERVER_URL: url },
});
child.on("exit", async (code) => {
  await server.close();
  process.exit(code ?? 0);
});

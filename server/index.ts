import { startApp } from "./app";
import { loadConfig } from "./config";
import { createPiHost } from "./pi";
import { checkSandbox } from "./sandbox";

const config = loadConfig();
const { sandbox, reason } = checkSandbox(config.sandbox);
const app = startApp({ config, pi: await createPiHost(sandbox) });

console.log(`clnk backend listening on ${app.url.href}`);
console.log(`Data: ${config.dataDir}`);
console.log(
  config.webDir ? `Web UI: ${config.webDir}` : "Web UI not built; API only.",
);
if (sandbox)
  console.log(
    `Sandbox: on (Landlock ABI ${sandbox.abi}). Each chat's tools can only reach its own folder.`,
  );
else
  console.warn(
    `Sandbox: off (${reason}). Chats' tools can read and change anything the server can, other chats' files included.`,
  );

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

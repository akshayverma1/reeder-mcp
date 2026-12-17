import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHTTPServer } from "node:http";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createServer } from "./tools.js";
import { nativeCapture, SnapshotProvider } from "./library.js";

const digest = value => createHash("sha256").update(value).digest();

export function createListener(provider, token) {
  if (!token || !/^[A-Za-z0-9._~-]{32,256}$/u.test(token)) {
    throw new Error("Set REEDER_MCP_TOKEN to a random bearer token of at least 32 URL-safe characters.");
  }
  const expected = digest(`Bearer ${token}`);
  const handler = createMcpHandler(() => createServer(provider));
  const serve = toNodeHandler(handler);
  const checkHost = localhostHostValidation();
  const checkOrigin = localhostOriginValidation();
  return createHTTPServer({ requestTimeout: 35_000, headersTimeout: 10_000 }, (req, res) => {
    if (!checkHost(req, res) || !checkOrigin(req, res)) return;
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      res.writeHead(401, { "www-authenticate": "Bearer", "cache-control": "no-store" }).end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    void Promise.resolve(serve(req, res)).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
}

function start() {
  const executable = process.env.REEDER_READER ??
    fileURLToPath(new URL("../build/Reeder Snapshot Reader.app/Contents/MacOS/ReederSnapshotReader", import.meta.url));
  try {
    if (!statSync(executable).isFile()) throw new Error();
  } catch {
    throw new Error("Native snapshot reader not found. Run npm run build:native first.");
  }
  const port = Number(process.env.REEDER_MCP_PORT ?? "38471");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("REEDER_MCP_PORT must be between 1 and 65535.");
  const provider = new SnapshotProvider(nativeCapture(executable));
  const server = createListener(provider, process.env.REEDER_MCP_TOKEN);
  server.on("error", error => { console.error(`Reeder MCP listener failed: ${error.message}`); process.exitCode = 1; });
  server.listen(port, "127.0.0.1", () => console.log(`Reeder MCP listening at http://127.0.0.1:${port}/mcp`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { start(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

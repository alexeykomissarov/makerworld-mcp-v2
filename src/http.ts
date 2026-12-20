import { createServer as httpServer } from "node:http";
import { join } from "node:path";
import { originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { loadConfig } from "./config.js";
import { resolveToken } from "./mw/auth.js";
import { ResponseCache, Throttle } from "./mw/client.js";
import { createServer } from "./server.js";

// All clients share the same rate limit and cache for public results.
const host = process.env.MCP_HOST?.trim();
if (!host) throw new Error("Set MCP_HOST to the public hostname of the authenticated proxy.");
const config = loadConfig();
const throttle = new Throttle({
  minIntervalMs: config.minRequestIntervalMs,
  maxPerMinute: config.maxRequestsPerMinute,
  stateFile: join(config.configDir, "ratelimit.json"),
});
const deps = {
  vps: true,
  config,
  throttle,
  cache: new ResponseCache(12 * 1024 * 1024),
  tokenFor: () => resolveToken(config),
};
const handler = createMcpHandler((ctx) => createServer(deps, ctx));
const mcp = toNodeHandler(handler);
const validOrigin = originValidation([host]);

httpServer((req, res) => {
  const path = req.url?.split("?")[0];
  if (path === "/healthz") return res.end("ok");
  if (path !== "/mcp") return res.writeHead(404).end();
  if (!validOrigin(req, res)) return;
  mcp(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(8000, "0.0.0.0");

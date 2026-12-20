# Single-account VPS build

Build with `docker build -f Dockerfile.vps -t makerworld-vps .` using Node 24.
The image starts Streamable HTTP on port 8000 with `/mcp` and `/healthz`.
Put it on a private network behind an authenticated proxy. Set `MCP_HOST`
to the proxy's public hostname without a scheme. Origin validation alone
does not authenticate callers.

Mount writable directories at `/data` and `/downloads` for the node user.
Use `node dist/index.js login` inside the container for interactive sign-in.
All connections share one account, a rate limiter and a public response cache.
Set `MW_MAX_DOWNLOAD_MB` to limit file size. A download requires that much free
space plus 512 MiB. Downloads are saved on the server.

The HTTP entry point exposes 23 tools. It allows collection edits and downloads
and excludes likes, follows, personal uploads, publishing, comments and ratings
as write operations. See `VPS_TOOLS` in [src/server.ts](src/server.ts).
The standard stdio entry point keeps its original tools.

Run `npm ci`, `npm run typecheck`, `npm test` and `npm run build:vps` to verify.

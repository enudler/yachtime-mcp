#!/usr/bin/env node
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttpHandler, createServer } from "./server.js";

if (process.env.MCP_TRANSPORT === "http") {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST || "127.0.0.1";
  http.createServer(createHttpHandler()).listen(port, host, () => console.error(`yachtime MCP (streamable http + oauth 2.1) on ${host}:${port}`));
} else {
  await createServer().connect(new StdioServerTransport());
}

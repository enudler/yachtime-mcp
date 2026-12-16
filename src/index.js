#!/usr/bin/env node
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttpHandler, createServer } from "./server.js";

if (process.env.MCP_TRANSPORT === "http") {
  const port = Number(process.env.PORT ?? 3000);
  http.createServer(createHttpHandler()).listen(port, () => console.error(`yachtime MCP (streamable http + oauth 2.1) on :${port}`));
} else {
  await createServer().connect(new StdioServerTransport());
}

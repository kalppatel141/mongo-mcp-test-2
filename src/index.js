import { randomUUID } from "node:crypto";
import express from "express";
import dotenv from "dotenv";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer, isInitializeRequest } from "@modelcontextprotocol/server";
import { auth } from "express-oauth2-jwt-bearer";
import { MongoClient } from "mongodb";
import { z } from "zod";

dotenv.config();

const mcpRequiredEnv = [
  "MONGODB_URI",
  "MONGODB_DATABASE",
  "MONGODB_COLLECTION",
  "AUTH0_DOMAIN",
  "AUTH0_AUDIENCE",
];

function getMissingEnv(keys) {
  return keys.filter((key) => !process.env[key]);
}

const PORT = Number(process.env.PORT || "3000");
const MCP_BASE_URL = process.env.MCP_BASE_URL || `http://localhost:${PORT}`;
const mongoDefaultLimit = Number(process.env.MONGODB_DEFAULT_LIMIT || "20");
const mongoMaxLimit = Number(process.env.MONGODB_MAX_LIMIT || "100");

const normalizeAuth0Domain = (domain = "") =>
  domain.replace(/^https?:\/\//, "").replace(/\/+$/, "");

const auth0Domain = normalizeAuth0Domain(process.env.AUTH0_DOMAIN);

let mongoCollection = null;
let mongoConnectError = null;
let mongoClient = null;

const canConfigureAuth = Boolean(auth0Domain && process.env.AUTH0_AUDIENCE);
const authMiddleware = canConfigureAuth
  ? auth({
      issuerBaseURL: `https://${auth0Domain}`,
      audience: process.env.AUTH0_AUDIENCE,
      tokenSigningAlg: "RS256",
    })
  : null;

async function initializeMongoConnection() {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DATABASE || !process.env.MONGODB_COLLECTION) {
    mongoConnectError = new Error("MongoDB configuration is incomplete.");
    return;
  }

  try {
    mongoClient = new MongoClient(process.env.MONGODB_URI);
    await mongoClient.connect();
    mongoCollection = mongoClient
      .db(process.env.MONGODB_DATABASE)
      .collection(process.env.MONGODB_COLLECTION);
    mongoConnectError = null;
    console.log("MongoDB connection established.");
  } catch (error) {
    mongoConnectError = error instanceof Error ? error : new Error("Unknown MongoDB error");
    console.error("MongoDB connection failed:", mongoConnectError.message);
  }
}

function isMcpReady() {
  return Boolean(mongoCollection && authMiddleware);
}

function createServer() {
  const server = new McpServer({
    name: "mongo-readonly-mcp",
    version: "1.0.0",
  });

  server.tool(
    "find_documents",
    "Read documents from the configured MongoDB collection (read-only).",
    {
      filter: z.record(z.any()).optional(),
      projection: z.record(z.union([z.literal(0), z.literal(1)])).optional(),
      sort: z.record(z.union([z.literal(1), z.literal(-1)])).optional(),
      limit: z.number().int().min(1).max(mongoMaxLimit).default(mongoDefaultLimit),
    },
    async ({ filter = {}, projection, sort, limit = mongoDefaultLimit }) => {
      if (!mongoCollection) {
        throw new Error("MongoDB is not connected.");
      }

      const cursor = mongoCollection.find(filter, {
        projection,
        sort,
        limit: Math.min(limit, mongoMaxLimit),
      });

      const docs = await cursor.toArray();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                count: docs.length,
                documents: docs,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

const app = createMcpExpressApp({
  host: "0.0.0.0",
});

app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  const missingEnv = getMissingEnv(mcpRequiredEnv);
  const ready = isMcpReady();

  res.status(200).json({
    ok: true,
    ready,
    missingEnv,
    mongoConnected: Boolean(mongoCollection),
    authConfigured: Boolean(authMiddleware),
    mongoError: mongoConnectError?.message || null,
  });
});

app.get("/.well-known/oauth-protected-resource", (_req, res) => {
  if (!auth0Domain) {
    res.status(503).json({ error: "AUTH0_DOMAIN is not configured." });
    return;
  }

  res.status(200).json({
    resource: `${MCP_BASE_URL}/mcp`,
    authorization_servers: [`https://${auth0Domain}`],
    bearer_methods_supported: ["header"],
  });
});

app.get("/.well-known/openid-configuration", (_req, res) => {
  if (!auth0Domain) {
    res.status(503).json({ error: "AUTH0_DOMAIN is not configured." });
    return;
  }
  res.redirect(302, `https://${auth0Domain}/.well-known/openid-configuration`);
});

const transports = new Map();

app.all("/mcp", (req, res, next) => {
  if (!isMcpReady()) {
    res.status(503).json({
      error: "MCP server is not ready. Check /health for readiness details.",
    });
    return;
  }

  if (!authMiddleware) {
    res.status(503).json({ error: "Auth middleware is not configured." });
    return;
  }

  authMiddleware(req, res, next);
});

app.all("/mcp", async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (!transport && req.method === "POST" && isInitializeRequest(req.body)) {
      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          transports.delete(transport.sessionId);
        }
      };

      const mcpServer = createServer();
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);

      if (transport.sessionId) {
        transports.set(transport.sessionId, transport);
      }
      return;
    }

    if (!transport) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "No valid MCP session. Initialize first.",
        },
        id: null,
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message,
        },
        id: null,
      });
    }
  }
});

app.use((err, req, res, _next) => {
  if (req.path === "/mcp" && err?.status === 401) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer realm="mcp", resource_metadata="${MCP_BASE_URL}/.well-known/oauth-protected-resource"`
    );
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  res.status(err?.status || 500).json({ error: err?.message || "Internal server error" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Mongo MCP server listening on port ${PORT}`);
});

await initializeMongoConnection();

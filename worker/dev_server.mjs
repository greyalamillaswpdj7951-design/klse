import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { handleRequest } from "./src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(__dirname, "..", "data", "local_d1.sqlite");
const port = Number(process.env.PORT || 8787);

/**
 * Lightweight D1Database adapter backed by Node 22's built-in SQLite (`node:sqlite`),
 * exposing `.prepare(sql).bind(...args).first() / .all() / .run()` identically to Cloudflare D1.
 */
function createLocalD1Binding(sqlitePath) {
  const db = new DatabaseSync(sqlitePath);
  return {
    prepare(sql) {
      let bound = [];
      const stmtApi = {
        bind(...args) {
          bound = args;
          return stmtApi;
        },
        async first() {
          const stmt = db.prepare(sql);
          const row = stmt.get(...bound);
          return row ?? null;
        },
        async all() {
          const stmt = db.prepare(sql);
          const results = stmt.all(...bound);
          return { success: true, results };
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return stmtApi;
    },
  };
}

let env = {};
try {
  env = { DB: createLocalD1Binding(dbPath) };
} catch (err) {
  console.warn("Local SQLite D1 mirror not found, falling back to bundled seed:", err.message);
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `localhost:${port}`;
    const fullUrl = `http://${host}${req.url || "/"}`;

    let body = undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = Buffer.concat(chunks);
    }

    const request = new Request(fullUrl, {
      method: req.method,
      headers: req.headers,
      body,
    });
    const response = await handleRequest(request, env);

    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err.message }));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Stock Pulse Worker local preview (D1 SQLite) on http://127.0.0.1:${port}`);
});

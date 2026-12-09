#!/usr/bin/env node
/**
 * unified-mcp.js (v0.6.0)
 * OpenMemory（mcp-remote経由）と Cipher（stdio）を束ねるラッパーMCP
 * MCP 2026-07-28（modern）と 2025-11-25 以前（legacy）の両方に対応する dual-era サーバー
 *
 * 環境変数（必須）:
 *   OPENMEMORY_URL  - OpenMemory Streamable HTTP endpoint
 *   CIPHER_CMD      - cipher 実行ファイルパス (macOS: フルパス, Windows: npm.cmd)
 *   CIPHER_CWD      - cipher 作業ディレクトリ
 *   MCP_SERVER_MODE - Cipher サーバーモード（aggregator）
 *   USE_ASK_CIPHER  - ask_cipher ツール有効化（true）
 *
 * 環境変数（任意）:
 *   NPX_PATH             - npx のフルパス（macOS nodebrew 等）
 *   CIPHER_AGENT_CONFIG  - cipher --agent 設定ファイルパス（指定時は直接起動、未指定時は npm run mcp）
 *   ADD_ACK_TIMEOUT_MS   - add_memories の受付応答を返すまでの待ち時間（既定 9000、0 で無効＝完了まで待つ）
 *   CIPHER_ADD_TIMEOUT_MS - Cipher 保存 1 件あたりのタイムアウト（既定 120000、0 で無効＝無制限）
 *
 * claude_desktop_config.json 設定例:
 *
 * ── macOS ──
 * "unified-memory": {
 *   "command": "node",
 *   "args": ["<path-to>/unified-mcp.js"],
 *   "env": {
 *     "PATH": "<node-bin-dir>:/usr/local/bin:/usr/bin:/bin",
 *     "OPENMEMORY_URL": "http://localhost:8765/mcp/claude/http/ubuntu",
 *     "CIPHER_CMD": "<node-bin-dir>/cipher",
 *     "CIPHER_CWD": "<path-to>/cipher",
 *     "CIPHER_AGENT_CONFIG": "<path-to>/cipher.yml",
 *     "NPX_PATH": "<node-bin-dir>/npx",
 *     "OPENAI_API_KEY": "sk-proj-..."
 *   }
 * }
 *
 * ── Windows ──
 * "unified-memory": {
 *   "command": "node",
 *   "args": ["<path-to>\\unified-mcp.js"],
 *   "env": {
 *     "OPENMEMORY_URL": "http://localhost:8765/mcp/claude/http/ubuntu",
 *     "CIPHER_CMD": "npm.cmd",
 *     "CIPHER_CWD": "<path-to>\\cipher",
 *     "OPENAI_API_KEY": "sk-proj-...",
 *     "PATH": "C:\\Program Files\\nodejs;C:\\Windows\\System32"
 *   }
 * }
 */

const { spawn } = require("child_process");
const readline = require("readline");

// ── 設定 ──────────────────────────────────────────────────────────────────────
function requireEnv(name) {
  const val = process.env[name];
  if (!val) {
    process.stderr.write(
      `[unified-mcp] 環境変数 ${name} が設定されていません。\n`,
    );
    process.exit(1);
  }
  return val;
}

// NPX_PATH が指定されている場合、そのディレクトリを PATH に追加
const NPX_PATH =
  process.env.NPX_PATH || (process.platform === "win32" ? "npx.cmd" : "npx");
if (process.env.NPX_PATH) {
  const path = require("path");
  const binDir = path.dirname(process.env.NPX_PATH);
  process.env.PATH = `${binDir}:${process.env.PATH || ""}`;
  stderr(`[unified-mcp] Added to PATH: ${binDir}`);
}

const config = {
  openmemory: {
    url: requireEnv("OPENMEMORY_URL"),
    npx: NPX_PATH,
  },
  cipher: {
    cmd: requireEnv("CIPHER_CMD"),
    args: process.env.CIPHER_AGENT_CONFIG
      ? ["--mode", "mcp", "--agent", process.env.CIPHER_AGENT_CONFIG]
      : ["run", "mcp"],
    cwd: requireEnv("CIPHER_CWD"),
  },
};

// Cipher aggregator モードに必要な環境変数
requireEnv("MCP_SERVER_MODE");
requireEnv("USE_ASK_CIPHER");

// setTimeout が扱える最大値（これを超えると Node は 1ms として扱う）
const MAX_TIMEOUT_MS = 2147483647;

function intEnv(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    stderr(
      `[unified-mcp] ${name}=${raw} は不正な値のため既定値 ${def} を使います`,
    );
    return def;
  }
  if (n > MAX_TIMEOUT_MS) {
    stderr(
      `[unified-mcp] ${name}=${raw} は上限を超えるため ${MAX_TIMEOUT_MS} に丸めます`,
    );
    return MAX_TIMEOUT_MS;
  }
  return n;
}

const ADD_ACK_TIMEOUT_MS = intEnv("ADD_ACK_TIMEOUT_MS", 9000);
const CIPHER_ADD_TIMEOUT_MS = intEnv("CIPHER_ADD_TIMEOUT_MS", 120000);

// ── プロトコルバージョン ──────────────────────────────────────────────────────
const SERVER_INFO = {
  name: "unified-memory",
  version: require("./package.json").version,
};
const MODERN_VERSIONS = ["2026-07-28"];
const LEGACY_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const CACHE_HINTS = { ttlMs: 3600000, cacheScope: "private" };

// JSON-RPC エラー（HTTP ステータスと data を持てる）
function rpcError(code, message, { httpStatus, data } = {}) {
  const err = new Error(message);
  err.code = code;
  if (httpStatus) err.httpStatus = httpStatus;
  if (data !== undefined) err.data = data;
  return err;
}

/**
 * リクエストの世代（modern / legacy）を判定する。
 * modern: params._meta に protocolVersion がある、または server/discover
 * initialize は常に legacy
 */
function classifyEra(req) {
  const version = req?.params?._meta?.[META_PROTOCOL_VERSION];
  const modern =
    req?.method !== "initialize" &&
    (version !== undefined || req?.method === "server/discover");
  return { modern, version };
}

// modern の要求版が未対応なら -32022（HTTP 400）
function assertModernVersion(era) {
  if (!era.modern || era.version === undefined) return;
  if (!MODERN_VERSIONS.includes(era.version)) {
    throw rpcError(-32022, "Unsupported protocol version", {
      httpStatus: 400,
      data: { supported: SUPPORTED_VERSIONS, requested: era.version },
    });
  }
}

// Mcp-Name 等の Base64 センチネル形式（=?base64?...?=）をデコード
function decodeHeaderValue(value) {
  const m = /^=\?base64\?(.*)\?=$/.exec(value);
  if (!m) return value;
  return Buffer.from(m[1], "base64").toString("utf8");
}

/**
 * modern リクエストの HTTP ヘッダー検証（Streamable HTTP 2026-07-28）
 * 不一致・欠落は 400 + -32020（HeaderMismatch）
 */
function validateModernHeaders(headers, req, era) {
  // _meta に版がない server/discover（Codex 等の探査）は検証しない
  if (era.version === undefined) return;
  // 通知 POST のヘッダー要件は仕様で未定義のため検証しない
  if (req.id === undefined) return;
  const mismatch = (msg) =>
    rpcError(-32020, `Header mismatch: ${msg}`, { httpStatus: 400 });

  const pv = headers["mcp-protocol-version"];
  if (pv === undefined)
    throw mismatch("MCP-Protocol-Version header is missing");
  if (pv !== era.version) {
    throw mismatch(
      `MCP-Protocol-Version header value '${pv}' does not match body value '${era.version}'`,
    );
  }
  const mm = headers["mcp-method"];
  if (mm === undefined) throw mismatch("Mcp-Method header is missing");
  if (mm !== req.method) {
    throw mismatch(
      `Mcp-Method header value '${mm}' does not match body value '${req.method}'`,
    );
  }
  if (req.method === "tools/call") {
    const raw = headers["mcp-name"];
    if (raw === undefined) throw mismatch("Mcp-Name header is missing");
    const name = decodeHeaderValue(raw);
    if (name !== req.params?.name) {
      throw mismatch(
        `Mcp-Name header value '${name}' does not match body value '${req.params?.name}'`,
      );
    }
  }
}

// ── 直列キュー（Cipher 保存用）───────────────────────────────────────────────
class SerialQueue {
  constructor(name, { onSettled } = {}) {
    this.name = name;
    this.tail = Promise.resolve();
    this.size = 0; // 実行中（猶予中を含む）+ 待機中
    this.onSettled = onSettled;
  }

  /**
   * fn(ctx) を前の要素の完了後に実行する。
   * 戻り値の Promise は、fn の結果か、timeoutMs を超えた時点の reject で決まる（呼び出し側にはすぐ返る）。
   * タイムアウト後も、キューは fn の処理が実際に終わるまで次へ進まない（上限はもう一度 timeoutMs）。
   * 上限を超えたら ctx.abandon()（fn が設定していれば）を呼んでから次に進む。
   * timeoutMs が 0 ならタイムアウトなし（fn が終わるまで待つ）。
   */
  enqueue(fn, timeoutMs) {
    this.size++;
    let settledForQueue;
    const run = () => {
      const ctx = { abandon: null };
      const inner = Promise.resolve().then(() => fn(ctx));
      // inner の reject はここで観測済みにする（unhandled rejection 防止）
      const innerSettled = inner.then(
        () => "settled",
        () => "settled",
      );
      if (!timeoutMs) {
        settledForQueue = innerSettled;
        return inner;
      }
      let timer;
      let timedOut = false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          stderr(
            `[${this.name}] queue item timed out after ${timeoutMs}ms; waiting up to ${timeoutMs}ms for the late reply before the next item`,
          );
          reject(new Error(`タイムアウト（${timeoutMs}ms）`));
        }, timeoutMs);
      });
      // キューを進めてよい時点: 期限内に終わった / 猶予中に遅れて終わった / 猶予も切れた
      settledForQueue = Promise.race([
        innerSettled,
        timeout.catch(() => {
          let grace;
          const graceOver = new Promise((resolve) => {
            grace = setTimeout(() => resolve("abandoned"), timeoutMs);
          });
          return Promise.race([innerSettled, graceOver]).then((r) => {
            clearTimeout(grace);
            if (r === "abandoned") {
              stderr(
                `[${this.name}] no late reply within ${timeoutMs}ms; abandoning the item and moving on (the backend may still be busy)`,
              );
              ctx.abandon?.();
            } else {
              stderr(`[${this.name}] late reply received; moving on`);
            }
          });
        }),
      ]).then(() => {
        clearTimeout(timer);
        return timedOut;
      });
      return Promise.race([inner, timeout]);
    };
    const p = this.tail.then(run);
    // tail は常に resolve させる（前の失敗で後続を止めない）
    this.tail = p
      .catch(() => {})
      .then(() => settledForQueue)
      .catch(() => {})
      .then(() => {
        this.size--;
        this.onSettled?.();
      });
    return p;
  }
}

// ── MCPクライアント基底クラス（stdio JSON-RPC）─────────────────────────────────
class StdioMCPClient {
  constructor(name) {
    this.name = name;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = false;
    this.proc = null;
  }

  // サブクラスで spawn してから _attach() を呼ぶ
  _attach(proc) {
    this.proc = proc;
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      line = line.trim();
      if (!line.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }

      // initialize 応答 → ready
      if (!this.ready && (msg.id === 0 || msg.result?.protocolVersion)) {
        this.ready = true;
        this._onReady?.();
        return;
      }

      // ツール呼び出し応答
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });

    proc.stderr.on("data", (d) =>
      stderr(`[${this.name}:stderr] ${d.toString().trimEnd()}`),
    );
    proc.on("error", (err) => {
      stderr(`[${this.name}] spawn error: ${err.message}`);
    });
    proc.on("exit", (code) => {
      stderr(`[${this.name}] exited with code ${code}`);
    });
  }

  _send(obj) {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _initialize() {
    this._send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "unified-mcp", version: "2.0.0" },
      },
    });
  }

  call(method, params = {}) {
    return this.callWithId(method, params).promise;
  }

  /** id も返す版（あとで abandon(id) できるように） */
  callWithId(method, params = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this._send({ jsonrpc: "2.0", id, method, params });
    });
    return { id, promise };
  }

  /** 応答を待つのをやめる（pending から削除して reject）。遅れて届いた応答は無視される */
  abandon(id, reason = "abandoned") {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.reject(new Error(reason));
  }

  waitReady() {
    return new Promise((resolve) => {
      if (this.ready) return resolve();
      this._onReady = resolve;
    });
  }

  destroy() {
    if (this.proc?.pid) {
      stderr(`[${this.name}] destroying child process (pid=${this.proc.pid})`);
      try {
        // プロセスグループごと kill（npx 経由の孫プロセスも含む）
        process.kill(-this.proc.pid, "SIGTERM");
      } catch {
        // プロセスグループ kill が失敗した場合は直接 kill
        try {
          this.proc.kill();
        } catch {}
      }
      this.proc = null;
    }
  }
}

// ── OpenMemory クライアント（mcp-remote 経由 Streamable HTTP）─────────────────────────────────
class OpenMemoryClient extends StdioMCPClient {
  constructor() {
    super("openmemory");
    this._start();
  }

  _start() {
    const proc = spawn(
      config.openmemory.npx,
      [
        "-y",
        "mcp-remote",
        config.openmemory.url,
        "--allow-http",
        "--transport",
        "http-only",
      ],
      {
        env: { ...process.env },
        shell: process.platform === "win32",
      },
    );
    this._attach(proc);
    this._initialize();
  }

  /** @deprecated タイムアウト自動再起動を廃止したため未使用 */
  restart() {
    this.ready = false;
    this._onReady = null;
    this.destroy();
    this._start();
  }

  async addMemory(text) {
    return this.call("tools/call", {
      name: "add_memories",
      arguments: { text },
    });
  }

  async searchMemory(query) {
    return this.call("tools/call", {
      name: "search_memory",
      arguments: { query },
    });
  }
}

// ── Cipher クライアント（stdio 直接）─────────────────────────────────────────
class CipherClient extends StdioMCPClient {
  constructor() {
    super("cipher");
    const proc = spawn(config.cipher.cmd, config.cipher.args, {
      cwd: config.cipher.cwd,
      env: { ...process.env },
      shell: process.platform === "win32",
    });
    this._attach(proc);
    this._initialize();
  }

  /** { id, promise } を返す（キューのタイムアウト時に abandon するため） */
  addMemory(text) {
    return this.callWithId("tools/call", {
      name: "ask_cipher",
      arguments: { message: `以下の内容を記憶してください：\n${text}` },
    });
  }

  async searchMemory(query) {
    return this.call("tools/call", {
      name: "cipher_memory_search",
      arguments: { query },
    });
  }
}

// ── ツール定義 ────────────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: "add_memories",
    description: "OpenMemory と Cipher の両方に記憶を保存する",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "保存する内容" },
      },
      required: ["text"],
    },
  },
  {
    name: "search_memory",
    description: "OpenMemory と Cipher の両方から関連する記憶を検索する",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "検索クエリ" },
      },
      required: ["query"],
    },
  },
];

// ── ユーティリティ ────────────────────────────────────────────────────────────
function stderr(...args) {
  process.stderr.write(`${args.join(" ")}\n`);
}

function sendResponse(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const INVALID_REQUEST = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "Invalid Request" },
};

function toRpcError(err) {
  const error = { code: err.code ?? -32603, message: err.message };
  if (err.data !== undefined) error.data = err.data;
  return error;
}

// ── メインサーバー ────────────────────────────────────────────────────────────
class UnifiedMCPServer {
  constructor() {
    this.om = new OpenMemoryClient();
    this.cipher = new CipherClient();
    // Cipher は全クライアントで 1 セッションを共有するため保存は 1 件ずつ
    this.cipherAddQueue = new SerialQueue("cipher-add-queue", {
      onSettled: () =>
        stderr(
          `[cipher-add-queue] item settled: queue=${this.cipherAddQueue.size} cipher_pending=${this.cipher.pending.size}`,
        ),
    });
  }

  startStdio() {
    // stdin が閉じたら親プロセスが死んだとみなして終了
    process.stdin.on("end", () => {
      stderr("[unified-mcp] stdin ended (parent died), exiting...");
      process.exit(0);
    });
    // OpenMemory の ready を待ってから stdin を受け付ける
    this.om.waitReady().then(() => this._setupStdio());
  }

  _setupStdio() {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", async (line) => {
      line = line.trim();
      if (!line) return;

      let req;
      try {
        req = JSON.parse(line);
      } catch {
        return;
      }
      if (!isPlainObject(req)) {
        sendResponse(INVALID_REQUEST);
        return;
      }

      try {
        const result = await this._handle(req);
        // 通知（id なし）には応答しない（JSON-RPC）
        if (result !== undefined && req.id !== undefined) {
          sendResponse({ jsonrpc: "2.0", id: req.id, result });
        }
      } catch (err) {
        if (req.id === undefined) {
          stderr(
            `[unified-mcp] error on notification ${req.method}: ${err.message}`,
          );
          return;
        }
        sendResponse({ jsonrpc: "2.0", id: req.id, error: toRpcError(err) });
      }
    });
  }

  startHttp(port) {
    const http = require("http");
    const httpServer = http.createServer(async (req, res) => {
      // CORS共通ヘッダー（全レスポンスに付与）
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Mcp-Session-Id, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Authorization",
      );

      // プリフライトリクエストへの対応
      if (req.method === "OPTIONS" && req.url === "/mcp") {
        res.writeHead(204);
        res.end();
        return;
      }

      // GET / DELETE（旧 Streamable HTTP の SSE ストリーム・セッション終了）は 405
      if (
        (req.method === "GET" || req.method === "DELETE") &&
        req.url === "/mcp"
      ) {
        res.writeHead(405, {
          "Content-Type": "application/json",
          Allow: "POST, OPTIONS",
        });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }

      if (req.method !== "POST" || req.url !== "/mcp") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();

      let jsonReq;
      try {
        jsonReq = JSON.parse(body);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        );
        return;
      }
      if (!isPlainObject(jsonReq)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(INVALID_REQUEST));
        return;
      }

      // notifications/initialized は応答不要だが HTTP では 202 を返す（本文なし）
      // Mcp-Session-Id ヘッダーは無視する（発行も返却もしない）
      try {
        const era = classifyEra(jsonReq);
        if (era.modern) {
          assertModernVersion(era);
          validateModernHeaders(req.headers, jsonReq, era);
        }
        const result = await this._handle(jsonReq, era);
        if (result === undefined) {
          res.writeHead(202);
          res.end();
        } else {
          const response = { jsonrpc: "2.0", id: jsonReq.id, result };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(response));
        }
      } catch (err) {
        const response = {
          jsonrpc: "2.0",
          id: jsonReq?.id ?? null,
          error: toRpcError(err),
        };
        res.writeHead(err.httpStatus ?? 200, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify(response));
      }
    });

    this.om.waitReady().then(() => {
      httpServer.listen(port, () => {
        stderr(`[unified-mcp] HTTP server listening on port ${port}`);
      });
    });
  }

  async _handle(req, era = classifyEra(req)) {
    assertModernVersion(era);
    const result = await this._dispatch(req, era);
    if (!era.modern || result === undefined) return result;
    // modern の結果には resultType と serverInfo を付ける
    return {
      ...result,
      resultType: "complete",
      _meta: { ...result._meta, [META_SERVER_INFO]: SERVER_INFO },
    };
  }

  async _dispatch(req, era) {
    const { method, params } = req;

    // initialize（legacy）: 対応版ならその版、なければ最新の legacy 版
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const chosen = LEGACY_VERSIONS.includes(requested)
        ? requested
        : LEGACY_VERSIONS[0];
      if (chosen !== requested) {
        stderr(
          `[unified-mcp] initialize: requested protocolVersion '${requested}' is not supported; responding with '${chosen}'`,
        );
      }
      return {
        protocolVersion: chosen,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    }

    // server/discover（modern）
    if (method === "server/discover") {
      return {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: {} },
        ...CACHE_HINTS,
      };
    }

    // initialized 通知（応答不要）
    if (method === "notifications/initialized") return undefined;

    // tools/list
    if (method === "tools/list") {
      return era.modern ? { tools: TOOLS, ...CACHE_HINTS } : { tools: TOOLS };
    }

    // tools/call
    if (method === "tools/call") {
      const t0 = performance.now();
      stderr(
        `[TIMER] tools/call received: ${params.name} @ ${new Date().toISOString()}`,
      );
      const { name, arguments: args } = params;
      const text = await this._callTool(name, args);
      const tSend = performance.now();
      stderr(`[TIMER] response send: +${(tSend - t0).toFixed(0)}ms (total)`);
      return { content: [{ type: "text", text }] };
    }

    // ping
    if (method === "ping") return {};

    // 通知（id なし）には応答しない
    if (req.id === undefined) return undefined;

    // 未知のメソッド: modern は HTTP 404、legacy は HTTP 200（Codex のフォールバック互換）
    throw rpcError(-32601, `Method not found: ${method}`, {
      httpStatus: era.modern ? 404 : undefined,
    });
  }

  /**
   * OpenMemory（並行）と Cipher（直列キュー）に保存する。
   * ADD_ACK_TIMEOUT_MS を過ぎたら、その時点の状態で受付応答を返し、残りはバックグラウンドで続ける。
   */
  async _addMemories(text) {
    const t0 = performance.now();
    const elapsed = () => `+${(performance.now() - t0).toFixed(0)}ms`;
    const state = { om: null, cipher: null };
    const track = (key, label) => [
      (value) => {
        // MCP のツール失敗は JSON-RPC 成功 + isError: true で返る
        if (value?.isError) {
          const detail = (value.content ?? [])
            .map((c) => c?.text)
            .filter(Boolean)
            .join(" ");
          const reason = new Error(
            `ツールがエラーを返しました${detail ? `: ${detail}` : ""}`,
          );
          state[key] = { status: "rejected", reason };
          stderr(
            `[TIMER] ${label} add failed (isError): ${elapsed()} ${detail}`,
          );
          return;
        }
        state[key] = { status: "fulfilled", value };
        stderr(`[TIMER] ${label} add done: ${elapsed()}`);
      },
      (reason) => {
        state[key] = { status: "rejected", reason };
        stderr(`[TIMER] ${label} add failed: ${elapsed()} ${reason?.message}`);
      },
    ];

    stderr(`[TIMER] OpenMemory add start: ${elapsed()}`);
    const omDone = this.om.addMemory(text).then(...track("om", "OpenMemory"));

    stderr(
      `[TIMER] Cipher add enqueued: ${elapsed()} (queue size before: ${this.cipherAddQueue.size})`,
    );
    const cipherDone = this.cipherAddQueue
      .enqueue((ctx) => {
        stderr(`[TIMER] Cipher add start: ${elapsed()}`);
        const { id, promise } = this.cipher.addMemory(text);
        ctx.abandon = () => this.cipher.abandon(id, "応答待ちを打ち切りました");
        return promise;
      }, CIPHER_ADD_TIMEOUT_MS)
      .then(...track("cipher", "Cipher"));

    // track で reject を吸収済みなので work は reject しない
    const work = Promise.allSettled([omDone, cipherDone]).then(() => "done");

    let timer;
    const ack =
      ADD_ACK_TIMEOUT_MS > 0
        ? new Promise((resolve) => {
            timer = setTimeout(() => resolve("ack"), ADD_ACK_TIMEOUT_MS);
          })
        : null;
    const winner = await (ack ? Promise.race([work, ack]) : work);
    clearTimeout(timer);

    if (winner === "ack") {
      stderr(`[TIMER] ack timeout (${ADD_ACK_TIMEOUT_MS}ms): responding early`);
      work
        .then(() => {
          const s = (st) => (st?.status === "fulfilled" ? "ok" : "failed");
          stderr(
            `[TIMER] background add done: ${elapsed()} openmemory=${s(state.om)} cipher=${s(state.cipher)}`,
          );
        })
        .catch((err) =>
          stderr(`[TIMER] background add error: ${err?.message}`),
        );
    } else {
      stderr(`[TIMER] allSettled (add): ${elapsed()}`);
    }

    const line = (label, st, pendingNote) => {
      if (!st) {
        return `【${label}】⏳ バックグラウンドで保存中${pendingNote}。少し待ってから search_memory で確認してください`;
      }
      return st.status === "fulfilled"
        ? `【${label}】✅ 保存完了`
        : `【${label}】❌ ${st.reason?.message}`;
    };
    const lines = [
      line("OpenMemory", state.om, ""),
      line(
        "Cipher",
        state.cipher,
        `（Cipher キュー: この保存を含めて ${this.cipherAddQueue.size} 件）`,
      ),
      `\n--- 保存テキスト ---\n${text}`,
    ];
    return lines.join("\n");
  }

  async _callTool(name, args) {
    if (name === "add_memories") {
      return this._addMemories(args.text);
    }

    if (name === "search_memory") {
      const { query } = args;
      const t0 = performance.now();
      stderr(
        `[TIMER] OpenMemory search start: +${(performance.now() - t0).toFixed(0)}ms`,
      );
      const omPromise = this.om
        .searchMemory(query)
        .finally(() =>
          stderr(
            `[TIMER] OpenMemory search done:  +${(performance.now() - t0).toFixed(0)}ms`,
          ),
        );
      stderr(
        `[TIMER] Cipher search start:     +${(performance.now() - t0).toFixed(0)}ms`,
      );
      const cipherPromise = this.cipher
        .searchMemory(query)
        .finally(() =>
          stderr(
            `[TIMER] Cipher search done:      +${(performance.now() - t0).toFixed(0)}ms`,
          ),
        );
      const [omResult, cipherResult] = await Promise.allSettled([
        omPromise,
        cipherPromise,
      ]);
      stderr(
        `[TIMER] allSettled (search):     +${(performance.now() - t0).toFixed(0)}ms`,
      );

      let out = "";

      if (omResult.status === "fulfilled") {
        // mcp-remote 経由の場合、content[0].text に JSON 文字列が入る
        const raw =
          omResult.value?.content?.[0]?.text ?? JSON.stringify(omResult.value);
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        const results = parsed?.results ?? parsed;
        const items = Array.isArray(results)
          ? results
              .map((r) => `- ${r.memory ?? r.text ?? JSON.stringify(r)}`)
              .join("\n")
          : raw;
        out += `【OpenMemory】\n${items}\n\n`;
      } else {
        out += `【OpenMemory】❌ ${omResult.reason?.message}\n\n`;
      }

      if (cipherResult.status === "fulfilled") {
        const text =
          cipherResult.value?.content?.[0]?.text ??
          JSON.stringify(cipherResult.value);
        out += `【Cipher】\n${text}`;
      } else {
        out += `【Cipher】❌ ${cipherResult.reason?.message}`;
      }

      return out;
    }

    throw new Error(`Unknown tool: ${name}`);
  }
}

// ── 起動 ──────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const httpMode = args.includes("--http");
const server = new UnifiedMCPServer();

if (httpMode) {
  const portIdx = args.indexOf("--port");
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) : 3000;
  server.startHttp(port);
} else {
  server.startStdio();
}

// ── 終了ハンドラ（子プロセスのゾンビ化防止）────────────────────────────────────
let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  stderr("[unified-mcp] cleanup: killing child processes...");
  server.om.destroy();
  server.cipher.destroy();
}

process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("exit", () => {
  cleanup();
});

/**
 * テスト用の簡易 stdio MCP サーバー（本物の OpenMemory / Cipher の代わり）
 *
 * 使い方: unified-mcp の NPX_PATH に mock-npx、CIPHER_CMD に mock-cipher を指定する。
 *
 * 環境変数（任意）:
 *   MOCK_OM_ADD_MS          - OpenMemory add の遅延（既定 1000）
 *   MOCK_CIPHER_ADD_MIN_MS  - Cipher add の遅延の下限（既定 4000）
 *   MOCK_CIPHER_ADD_MAX_MS  - Cipher add の遅延の上限（既定 12000）
 *   MOCK_CIPHER_ADD_ISERROR - 1 なら Cipher add が isError: true の結果を返す（ツール失敗の再現）
 *
 * add の開始・終了を stderr に出す。Cipher で add が重なると OVERLAP を出す。
 */
const readline = require("readline");

module.exports = function runMock(role) {
  const env = process.env;
  const delayFor = () => {
    if (role === "openmemory") return Number(env.MOCK_OM_ADD_MS ?? 1000);
    const min = Number(env.MOCK_CIPHER_ADD_MIN_MS ?? 4000);
    const max = Number(env.MOCK_CIPHER_ADD_MAX_MS ?? 12000);
    return Math.round(min + Math.random() * (max - min));
  };
  const log = (msg) =>
    process.stderr.write(`[mock-${role}] ${new Date().toISOString()} ${msg}\n`);
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const text = (t) => ({ content: [{ type: "text", text: t }] });

  let active = 0;
  let seq = 0;

  const addTool = role === "openmemory" ? "add_memories" : "ask_cipher";
  const searchTool =
    role === "openmemory" ? "search_memory" : "cipher_memory_search";

  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === undefined) return; // 通知

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: `mock-${role}`, version: "0.0.0" },
        },
      });
      return;
    }

    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      if (name === addTool) {
        const n = ++seq;
        const ms = delayFor();
        active++;
        log(
          `ADD START #${n} delay=${ms}ms active=${active}${active > 1 ? " OVERLAP" : ""}`,
        );
        setTimeout(() => {
          active--;
          log(`ADD END   #${n} active=${active}`);
          const fail = role === "cipher" && env.MOCK_CIPHER_ADD_ISERROR === "1";
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: fail
              ? { ...text(`mock tool error #${n}`), isError: true }
              : text(`mock saved #${n}`),
          });
        }, ms);
        return;
      }
      if (name === searchTool) {
        const body =
          role === "openmemory"
            ? JSON.stringify({ results: [{ memory: "mock openmemory hit" }] })
            : "mock cipher hit";
        send({ jsonrpc: "2.0", id: msg.id, result: text(body) });
        return;
      }
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  });
};

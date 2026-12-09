# unified-mcp

OpenMemory と Cipher を束ねるラッパー MCP サーバー。
`add_memories` / `search_memory` の1回の呼び出しで両方に同時に記録・検索できる。

バージョン・変更履歴は [GitHub Releases](https://github.com/shooebill/unified-mcp/releases) を参照。

## 構成

`unified-mcp.js` は stdio と HTTP の2モードで起動できる。

```
stdioモード（Claude Desktop / Claude Code など）
Client (stdio)
    ↓
unified-mcp.js
    ├→ OpenMemory（mcp-remote Streamable HTTP → localhost:8765）
    └→ Cipher（stdio）

HTTPモード（Streamable HTTP 対応クライアント全般）
Client
    ↓ POST /mcp
unified-mcp.js --http --port <N>
    ├→ OpenMemory（mcp-remote Streamable HTTP → localhost:8765）
    └→ Cipher（stdio）
```

HTTPモードはCORS対応済み。外部公開する場合はTLS終端・認証をリバースプロキシ側で用意すること（unified-mcp.js自体は認証を持たない）。

### プロトコルバージョン（dual-era 対応）

v0.6.0 から、MCP 2026-07-28（modern）と 2025-11-25 以前（legacy）の両方に対応する。

| 世代 | 判定 | 対応版 |
|------|------|--------|
| modern | `params._meta["io.modelcontextprotocol/protocolVersion"]` がある、または `server/discover` | `2026-07-28` |
| legacy | `initialize` ハンドシェイクで始まる | `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` |

- legacy の `initialize` は、要求版が対応版にあればその版を、なければ `2025-11-25` を返す
- modern は `server/discover` に対応する。結果には `resultType: "complete"` と `_meta["io.modelcontextprotocol/serverInfo"]` が付き、`server/discover` と `tools/list` には `ttlMs` / `cacheScope: "private"` が付く
- modern の要求版が未対応なら HTTP 400 + `-32022`（`data.supported` に対応版一覧）
- HTTP モードの modern リクエストでは `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`（`tools/call`）ヘッダーを本文と照合し、欠落・不一致なら HTTP 400 + `-32020`。`_meta` に版がない `server/discover` は照合しない
- 未知メソッドは modern なら HTTP 404 + `-32601`、legacy なら HTTP 200 + `-32601`（legacy クライアントのフォールバック用）
- `GET` / `DELETE /mcp` は 405。`Mcp-Session-Id` は無視する（発行しない）

## セットアップ

### 1. 依存インストール

```bash
npm install
```

### 2. 起動方法

#### HTTPモード

```bash
node unified-mcp.js --http --port 3100
```

`POST http://<host>:<port>/mcp` でStreamable HTTP JSON-RPCを受け付ける。環境変数は下記「3. 環境変数」を参照（`--http`利用時もstdioモードと同じ環境変数が必要）。

#### stdioモード: claude_desktop_config.json

##### macOS

```json
{
  "mcpServers": {
    "unified-memory": {
      "command": "node",
      "args": ["<path-to>/unified-mcp.js"],
      "env": {
        "PATH": "<node-bin-dir>:/usr/local/bin:/usr/bin:/bin",
        "OPENMEMORY_URL": "http://localhost:8765/mcp/claude/http/ubuntu",
        "CIPHER_CMD": "<node-bin-dir>/cipher",
        "CIPHER_CWD": "<path-to>/cipher",
        "CIPHER_AGENT_CONFIG": "<path-to>/cipher.yml",
        "NPX_PATH": "<node-bin-dir>/npx",
        "OPENAI_API_KEY": "sk-proj-...",
        "MCP_SERVER_MODE": "aggregator",
        "USE_ASK_CIPHER": "true"
      }
    }
  }
}
```

- `<node-bin-dir>`: nodebrew 等の bin ディレクトリ（例: `~/.nodebrew/current/bin`）
- `CIPHER_AGENT_CONFIG` を指定すると `cipher --mode mcp --agent <config>` で直接起動
- `NPX_PATH` を指定すると、そのディレクトリが PATH に自動追加される

##### Windows

```json
{
  "mcpServers": {
    "unified-memory": {
      "command": "node",
      "args": ["<path-to>\\unified-mcp.js"],
      "env": {
        "OPENMEMORY_URL": "http://localhost:8765/mcp/claude/http/ubuntu",
        "CIPHER_CMD": "npm.cmd",
        "CIPHER_CWD": "<path-to>\\cipher",
        "OPENAI_API_KEY": "sk-proj-...",
        "MCP_SERVER_MODE": "aggregator",
        "USE_ASK_CIPHER": "true",
        "PATH": "C:\\Program Files\\nodejs;C:\\Windows\\System32"
      }
    }
  }
}
```

- `CIPHER_AGENT_CONFIG` 未指定時は `npm run mcp` で起動（OS共通の挙動。Windowsに限らずmacOSでも同じ）

##### Claude Code

`~/.claude.json` の `mcpServers` に追加する。
Cipher aggregator モードには `MCP_SERVER_MODE` と `USE_ASK_CIPHER` が必要。

```json
{
  "mcpServers": {
    "unified-memory": {
      "type": "stdio",
      "command": "node",
      "args": ["<path-to>/unified-mcp.js"],
      "env": {
        "PATH": "<node-bin-dir>:/usr/local/bin:/usr/bin:/bin",
        "OPENMEMORY_URL": "http://localhost:8765/mcp/claude/http/ubuntu",
        "CIPHER_CMD": "<node-bin-dir>/cipher",
        "CIPHER_CWD": "<path-to>/cipher",
        "CIPHER_AGENT_CONFIG": "<path-to>/cipher.yml",
        "NPX_PATH": "<node-bin-dir>/npx",
        "OPENAI_API_KEY": "sk-proj-...",
        "MCP_SERVER_MODE": "aggregator",
        "USE_ASK_CIPHER": "true"
      }
    }
  }
}
```

### 3. 環境変数

| 変数 | 説明 | 必須 |
|------|------|------|
| `OPENMEMORY_URL` | OpenMemory の mcp-remote エンドポイント | ✅ |
| `CIPHER_CMD` | Cipher の実行コマンド（macOS: フルパス, Windows: `npm.cmd`） | ✅ |
| `CIPHER_CWD` | Cipher の作業ディレクトリ | ✅ |
| `MCP_SERVER_MODE` | Cipher サーバーモード（`aggregator` で全ツール公開） | ✅ |
| `USE_ASK_CIPHER` | `true` で ask_cipher ツールを有効化 | ✅ |
| `OPENAI_API_KEY` | Cipher（子プロセス）が使う OpenAI API キー。unified-mcp.js 自体は起動時にチェックしないが、無いと Cipher 側の処理が失敗する | Cipherの動作に必須 |
| `NPX_PATH` | npx のフルパス（macOS でPATH が通らない場合） | |
| `CIPHER_AGENT_CONFIG` | cipher.yml のパス（指定時は直接起動） | |
| `ADD_ACK_TIMEOUT_MS` | `add_memories` の受付応答を返すまでの待ち時間（ミリ秒、既定 `9000`）。過ぎるとその時点の状態を返し、保存はバックグラウンドで続ける。`0` で無効（完了まで待つ） | |
| `CIPHER_ADD_TIMEOUT_MS` | Cipher 保存 1 件あたりのタイムアウト（ミリ秒、既定 `120000`）。超えたら呼び出し側には失敗を返し、Cipher の遅れた応答をもう同じ時間だけ待ってから次の保存に進む。`0` で無効（無制限） | |

上表の「✅」5つ（`OPENMEMORY_URL`, `CIPHER_CMD`, `CIPHER_CWD`, `MCP_SERVER_MODE`, `USE_ASK_CIPHER`）は未設定だと unified-mcp.js が起動時に即エラー終了する。`OPENAI_API_KEY`は unified-mcp.js 自体はチェックしないため未設定でも起動はするが、Cipher の呼び出しが失敗する。

## ツール

| ツール名 | 説明 |
|---------|------|
| `add_memories` | OpenMemory と Cipher の両方に記憶を保存（Cipher への保存は 1 件ずつ順番に処理） |
| `search_memory` | OpenMemory と Cipher の両方から検索 |

## 既知の制限事項

- Cipher の保存は 1 件に十数〜数十秒かかる。クライアントのタイムアウト対策として `add_memories` は `ADD_ACK_TIMEOUT_MS`（既定 9 秒）で受付応答を返すため、応答に「⏳ バックグラウンドで保存中」と出た場合は、少し待ってから `search_memory` で保存結果を確認すること
- Cipher は全クライアントで 1 セッションを共有しているため、保存はキューで 1 件ずつ処理する。保存が続くと後ろの保存は順番待ちになる。`CIPHER_ADD_TIMEOUT_MS` を超えた保存は、Cipher の遅れた応答を同じ時間だけ待ってから次に進む。それでも応答がなければ打ち切って次に進むため、そのときだけ Cipher 側で保存が重なりうる（ログに `abandoning the item` と出る）
- stdio モードでは、受付応答のあとクライアントがすぐ終了すると unified-mcp.js も子プロセスごと終了するため、バックグラウンドで保存中・順番待ちの分は失われる
- JSON-RPC のバッチ（本文が配列の要求）には対応しておらず、HTTP 400 と JSON-RPC エラー -32600 を返す。バッチは MCP 仕様の 2025-06-18 版で廃止されたためだが、2025-03-26 版ではまだ有効なので、2025-03-26 版で接続したクライアントがバッチを送ると失敗する

## テスト

```bash
# HTTP モードのスモークテスト（書き込みはせず search_memory だけ呼ぶ）
# 認証が必要なら UMM_AUTH_HEADER にヘッダー行を丸ごと入れる（値は表示しない）
scripts/smoke-test.sh http://localhost:3100/mcp
```

本物の OpenMemory / Cipher なしで試す場合は、`scripts/mock/` のモックを使う。

```bash
M="$PWD/scripts/mock"
OPENMEMORY_URL=http://mock.invalid/mcp NPX_PATH="$M/mock-npx" \
CIPHER_CMD="$M/mock-cipher" CIPHER_CWD="$M" \
MCP_SERVER_MODE=aggregator USE_ASK_CIPHER=true \
node unified-mcp.js --http --port 3100

scripts/smoke-test.sh http://localhost:3100/mcp
scripts/mock/concurrent-add.sh http://localhost:3100/mcp 3   # 同時保存の直列化を確認
```

モックの遅延は `MOCK_OM_ADD_MS`、`MOCK_CIPHER_ADD_MIN_MS`、`MOCK_CIPHER_ADD_MAX_MS` で変えられる。

## 前提

- [OpenMemory](https://github.com/mem0ai/mem0) が `OPENMEMORY_URL` で疎通できる状態で起動していること（起動方法はDocker Compose・systemd等、問わない）
- [Cipher](https://github.com/campfirein/cipher) が起動できる状態
- OpenMemory には `mcp-remote` 経由で Streamable HTTP 接続

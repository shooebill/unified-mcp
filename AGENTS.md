# unified-mcp

OpenMemory と Cipher を束ねるラッパー MCP サーバー（Node.js）。

## Language & Runtime

- JavaScript (CommonJS) / Node.js >= 18
- エントリポイントは `unified-mcp.js` の単一ファイル構成
- 依存は `mcp-remote` のみ
- リンター/フォーマッター: Biome (`biome.json` で設定)
- JSON 設定ファイルを編集する際は構文を検証してから保存すること

## Architecture

- OpenMemory: mcp-remote 経由の Streamable HTTP 接続（`OPENMEMORY_URL`）
- Cipher: stdio で子プロセス起動（`CIPHER_CMD`, `CIPHER_CWD`）
- 両サーバーのツールを統合して単一の MCP として公開
- 親プロセス終了時に子プロセスをプロセスグループごと kill（v0.3.6）
- MCP dual-era 対応（v0.6.0）: modern（2026-07-28、`_meta` に版を載せる方式・`server/discover`）と legacy（`initialize` ハンドシェイク）の両方を受け付ける。legacy の未知メソッドは HTTP 200 + `-32601` のまま（Codex のフォールバック互換）
- Cipher への保存は `SerialQueue` で 1 件ずつ処理する（共有セッションの会話履歴破損を防ぐため）。検索はキューに入れない

## Environment Variables

必須: `OPENMEMORY_URL`, `CIPHER_CMD`, `CIPHER_CWD`, `MCP_SERVER_MODE`, `USE_ASK_CIPHER`
任意: `NPX_PATH`, `CIPHER_AGENT_CONFIG`, `ADD_ACK_TIMEOUT_MS`（既定 9000、0 で無効）, `CIPHER_ADD_TIMEOUT_MS`（既定 120000、0 で無効）

## Agent Memory

- このプロジェクトは unified-memory MCP サーバーを使用している。コードベースやユーザーの好みについて重要なことを学んだら `add_memories` で保存し、複雑なタスクの開始時には `search_memory` で過去のコンテキストを検索すること

## Workflow

- 編集後は `npm run lint` で Biome チェックを通すこと
- 編集後は `node unified-mcp.js` で起動確認すること
- 既存ファイルの編集を優先し、不要なファイルを増やさない
- バージョンは `unified-mcp.js` 冒頭のコメントと `package.json` の両方を更新する（serverInfo は `package.json` から読む）
- HTTP モードの変更後は `scripts/smoke-test.sh <URL>` を通すこと。本物のバックエンドなしで試すときは `scripts/mock/` のモックを使う

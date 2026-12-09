#!/usr/bin/env bash
# unified-mcp（HTTP モード）の dual-era スモークテスト
#
# 使い方: scripts/smoke-test.sh <MCP エンドポイント URL>
#   例:   scripts/smoke-test.sh http://localhost:3000/mcp
#
# 認証が必要な場合は、ヘッダー行を丸ごと環境変数 UMM_AUTH_HEADER に入れる
#   （例: "Authorization: Bearer ..."）。値は表示もログ出力もしない。
#
# 書き込み（add_memories）はしない。search_memory だけを呼ぶ。
set -u

URL="${1:-}"
if [ -z "$URL" ]; then
  echo "usage: $0 <MCP endpoint URL>" >&2
  exit 2
fi

PASS=0
FAIL=0
BODY=""
STATUS=""

# 認証ヘッダーは argv に載せず、curl の -H @file でプロセス置換から渡す
post() {
  # $1: JSON body, 残り: 追加ヘッダー
  local data="$1"
  shift
  local hdrs=(-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream")
  for h in "$@"; do hdrs+=(-H "$h"); done
  local out
  if [ -n "${UMM_AUTH_HEADER:-}" ]; then
    out=$(curl -sS -m 60 -w $'\n%{http_code}' "${hdrs[@]}" -H @<(printf '%s\n' "$UMM_AUTH_HEADER") -X POST --data-binary "$data" "$URL")
  else
    out=$(curl -sS -m 60 -w $'\n%{http_code}' "${hdrs[@]}" -X POST --data-binary "$data" "$URL")
  fi
  STATUS="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
}

request() {
  # $1: method
  local out
  if [ -n "${UMM_AUTH_HEADER:-}" ]; then
    out=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -H @<(printf '%s\n' "$UMM_AUTH_HEADER") -X "$1" "$URL")
  else
    out=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -X "$1" "$URL")
  fi
  STATUS="$out"
  BODY=""
}

check() {
  # $1: 名前, $2: 期待ステータス, 残り: 本文に含まれるべき文字列
  local name="$1" want="$2"
  shift 2
  local ok=1 missing=""
  [ "$STATUS" = "$want" ] || ok=0
  for s in "$@"; do
    if ! printf '%s' "$BODY" | grep -qF -- "$s"; then
      ok=0
      missing="$missing [$s]"
    fi
  done
  if [ $ok = 1 ]; then
    PASS=$((PASS + 1))
    echo "PASS  $name (HTTP $STATUS)"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL  $name (HTTP $STATUS, want $want)${missing:+ missing:$missing}"
    echo "      body: ${BODY:0:300}"
  fi
}

M='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"smoke-test","version":"0"},"io.modelcontextprotocol/clientCapabilities":{}}'
MH=("MCP-Protocol-Version: 2026-07-28")

echo "== 1. legacy =="
post '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"0"}}}'
check "initialize 2025-06-18 -> 2025-06-18" 200 '"protocolVersion":"2025-06-18"' '"serverInfo"'
post '{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"smoke-test","version":"0"}}}'
check "initialize 2099-01-01 -> 2025-11-25" 200 '"protocolVersion":"2025-11-25"'
post '{"jsonrpc":"2.0","method":"notifications/initialized"}' "MCP-Protocol-Version: 2025-06-18"
check "notifications/initialized -> 202" 202
post '{"jsonrpc":"2.0","id":3,"method":"tools/list"}' "MCP-Protocol-Version: 2025-06-18"
check "tools/list" 200 '"add_memories"' '"search_memory"'
post '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search_memory","arguments":{"query":"smoke test"}}}' "MCP-Protocol-Version: 2025-06-18"
check "tools/call search_memory" 200 '"content"' 'OpenMemory' 'Cipher'

echo "== 2. modern =="
post "{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"server/discover\",\"params\":{$M}}" "${MH[@]}" "Mcp-Method: server/discover"
check "server/discover" 200 '"resultType":"complete"' '"supportedVersions":["2026-07-28","2025-11-25","2025-06-18","2025-03-26","2024-11-05"]' '"io.modelcontextprotocol/serverInfo"' '"ttlMs":3600000' '"cacheScope":"private"'
post '{"jsonrpc":"2.0","id":11,"method":"server/discover"}'
check "server/discover (_meta なし)" 200 '"supportedVersions"'
post "{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"tools/list\",\"params\":{$M}}" "${MH[@]}" "Mcp-Method: tools/list"
check "tools/list (modern)" 200 '"resultType":"complete"' '"ttlMs":3600000' '"cacheScope":"private"' '"io.modelcontextprotocol/serverInfo"' '"add_memories"'
post "{\"jsonrpc\":\"2.0\",\"id\":13,\"method\":\"tools/call\",\"params\":{\"name\":\"search_memory\",\"arguments\":{\"query\":\"smoke test\"},$M}}" "${MH[@]}" "Mcp-Method: tools/call" "Mcp-Name: search_memory"
check "tools/call search_memory (modern)" 200 '"resultType":"complete"' '"content"'
# Mcp-Name の Base64 センチネル形式（search_memory = c2VhcmNoX21lbW9yeQ==）
post "{\"jsonrpc\":\"2.0\",\"id\":14,\"method\":\"tools/call\",\"params\":{\"name\":\"search_memory\",\"arguments\":{\"query\":\"smoke test\"},$M}}" "${MH[@]}" "Mcp-Method: tools/call" "Mcp-Name: =?base64?c2VhcmNoX21lbW9yeQ==?="
check "tools/call (Mcp-Name base64)" 200 '"resultType":"complete"'

echo "== 3. modern errors =="
post '{"jsonrpc":"2.0","id":20,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2099-01-01"}}}' "MCP-Protocol-Version: 2099-01-01" "Mcp-Method: tools/list"
check "unsupported version -> 400/-32022" 400 '"code":-32022' '"requested":"2099-01-01"' '"supported":["2026-07-28"'
post "{\"jsonrpc\":\"2.0\",\"id\":21,\"method\":\"tools/list\",\"params\":{$M}}" "${MH[@]}" "Mcp-Method: tools/call"
check "Mcp-Method mismatch -> 400/-32020" 400 '"code":-32020'
post "{\"jsonrpc\":\"2.0\",\"id\":22,\"method\":\"tools/list\",\"params\":{$M}}" "Mcp-Method: tools/list"
check "MCP-Protocol-Version missing -> 400/-32020" 400 '"code":-32020'
post "{\"jsonrpc\":\"2.0\",\"id\":23,\"method\":\"tools/call\",\"params\":{\"name\":\"search_memory\",\"arguments\":{\"query\":\"x\"},$M}}" "${MH[@]}" "Mcp-Method: tools/call" "Mcp-Name: add_memories"
check "Mcp-Name mismatch -> 400/-32020" 400 '"code":-32020'
post "{\"jsonrpc\":\"2.0\",\"id\":24,\"method\":\"no/such/method\",\"params\":{$M}}" "${MH[@]}" "Mcp-Method: no/such/method"
check "unknown method (modern) -> 404/-32601" 404 '"code":-32601'

echo "== 4. legacy unknown method =="
post '{"jsonrpc":"2.0","id":30,"method":"no/such/method"}' "MCP-Protocol-Version: 2025-06-18"
check "unknown method (legacy) -> 200/-32601" 200 '"code":-32601'

echo "== 5. GET / DELETE =="
request GET
check "GET -> 405" 405
request DELETE
check "DELETE -> 405" 405

echo
echo "result: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]

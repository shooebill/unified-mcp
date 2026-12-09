#!/usr/bin/env bash
# モック環境で add_memories を同時に N 件（既定 3）投げ、受付応答までの時間を表示する
# 使い方: scripts/mock/concurrent-add.sh <MCP エンドポイント URL> [件数]
# 本番には使わないこと（実際に保存される）。
set -u
URL="${1:?usage: $0 <URL> [N]}"
N="${2:-3}"
for i in $(seq 1 "$N"); do
  (
    out=$(curl -sS -m 200 -w $'\n%{time_total}' -H "Content-Type: application/json" -X POST \
      --data-binary "{\"jsonrpc\":\"2.0\",\"id\":$i,\"method\":\"tools/call\",\"params\":{\"name\":\"add_memories\",\"arguments\":{\"text\":\"concurrent test $i\"}}}" "$URL")
    t="${out##*$'\n'}"
    body="${out%$'\n'*}"
    printf 'add #%s: %ss\n%s\n' "$i" "$t" "$(printf '%s' "$body" | jq -r '.result.content[0].text // .error.message' | grep '【')"
  ) &
done
wait

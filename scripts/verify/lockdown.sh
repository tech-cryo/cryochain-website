#!/usr/bin/env bash
# Lock-down checks on the landing endpoints (SEN-166, checks 7 and 9).  bash scripts/verify/lockdown.sh https://your-site.example
# It does not send any real question to the AI provider unless you add --spend (that runs the 11 call limit test and costs a few calls).
base="${1:?Give the site URL}"; spend="$2"; fails=0
want() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok    $1 ($3)"; else echo "FAIL  $1: wanted $2, got $3"; fails=$((fails+1)); fi
}
body='{"model":"default","max_tokens":50,"messages":[{"role":"user","content":"Hello"}]}'
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

want "AI call with a foreign Origin is refused"      403 "$(code -X POST -H 'Content-Type: application/json' -H 'Origin: https://evil.example' -d "$body" "$base/api/ai/messages")"
want "AI call with no Origin is refused"              403 "$(code -X POST -H 'Content-Type: application/json' -d "$body" "$base/api/ai/messages")"
want "AI endpoint refuses GET"                        405 "$(code "$base/api/ai/messages")"
want "AI call with a model that is not allowed"       400 "$(code -X POST -H 'Content-Type: application/json' -H "Origin: $base" -d '{"model":"not-a-model","messages":[{"role":"user","content":"x"}]}' "$base/api/ai/messages")"
big=$(mktemp); { printf '{"model":"default","messages":[{"role":"user","content":"'; head -c 200000 /dev/zero | tr '\0' 'x'; printf '"}]}'; } > "$big"
want "AI call with a body over the size cap"          413 "$(code -X POST -H 'Content-Type: application/json' -H "Origin: $base" --data-binary @"$big" "$base/api/ai/messages")"; rm -f "$big"
want "Fleet feed with a foreign Origin is refused"    403 "$(code -H 'Origin: https://evil.example' "$base/api/map/fleet")"
want "Supply feed with a foreign Origin is refused"   403 "$(code -H 'Origin: https://evil.example' "$base/api/map/feed")"
want "Feeds refuse POST"                              405 "$(code -X POST "$base/api/map/fleet")"
hdr=$(curl -s -I "$base/api/map/fleet" | tr -d '\r'); echo "$hdr" | grep -qi '^access-control-allow-origin' && { echo "FAIL  the fleet feed sends CORS headers"; fails=$((fails+1)); } || echo "ok    the fleet feed sends no CORS headers"
if [ "$spend" = "--spend" ]; then
  last=""; for i in $(seq 1 11); do last=$(code -X POST -H 'Content-Type: application/json' -H "Origin: $base" -d "$body" "$base/api/ai/messages"); done
  want "the 11th AI call in a minute is limited" 429 "$last"
fi
[ $fails -eq 0 ] && echo "RESULT: all checks passed" || echo "RESULT: $fails check(s) failed"
exit $fails

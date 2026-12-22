#!/usr/bin/env bash
# Sends N calls to a URL and prints the status of each. The 11th call to a Claude endpoint should be 429.
#   bash scripts/ratelimit-check.sh <url> [count] [method]
# Uses one cookie jar, so every call is the same visitor. Add --no-cookie as 4th argument to drop the cookie each time.
url="${1:?Give a URL}"; n="${2:-11}"; method="${3:-GET}"; jar="$(mktemp)"
for i in $(seq 1 "$n"); do
  [ "$4" = "--no-cookie" ] && : > "$jar"
  out=$(curl -s -o /dev/null -D - -b "$jar" -c "$jar" -X "$method" "$url" | tr -d '\r')
  code=$(printf '%s\n' "$out" | head -1 | awk '{print $2}')
  retry=$(printf '%s\n' "$out" | awk -F': ' 'tolower($1)=="retry-after"{print $2}')
  echo "call $i: $code${retry:+  Retry-After: $retry}"
done
rm -f "$jar"

#!/usr/bin/env bash
# Looks for provider keys and private signing keys in the repo, in dist/ and in git history (SEN-166, check 10).
#   bash scripts/verify/secret-scan.sh
# Fake values used by the tests (gsk_TESTKEY, sk-ant-TESTKEY) are ignored.
cd "$(dirname "$0")/../.." || exit 2
pat='gsk_[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|-----BEGIN (EC |RSA )?PRIVATE KEY-----|MAP_SIGNING_PRIVATE_KEY=.+|LANDING_FEED_SECRET=.+|ANTHROPIC_API_KEY=.+|GROQ_API_KEY=.+'
hits=0
echo "working tree:"; r=$(grep -rIEn "$pat" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist . | grep -v "scripts/verify/secret-scan.sh" ); [ -n "$r" ] && { echo "$r" | cut -c1-120; hits=1; } || echo "  none"
echo "dist/:"; if [ -d dist ]; then r=$(grep -rIEn "$pat" dist | cut -c1-120); [ -n "$r" ] && { echo "$r"; hits=1; } || echo "  none"; else echo "  (no dist folder, run npm run build first)"; fi
echo "git history, all branches:"; r=$(git log --all -p -G"$pat" --pretty=format:'commit %h' -- . ':!scripts/verify/secret-scan.sh' | grep -E "^\+.*($pat)" | cut -c1-120); [ -n "$r" ] && { echo "$r"; hits=1; } || echo "  none"
[ $hits -eq 0 ] && echo "RESULT: clean" || echo "RESULT: FOUND SOMETHING"
exit $hits

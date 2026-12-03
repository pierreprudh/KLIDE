#!/usr/bin/env bash
# Give a Remote machine GitHub access as klide-bot — run from the Mac.
#
#   scripts/machine-github/setup.sh <ssh-host> <path-to-app-key.pem> [owner/repo]
#
# Copies the App key (0600) and klide-github-token to the machine, then sets:
#   - git: credential helper for github.com → a fresh 1-hour token per push;
#     commits authored as klide-bot[bot], so they read as the bot's work.
#   - gh: ~/.local/bin/gh wraps the real gh with GH_TOKEN from the same helper.
# Then proves it: the token can read the repo; it cannot write `main` past the
# ruleset (checked by the owner's own merge rules, not by trusting this script).
# Not under scripts/remote-host on purpose: that folder is part of the host id.
set -euo pipefail
host="${1:?ssh host}"; key="${2:?path to klide-bot private key (.pem)}"
repo="${3:-pierreprudh/KLIDE}"
app_id="${KLIDE_GITHUB_APP_ID:-$(gh variable get KLIDE_BOT_APP_ID --repo "$repo")}"
bot="klide-bot[bot]"
bot_id="$(gh api "users/klide-bot%5Bbot%5D" --jq .id)"
here="$(cd "$(dirname "$0")" && pwd)"

[ -f "$key" ] || { echo "no key at $key" >&2; exit 1; }
ssh "$host" 'mkdir -p ~/.klide ~/.local/bin && chmod 700 ~/.klide'
scp -q "$key" "$host:.klide/github-app.pem"
scp -q "$here/klide-github-token" "$host:.local/bin/klide-github-token"
ssh "$host" bash -s -- "$app_id" "$repo" "$bot" "$bot_id" <<'REMOTE'
set -euo pipefail
app_id="$1"; repo="$2"; bot="$3"; bot_id="$4"
chmod 600 ~/.klide/github-app.pem
chmod 755 ~/.local/bin/klide-github-token
umask 077
printf 'KLIDE_GITHUB_APP_ID=%s\nKLIDE_GITHUB_REPO=%s\n' "$app_id" "$repo" > ~/.klide/github-app.env
git config --global credential.https://github.com.helper "!$HOME/.local/bin/klide-github-token"
git config --global user.name "$bot"
git config --global user.email "${bot_id}+${bot}@users.noreply.github.com"
real_gh="$(PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v "^$HOME/.local/bin$" | paste -sd:) command -v gh || true)"
if [ -n "$real_gh" ]; then
  printf '#!/bin/sh\n# klide-bot token for gh — scripts/machine-github/setup.sh\nGH_TOKEN="$(%s)" exec %s "$@"\n' "$HOME/.local/bin/klide-github-token" "$real_gh" > ~/.local/bin/gh
  chmod 755 ~/.local/bin/gh
else
  echo "note: gh is not installed here; git push works, opening PRs needs gh (apt install gh)"
fi
grep -q 'HOME/.local/bin' ~/.profile 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile
# Prove the token works and is narrow.
tok="$(~/.local/bin/klide-github-token)"
curl -fsS -H "Authorization: Bearer $tok" "https://api.github.com/repos/$repo" >/dev/null && echo "ok: klide-bot can read $repo"
git ls-remote "https://github.com/$repo" HEAD >/dev/null && echo "ok: git over https as klide-bot"
REMOTE
echo "done. Try a branch push + 'gh pr create' from a run; 'gh pr merge' must be refused by the main ruleset."

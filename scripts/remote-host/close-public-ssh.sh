# Runs as root over SSH through Tailscale, never on the Mac: the last step of
# a private server. Shuts the SSH port to the internet; the tailnet keeps it.
# Refuses unless this very session came in over Tailscale, so a mistake can't
# lock the person out.
set -eu
if test "$(id -u)" != 0; then echo 'Closing public SSH needs root.'; exit 1; fi
server=$(printf '%s\n' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
if ! command -v tailscale >/dev/null 2>&1 || test -z "$server" || ! tailscale ip | grep -qxF "$server"; then
  echo 'Connect over Tailscale before closing public SSH; it was left open.'; exit 1
fi
sshd=$(command -v sshd || echo /usr/sbin/sshd)
for port in $("$sshd" -T 2>/dev/null | awk '$1 == "port" { print $2 }'); do
  ufw allow in on tailscale0 to any port "$port" proto tcp >/dev/null
  ufw delete allow "$port/tcp" >/dev/null 2>&1 || true
done
ufw status | grep -q '^Status: active' || ufw --force enable
printf '\nPublic SSH is closed. Only devices on your Tailscale network reach this server.\n'

# Runs as root in an interactive SSH terminal on a fresh Linux server, never on
# the Mac. Klide prepends KLIDE_KEY (this Mac's public key) and, when this Mac
# has them, KLIDE_GIT_NAME / KLIDE_GIT_EMAIL; KLIDE_TAILSCALE=1 also joins the
# person's Tailscale network (close-public-ssh.sh shuts the public port once
# this Mac has reached the server that way). Root is used this once: Klide then
# connects as the `klide` account, which has no sudo.
# Safe to run again: every step checks before it changes anything.
set -eu
user=klide
if test "$(id -u)" != 0; then echo 'Sign in as root to prepare this server.'; exit 1; fi
if test "$(uname -s)" != Linux || ! command -v apt-get >/dev/null 2>&1; then
  echo 'Server preparation supports Ubuntu and Debian. Sign in with a regular account instead.'; exit 1
fi
step() { printf '\n→ %s\n' "$1"; }

step 'Installing system packages'
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
# bubblewrap: the sandbox the Run host starts agent CLIs in (delegate/contain.rs).
apt-get install -y -q git curl ca-certificates ufw gh libwebkit2gtk-4.1-0 unattended-upgrades bubblewrap

# Ubuntu 24.04's AppArmor refuses bubblewrap a user namespace; 25.04 and later
# ship `bwrap-userns-restrict` for it. Where that is missing, allow bubblewrap
# only, the way Ubuntu's 24.04 notes describe.
if test -d /etc/apparmor.d && command -v apparmor_parser >/dev/null 2>&1 && ! test -e /etc/apparmor.d/bwrap-userns-restrict; then
  step 'Letting the agent sandbox start'
  printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' 'profile klide-bwrap /usr/bin/bwrap flags=(unconfined) {' '  userns,' '}' > /etc/apparmor.d/klide-bwrap
  apparmor_parser -r /etc/apparmor.d/klide-bwrap
fi

step 'Turning on automatic security updates'
# Ubuntu ships this on; Debian often doesn't. Security updates only (its default).
printf '%s\n' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' > /etc/apt/apt.conf.d/20auto-upgrades

step "Creating the $user account"
id -u "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user"
home=$(getent passwd "$user" | cut -d: -f6)
# This Mac's key opens both accounts before password sign-in is turned off.
for dir in /root/.ssh "$home/.ssh"; do
  install -d -m 700 "$dir"
  touch "$dir/authorized_keys"
  grep -qxF "$KLIDE_KEY" "$dir/authorized_keys" || printf '%s\n' "$KLIDE_KEY" >> "$dir/authorized_keys"
  chmod 600 "$dir/authorized_keys"
done
chown -R "$user:$user" "$home/.ssh"

step 'Turning off password sign-in'
conf=/etc/ssh/sshd_config.d/00-klide.conf
if ! grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config; then
  echo 'This server ignores /etc/ssh/sshd_config.d; password sign-in was left as it is.'
else
  # 00- sorts first, and sshd keeps the first value it reads (cloud images ship
  # a 50-cloud-init.conf that turns passwords back on).
  printf '%s\n' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin prohibit-password' > "$conf"
  if sshd=$(command -v sshd || echo /usr/sbin/sshd) && "$sshd" -t; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd
  else
    rm -f "$conf"; echo 'The SSH configuration did not validate; nothing was changed.'; exit 1
  fi
fi

step 'Turning on the firewall'
for port in $("${sshd:-/usr/sbin/sshd}" -T 2>/dev/null | awk '$1 == "port" { print $2 }'); do ufw allow "$port/tcp" >/dev/null; done
ufw status | grep -q '^Status: active' || ufw --force enable

step 'Allowing Klide to protect API keys'
# The Run host walls each command off from ~/.klide in its own user namespace;
# Ubuntu's AppArmor allows that only to programs a profile names.
if test -d /etc/apparmor.d && command -v apparmor_parser >/dev/null 2>&1; then
  name="klide-host-$user"
  printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' "profile $name \"$home/.klide/bin/klide\" flags=(unconfined) {" '  userns,' "  include if exists <local/$name>" '}' > "/etc/apparmor.d/$name"
  apparmor_parser -r "/etc/apparmor.d/$name"
else
  echo 'No AppArmor here; nothing to allow.'
fi

step 'Letting scheduled runs work while nobody is signed in'
# The helper keeps its clock as a systemd user unit of $user (machine_clock.rs);
# lingering keeps that user's services running without a login session.
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$user"
else
  echo 'No systemd-logind here; scheduled runs need a signed-in session.'
fi

if test -n "${KLIDE_GIT_NAME:-}" && test -n "${KLIDE_GIT_EMAIL:-}"; then
  step 'Setting the git author'
  runuser -u "$user" -- git config --global user.name "$KLIDE_GIT_NAME"
  runuser -u "$user" -- git config --global user.email "$KLIDE_GIT_EMAIL"
fi

if test "${KLIDE_TAILSCALE:-}" = 1; then
  step 'Joining your Tailscale network'
  if ! command -v tailscale >/dev/null 2>&1; then
    installer=$(mktemp)
    curl --fail --silent --show-error --location https://tailscale.com/install.sh -o "$installer"
    sh "$installer"; rm -f "$installer"
  fi
  # Prints a login.tailscale.com link and waits until it is approved. Plain
  # sshd over the tailnet, not Tailscale SSH: no periodic re-approval.
  tailscale status >/dev/null 2>&1 || tailscale up --ssh=false
  # SSH only, even from the tailnet: devices shared into it reach nothing else.
  for port in $("${sshd:-/usr/sbin/sshd}" -T 2>/dev/null | awk '$1 == "port" { print $2 }'); do
    ufw allow in on tailscale0 to any port "$port" proto tcp >/dev/null
  done
  printf 'KLIDE_TAILNET_IP=%s\n' "$(tailscale ip -4 | head -n 1)"
fi

printf '\nServer ready. Klide now connects as %s.\n' "$user"

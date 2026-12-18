# Companion relay

Status: design, not built. Companion today: `docs/COMPANION.md`.

## Why

The phone reaches Klide only over Tailscale, through a process started by hand,
paired once per machine, in a Safari tab. It breaks on reboot, asks every user
to run a private network, and never shows all machines together.

Competitors (Paseo, Superset, Orca, Zeron, Orb) all do the same thing instead:
an always-on daemon dials **out**, the phone reaches it through a relay or a
cloud, and you pair or log in once. Paseo is closest to what we want: an
end-to-end encrypted relay the operator can't read, and QR pairing. Its pairing
has no phone key, so whoever holds the QR gets in (`docs/competitors-paseo.md`).

Goal: **pair once, from Klide; the phone sees every machine, on any network;
the relay can read nothing** (fully with the native app; see Trust for the
web app's limit). Tailscale stays, as the direct path.

## Shape

```
 iPhone ──wss──▶  relay (klide-vps)  ◀──wss── Mac      (LaunchAgent)
                        ▲
                        └──────────wss─────── klide-vps run host (systemd)
```

- **Host**: each machine that runs agents. It has two long-lived keys in
  `<data>/companion/` (0600): an Ed25519 signing key, which is its identity,
  and an X25519 key for Noise. It keeps one outbound WebSocket to
  the relay from a background service. That means a LaunchAgent on the Mac and
  the existing `klide-phone.service` on Linux. Nothing listens for inbound
  connections.
- **Phone**: has its own X25519 key, created on the phone at pairing time,
  stored as a non-extractable WebCrypto key in IndexedDB.
- **Relay**: `klide relay serve`, in the same binary. It pairs connections by
  host id (the hash of the host's Ed25519 public key) and forwards opaque frames. It
  stores nothing.

## Trust

Every phone↔host channel is **Noise IK** (`Noise_IK_25519_AESGCM_SHA256`):
- The phone already knows the host's public key (from the QR code), so a relay
  that swaps keys fails the handshake.
- The phone's own key is sent encrypted in the first message. The host lets in
  only paired phone keys. This closes Paseo's gap.
- AES-GCM and SHA-256 because Safari's WebCrypto has them (X25519 since
  Safari 17); Rust uses the `snow` crate.

**Pairing** happens once, with the Mac's host only. It is the one time a
secret travels in a QR code; Remote machines never show one (see "Every
machine from one pairing").
1. Settings › Phone on the Mac shows a QR code:
   `https://<relay>/#host=<id>&key=<host pub>&psk=<32 random bytes>`.
   The fragment never reaches the relay's logs. It works once and expires
   after 5 minutes, as today.
2. The phone creates its key and opens `Noise_IKpsk2` with that one-time PSK.
3. The host checks the PSK, stores the phone's public key as a device (a 30-day
   rolling lease, as today), and burns the PSK.

**What the relay sees:** host ids, IP addresses, timing and frame sizes. It
never sees content, tokens or keys in the frames it forwards. To register, a
host sends its Ed25519 public key and signs a fresh relay challenge with it;
the relay checks that the key hashes to the host id and that the signature
verifies, so no one can take another host's slot. The QR code carries the
X25519 key signed by the Ed25519 key, so the phone can tie the two together.

**Where that stops:** the web phone app is served by the relay, so a relay
that serves altered JavaScript could read the pairing fragment and the phone's
key. "The relay can read nothing" therefore holds fully for the native app
(slice 4) and, for the web app, against a relay that forwards honestly but
whose logs or traffic leak. That is acceptable while the relay is your own
VPS; a hosted relay must not serve the web app (pin it to a separate origin
or ship only the native app).

**Revoke** in Settings › Phone deletes the phone's key on the Mac and pushes
the deletion to every machine. An open channel closes when its device goes.

## Every machine from one pairing

The Mac is where you pair. Each Remote machine's host makes its own two keys
on first run, like the Mac's, but mints no PSK. After pairing, the Mac:
1. Reads each Remote host's host id and X25519 public key, and pushes the
   phone's public key to it, over the existing SSH connection
   (`machine_connection`), the same way key sync already reaches them. SSH is
   what makes those keys trustworthy.
2. Sends the phone the list of hosts (name, host id, X25519 public key)
   inside the Mac channel, which pairing already authenticated.

The phone then opens a separate `Noise_IK` channel (no PSK) to each host
through the relay. The host admits it because its key was pushed over SSH;
the phone trusts the host's key because the Mac vouched for it. The
VPS answers with the Mac asleep. "Continue on phone" stops being its own
pairing: it just opens that conversation. This is also what the Machines tab
needs.

## One handler, two transports

The API stays what it is (`/api/conversations`, `/run`, `/send`, `/new`,
`/answer`, `/changes`). `companion.rs` splits it in two:
- `Session::handle(request) -> response`: pure, with no hyper or HTTP headers.
  Device identity comes from the transport: the Noise peer key, or the
  Tailscale bearer token.
- **Transports:** today's Tailscale HTTPS server, and the relay channel.
  Relay frames are `{id, method, path, body}` → `{id, status, body}`, plus
  `{sub, events}` pushes, so the phone stops polling.

The first frame each side sends is `hello {version, capabilities}`. Fields
only ever get added. If the versions don't match, the phone says "Update Klide
on <host>" (see `pty_wire::PROTOCOL_VERSION`).

## The relay itself

- Rust, `tokio` + WebSocket, TLS in front (Caddy or Tailscale Funnel on the
  VPS: see Open questions).
- Limits: 64 KiB per frame, 8 phones per host, rate limits per connection,
  idle connections closed after 60 s without a ping.
- Hosts reconnect with backoff (1 s up to 60 s). The phone reconnects when it
  comes back to the foreground (iOS suspends Safari) and resumes from its
  transcript cursor, as `from` does today.
- One relay per Klide user for now: the one on your own VPS. Anyone can run
  their own. A hosted relay is a business decision for later.

## Phone app

- Add a web app manifest and icon, so it installs to the Home Screen and opens
  full screen.
- iOS gives a Home Screen app different storage from Safari, so pairing
  happens inside the installed app: scan → Add to Home Screen → open → pair.
  The QR link checks whether it's running standalone and asks you to install
  first.
- The native app (`docs/COMPANION.md`, slice 4) speaks the same protocol and
  adds APNs push.

## Slices

1. **Always on.** A LaunchAgent for the Mac's phone service, and a Tailscale
   readiness check in Settings › Phone (installed, logged in, HTTPS certs on).
   Klide-only, no relay yet.
2. **One handler.** Split `Session::handle` from hyper. Tailscale behaviour
   unchanged; tests drive the handler directly.
3. **Relay + Noise.** `klide relay serve`, the host connector, Noise IK/IKpsk2
   on both sides, QR v2. Mac only.
4. **Every machine.** Push device keys to Remote machines, the host list,
   revoke everywhere, the Machines tab.
5. **Push events + Home Screen app.** Subscriptions replace polling; manifest
   and standalone pairing.

## Open questions

- **Relay address.** klide-vps is reachable only on the tailnet today. The
  relay needs a public HTTPS name: a domain with Caddy, or Tailscale Funnel.
  Which one?
- **Phone-side Noise.** Vendor a small audited JS Noise library, or write IK on
  WebCrypto (~300 lines)? Vendoring is less risky. Check on a real iPhone first
  that Safari's WebCrypto has X25519 (expected since Safari 17).
- **Approve from the phone** stays a Mac-only decision (`COMPANION_APPROVAL_REQUIRES_MAC`).
  The relay changes nothing here.
- **Hosted relay** for users without a VPS: later, and only as a pure forwarder
  with the same no-content guarantee.

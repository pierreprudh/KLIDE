export function splitSshAddress(value: string): { address: string; username: string } {
  const separator = value.lastIndexOf("@");
  return separator < 0 ? { address: value, username: "" } : { address: value.slice(separator + 1), username: value.slice(0, separator) };
}

export function joinSshAddress(address: string, username: string): string {
  return username ? `${username}@${address}` : address;
}

/** Literal IPs are devices, not configured SSH aliases with their own User. */
export function needsSshUsername(value: string): boolean {
  const { address, username } = splitSshAddress(value.trim());
  const ip = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) || /^\[?[a-f\d:]+(?:%[\w.-]+)?\]?$/i.test(address) && address.includes(":");
  return ip && !username.trim();
}

/** The account `prepare-server.sh` creates; a prepared server's Runs never use root. */
export const SERVER_ACCOUNT = "klide";

/** Root on a fresh server: Klide prepares it once, then signs in as its own account. */
export function isRootLogin(value: string): boolean {
  return splitSshAddress(value.trim()).username === "root";
}

export function serverAccountHost(value: string): string {
  return joinSshAddress(splitSshAddress(value.trim()).address, SERVER_ACCOUNT);
}

/** The server's Tailscale address, as `prepare-server.sh` reports it once it joins. */
export function tailnetAddress(output: string): string | null {
  const found = [...output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").matchAll(/KLIDE_TAILNET_IP=(100\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g)].pop()?.[1];
  return found ?? null;
}

export function canConnectSshAddress(value: string): boolean {
  return !!splitSshAddress(value.trim()).address.trim() && !needsSshUsername(value);
}

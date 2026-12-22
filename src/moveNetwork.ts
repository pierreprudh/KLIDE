import type { MachineStatus } from "./ipc/machines";

type Issue = NonNullable<MachineStatus["setup"]["tailscaleIssue"]>;

export function tailscaleError(machine: string, issue: Issue): string {
  switch (issue) {
    case "notVisible": return `Switch to the Tailscale network for ${machine}.`;
    case "disconnected": return `Connect this Mac to Tailscale to reach ${machine}.`;
    case "peerOffline": return `${machine} is offline on Tailscale.`;
    case "unverified": return `Check your Tailscale connection to ${machine}.`;
  }
}

export function moveNetworkError(status: MachineStatus) {
  const { connection, tailscaleIssue } = status.setup;
  return connection === "offline" && tailscaleIssue ? tailscaleError(status.label, tailscaleIssue) : null;
}

import { describe, expect, it } from "vitest";
import { canConnectSshAddress, joinSshAddress, needsSshUsername, splitSshAddress } from "./machineSshAddress";

describe("explicit remote SSH accounts", () => {
  it("requires an account for discovered IPv4 and IPv6 devices", () => {
    for (const address of ["100.64.0.3", "fd7a:115c:a1e0::3", "[fd7a:115c:a1e0::3]"]) {
      expect(needsSshUsername(address)).toBe(true);
      expect(canConnectSshAddress(address)).toBe(false);
      expect(canConnectSshAddress(joinSshAddress(address, "mini-user"))).toBe(true);
    }
  });
  it("preserves configured SSH aliases and pasted user@host destinations", () => {
    expect(canConnectSshAddress("configured-mini")).toBe(true);
    expect(splitSshAddress("mini-user@100.64.0.3")).toEqual({ username: "mini-user", address: "100.64.0.3" });
    expect(joinSshAddress("100.64.0.3", "mini-user")).toBe("mini-user@100.64.0.3");
    expect(canConnectSshAddress("mini-user@")).toBe(false);
    expect(canConnectSshAddress("")).toBe(false);
  });
});

describe("preparing a fresh server", () => {
  it("prepares only from a root login, then signs in as Klide's account", async () => {
    const { isRootLogin, serverAccountHost } = await import("./machineSshAddress");
    expect(isRootLogin("root@203.0.113.24")).toBe(true);
    expect(isRootLogin(" root@vps ")).toBe(true);
    expect(isRootLogin("klide@203.0.113.24")).toBe(false);
    expect(isRootLogin("klide-vps")).toBe(false);
    expect(serverAccountHost("root@203.0.113.24")).toBe("klide@203.0.113.24");
    expect(serverAccountHost("root@[2001:db8::1]")).toBe("klide@[2001:db8::1]");
  });
});

describe("a server that joined Tailscale", () => {
  it("reads the address the script reports, ignoring terminal colour codes", async () => {
    const { tailnetAddress } = await import("./machineSshAddress");
    expect(tailnetAddress("→ Joining\r\n\x1b[0mKLIDE_TAILNET_IP=100.101.2.3\r\nServer ready")).toBe("100.101.2.3");
    expect(tailnetAddress("Server ready. Klide now connects as klide.")).toBeNull();
    expect(tailnetAddress("KLIDE_TAILNET_IP=203.0.113.24")).toBeNull();
  });
});

describe("a machine's name when its SSH host changes", () => {
  it("names a prepared server after its address, keeps a name the person chose", async () => {
    const { withSshHost } = await import("./machineSshAddress");
    expect(withSshHost({ sshHost: "root@klide-test-vm", label: "root@klide-test-vm" }, "klide@100.77.20.60").label).toBe("klide-test-vm");
    expect(withSshHost({ sshHost: "root@203.0.113.24", label: null }, "klide@203.0.113.24").label).toBe("203.0.113.24");
    expect(withSshHost({ sshHost: "dev@mini", label: "dev@mini" }, "dev@mini.local").label).toBe("dev@mini.local");
    expect(withSshHost({ sshHost: "root@vps", label: "Night box" }, "klide@100.1.2.3")).toEqual({ sshHost: "klide@100.1.2.3", label: "Night box" });
  });
});

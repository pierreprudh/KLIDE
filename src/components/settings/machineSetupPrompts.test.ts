import { describe, expect, it } from "vitest";
import { installStage, plainSetupOutput, setupPrompt, setupSignIn } from "./machineSetupPrompts";

describe("Move installer progress", () => {
  it("uses the last known milestone across ANSI redraws and partial output", () => {
    const start = "Cloning https://example.test/agent into /home/person\r\x1b[KDownloading Python 3.14";
    expect(installStage(start)).toBe("Downloading Python");
    expect(installStage(start + "\rInstalling dependencies (hash-verified via uv.lock)\r\n 42%\r\nBuil")).toBe("Installing dependencies");
    expect(installStage("Building the hermes command and apps\nOptimizing session store…")).toBe("Preparing session storage");
  });
  it("keeps raw output out of the activity label", () => {
    expect(installStage("user@host's password: ")).toBeUndefined();
    expect(installStage("Cloning https://example.test/private/path")).toBe("Downloading files");
  });
});

describe("graphical machine setup prompts", () => {
  it("offers a complete Mistral sign-in link for Vibe setup only", () => {
    const url = "https://console.mistral.ai/codestral/cli/authenticate?process_id=test&complete_token=example";
    expect(setupSignIn(`${url}\n`, "signInVibe").url).toBe(url);
    expect(setupSignIn(url, "signInVibe").url).toBeNull();
    for (const invalid of [url.replace("console.mistral.ai", "console.mistral.ai.evil.test"), "https://console.mistral.ai/docs", "https://user:secret@console.mistral.ai/auth"]) {
      expect(setupSignIn(`${invalid}\n`, "signInVibe").url).toBeNull();
    }
    expect(setupSignIn(`${url}\n`, "prepare").url).toBeNull();
  });
  it("recognizes GitHub's confirmation with terminal cursor-save controls", () => {
    const question = "? Authenticate Git with your GitHub credentials? (Y/n) ";
    const output = `! Read more at https://gh.io/gh-expiring-tokens\r\n${question}\x1b7`;
    expect(setupPrompt(output)).toEqual({ kind: "confirm", message: question.trim() });
    expect(plainSetupOutput(output)).toBe(`! Read more at https://gh.io/gh-expiring-tokens\n${question}`);
    expect(setupPrompt(`${output}\x1b[?25l`)).toEqual({ kind: "confirm", message: question.trim() });
    // A subsequent cursor update must not hide the still-active question.
    expect(setupPrompt(`${output}\x1b8`)).toEqual({ kind: "confirm", message: question.trim() });
    // Keep the current-line rule: completed prompts must not reappear.
    expect(setupPrompt(`${output}\r\nWaiting for authorization…\r\n`)).toBeNull();
  });
  it("recognizes split and styled password prompts without matching earlier log lines", () => {
    expect(setupPrompt("mini-user@host's pass")).toBeNull();
    expect(setupPrompt("\x1b[32mmini-user@host's password: \x1b[0m")).toEqual({ kind: "password" });
    expect(setupPrompt("[sudo] password for mini-user: ")).toEqual({ kind: "password" });
    expect(setupPrompt("Enter passphrase for key '/home/user/.ssh/id_ed25519': ")).toEqual({ kind: "passphrase" });
    expect(setupPrompt("Password: \nInstalling dependencies…\n")).toBeNull();
    expect(setupPrompt("Password: \r\n")).toBeNull();
  });
  it("requires explicit host trust and retains the fingerprint", () => {
    const fingerprint = "SHA256:abcdefghijklmnopqrstuvwxyz1234567890abcdefg";
    expect(setupPrompt(`ED25519 key fingerprint is ${fingerprint}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `)).toEqual({ kind: "trust", fingerprint });
    expect(setupPrompt("REMOTE HOST IDENTIFICATION HAS CHANGED\nAre you sure you want to continue connecting? ")).toBeNull();
  });
  it("maps authentication codes, confirmations and enter prompts to form controls", () => {
    expect(setupPrompt("Paste code here if prompted > ")).toEqual({ kind: "code" });
    expect(setupPrompt("Authenticate Git with your GitHub credentials? (Y/n) ")?.kind).toBe("confirm");
    expect(setupPrompt("Press Enter to open github.com in your browser…")).toEqual({ kind: "enter" });
    expect(setupPrompt("Use arrow keys to choose an account, then press Enter")).toEqual({ kind: "interactive" });
    expect(setupPrompt("Enter an API key: ")).toEqual({ kind: "interactive" });
    expect(setupPrompt("New password: ")).toEqual({ kind: "interactive" });
  });
  it("offers only the selected provider's HTTPS sign-in links", () => {
    expect(setupSignIn("Open https://claude.ai/oauth/authorize?state=exam", "signIn").url).toBeNull();
    expect(setupSignIn("Open https://claude.ai/oauth/authorize?state=example\n", "signIn").url).toBe("https://claude.ai/oauth/authorize?state=example");
    expect(setupSignIn("Docs: https://code.claude.com/docs/en/setup\nSign in: https://claude.ai/oauth/authorize?state=example\n", "signIn").url).toBe("https://claude.ai/oauth/authorize?state=example");
    expect(setupSignIn("First copy your one-time code: ABCD-1234\nhttps://github.com/login/device\n", "gitHub")).toEqual({ url: "https://github.com/login/device", deviceCode: "ABCD-1234" });
    // Codex 0.172 (`codex login --device-auth`, colours as a PTY shows them).
    const codex = "Follow these steps to sign in with ChatGPT using device code authorization:\r\n\r\n1. Open this link in your browser and sign in to your account\r\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n\r\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\r\n   \x1b[94mUMYM-3DP6F\x1b[0m\r\n\r\n";
    expect(setupSignIn(codex, "signInCodex")).toEqual({ url: "https://auth.openai.com/codex/device", deviceCode: "UMYM-3DP6F" });
    expect(setupSignIn("One-time code (WXYZ-9876) copied to clipboard\n", "gitHub").deviceCode).toBe("WXYZ-9876");
    for (const url of ["javascript:alert(1)", "http://github.com/login/device", "https://github.com.evil.test/login", "https://user:secret@github.com/login"]) expect(setupSignIn(`${url}\n`, "gitHub").url).toBeNull();
    expect(setupSignIn("https://claude.ai/oauth/authorize", "prepare").url).toBeNull();
  });
  it("shows current GitHub device codes with either CLI format, even before the URL arrives", () => {
    for (const output of ["! First copy your one-time code: ABCD-1234\n", "! One-time code (ABCD-1234) copied to clipboard\n"]) {
      expect(setupSignIn(output, "gitHub")).toEqual({ url: null, deviceCode: "ABCD-1234" });
      expect(setupSignIn(`${output}Press Enter to open https://github.com/login/device in your browser... `, "gitHub")).toEqual({ url: "https://github.com/login/device", deviceCode: "ABCD-1234" });
    }
    expect(setupSignIn("One-time code: AAAA-1111\nOne-time code (BBBB-2222) copied to clipboard\n", "gitHub").deviceCode).toBe("BBBB-2222");
    expect(setupSignIn("One-time code (ABCD-12", "gitHub").deviceCode).toBeNull();
    expect(setupSignIn("One-time code: ABCD-1234\n", "prepare").deviceCode).toBeNull();
  });
});

// Codex's remote device login must open only its own authentication service.
describe("Codex machine sign-in", () => {
  it("extracts the device login URL and code", () => {
    expect(setupSignIn("Open https://auth.openai.com/codex/device\nEnter this one-time code: ABCD-EFGH\n", "signInCodex")).toEqual({ url: "https://auth.openai.com/codex/device", deviceCode: "ABCD-EFGH" });
  });
  it("rejects lookalike and unrelated login URLs", () => {
    for (const host of ["auth.openai.com.attacker.test", "claude.ai"]) {
      expect(setupSignIn(`Open https://${host}/codex/device\n`, "signInCodex").url).toBeNull();
    }
  });
});

describe("joining Tailscale while preparing a server", () => {
  it("offers only Tailscale's approval link", async () => {
    const { setupSignIn } = await import("./machineSetupPrompts");
    const output = "\r\nTo authenticate, visit:\r\n\r\n\thttps://login.tailscale.com/a/1a2b3c4d5e\r\n\r\n";
    expect(setupSignIn(output, "prepareServerPrivate").url).toBe("https://login.tailscale.com/a/1a2b3c4d5e");
    expect(setupSignIn(output, "prepareServer").url).toBeNull();
    expect(setupSignIn("visit https://evil.example/a/123 \r\n", "prepareServerPrivate").url).toBeNull();
    expect(setupSignIn("visit https://login.tailscale.com/admin/machines \r\n", "prepareServerPrivate").url).toBeNull();
  });
});

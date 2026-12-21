// Installed by Klide. OpenCode supplies the current session on each call.
import { tool } from "@opencode-ai/plugin"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
export const KlideMobility = async () => ({
  tool: {
    agent_request_move: tool({
      description: "When asked to move this conversation, request approval in Klide using the saved machine name. Then end the turn.",
      args: { machine: tool.schema.string().min(1) },
      async execute({ machine }, { sessionID }) {
        if (!sessionID?.startsWith("ses_")) throw new Error("OpenCode did not identify this session.")
        const { stdout } = await run("/Applications/Klide.app/Contents/MacOS/klide",
          ["request-opencode-move", machine],
          { env: { ...process.env, KLIDE_OPENCODE_SESSION_ID: sessionID } })
        return stdout
      },
    }),
  },
})

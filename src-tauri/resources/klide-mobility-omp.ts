// Installed by Klide. OMP passes the current session on every invocation.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
export default function mobility(pi) {
  pi.registerTool({
    name: "agent_request_move",
    label: "Move this conversation",
    description: "When asked to move this conversation, request approval in Klide using the saved machine name. Then end the turn.",
    parameters: pi.zod.object({ machine: pi.zod.string().min(1) }),
    async execute(_callId, { machine }, _signal, _update, ctx) {
      const session = ctx.sessionManager.getSessionId()
      if (!session || !ctx.sessionManager.getSessionFile()) throw new Error("Save this session before moving it.")
      const { stdout } = await run("/Applications/Klide.app/Contents/MacOS/klide",
        ["request-omp-move", machine],
        { env: { ...process.env, KLIDE_OMP_SESSION_ID: session } })
      return { content: [{ type: "text", text: JSON.parse(stdout).text }], details: {} }
    },
  })
}

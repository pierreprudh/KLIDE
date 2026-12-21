---
name: klide
description: Continue this conversation in the Klide app. Use when the user asks to open, continue, move, follow up or hand off this session to Klide — "open this in Klide", "continue in Klide", "I need to follow up this conversation in Klide".
---

<!-- Installed by Klide (Settings › General › From other apps). Turning that toggle off removes this file. -->

# Move to a saved Klide machine

When asked to move this conversation to another machine, use Klide’s
`agent_request_move` tool once with the saved machine name. Ask for the
name if unclear. Tell the user to review the request in Klide and end the
turn. Only clicking **Move** starts the transfer. If the tool is unavailable
or fails, report that and stop. Never use a local resume link or a brief
for a machine move.

# Continue in Klide

Klide can pick this Antigravity conversation up in one of its AI panels, in
the folder you are working in.

1. If you know this conversation's id (the `conversation_id` Antigravity
   reports), run exactly this, with the id in place of `ID`:

   ```bash
   open "klide://resume?provider=antigravity&session=ID&project=$(python3 -c 'import os,urllib.parse;print(urllib.parse.quote(os.getcwd()))')"
   ```

   Klide continues the same conversation (`agy --conversation ID`). Then tell
   the user in one line that Klide is opening it, and that they should end
   this session before typing here, because two processes on one
   conversation would both write it.

2. If you do not know the id, hand off instead: write a short brief (at most
   15 lines: the goal, what is done, what is next, files that matter) and run
   exactly this, with the brief on stdin:

   ```bash
   python3 -c 'import os,sys,urllib.parse as u;print("klide://new?project="+u.quote(os.getcwd())+"&prompt="+u.quote(sys.stdin.read()))' <<'BRIEF' | xargs open
   <the brief>
   BRIEF
   ```

   Klide opens a new conversation in this folder with the brief in its
   composer. Nothing is sent until the user presses Enter. Tell them so in
   one line.

3. If `open` reports that no application handles the URL, Klide is not
   installed in /Applications (links reach the installed app, never a dev
   build). Say so and stop.

Do not run anything else.

# Reproducible README demo. Uses the synthetic fixture under docs/fixtures/.
# Render from the repo root: sh docs/render-demo.sh
# Hidden setup installs this checkout; the visible commands match the README.

Output docs/demo.gif

Require node
Require npm

Set Shell "bash"
Set FontSize 16
Set Width 1200
Set Height 720
Set Padding 16
Set Framerate 12
Set TypingSpeed 20ms
Set Theme "GitHub Dark"
Set LineHeight 1.2

Hide
Type "clear"
Enter
Show
Sleep 300ms

Type "npm i -g agent-tool-ledger"
Enter
Sleep 800ms

Type "agent-tool-ledger setup claude-code"
Enter
Sleep 1.4s

Type "# sample data"
Enter
Sleep 400ms

Type "sh docs/fixtures/replay-sample-hooks.sh"
Enter
Sleep 1.6s

Type "clear"
Enter
Sleep 300ms

Type "agent-tool-ledger report --since 24h"
Enter
Sleep 8s

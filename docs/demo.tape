# Reproducible README demo. Uses the synthetic fixture under docs/fixtures/.
# Render from the repo root: sh docs/render-demo.sh

Output docs/demo.gif

Require node
Require npm

Set Shell "bash"
Set FontSize 14
Set Width 1280
Set Height 1340
Set Padding 16
Set Framerate 12
Set TypingSpeed 18ms
Set Theme "GitHub Dark"
Set LineHeight 1.15

Type "clear"
Enter
Sleep 300ms

Type "npm pack --silent --pack-destination /tmp >/dev/null"
Enter
Sleep 2.5s

Type "npm install -g --prefix $HOME/.local /tmp/agent-tool-ledger-0.2.1.tgz"
Enter
Sleep 2.5s

Type "export PATH=$HOME/.local/bin:$PATH"
Enter
Sleep 400ms

Type "agent-tool-ledger --version"
Enter
Sleep 600ms

Type "mkdir -p $HOME/.agent-tool-ledger"
Enter
Sleep 300ms

Type "cp docs/fixtures/sample-policy.json $HOME/.agent-tool-ledger/policy.json"
Enter
Sleep 400ms

Type "sh docs/fixtures/replay-sample-hooks.sh"
Enter
Sleep 1.2s

Type "clear"
Enter
Sleep 300ms

Type "agent-tool-ledger report --since 24h"
Enter
Sleep 12s

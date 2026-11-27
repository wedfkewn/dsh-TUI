# LiteMiyu bridge

The experimental bridge adds an opt-in JSONL mode to LiteMiyu **2026.11.1**. The patch modifies LiteMiyu source under its upstream AGPL-3.0-or-later license. A stock LiteMiyu binary continues to work for text and session browsing.

From this checkout, with Git and Rust installed:

```sh
patch_path="$PWD/compat/litemiyu/v2026.11.1-dsh-tui-jsonl.patch"
git clone --branch v2026.11.1 https://github.com/miyu-agent/litemiyu.git ../litemiyu-bridge
git -C ../litemiyu-bridge apply "$patch_path"
(cd ../litemiyu-bridge && cargo build --locked --release -p litemiyu)
export DSH_TUI_LITEMIYU_BIN="$(cd ../litemiyu-bridge && pwd)/target/release/litemiyu"
DSH_TUI_NO_DELEGATE=1 node bin/dsh-tui.js --backend litemiyu
```

The TUI detects the bridge flag before enabling image input and approvals. The model must support image input. Text files can be included as context with `@path`. Images are sent to the model through LiteMiyu's attachment API and kept in its native session store. The TUI currently replays text from historical sessions.

A confirmation offers **Reject** or **Allow once** for the exact pending request. The bridge keeps LiteMiyu's built-in denials and approval timeout. An already-open native session must be closed before it can be resumed through the bridge. LiteMiyu's separate structured-question UI is outside this version of the protocol.

Run the loopback integration check with the bridge binary:

```sh
node --import tsx/esm scripts/verify-litemiyu-bridge.ts
```

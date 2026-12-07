# Antigravity CLI fixtures

Output recorded from `agy` 1.5.25 on macOS (2026-12-06) with `--output-format stream-json`. Local paths are replaced with `/workspace`.

| File | Run |
|---|---|
| `success-shell.ndjson` | One shell command, then a reply (SUCCESS, exit 0) |
| `success-tools.ndjson` | Reply text, a file write, a failing command and a passing one (SUCCESS, exit 0) |
| `error-bad-model.*` | Unknown `--model` (ERROR, exit 1) |
| `print-timeout.*` | `--print-timeout 3s` on a long job (ERROR, exit 3) |
| `auth-required.stderr.txt` | Signed out with stdin ignored; agy then waits forever. The sign-in link's parameters are redacted. Recorded with `--output-format json`, not `stream-json`. |

The missing-result case is `success-shell.ndjson` without its last line.

To record more print-mode fixtures, run `agy` with stdin ignored and your own kill timeout. A signed-out print-mode run never exits.

`acp-child.cjs` is separate: it is a synthetic ACP v1 JSON-RPC child for the interactive SDK tests. Its scenarios include Google's documented signed-out reply (`-32000`, `Authentication required`), session resume/load, config notifications written together with RPC replies, and uncooperative processes. The POSIX cleanup tests use an owned helper that inherits the fake ACP child's stdout and exposes its lifetime over a loopback socket. The fixture does not read or simulate an actual credential store.

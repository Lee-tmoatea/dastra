---
name: astra
description: Ask GPT-6.2 or GPT-6.3 Astra, through the user's ChatGPT dot, for a second opinion, code review, bug investigation or analysis of the current project, read only. Use when the user says "ask Astra", "Astra review", "get Astra's opinion", "ask my dot", "아스트라한테 물어봐", "Astra 의견", "Astra 리뷰", or asks to set up, check or remove dastra. Build the request from the conversation; do not ask the user to write it.
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/dastra.mjs" *)
---

# Ask Astra through the dot

The request goes into the user's ChatGPT dot chat through the Ego Lite browser. The dot summons GPT-6.2 or GPT-6.3 Astra, which reads the project folder on this computer, read only, and answers in the chat; the script brings that answer back here.

## Ask

1. Write the request to a file (a temporary folder is fine).
2. Start this with `run_in_background: true`; an answer takes from one to many minutes, and you are told when it ends:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/dastra.mjs" ask --project <project root> --file <request file>
   ```

   Options: `--effort <level>` (default `ultra`), `--timeout <minutes>` (default 30). `read <id>` reads the answer to a request that timed out, without sending it again. `check` opens the dot chat and sends nothing.

The dot knows nothing about this conversation. Say what you want, which files or commit, what you already ruled out, and the shape of the answer (a verdict, findings with file:line, or a unified diff). When `--project` is wider than one project, list what must not be opened: secrets and credentials, conversation logs and shell histories, personal files, and other people's material.

## Reviews in v1.0_261219

- `ask` and `batch` accept `--model "GPT-6.2 Astra"` or `--model "GPT-6.3 Astra"` for one invocation. Preserve the user's requested effort. Actual backend execution is unverified. Report unknown specs explicitly.
- For a requested parallel review, write a UTF-8 JSON array of 1–6 objects with unique lowercase IDs, e.g. `[{"id":"bounds","prompt":"Review boundary handling"},{"id":"units","prompt":"Check time units"}]`. Group only jobs that may share a parent conversation, files and permissions. Use `batch --project <root> --file <jobs.json>` with the same Node entrypoint. This asks for concurrent workers in one message. It does not guarantee parallel execution or blind independence.
- `--no-files` asks for text-only review without including the project path. Otherwise the standing read-only limits still apply. Use repeatable `--input <relative-file>` to scope the review. Never send secrets.
- The queue accepts `--priority high|normal|low`. Honor the project's usage floor with `--stop-at <percent>`. Run `usage` for the weekly remaining percentage. A missing reading or a value at or below the floor blocks dispatch. Do not lower a floor to get past a stop.
- Cache is off by default. Use `--cache` only for stable, non-sensitive requests with all input files identified by `--input`, or with `--no-files`. It stores successful response text on disk. No caching for fresh or blind reviews, web facts, or changing context.
- On 3 or 16, inspect the original request with `read <id>` if an ID is available. Do not submit the same prompt again when delivery is uncertain. On 17 stop. On 18 preserve the successful rows and report failed IDs. If a retry is appropriate and authorized, use `retry <id> --file <same-jobs.json>` with the original scope, model, inputs, effort and floor. Only failed IDs are sent. Use the new request ID for any later recovery.
- Only the current reply's attachment metadata is returned by `--json`. Never claim to have saved an image or verified it from the metadata alone.

## Using the answer

- Astra only reads. Read its diff, apply it yourself, then run the project's checks.
- It is a second opinion: confirm each finding in the code before acting on it or reporting it.
- The model line at the end is what the dot reports; nothing verifies it.

## Set up

When the script says dastra is not set up, or the user asks to install, repair or check it, run:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/dastra.mjs" setup
```

Setup finds Ego Lite and the user's dot, looking first in the Ego Lite profile where it found the dot last time, then in the default profile, and stopping at the first profile whose ChatGPT account has a dot (`--profile <name or id>` picks a profile); saves `~/.config/dastra/astra.json`; checks the standing-approval block in the dot's custom instructions; and sends one test request. Its last line says what to do. By exit code:

| Code | Meaning | Do |
|---|---|---|
| 0 | ready | tell the user it works |
| 10 | Ego Lite is missing, closed or too old, or could not check a profile | ask the user to install Ego Lite from https://lite.ego.app/ and finish its onboarding, or to open it, or run `ego-browser upgrade`; then run setup again |
| 11 | ChatGPT is signed out in Ego Lite | setup opened a ChatGPT sign-in page in Ego Lite; ask the user to sign in there, then run setup again |
| 12 | the account has no dot | dots come with ChatGPT Plus and Pro where available; the user creates one at https://chatgpt.com/dots, then setup again |
| 13 | the standing-approval block is missing | show the user the block setup printed and ask whether to add it to their dot's custom instructions. Yes: run setup with `--add-block` (when the last line says setup could not open the instructions, the user adds the block by hand instead). No: the dot will ask them to approve each request in its chat |
| 14 | the dot cannot read this computer | the user opens the ChatGPT desktop app on this computer and lets the dot access it (the dot's profile, computer access); then setup again |
| 15 | no Astra model is open to the account | report what the dot said |
| 3 | the test did not finish in time | run setup again later |

Never add the block without the user's yes, and never answer the dot's approval questions for the user: the block tells the dot to refuse approvals relayed by Claude Code.

## Limits

- What Astra reads goes to OpenAI. For a company or team repository, ask the user first.
- The dot has its own daily work limit (https://help.openai.com/articles/20001530).
- Astra cannot run anything that writes, such as a build or a test that writes a cache.
- This computer must be awake, with the ChatGPT desktop app and Ego Lite running.

## When asking fails

| Message | Do |
|---|---|
| `dastra is not set up yet` | run setup |
| `node: command not found` | ask the user to install Node.js 18 or newer (https://nodejs.org/), then run the command again |
| `Ego Lite round failed` | Ego Lite must be open; if the command ran inside a sandbox, run it again outside the sandbox, since ego-browser talks to the Ego Lite app |
| `ChatGPT is signed out in Ego Lite` | run setup |
| `the dot's message box already holds unsent text` | the user has a draft of their own there; ask before touching it |
| exit 13, `the dot asked for approval instead of answering` | run setup; it checks the block |
| exit 14, `the dot could not read this computer` | the user opens the ChatGPT desktop app on this computer and lets the dot access it; then run setup again |
| exit 15, `... is not supported when using Codex with a ChatGPT account` | run setup again; it tries GPT-6.2 Astra, then GPT-6.3 Astra, and keeps the one that works |
| exit 1, `the dot could not carry out the request` | tell the user the reason the dot gave in the answer printed above |
| exit 3, no closing line after the timeout | `read <id>` later |

To remove dastra: `node "${CLAUDE_SKILL_DIR}/scripts/dastra.mjs" uninstall` takes the block out of the dot's custom instructions and deletes the settings; then `claude plugin uninstall dastra@dastra`.

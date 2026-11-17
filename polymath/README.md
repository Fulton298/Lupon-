# The Polymath

A problem-solving advisor that looks at one matter through the 3–6 most relevant
disciplines, then combines them into a single practical answer: the real problem,
the lenses, the synthesis, concrete steps, risks, and a confidence level. It
replies in English, Filipino, or Taglish, matching the user.

## Run it

Requires Node.js 20+ and an Anthropic API key (https://platform.claude.com).

```bash
cd polymath
npm install
export ANTHROPIC_API_KEY=sk-ant-...
npm start
```

Open http://localhost:3000.

## Settings (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | none | Your API key. Stays on the server; never sent to the browser. |
| `PORT` | `3000` | Port to listen on. |
| `POLYMATH_MODEL` | `claude-opus-5-5` | Claude model to use. |
| `POLYMATH_EFFORT` | `high` | Thinking depth: `low`, `medium`, `high`, `xhigh`, `max`. Lower is faster and cheaper. |

## Files

- `system-prompt.md`: the Polymath's instructions. Edit this to change how it thinks or answers.
- `server.js`: serves the page and streams answers from Claude (`POST /api/ask`).
- `public/index.html`: the chat page.

## Notes

- This app needs a running server, so it cannot be hosted on GitHub Pages like the
  rest of this repository. Host it anywhere that runs Node (Render, Railway, Fly.io, a VPS).
- Conversations live only in the browser tab; nothing is stored on the server.
- The server limits each visitor to 10 questions per minute. If you put it on the
  public internet, add your own login or stricter limits, since every question
  spends your API credit.

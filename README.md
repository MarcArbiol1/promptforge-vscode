# 🔨 PromptForge — VS Code / Cursor extension

Score and optimize your prompts **with your own local AI**, right inside your
editor while you vibecode. Paste a prompt → get a **0–100 score** with reasons →
get an **optimized rewrite** → optionally run both and compare the outputs.

Everything runs on your machine via [Ollama](https://ollama.com). No API keys.
No data leaves your computer.

![panel](https://img.shields.io/badge/runs-100%25%20local-4ade80)

## What it does

1. **Run** — sends your prompt to a local model so you see the real output.
2. **Score** — rates the *prompt* (not the answer) across five 0–20 dimensions:
   clarity, specificity, context, format, role & tone → total **/100**, with
   strengths and weaknesses.
3. **Optimize** — rewrites it into a better prompt for your stated goal and lists
   what changed.
4. **Compare** — runs the optimized prompt so you can see the improvement.
   **Copy** it or **Insert** it straight into your editor.

## Requirements

- [Ollama](https://ollama.com) installed and running
- At least one model pulled, e.g. `ollama pull gemma3:4b`
- VS Code, Cursor, or Windsurf 1.75+

## Install

### Option A — from a packaged `.vsix` (easiest)

1. Download `promptforge-0.1.0.vsix` from the GitHub **Releases** page.
2. In your editor: open the Extensions view → `…` menu → **Install from VSIX…**
   and pick the file.
   *(Or from a terminal: `code --install-extension promptforge-0.1.0.vsix`,
   `cursor --install-extension …` for Cursor.)*
3. Reload. Click the 🔨 **PromptForge** icon in the activity bar.

### Option B — clone into your extensions folder

```bash
# VS Code
git clone https://github.com/yourname/promptforge-vscode ~/.vscode/extensions/promptforge
# Cursor
git clone https://github.com/yourname/promptforge-vscode ~/.cursor/extensions/promptforge
```
Then reload the window (`Cmd/Ctrl+Shift+P → Reload Window`).

### Option C — run from source (for hacking on it)

```bash
git clone https://github.com/yourname/promptforge-vscode
code promptforge-vscode   # or: cursor promptforge-vscode
# Press F5 to launch an Extension Development Host with PromptForge loaded.
```

## Usage

- Click the 🔨 icon in the activity bar to open the panel.
- Paste a prompt, optionally describe the result you want, hit **Forge it**.
- Or select text in any file → right-click → **PromptForge: Forge selected text
  as prompt**.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `promptforge.ollamaUrl` | `http://localhost:11434` | Your Ollama server URL |
| `promptforge.model` | `gemma3:4b` | Default model |

Switch models per-run in the panel dropdown (it lists everything you've pulled).

## Build a `.vsix` yourself

```bash
npx @vscode/vsce package
```

## License

MIT

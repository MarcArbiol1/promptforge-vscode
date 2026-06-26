// PromptForge — VS Code / Cursor extension.
// Score and optimize prompts with a local Ollama model. No data leaves the machine.

const vscode = require("vscode");
const http = require("http");
const https = require("https");
const crypto = require("crypto");

const HISTORY_KEY = "promptforge.history";
const HISTORY_MAX = 25;

const BUILTIN_TARGETS = {
  ChatGPT: "https://chatgpt.com/",
  Claude: "https://claude.ai/new",
  Gemini: "https://gemini.google.com/app",
  Perplexity: "https://www.perplexity.ai/",
  Grok: "https://grok.com/",
  "Any model": "",
};

// ----------------------------- Ollama plumbing ----------------------------- //

function cfg() {
  const c = vscode.workspace.getConfiguration("promptforge");
  return {
    url: c.get("ollamaUrl", "http://localhost:11434"),
    model: c.get("model", "gemma3:4b"),
    customTargets: c.get("customTargets", {}) || {},
  };
}

function targets() {
  const custom = cfg().customTargets;
  const merged = {};
  for (const [k, v] of Object.entries(BUILTIN_TARGETS)) merged[k] = v;
  for (const [k, v] of Object.entries(custom)) if (k) merged[k] = v;
  // keep "Any model" last
  const any = merged["Any model"];
  delete merged["Any model"];
  merged["Any model"] = any || "";
  return merged;
}

function httpJson(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return reject(new Error("Bad Ollama URL: " + urlStr));
    }
    const isHttps = u.protocol === "https:";
    const lib = isHttps ? https : http;
    const data = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: data
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
          : {},
        timeout: 300000,
      },
      (res) => {
        // Collect raw Buffers and decode once, so multi-byte UTF-8 characters
        // (accents, curly quotes, emoji) split across chunks aren't corrupted.
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(new Error("Bad response from Ollama: " + text.slice(0, 200)));
          }
        });
      }
    );
    req.on("error", (e) =>
      reject(new Error("Cannot reach Ollama at " + urlStr + " — is it running? (" + e.message + ")"))
    );
    req.on("timeout", () => req.destroy(new Error("Ollama request timed out")));
    if (data) req.write(data);
    req.end();
  });
}

async function ollamaGenerate(model, prompt, { forceJson = false, temperature = 0.4 } = {}) {
  const { url } = cfg();
  const payload = { model, prompt, stream: false, options: { temperature } };
  if (forceJson) payload.format = "json";
  const body = await httpJson("POST", url + "/api/generate", payload);
  if (body && body.error) throw new Error(String(body.error));
  return (body.response || "").trim();
}

async function listModels() {
  const { url } = cfg();
  try {
    const body = await httpJson("GET", url + "/api/tags", null);
    return (body.models || []).map((m) => m.name);
  } catch (e) {
    return [];
  }
}

function extractJson(text) {
  text = (text || "").trim();
  try {
    return JSON.parse(text);
  } catch (e) {}
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch (e) {}
  }
  return {};
}

// ------------------------------- Prompts ----------------------------------- //

const RUBRIC = [
  ["clarity", "Is the request unambiguous and easy to understand?"],
  ["specificity", "Does it give enough detail, examples, and constraints?"],
  ["context", "Does it supply the background the model needs?"],
  ["format", "Does it specify the desired output format/length/structure?"],
  ["role_and_tone", "Does it set a useful role, audience, or tone when helpful?"],
];

const STYLE_INSTRUCTIONS = {
  Balanced: "Aim for a well-rounded prompt: clear, specific, and complete without being bloated.",
  Concise: "Make the prompt as short and direct as possible while keeping every essential instruction.",
  Detailed: "Make the prompt thorough: add helpful context, explicit constraints, edge cases, and a clear output spec.",
  "Step-by-step": "Instruct the target model to reason step by step and structure its work into clear stages before the final answer.",
};

function goalBlock(goal) {
  goal = (goal || "").trim();
  if (!goal) return "The user did not state a specific goal; infer it from the prompt.";
  return 'The user\'s desired result / goal is:\n"""\n' + goal + '\n"""';
}

function targetBlock(target) {
  target = (target || "").trim();
  if (!target || target === "Any model") {
    return "The optimized prompt will be pasted into a capable general-purpose AI model.";
  }
  return (
    "The optimized prompt will be pasted into " + target + ". Tailor wording, " +
    "structure, and any formatting conventions to get the best results specifically " +
    "from " + target + "."
  );
}

function judgeTemplate(prompt, goal) {
  const crit = RUBRIC.map(([k, d]) => "- " + k + ": " + d).join("\n");
  return `You are a strict prompt-engineering evaluator.

Score the PROMPT below (NOT the answer to it) on a 0-20 scale for each criterion:
${crit}

${goalBlock(goal)}

PROMPT TO EVALUATE:
"""
${prompt}
"""

Respond ONLY with JSON in exactly this shape:
{
  "scores": {"clarity": 0, "specificity": 0, "context": 0, "format": 0, "role_and_tone": 0},
  "strengths": ["short bullet"],
  "weaknesses": ["short bullet"],
  "summary": "one or two sentences on the prompt's overall quality"
}`;
}

function optimizeTemplate(prompt, goal, target, style) {
  const styleInstr = STYLE_INSTRUCTIONS[style] || STYLE_INSTRUCTIONS.Balanced;
  return `You are an expert prompt engineer specializing in prompts for SOFTWARE DEVELOPMENT
(used inside a code editor). Rewrite the user's prompt so an AI coding assistant produces
the best possible result.

${targetBlock(target)}

Style for this rewrite: ${styleInstr}

Keep the user's original intent. Improve it by: making the task explicit, adding helpful
structure and constraints, and removing ambiguity. When the task involves code, prefer to:
name the language/framework and version when relevant, ask for complete and runnable code in
fenced code blocks, specify error handling and edge cases, request brief explanations or
comments, and define the expected output format. If the task is clearly NOT about code,
optimize it normally. Do NOT answer the prompt — only rewrite the prompt itself.

${goalBlock(goal)}

ORIGINAL PROMPT:
"""
${prompt}
"""

Respond ONLY with JSON in exactly this shape:
{
  "optimized_prompt": "the full improved prompt, ready to copy and paste",
  "changes": ["short bullet explaining one key improvement"]
}`;
}

function tokenSaveTemplate(prompt) {
  return `You are a prompt-compression expert. Rewrite the prompt below to use FEWER tokens
while preserving its FULL meaning and EVERY instruction. The result must still be a
complete, usable prompt — never a fragment, title, or summary.

Rules:
- Remove only filler, redundancy, politeness, and obvious words.
- KEEP every concrete instruction, constraint, the core task, and the output format.
- Keep it grammatical and unambiguous; terseness must not lose meaning.
- If the prompt is already concise, return it essentially unchanged.
- The compressed prompt must contain at least the task and all key requirements.
- Do NOT answer the prompt — only compress it.

PROMPT TO COMPRESS:
"""
${prompt}
"""

Respond ONLY with JSON in exactly this shape:
{
  "optimized_prompt": "the compressed prompt, still complete and usable",
  "changes": ["short bullet naming what you trimmed"]
}`;
}

function explainTemplate(prompt, dimension) {
  const label = dimension.replace(/_/g, " ");
  return `You are a prompt-engineering coach. In ONE short, concrete sentence, tell the user
how to improve the "${label}" of this prompt. Be specific and actionable.

PROMPT:
"""
${prompt}
"""

Respond ONLY with JSON: {"tip": "one actionable sentence"}`;
}

// ------------------------------- Core ops ---------------------------------- //

function cleanScores(raw) {
  const scores = raw.scores || {};
  const clean = {};
  let total = 0;
  for (const [k] of RUBRIC) {
    let v = Number(scores[k]);
    if (!isFinite(v)) v = 0;
    v = Math.max(0, Math.min(20, Math.round(v)));
    clean[k] = v;
    total += v;
  }
  return {
    scores: clean,
    total,
    strengths: Array.isArray(raw.strengths) ? raw.strengths : [],
    weaknesses: Array.isArray(raw.weaknesses) ? raw.weaknesses : [],
    summary: typeof raw.summary === "string" ? raw.summary : "",
  };
}

async function scorePrompt(model, prompt, goal) {
  const judged = extractJson(
    await ollamaGenerate(model, judgeTemplate(prompt, goal), { forceJson: true, temperature: 0.2 })
  );
  return cleanScores(judged);
}

async function optimizePrompt(model, prompt, goal, target, style) {
  const out = extractJson(
    await ollamaGenerate(model, optimizeTemplate(prompt, goal, target, style), {
      forceJson: true,
      temperature: 0.5,
    })
  );
  return {
    optimizedPrompt: (typeof out.optimized_prompt === "string" ? out.optimized_prompt : "").trim(),
    changes: Array.isArray(out.changes) ? out.changes : [],
  };
}

async function analyze({ prompt, goal, model, target, style, runOutput }, onProgress) {
  prompt = (prompt || "").trim();
  if (!prompt) throw new Error("Empty prompt.");
  const result = { model, target, style: style || "Balanced", goal: goal || "" };

  if (runOutput) {
    onProgress && onProgress("Running your prompt…");
    try {
      result.originalOutput = await ollamaGenerate(model, prompt, { temperature: 0.7 });
    } catch (e) {
      result.originalOutput = "[Could not run prompt: " + e.message + "]";
    }
  }

  onProgress && onProgress("Scoring your prompt…");
  result.originalScore = await scorePrompt(model, prompt, goal);

  onProgress && onProgress("Optimizing your prompt…");
  const opt = await optimizePrompt(model, prompt, goal, target, result.style);
  result.optimizedPrompt = opt.optimizedPrompt;
  result.changes = opt.changes;
  result.originalPrompt = prompt;

  if (result.optimizedPrompt) {
    onProgress && onProgress("Re-scoring the optimized prompt…");
    result.optimizedScore = await scorePrompt(model, result.optimizedPrompt, goal);
  }

  if (runOutput && result.optimizedPrompt) {
    onProgress && onProgress("Running the optimized prompt…");
    try {
      result.optimizedOutput = await ollamaGenerate(model, result.optimizedPrompt, { temperature: 0.7 });
    } catch (e) {
      result.optimizedOutput = "[Could not run optimized prompt: " + e.message + "]";
    }
  }
  return result;
}

// ------------------------------- Webview ----------------------------------- //

class PromptForgeProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.ready = false;
    this.pendingPrompt = null;
  }

  history() {
    return this.context.globalState.get(HISTORY_KEY, []);
  }

  async pushHistory(entry) {
    const list = this.history().filter((h) => h.originalPrompt !== entry.originalPrompt);
    list.unshift(entry);
    await this.context.globalState.update(HISTORY_KEY, list.slice(0, HISTORY_MAX));
  }

  async clearHistory() {
    await this.context.globalState.update(HISTORY_KEY, []);
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    this.ready = false;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.html();
    const post = (m) => webviewView.webview.postMessage(m);

    webviewView.onDidDispose(() => { this.view = null; this.ready = false; });

    const _sub = webviewView.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg.type === "ready") {
          const models = await listModels();
          post({
            type: "init",
            models: models.length ? models : [cfg().model],
            defaultModel: cfg().model,
            targets: targets(),
            history: this.history(),
          });
          this.ready = true;
          if (this.pendingPrompt != null) {
            post({ type: "setPrompt", text: this.pendingPrompt });
            this.pendingPrompt = null;
          }
          return;
        }

        if (msg.type === "analyze") {
          const res = await analyze(msg, (status) => post({ type: "status", status }));
          await this.pushHistory({
            originalPrompt: res.originalPrompt,
            goal: res.goal,
            target: res.target,
            style: res.style,
            optimizedPrompt: res.optimizedPrompt,
            changes: res.changes,
            originalScore: res.originalScore,
            optimizedScore: res.optimizedScore,
          });
          post({ type: "result", result: res });
          post({ type: "history", history: this.history() });
          return;
        }

        if (msg.type === "reoptimize") {
          post({ type: "status", status: "Rewriting (" + msg.style + ")…" });
          const opt = await optimizePrompt(msg.model, msg.prompt, msg.goal, msg.target, msg.style);
          let score = null;
          if (opt.optimizedPrompt) {
            post({ type: "status", status: "Re-scoring…" });
            score = await scorePrompt(msg.model, opt.optimizedPrompt, msg.goal);
          }
          post({ type: "reoptimized", mode: "style", optimizedPrompt: opt.optimizedPrompt, changes: opt.changes, optimizedScore: score });
          return;
        }

        if (msg.type === "tokenSave") {
          post({ type: "status", status: "Compressing for fewer tokens…" });
          const out = extractJson(
            await ollamaGenerate(msg.model, tokenSaveTemplate(msg.text), { forceJson: true, temperature: 0.3 })
          );
          const compressed = (typeof out.optimized_prompt === "string" ? out.optimized_prompt : "").trim();
          let score = null;
          if (compressed) {
            post({ type: "status", status: "Re-scoring…" });
            score = await scorePrompt(msg.model, compressed, msg.goal);
          }
          post({ type: "reoptimized", mode: "token", optimizedPrompt: compressed, changes: Array.isArray(out.changes) ? out.changes : [], optimizedScore: score });
          return;
        }

        if (msg.type === "explain") {
          const out = extractJson(
            await ollamaGenerate(msg.model, explainTemplate(msg.prompt, msg.dimension), {
              forceJson: true,
              temperature: 0.3,
            })
          );
          post({ type: "tip", dimension: msg.dimension, tip: out.tip || "No tip available." });
          return;
        }

        if (msg.type === "copy") {
          await vscode.env.clipboard.writeText(msg.text || "");
          vscode.window.showInformationMessage("PromptForge: optimized prompt copied.");
          return;
        }

        if (msg.type === "copyOpen") {
          await vscode.env.clipboard.writeText(msg.text || "");
          if (msg.url) {
            let uri = null;
            try { uri = vscode.Uri.parse(msg.url, true); } catch (e) { uri = null; }
            // Only open web URLs — block file:/javascript:/vscode: etc. that a
            // hostile workspace could inject via the customTargets setting.
            if (uri && (uri.scheme === "http" || uri.scheme === "https")) {
              await vscode.env.openExternal(uri);
            } else {
              vscode.window.showWarningMessage(
                "PromptForge: target URL must be http(s). Prompt copied — tab not opened."
              );
              return;
            }
          }
          vscode.window.showInformationMessage(
            "PromptForge: prompt copied — paste it (Cmd/Ctrl+V) in the opened tab."
          );
          return;
        }

        if (msg.type === "insert") {
          const editor = vscode.window.activeTextEditor;
          if (editor) {
            editor.edit((b) => b.insert(editor.selection.active, msg.text || ""));
            vscode.window.showInformationMessage("PromptForge: inserted into editor.");
          } else {
            vscode.window.showWarningMessage("PromptForge: open a file to insert into.");
          }
          return;
        }

        if (msg.type === "updateHistory") {
          // A style re-optimize or token-save changed the result; keep the saved
          // entry in sync so restoring it shows what the user actually saw.
          if (msg.entry && msg.entry.originalPrompt) {
            await this.pushHistory(msg.entry);
            post({ type: "history", history: this.history() });
          }
          return;
        }

        if (msg.type === "refreshModels") {
          const models = await listModels();
          post({ type: "models", models: models.length ? models : [cfg().model], defaultModel: cfg().model });
          return;
        }

        if (msg.type === "clearHistory") {
          await this.clearHistory();
          post({ type: "history", history: [] });
          return;
        }
      } catch (e) {
        post({ type: "error", error: e.message });
      }
    });
    this.context.subscriptions.push(_sub);
  }

  setPrompt(text) {
    if (this.view) {
      this.view.show && this.view.show(true);
      if (this.ready) {
        this.view.webview.postMessage({ type: "setPrompt", text });
      } else {
        // Webview not finished loading yet; deliver once it signals 'ready'.
        this.pendingPrompt = text;
      }
    } else {
      this.pendingPrompt = text;
    }
  }

  html() {
    const nonce = crypto.randomBytes(16).toString("base64");
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { --good:#4ade80; --mid:#fbbf24; --bad:#f87171; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);
    color: var(--vscode-foreground); padding: 10px; }
  h2 { font-size: 13px; margin: 16px 0 6px; text-transform: uppercase; letter-spacing:.5px;
    color: var(--vscode-descriptionForeground); }
  label { font-size: 12px; color: var(--vscode-descriptionForeground); display:block; margin: 8px 0 4px; }
  textarea, select {
    width: 100%; box-sizing: border-box; font-family: inherit; font-size: 12px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 6px; resize: vertical;
  }
  textarea:focus, select:focus { outline: 1px solid var(--vscode-focusBorder); }
  .row { display:flex; gap:8px; align-items:center; margin-top:8px; flex-wrap:wrap; }
  button {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: 0; padding: 7px 12px; border-radius: 4px; cursor: pointer; font-size: 12px;
  }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.chip { background: var(--vscode-input-background); color: var(--vscode-foreground);
    border:1px solid var(--vscode-input-border, var(--vscode-descriptionForeground)); padding:4px 9px; font-size:11px; }
  button.chip.active { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  button:disabled { opacity:.5; cursor: wait; }
  .check { display:flex; align-items:flex-start; gap:6px; font-size:12px; color: var(--vscode-descriptionForeground); }
  .check input { width:auto; margin-top:2px; }
  .hint { opacity:.7; }
  .intro { font-size:12px; color: var(--vscode-descriptionForeground); margin: 2px 0 12px; line-height:1.5; }
  #results { display:none; }
  .bigscore { font-size: 30px; font-weight: 800; }
  .bigscore small { font-size: 13px; color: var(--vscode-descriptionForeground); font-weight:600; }
  .delta { font-size: 12px; margin-left:8px; font-weight:700; }
  .arrow { font-size: 20px; font-weight:800; }
  .bar { display:grid; grid-template-columns: 86px 1fr 30px; align-items:center; gap:8px; margin:4px 0; cursor:pointer; }
  .bar .name { font-size:11px; color: var(--vscode-descriptionForeground); text-transform:capitalize; text-decoration: underline dotted; }
  .track { background: var(--vscode-input-background); border-radius:999px; height:7px; overflow:hidden; }
  .fill { height:100%; }
  .bar .val { font-size:11px; text-align:right; color: var(--vscode-descriptionForeground); }
  .tip { font-size:11px; color: var(--vscode-foreground); background: var(--vscode-input-background);
    border-left:2px solid var(--good); padding:5px 8px; margin:4px 0 6px; border-radius:3px; }
  ul { margin:4px 0; padding-left:18px; font-size:12px; }
  li { margin:3px 0; }
  .pre { background: var(--vscode-textCodeBlock-background, var(--vscode-input-background));
    border:1px solid var(--vscode-input-border, transparent); border-radius:4px; padding:8px;
    white-space: pre-wrap; word-break: break-word; font-size:12px; max-height:240px; overflow:auto; }
  .meta { font-size:11px; color: var(--vscode-descriptionForeground); margin:4px 0; }
  .muted { color: var(--vscode-descriptionForeground); font-size:12px; }
  .add { background: rgba(74,222,128,.25); }
  del { background: rgba(248,113,113,.25); text-decoration: line-through; }
  #status { color: var(--vscode-descriptionForeground); font-size:12px; margin-top:8px; display:none; }
  #err { color: var(--bad); font-size:12px; margin-top:8px; }
  .hist { font-size:12px; padding:6px 8px; border:1px solid var(--vscode-input-border, transparent);
    border-radius:4px; margin:4px 0; cursor:pointer; background: var(--vscode-input-background); }
  .hist:hover { outline:1px solid var(--vscode-focusBorder); }
  .hist .t { color: var(--vscode-descriptionForeground); font-size:10px; }
</style></head>
<body>
  <p class="intro">Turns a rough <b>coding prompt</b> into an optimized one you can paste into any AI model. Tuned for software work, scored &amp; improved locally — nothing leaves your machine.</p>

  <label for="template">Start from a template (optional)</label>
  <select id="template"></select>

  <label for="prompt">Your prompt</label>
  <textarea id="prompt" rows="5" placeholder="e.g. make a function that dedupes an array"></textarea>
  <label for="goal">What result are you seeking? (optional)</label>
  <textarea id="goal" rows="2" placeholder="e.g. a typed TypeScript util with tests, no dependencies"></textarea>
  <label for="target">Optimize for &amp; open in</label>
  <select id="target"></select>
  <label for="model">Local AI that does the work <span class="hint">(scores &amp; rewrites, on your machine)</span></label>
  <select id="model"></select>
  <div class="row">
    <label class="check"><input type="checkbox" id="run"> Also preview a sample answer on local AI <span class="hint">(writes an actual answer — usually leave off)</span></label>
  </div>
  <div class="row">
    <button id="go">🔨 Forge it</button>
    <button id="newprompt" class="secondary">🆕 New prompt</button>
  </div>
  <div id="status"></div>
  <div id="err"></div>

  <div id="results">
    <h2>✨ Optimized prompt — copy this into your model</h2>
    <div class="row" style="gap:6px">
      <button class="chip" data-style="Balanced">Balanced</button>
      <button class="chip" data-style="Concise">Concise</button>
      <button class="chip" data-style="Detailed">Detailed</button>
      <button class="chip" data-style="Step-by-step">Step-by-step</button>
    </div>
    <div class="pre" id="optimized"></div>
    <div class="meta" id="tokmeta"></div>
    <div class="row">
      <button id="copyOpen">🚀 Copy &amp; open</button>
      <button id="copy" class="secondary">📋 Copy</button>
      <button id="insert" class="secondary">Insert</button>
    </div>
    <div class="row" style="gap:6px">
      <button id="tokensave" class="secondary">🪙 Token saver</button>
      <button id="difftoggle" class="secondary">🔍 Show diff</button>
    </div>
    <div class="pre" id="diff" style="display:none"></div>
    <h2>What changed</h2><ul id="changes"></ul>

    <h2>Score: original → optimized</h2>
    <div class="row" style="align-items:center">
      <div class="bigscore"><span id="origTotal">0</span><small>/100</small></div>
      <span class="arrow">→</span>
      <div class="bigscore"><span id="optTotal">—</span><small>/100</small></div>
      <span class="delta" id="delta"></span>
    </div>
    <div id="bars"></div>
    <p class="muted hint">Tip: click a dimension to get advice on improving it.</p>
    <p class="muted" id="summary"></p>
    <h2>✅ Strengths</h2><ul id="strengths"></ul>
    <h2>⚠️ Weaknesses</h2><ul id="weaknesses"></ul>

    <div id="outwrap">
      <h2>Local preview — your prompt</h2><div class="pre" id="origOut"></div>
      <h2>Local preview — optimized prompt</h2><div class="pre" id="optOut"></div>
    </div>
  </div>

  <h2>History <button id="clearHist" class="chip" style="float:right">clear</button></h2>
  <div id="history"></div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const color = (p) => p >= 0.75 ? 'var(--good)' : p >= 0.5 ? 'var(--mid)' : 'var(--bad)';
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const estTokens = (s) => Math.max(0, Math.ceil((s || '').length / 4));

  let TARGETS = { 'Any model': '' };
  let history = [];
  let last = null;       // last full result (for re-optimize context)
  let curStyle = 'Balanced';
  let busy = false;      // true while a model operation is in flight
  let barsPrompt = '';   // the prompt whose scores the bars currently show

  const TEMPLATES = {
    '— none —': { prompt: '', goal: '' },
    'Write a feature': { prompt: 'Implement the following feature:\\n\\n', goal: 'clean, working code that follows the existing project conventions' },
    'Debug an error': { prompt: 'I am getting this error. Find the cause and fix it:\\n\\n', goal: 'the root cause explained and a corrected code snippet' },
    'Refactor code': { prompt: 'Refactor this code for readability and performance:\\n\\n', goal: 'cleaner, faster code with the same behavior' },
    'Code review': { prompt: 'Review this code and suggest improvements:\\n\\n', goal: 'actionable feedback on bugs, clarity, security, and performance' },
    'Write tests': { prompt: 'Write unit tests for this code:\\n\\n', goal: 'thorough tests covering edge cases in the project test framework' },
    'Explain code': { prompt: 'Explain what this code does, step by step:\\n\\n', goal: 'a clear walkthrough a teammate could follow' },
    'Write a regex': { prompt: 'Write a regular expression that ', goal: 'a correct regex with a short explanation and examples' },
    'SQL query': { prompt: 'Write a SQL query that ', goal: 'a correct, efficient query with brief notes' },
    'Commit / PR message': { prompt: 'Write a commit message and PR description for these changes:\\n\\n', goal: 'a clear, conventional commit message and concise PR summary' },
  };

  $('template').innerHTML = Object.keys(TEMPLATES).map(t => '<option>' + esc(t) + '</option>').join('');
  $('template').onchange = () => {
    const t = TEMPLATES[$('template').value];
    if (t && (t.prompt || t.goal)) { $('prompt').value = t.prompt; $('goal').value = t.goal; $('prompt').focus(); }
  };

  function syncOpenBtn() {
    const t = $('target').value;
    $('copyOpen').textContent = TARGETS[t] ? ('🚀 Copy & open ' + t) : '🚀 Copy';
  }

  // Single lock so only one model operation runs at a time.
  function setBusy(b) {
    busy = b;
    $('go').disabled = b;
    $('tokensave').disabled = b;
    document.querySelectorAll('.chip[data-style]').forEach(c => c.disabled = b);
  }
  function currentOptimized() {
    const t = $('optimized').textContent;
    return (!t || t === '(none generated)') ? '' : t;
  }

  vscode.postMessage({ type: 'ready' });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'init') {
      $('model').innerHTML = m.models.map(x => '<option>' + esc(x) + '</option>').join('');
      if (m.defaultModel && m.models.includes(m.defaultModel)) $('model').value = m.defaultModel;
      TARGETS = m.targets || TARGETS;
      $('target').innerHTML = Object.keys(TARGETS).map(t => '<option>' + esc(t) + '</option>').join('');
      syncOpenBtn();
      history = m.history || [];
      renderHistory();
    } else if (m.type === 'setPrompt') {
      $('prompt').value = m.text;
    } else if (m.type === 'status') {
      $('status').style.display = 'block'; $('status').textContent = m.status;
    } else if (m.type === 'error') {
      setBusy(false); $('status').style.display = 'none';
      $('err').textContent = 'Error: ' + m.error;
    } else if (m.type === 'result') {
      last = m.result; render(m.result);
    } else if (m.type === 'reoptimized') {
      applyReoptimized(m);
    } else if (m.type === 'models') {
      const cur = $('model').value;
      const oldList = Array.from($('model').options).map(o => o.value).join('\\u0000');
      const newList = (m.models || []).join('\\u0000');
      if (newList !== oldList) {  // only rebuild if the set actually changed
        $('model').innerHTML = m.models.map(x => '<option>' + esc(x) + '</option>').join('');
        if (m.models.includes(cur)) $('model').value = cur;
        else if (m.defaultModel && m.models.includes(m.defaultModel)) $('model').value = m.defaultModel;
      }
    } else if (m.type === 'history') {
      history = m.history || []; renderHistory();
    } else if (m.type === 'tip') {
      showTip(m.dimension, m.tip);
    }
  });

  $('target').onchange = syncOpenBtn;
  $('model').onfocus = () => vscode.postMessage({ type: 'refreshModels' });

  function bullets(id, arr) {
    $(id).innerHTML = (Array.isArray(arr) && arr.length) ? arr.map(x => '<li>' + esc(x) + '</li>').join('') : '<li class="muted">—</li>';
  }

  function renderBars(scores) {
    $('bars').innerHTML = Object.entries(scores).map(([k, v]) => {
      const p = v / 20;
      return '<div class="bar" data-dim="' + k + '"><span class="name">' + k.replace(/_/g,' ') +
        '</span><div class="track"><div class="fill" style="width:' + (p*100) + '%;background:' + color(p) +
        '"></div></div><span class="val">' + v + '/20</span></div><div class="tip" id="tip_' + k + '" style="display:none"></div>';
    }).join('');
    document.querySelectorAll('.bar').forEach(b => {
      b.onclick = () => {
        const dim = b.getAttribute('data-dim');
        const el = $('tip_' + dim);
        if (el.dataset.loaded) { el.style.display = el.style.display === 'none' ? 'block' : 'none'; return; }
        if (busy || el.dataset.pending) return;            // don't stack requests
        el.dataset.pending = '1';
        el.style.display = 'block'; el.textContent = 'Thinking…';
        // Explain the prompt whose scores these bars actually show.
        const p = barsPrompt || (last ? last.originalPrompt : $('prompt').value);
        vscode.postMessage({ type: 'explain', model: $('model').value, prompt: p, dimension: dim });
      };
    });
  }
  function showTip(dim, tip) {
    const el = $('tip_' + dim);
    if (el) { el.textContent = '💡 ' + tip; el.dataset.loaded = '1'; delete el.dataset.pending; el.style.display = 'block'; }
  }

  function setTokenMeta(baseText, label) {
    const n = estTokens($('optimized').textContent);
    if (baseText) {
      const o = estTokens(baseText);
      const d = n - o; const pct = o ? Math.round(d / o * 100) : 0;
      $('tokmeta').textContent = (label || '') + '~' + o + ' → ~' + n + ' tokens (' + (d >= 0 ? '+' : '') + pct + '%)';
    } else {
      $('tokmeta').textContent = '~' + n + ' tokens';
    }
  }

  function setStyleChips(style) {
    document.querySelectorAll('.chip[data-style]').forEach(c =>
      c.classList.toggle('active', c.getAttribute('data-style') === style));
  }

  function renderScores(d) {
    if (!d || !d.originalScore) return;
    $('origTotal').textContent = d.originalScore.total;
    $('origTotal').style.color = color(d.originalScore.total / 100);
    if (d.optimizedScore) {
      $('optTotal').textContent = d.optimizedScore.total;
      $('optTotal').style.color = color(d.optimizedScore.total / 100);
      const delta = d.optimizedScore.total - d.originalScore.total;
      $('delta').textContent = (delta >= 0 ? '▲ +' : '▼ ') + delta;
      $('delta').style.color = delta >= 0 ? 'var(--good)' : 'var(--bad)';
      renderBars(d.optimizedScore.scores);
      barsPrompt = d.optimizedPrompt || (last && last.optimizedPrompt) || '';
      $('summary').textContent = d.optimizedScore.summary || '';
      bullets('strengths', d.optimizedScore.strengths);
      bullets('weaknesses', d.optimizedScore.weaknesses);
    } else {
      $('optTotal').textContent = '—'; $('delta').textContent = '';
      renderBars(d.originalScore.scores);
      barsPrompt = d.originalPrompt || (last && last.originalPrompt) || '';
      $('summary').textContent = d.originalScore.summary || '';
      bullets('strengths', d.originalScore.strengths);
      bullets('weaknesses', d.originalScore.weaknesses);
    }
  }

  function render(d) {
    setBusy(false); $('status').style.display = 'none'; $('err').textContent = '';
    curStyle = d.style || 'Balanced';
    setStyleChips(curStyle);
    $('optimized').textContent = d.optimizedPrompt || '(none generated)';
    if (last) last.baseOptimized = d.optimizedPrompt || '';
    bullets('changes', d.changes);
    setTokenMeta(d.originalPrompt || (last && last.originalPrompt) || '', 'your prompt → optimized: ');
    renderScores(d);
    $('diff').style.display = 'none'; $('difftoggle').textContent = '🔍 Show diff';
    if (d.originalOutput !== undefined || d.optimizedOutput !== undefined) {
      $('outwrap').style.display = 'block';
      $('origOut').textContent = d.originalOutput || '—';
      $('optOut').textContent = d.optimizedOutput || '—';
    } else { $('outwrap').style.display = 'none'; }
    $('results').style.display = 'block';
  }

  function applyReoptimized(m) {
    setBusy(false); $('status').style.display = 'none';
    if (!m.optimizedPrompt) { $('err').textContent = 'Rewrite came back empty — kept the previous prompt.'; return; }
    if (last) {
      last.optimizedPrompt = m.optimizedPrompt; last.changes = m.changes; last.optimizedScore = m.optimizedScore;
      // Only a fresh style/analyze updates the compression baseline — token-save never does,
      // so clicking Token saver repeatedly always works from the full prompt (no degradation).
      if (m.mode === 'style') last.baseOptimized = m.optimizedPrompt;
    }
    $('optimized').textContent = m.optimizedPrompt || '(none generated)';
    bullets('changes', m.changes);
    if (m.mode === 'token') {
      setTokenMeta(last ? last.baseOptimized : '', 'optimized → compressed: ');
    } else {
      setTokenMeta(last ? last.originalPrompt : '', 'your prompt → optimized: ');
    }
    if (last) renderScores(last);
    $('diff').style.display = 'none'; $('difftoggle').textContent = '🔍 Show diff';
    // The local preview belonged to the previous prompt — it's now stale, so hide it.
    $('outwrap').style.display = 'none';
    // Keep the saved history entry in sync with the rewrite the user now sees.
    if (last && last.originalPrompt) {
      vscode.postMessage({ type: 'updateHistory', entry: {
        originalPrompt: last.originalPrompt, goal: last.goal, target: last.target, style: last.style,
        optimizedPrompt: last.optimizedPrompt, changes: last.changes,
        originalScore: last.originalScore, optimizedScore: last.optimizedScore } });
    }
  }

  // ---- word-level diff (original prompt vs optimized) ----
  function diffWords(a, b) {
    const A = a.split(/(\\s+)/), B = b.split(/(\\s+)/);
    const n = A.length, mm = B.length;
    if (n > 1500 || mm > 1500) return esc(b) + '\\n\\n(prompt too long for a word diff)';
    const dp = Array.from({length:n+1}, () => new Array(mm+1).fill(0));
    for (let i=n-1;i>=0;i--) for (let j=mm-1;j>=0;j--)
      dp[i][j] = A[i]===B[j] ? dp[i+1][j+1]+1 : Math.max(dp[i+1][j], dp[i][j+1]);
    let i=0,j=0,out='';
    while (i<n && j<mm) {
      if (A[i]===B[j]) { out += esc(A[i]); i++; j++; }
      else if (dp[i+1][j] >= dp[i][j+1]) { out += '<del>'+esc(A[i])+'</del>'; i++; }
      else { out += '<span class="add">'+esc(B[j])+'</span>'; j++; }
    }
    while (i<n) { out += '<del>'+esc(A[i++])+'</del>'; }
    while (j<mm) { out += '<span class="add">'+esc(B[j++])+'</span>'; }
    return out;
  }

  $('difftoggle').onclick = () => {
    if ($('diff').style.display === 'none') {
      if (!last) return;
      const opt = currentOptimized();
      if (!opt) { $('err').textContent = 'No optimized prompt to diff yet.'; return; }
      $('diff').innerHTML = diffWords(last.originalPrompt || '', opt);
      $('diff').style.display = 'block'; $('difftoggle').textContent = '🔍 Hide diff';
    } else { $('diff').style.display = 'none'; $('difftoggle').textContent = '🔍 Show diff'; }
  };

  // ---- style chips (re-optimize) ----
  document.querySelectorAll('.chip[data-style]').forEach(c => {
    c.onclick = () => {
      if (!last) return;
      curStyle = c.getAttribute('data-style'); setStyleChips(curStyle);
      setBusy(true); $('err').textContent = ''; $('status').style.display = 'block'; $('status').textContent = 'Rewriting…';
      vscode.postMessage({ type: 'reoptimize', model: $('model').value, prompt: last.originalPrompt,
        goal: last.goal || $('goal').value, target: $('target').value, style: curStyle });
    };
  });

  $('tokensave').onclick = () => {
    if (!last) return;
    // Always compress the full optimized prompt (stable baseline), never the already-compressed text.
    const source = (last.baseOptimized || last.optimizedPrompt || '').trim();
    if (!source) { $('err').textContent = 'Nothing to compress yet — forge a prompt first.'; return; }
    setBusy(true); $('err').textContent = '';
    $('status').style.display = 'block'; $('status').textContent = 'Token saver…';
    vscode.postMessage({ type: 'tokenSave', model: $('model').value, text: source, goal: last.goal || $('goal').value });
  };

  $('go').onclick = () => {
    const prompt = $('prompt').value.trim();
    $('err').textContent = '';
    if (!prompt) { $('err').textContent = 'Paste a prompt first.'; return; }
    setBusy(true); $('status').style.display = 'block'; $('status').textContent = 'Working…';
    vscode.postMessage({ type: 'analyze', prompt, goal: $('goal').value, model: $('model').value,
      target: $('target').value, style: curStyle, runOutput: $('run').checked });
  };

  $('newprompt').onclick = () => {
    $('prompt').value = ''; $('goal').value = '';
    $('template').selectedIndex = 0;
    $('run').checked = false;
    $('err').textContent = ''; $('status').style.display = 'none';
    $('results').style.display = 'none';
    setBusy(false);
    last = null; curStyle = 'Balanced'; barsPrompt = '';
    setStyleChips('Balanced');
    $('prompt').focus();
  };

  $('copy').onclick = () => {
    const t = currentOptimized();
    if (!t) { $('err').textContent = 'No optimized prompt to copy yet.'; return; }
    vscode.postMessage({ type: 'copy', text: t });
  };
  $('copyOpen').onclick = () => {
    const t = currentOptimized();
    if (!t) { $('err').textContent = 'No optimized prompt to copy yet.'; return; }
    vscode.postMessage({ type: 'copyOpen', text: t, url: TARGETS[$('target').value] });
  };
  $('insert').onclick = () => {
    const t = currentOptimized();
    if (!t) { $('err').textContent = 'No optimized prompt to insert yet.'; return; }
    vscode.postMessage({ type: 'insert', text: t });
  };
  $('clearHist').onclick = () => vscode.postMessage({ type: 'clearHistory' });

  function renderHistory() {
    if (!history.length) { $('history').innerHTML = '<p class="muted">No saved prompts yet.</p>'; return; }
    $('history').innerHTML = history.map((h, i) => {
      const sc = h.optimizedScore ? (h.optimizedScore.total + '/100')
               : (h.originalScore ? ('orig ' + h.originalScore.total + '/100') : '—');
      return '<div class="hist" data-i="' + i + '"><div>' + esc((h.originalPrompt||'').slice(0,80)) +
        '</div><div class="t">' + sc + ' · ' + esc(h.target||'') + '</div></div>';
    }).join('');
    document.querySelectorAll('.hist').forEach(el => {
      el.onclick = () => {
        if (busy) return;   // don't swap state out from under an in-flight op
        const h = history[+el.getAttribute('data-i')];
        if (!h) return;
        $('prompt').value = h.originalPrompt || '';
        $('goal').value = h.goal || '';
        if (h.target && TARGETS[h.target] !== undefined) $('target').value = h.target;
        syncOpenBtn();
        last = { originalPrompt: h.originalPrompt, goal: h.goal, target: h.target, style: h.style,
                 optimizedPrompt: h.optimizedPrompt, changes: h.changes,
                 originalScore: h.originalScore, optimizedScore: h.optimizedScore };
        render(last);
        window.scrollTo(0, 0);
      };
    });
  }
</script>
</body></html>`;
  }
}

// ------------------------------ Activation --------------------------------- //

function activate(context) {
  const provider = new PromptForgeProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("promptforge.panel", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("promptforge.focus", () => {
      vscode.commands.executeCommand("promptforge.panel.focus");
    }),
    vscode.commands.registerCommand("promptforge.forgeSelection", async () => {
      const editor = vscode.window.activeTextEditor;
      const text = editor ? editor.document.getText(editor.selection) : "";
      await vscode.commands.executeCommand("promptforge.panel.focus");
      // setPrompt queues via the ready/pendingPrompt handshake if the webview
      // is still loading, so no fragile fixed delay is needed.
      provider.setPrompt(text);
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };

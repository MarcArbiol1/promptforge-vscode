// PromptForge — VS Code / Cursor extension.
// Score and optimize prompts with a local Ollama model. No data leaves the machine.

const vscode = require("vscode");
const http = require("http");

// ----------------------------- Ollama plumbing ----------------------------- //

function cfg() {
  const c = vscode.workspace.getConfiguration("promptforge");
  return {
    url: c.get("ollamaUrl", "http://localhost:11434"),
    model: c.get("model", "gemma3:4b"),
  };
}

function httpJson(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return reject(new Error("Bad Ollama URL: " + urlStr));
    }
    const data = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        headers: data
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
          : {},
        timeout: 300000,
      },
      (res) => {
        let chunks = "";
        res.on("data", (d) => (chunks += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(chunks));
          } catch (e) {
            reject(new Error("Bad response from Ollama: " + chunks.slice(0, 200)));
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

function goalBlock(goal) {
  goal = (goal || "").trim();
  if (!goal) return "The user did not state a specific goal; infer it from the prompt.";
  return 'The user\'s desired result / goal is:\n"""\n' + goal + '\n"""';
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

function optimizeTemplate(prompt, goal, target) {
  return `You are an expert prompt engineer. Rewrite the user's prompt so a language model
will produce the best possible result.

${targetBlock(target)}

Keep the user's original intent. Improve it by: making the task explicit, adding helpful
structure and constraints, specifying the output format, and removing ambiguity. Do NOT
answer the prompt — only rewrite the prompt itself.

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

// ------------------------------- Analysis ---------------------------------- //

async function analyze({ prompt, goal, model, target, runOutput }, onProgress) {
  prompt = (prompt || "").trim();
  if (!prompt) throw new Error("Empty prompt.");
  const result = { model };

  if (runOutput) {
    onProgress && onProgress("Running your prompt…");
    try {
      result.originalOutput = await ollamaGenerate(model, prompt, { temperature: 0.7 });
    } catch (e) {
      result.originalOutput = "[Could not run prompt: " + e.message + "]";
    }
  }

  onProgress && onProgress("Scoring your prompt…");
  const judged = extractJson(
    await ollamaGenerate(model, judgeTemplate(prompt, goal), { forceJson: true, temperature: 0.2 })
  );
  const scores = judged.scores || {};
  const clean = {};
  let total = 0;
  for (const [k] of RUBRIC) {
    let v = Number(scores[k]);
    if (!isFinite(v)) v = 0;
    v = Math.max(0, Math.min(20, Math.round(v)));
    clean[k] = v;
    total += v;
  }
  result.scores = clean;
  result.total = total;
  result.strengths = judged.strengths || [];
  result.weaknesses = judged.weaknesses || [];
  result.summary = judged.summary || "";

  onProgress && onProgress("Optimizing your prompt…");
  const optimized = extractJson(
    await ollamaGenerate(model, optimizeTemplate(prompt, goal, target), { forceJson: true, temperature: 0.5 })
  );
  result.optimizedPrompt = (optimized.optimized_prompt || "").trim();
  result.changes = optimized.changes || [];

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
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.html();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "ready") {
        const models = await listModels();
        webviewView.webview.postMessage({
          type: "models",
          models: models.length ? models : [cfg().model],
          defaultModel: cfg().model,
        });
        return;
      }
      if (msg.type === "analyze") {
        try {
          const res = await analyze(msg, (status) =>
            webviewView.webview.postMessage({ type: "status", status })
          );
          webviewView.webview.postMessage({ type: "result", result: res });
        } catch (e) {
          webviewView.webview.postMessage({ type: "error", error: e.message });
        }
        return;
      }
      if (msg.type === "copy") {
        await vscode.env.clipboard.writeText(msg.text || "");
        vscode.window.showInformationMessage("PromptForge: optimized prompt copied.");
        return;
      }
      if (msg.type === "copyOpen") {
        await vscode.env.clipboard.writeText(msg.text || "");
        if (msg.url) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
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
    });
  }

  setPrompt(text) {
    if (this.view) {
      this.view.show && this.view.show(true);
      this.view.webview.postMessage({ type: "setPrompt", text });
    }
  }

  html() {
    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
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
  button:disabled { opacity:.5; cursor: wait; }
  .check { display:flex; align-items:flex-start; gap:6px; font-size:12px; color: var(--vscode-descriptionForeground); }
  .check input { width:auto; margin-top:2px; }
  .hint { opacity:.7; }
  .intro { font-size:12px; color: var(--vscode-descriptionForeground); margin: 2px 0 12px; line-height:1.5; }
  #results { display:none; }
  .bigscore { font-size: 34px; font-weight: 800; }
  .bigscore small { font-size: 14px; color: var(--vscode-descriptionForeground); font-weight:600; }
  .bar { display:grid; grid-template-columns: 90px 1fr 38px; align-items:center; gap:8px; margin:4px 0; }
  .bar .name { font-size:11px; color: var(--vscode-descriptionForeground); text-transform:capitalize; }
  .track { background: var(--vscode-input-background); border-radius:999px; height:7px; overflow:hidden; }
  .fill { height:100%; }
  .bar .val { font-size:11px; text-align:right; color: var(--vscode-descriptionForeground); }
  ul { margin:4px 0; padding-left:18px; font-size:12px; }
  li { margin:3px 0; }
  .pre { background: var(--vscode-textCodeBlock-background, var(--vscode-input-background));
    border:1px solid var(--vscode-input-border, transparent); border-radius:4px; padding:8px;
    white-space: pre-wrap; word-break: break-word; font-size:12px; max-height:240px; overflow:auto; }
  .muted { color: var(--vscode-descriptionForeground); font-size:12px; }
  #status { color: var(--vscode-descriptionForeground); font-size:12px; margin-top:8px; display:none; }
  #err { color: var(--bad); font-size:12px; margin-top:8px; }
</style></head>
<body>
  <p class="intro">Turns a rough prompt into an <b>optimized prompt</b> you can paste into any model. Scored & improved locally — nothing leaves your machine.</p>
  <label for="prompt">Your prompt</label>
  <textarea id="prompt" rows="5" placeholder="Paste the rough prompt you want to improve…"></textarea>
  <label for="goal">What result are you seeking? (optional)</label>
  <textarea id="goal" rows="2" placeholder="e.g. an email that sounds professional and convinces my boss"></textarea>
  <label for="target">Optimize for &amp; open in</label>
  <select id="target"></select>
  <label for="model">Local AI that does the work <span class="hint">(scores & rewrites, on your machine)</span></label>
  <select id="model"></select>
  <div class="row">
    <label class="check"><input type="checkbox" id="run"> Also preview a sample answer on local AI <span class="hint">(writes an actual answer — usually leave off)</span></label>
  </div>
  <div class="row">
    <button id="go">🔨 Forge it</button>
  </div>
  <div id="status"></div>
  <div id="err"></div>

  <div id="results">
    <h2>✨ Optimized prompt — copy this into your model</h2>
    <div class="pre" id="optimized"></div>
    <div class="row">
      <button id="copyOpen">🚀 Copy &amp; open</button>
      <button id="copy" class="secondary">📋 Copy</button>
      <button id="insert" class="secondary">Insert</button>
    </div>
    <h2>What changed</h2><ul id="changes"></ul>
    <h2>Score of your original prompt</h2>
    <div class="row" style="align-items:flex-start">
      <div class="bigscore"><span id="total">0</span><small>/100</small></div>
      <div style="flex:1" id="bars"></div>
    </div>
    <p class="muted" id="summary"></p>
    <h2>✅ Strengths</h2><ul id="strengths"></ul>
    <h2>⚠️ Weaknesses</h2><ul id="weaknesses"></ul>
    <div id="outwrap">
      <h2>Local preview — your prompt</h2><div class="pre" id="origOut"></div>
      <h2>Local preview — optimized prompt</h2><div class="pre" id="optOut"></div>
    </div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const color = (p) => p >= 0.75 ? 'var(--good)' : p >= 0.5 ? 'var(--mid)' : 'var(--bad)';

  const TARGETS = {
    'ChatGPT': 'https://chatgpt.com/',
    'Claude':  'https://claude.ai/new',
    'Gemini':  'https://gemini.google.com/app',
    'Perplexity': 'https://www.perplexity.ai/',
    'Grok':    'https://grok.com/',
    'Any model': ''
  };
  $('target').innerHTML = Object.keys(TARGETS).map(t => '<option>' + t + '</option>').join('');
  function syncOpenBtn() {
    const t = $('target').value;
    $('copyOpen').textContent = TARGETS[t] ? ('🚀 Copy & open ' + t) : '🚀 Copy';
  }
  $('target').onchange = syncOpenBtn;
  syncOpenBtn();

  vscode.postMessage({ type: 'ready' });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'models') {
      $('model').innerHTML = m.models.map(x => '<option>' + x + '</option>').join('');
      if (m.defaultModel && m.models.includes(m.defaultModel)) $('model').value = m.defaultModel;
    } else if (m.type === 'setPrompt') {
      $('prompt').value = m.text;
    } else if (m.type === 'status') {
      $('status').style.display = 'block'; $('status').textContent = m.status;
    } else if (m.type === 'error') {
      $('go').disabled = false; $('status').style.display = 'none';
      $('err').textContent = 'Error: ' + m.error;
    } else if (m.type === 'result') {
      render(m.result);
    }
  });

  function bullets(id, arr) {
    $(id).innerHTML = (arr && arr.length) ? arr.map(x => '<li>' + esc(x) + '</li>').join('') : '<li class="muted">—</li>';
  }
  function esc(s) { return String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }

  function render(d) {
    $('go').disabled = false; $('status').style.display = 'none'; $('err').textContent = '';
    $('total').textContent = d.total; $('total').style.color = color(d.total / 100);
    $('bars').innerHTML = Object.entries(d.scores).map(([k, v]) => {
      const p = v / 20;
      return '<div class="bar"><span class="name">' + k.replace(/_/g,' ') +
        '</span><div class="track"><div class="fill" style="width:' + (p*100) + '%;background:' + color(p) +
        '"></div></div><span class="val">' + v + '/20</span></div>';
    }).join('');
    $('summary').textContent = d.summary || '';
    bullets('strengths', d.strengths); bullets('weaknesses', d.weaknesses);
    $('optimized').textContent = d.optimizedPrompt || '(none generated)';
    bullets('changes', d.changes);
    if (d.originalOutput !== undefined || d.optimizedOutput !== undefined) {
      $('outwrap').style.display = 'block';
      $('origOut').textContent = d.originalOutput || '—';
      $('optOut').textContent = d.optimizedOutput || '—';
    } else { $('outwrap').style.display = 'none'; }
    $('results').style.display = 'block';
  }

  $('go').onclick = () => {
    const prompt = $('prompt').value.trim();
    $('err').textContent = '';
    if (!prompt) { $('err').textContent = 'Paste a prompt first.'; return; }
    $('go').disabled = true; $('status').style.display = 'block'; $('status').textContent = 'Working…';
    vscode.postMessage({ type: 'analyze', prompt, goal: $('goal').value, model: $('model').value, target: $('target').value, runOutput: $('run').checked });
  };
  $('copy').onclick = () => vscode.postMessage({ type: 'copy', text: $('optimized').textContent });
  $('copyOpen').onclick = () => vscode.postMessage({ type: 'copyOpen', text: $('optimized').textContent, url: TARGETS[$('target').value] });
  $('insert').onclick = () => vscode.postMessage({ type: 'insert', text: $('optimized').textContent });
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
      setTimeout(() => provider.setPrompt(text), 300);
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };

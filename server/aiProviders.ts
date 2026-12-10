import { GoogleGenAI } from "@google/genai";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

export interface RuntimeAIConfigServer {
  geminiApiKey?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  anthropicApiKey?: string;
}

export interface DiscoveredModelOption {
  id: string;
  label: string;
  description: string;
}

export interface AIProviderOptionServer {
  id: "gemini" | "openai" | "anthropic" | "local-cli" | "ide-assistant";
  label: string;
  description: string;
  available: boolean;
  source: "server-env" | "runtime-key" | "local-cli" | "local-ollama" | "built-in";
  models: DiscoveredModelOption[];
}

export function getConfiguredSecret(name: string): string {
  const val = (process.env[name] || "").trim();
  if (!val || /^YOUR_|^MY_|^REPLACE_/i.test(val)) return "";
  return val;
}

export function validateSafeBaseUrl(rawUrl?: string): string | null {
  const trimmed = (rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenAI-compatible Base URL.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (parsed.protocol === "https:") {
    return trimmed;
  }
  if (parsed.protocol === "http:" && isLocal) {
    return trimmed;
  }
  throw new Error("Custom Base URL must use HTTPS (or HTTP on localhost / 127.0.0.1).");
}

function repairLikelyJson(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const src = start !== -1 ? text.slice(start, end > start ? end + 1 : undefined) : text;

  let out = "";
  let inString = false;
  let escapeNext = false;
  const stack: Array<"{" | "["> = [];
  let expectKey = false;

  const peekNextNonWs = (fromIdx: number): { ch: string; idx: number } => {
    for (let j = fromIdx; j < src.length; j++) {
      const c = src[j];
      if (!/\s/.test(c)) return { ch: c, idx: j };
    }
    return { ch: "", idx: -1 };
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inString) {
      if (escapeNext) {
        if (/^["\\/bfnrtu]$/.test(ch)) {
          out += ch;
        } else {
          out = out.slice(0, -1) + "\\\\" + ch;
        }
        escapeNext = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escapeNext = true;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += " ";
        continue;
      }
      if (ch === '"') {
        const next = peekNextNonWs(i + 1);
        const top = stack[stack.length - 1];
        let closesString = false;
        if (!next.ch) {
          closesString = true;
        } else if (expectKey && top === "{") {
          closesString = next.ch === ":";
        } else if (next.ch === "}" || next.ch === "]") {
          closesString = true;
        } else if (next.ch === ",") {
          const afterComma = peekNextNonWs(next.idx + 1);
          if (
            !afterComma.ch ||
            afterComma.ch === "}" ||
            afterComma.ch === "]" ||
            afterComma.ch === '"' ||
            (top === "[" && /[\[{\-0-9tfn]/.test(afterComma.ch))
          ) {
            closesString = true;
          }
        }
        if (closesString) {
          inString = false;
          expectKey = false;
          out += '"';
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === "{") {
      stack.push("{");
      expectKey = true;
      out += ch;
    } else if (ch === "}") {
      out = out.replace(/,\s*$/, "");
      if (stack[stack.length - 1] === "{") stack.pop();
      expectKey = false;
      out += ch;
    } else if (ch === "[") {
      stack.push("[");
      expectKey = false;
      out += ch;
    } else if (ch === "]") {
      out = out.replace(/,\s*$/, "");
      if (stack[stack.length - 1] === "[") stack.pop();
      expectKey = false;
      out += ch;
    } else if (ch === ",") {
      out += ch;
      if (stack[stack.length - 1] === "{") expectKey = true;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else {
      out += ch;
    }
  }

  if (inString) {
    if (escapeNext) out = out.slice(0, -1);
    out += '"';
  }
  out = out.replace(/,\s*$/, "");
  while (stack.length > 0) {
    const top = stack.pop();
    out += top === "{" ? "}" : "]";
  }
  return out;
}

export function safeParseJson(raw: string): any {
  const trimmed = (raw || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  const candidates: string[] = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastErr: any = null;
  for (const cand of candidates) {
    try {
      return JSON.parse(cand);
    } catch (err) {
      lastErr = err;
    }
  }

  // Attempt deterministic repair (unescaped quotes/newlines/backslashes/trailing commas)
  for (const cand of candidates) {
    try {
      const repaired = repairLikelyJson(cand);
      return JSON.parse(repaired);
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    lastErr?.message ? `Invalid JSON response (${lastErr.message})` : "AI response was not valid JSON."
  );
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export function getGeminiClient(overrideApiKey?: string): GoogleGenAI {
  const apiKey = (overrideApiKey || "").trim() || getConfiguredSecret("GEMINI_API_KEY");
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured. Add it in server .env, paste a key in Settings, or switch to IDE Chat Assistant / Local CLI."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
      timeout: 120000,
    },
  });
}

const modelCooldownUntil: Record<string, number> = {};

function makeAbortError(label = "Operation aborted") {
  const err = new Error(label);
  err.name = "AbortError";
  return err;
}

function createLinkedSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  const onExternalAbort = () => controller.abort(makeAbortError());
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(makeAbortError());
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export async function generateGeminiResilient(
  ai: GoogleGenAI,
  preferredModel: string,
  contents: any,
  config: any,
  timeoutMs: number = 65000,
  externalSignal?: AbortSignal
): Promise<{ text: string; modelUsed: string }> {
  const cleanPreferred = (preferredModel || "").trim() || "gemini-4-hydrogen";
  const fallbacks = ["gemini-4-hydrogen", "gemini-3.1-flash-lite"].filter(
    (m) => m !== cleanPreferred
  );
  const baseOrder = [cleanPreferred, ...fallbacks];

  const now = Date.now();
  const activeFirst = baseOrder.filter((m) => (modelCooldownUntil[m] || 0) <= now);
  const cooledDown = baseOrder.filter((m) => (modelCooldownUntil[m] || 0) > now);
  const candidates = [...activeFirst, ...cooledDown];

  let lastError: any = null;

  for (const modelName of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (externalSignal?.aborted) throw makeAbortError();
      try {
        const resp = await withTimeout(
          ai.models.generateContent({
            model: modelName,
            contents,
            config,
          }),
          timeoutMs,
          `Gemini (${modelName})`
        );
        const text = resp.text || "";
        if (!text.trim()) {
          throw new Error(`Model ${modelName} returned empty output.`);
        }
        return { text, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;
        const status = err?.status || err?.code;
        const msg = String(err?.message || "");
        const isRateLimit = status === 429 || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
        const isUnavailableOrTimeout =
          status === 503 ||
          msg.includes("503") ||
          msg.includes("UNAVAILABLE") ||
          msg.includes("high demand") ||
          msg.includes("timed out") ||
          msg.includes("timeout") ||
          msg.includes("ETIMEDOUT");

        console.warn(`Gemini call failed (${modelName}, attempt ${attempt + 1}):`, status, msg.slice(0, 180));

        if (isRateLimit && attempt === 0) {
          await new Promise((r) => setTimeout(r, 2200));
          continue;
        }
        if (isUnavailableOrTimeout) {
          modelCooldownUntil[modelName] = Date.now() + 180_000;
          break;
        }
        if (!isRateLimit) {
          throw err;
        }
      }
    }
  }

  throw lastError || new Error("All Gemini model attempts failed.");
}

async function callOpenAIRaw(
  model: string,
  systemInstruction: string,
  userPrompt: string,
  options?: { apiKey?: string; baseUrl?: string; signal?: AbortSignal; forceJson?: boolean }
): Promise<string> {
  let safeBase =
    validateSafeBaseUrl(options?.baseUrl) ||
    validateSafeBaseUrl(getConfiguredSecret("OPENAI_BASE_URL")) ||
    "";

  let apiKey = (options?.apiKey || "").trim() || getConfiguredSecret("OPENAI_API_KEY");

  if (!safeBase && !apiKey) {
    const ollamaList = await discoverOllamaModels();
    if (ollamaList.length > 0) {
      safeBase = "http://127.0.0.1:11434/v1";
      apiKey = "ollama";
    }
  }

  if (!safeBase) {
    safeBase = "https://api.openai.com/v1";
  }

  const isLocalEndpoint =
    safeBase.includes("127.0.0.1") || safeBase.includes("localhost");

  if (!apiKey && isLocalEndpoint) {
    apiKey = "ollama";
  }

  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not configured. Add it in server .env or paste a key / local Ollama URL in Settings."
    );
  }

  const forceJson = options?.forceJson !== false;
  const endpoint = `${safeBase}/chat/completions`;
  const payloadBase: any = {
    model: (model || "").trim() || "gpt-4o-mini",
    messages: [
      {
        role: "system",
        content: forceJson
          ? systemInstruction + "\n\nReturn ONLY raw valid JSON matching the requested schema."
          : systemInstruction,
      },
      { role: "user", content: userPrompt },
    ],
  };

  const linked = createLinkedSignal(300_000, options?.signal);
  let resp: Response;
  try {
    resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(
        forceJson ? { ...payloadBase, response_format: { type: "json_object" } } : payloadBase
      ),
      signal: linked.signal,
    });

    // Some OpenAI-compatible servers / older models reject response_format: json_object
    if (forceJson && !resp.ok && resp.status === 400 && !options?.signal?.aborted) {
      resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payloadBase),
        signal: linked.signal,
      });
    }
  } finally {
    linked.cleanup();
  }

  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `OpenAI-compatible API error (${resp.status})`);
  }
  return data.choices?.[0]?.message?.content || "";
}

export async function callOpenAIJson(
  model: string,
  systemInstruction: string,
  userPrompt: string,
  options?: { apiKey?: string; baseUrl?: string; signal?: AbortSignal }
): Promise<any> {
  const raw = await callOpenAIRaw(model, systemInstruction, userPrompt, {
    ...options,
    forceJson: true,
  });
  return safeParseJson(raw || "{}");
}

async function callAnthropicRaw(
  model: string,
  systemInstruction: string,
  userPrompt: string,
  options?: { apiKey?: string; signal?: AbortSignal; forceJson?: boolean }
): Promise<string> {
  const apiKey = (options?.apiKey || "").trim() || getConfiguredSecret("ANTHROPIC_API_KEY");
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is not configured. Add it in server .env or paste a key in Settings."
    );
  }
  const forceJson = options?.forceJson !== false;
  const linked = createLinkedSignal(300_000, options?.signal);
  let resp: Response;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: (model || "").trim() || "claude-3-5-sonnet-latest",
        max_tokens: 16384,
        system: forceJson
          ? systemInstruction +
            "\n\nReturn ONLY raw valid JSON matching the schema without markdown fences."
          : systemInstruction,
        messages: [{ role: "user", content: userPrompt }],
      }),
      signal: linked.signal,
    });
  } finally {
    linked.cleanup();
  }
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Anthropic API error (${resp.status})`);
  }
  return data.content?.[0]?.text || "";
}

export async function callAnthropicJson(
  model: string,
  systemInstruction: string,
  userPrompt: string,
  options?: { apiKey?: string; signal?: AbortSignal }
): Promise<any> {
  const raw = await callAnthropicRaw(model, systemInstruction, userPrompt, {
    ...options,
    forceJson: true,
  });
  return safeParseJson(raw || "{}");
}

// --- Local IDE / Agent CLI Detection & Execution ---

async function checkCliInstalled(cmd: string, args: string[] = ["--version"]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: os.tmpdir(),
      stdio: "ignore",
      shell: process.platform === "win32" && !path.isAbsolute(cmd),
      windowsHide: true,
    });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

async function resolveAgyExecutable(): Promise<string | null> {
  const candidates: string[] = ["agy"];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.unshift(path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"));
  } else {
    candidates.unshift(path.join(os.homedir(), ".local", "bin", "agy"));
  }
  for (const cand of candidates) {
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue;
    if (await checkCliInstalled(cand, ["help"])) {
      return cand;
    }
  }
  return null;
}

function readCodexCachedModels(): DiscoveredModelOption[] {
  try {
    const cachePath = path.join(os.homedir(), ".codex", "models_cache.json");
    if (!fs.existsSync(cachePath)) return [];
    const data = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
    const rows = Array.isArray(data.models) ? data.models : [];
    const usable = rows
      .map((m: any) => String(m?.slug || "").trim())
      .filter((s: string) => s && s !== "codex-auto-review" && s !== "gpt-reserve");
    return usable.slice(0, 6).map((slug: string) => ({
      id: `codex::${slug}`,
      label: `Codex CLI (${slug})`,
      description: `Runs local Codex CLI with model ${slug}.`,
    }));
  } catch {
    return [];
  }
}

let cachedAgyModels: { at: number; models: DiscoveredModelOption[] } | null = null;

async function discoverAgyModels(agyExe: string, forceRefresh = false): Promise<DiscoveredModelOption[]> {
  if (!forceRefresh && cachedAgyModels && Date.now() - cachedAgyModels.at < 300_000) {
    return cachedAgyModels.models;
  }
  const fallback: DiscoveredModelOption[] = [
    {
      id: "agy::gemini-4-hydrogen-medium",
      label: "Antigravity CLI (Gemini 4 Hydrogen Medium)",
      description: "Uses signed-in Antigravity CLI session (balanced).",
    },
    {
      id: "agy::gemini-4-hydrogen-high",
      label: "Antigravity CLI (Gemini 4 Hydrogen High)",
      description: "Uses signed-in Antigravity CLI session (high reasoning).",
    },
    {
      id: "agy::gemini-4-hydrogen-xhigh",
      label: "Antigravity CLI (Gemini 4 Hydrogen XHigh)",
      description: "Uses signed-in Antigravity CLI session (deepest synthesis).",
    },
    {
      id: "agy::gemini-4-hydrogen-low",
      label: "Antigravity CLI (Gemini 4 Hydrogen Low)",
      description: "Uses signed-in Antigravity CLI session (fastest).",
    },
  ];

  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(agyExe, ["models"], {
        cwd: os.tmpdir(),
        stdio: ["ignore", "pipe", "ignore"],
        shell: process.platform === "win32" && !path.isAbsolute(agyExe),
        windowsHide: true,
      });
      let stdout = "";
      const t = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        reject(new Error("timeout"));
      }, 15_000);
      child.stdout?.on("data", (d) => (stdout += d.toString()));
      child.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
      child.on("exit", (c) => {
        clearTimeout(t);
        if (c === 0) resolve(stdout);
        else reject(new Error(`exit ${c}`));
      });
    });

    const parsed: DiscoveredModelOption[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^([a-zA-Z0-9._-]+)\t+(.+)$/);
      if (m) {
        parsed.push({
          id: `agy::${m[1]}`,
          label: `Antigravity CLI (${m[2].trim()})`,
          description: "Uses your authenticated Antigravity IDE/CLI session.",
        });
      }
    }
    if (parsed.length > 0) {
      cachedAgyModels = { at: Date.now(), models: parsed };
      return parsed;
    }
  } catch {
    // Use fallback list
  }

  cachedAgyModels = { at: Date.now(), models: fallback };
  return fallback;
}

let cachedClis: {
  checkedAt: number;
  clis: { agyExe: string | null; claude: boolean; codex: boolean; gemini: boolean };
} | null = null;

function isGeminiCliConfigured(): boolean {
  if ((process.env.GEMINI_API_KEY || "").trim()) return true;
  const geminiDir = path.join(os.homedir(), ".gemini");
  if (
    fs.existsSync(path.join(geminiDir, "oauth_creds.json")) ||
    fs.existsSync(path.join(geminiDir, "google_accounts.json"))
  ) {
    return true;
  }
  const settingsPath = path.join(geminiDir, "settings.json");
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
      if (settings?.security?.auth?.selectedType || settings?.selectedAuthType) {
        return true;
      }
    } catch {
      // ignore invalid settings.json
    }
  }
  return false;
}

export async function detectLocalClis(forceRefresh = false) {
  if (!forceRefresh && cachedClis && Date.now() - cachedClis.checkedAt < 60_000) {
    return cachedClis.clis;
  }
  const [agyExe, claude, codex, gemini] = await Promise.all([
    resolveAgyExecutable(),
    checkCliInstalled("claude"),
    checkCliInstalled("codex"),
    checkCliInstalled("gemini"),
  ]);
  const clis = { agyExe, claude, codex, gemini };
  cachedClis = { checkedAt: Date.now(), clis };
  return clis;
}

const CLI_TIMEOUT_MS = 420_000;

async function runAgyOnceRaw(
  agyExe: string,
  targetModel: string,
  fullPrompt: string,
  signal?: AbortSignal
): Promise<{ text: string; modelUsed: string }> {
  if (signal?.aborted) throw makeAbortError();
  const ndjsonOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      agyExe,
      [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--model",
        targetModel,
        "-p=",
      ],
      {
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
        shell: process.platform === "win32" && !path.isAbsolute(agyExe),
        windowsHide: true,
      }
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(makeAbortError());
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          new Error(`Antigravity CLI (${targetModel}) timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s.`)
        );
      }
    }, CLI_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to launch agy: ${err.message}`));
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim() || `agy exited with code ${code}`));
      }
      return resolve(stdout);
    });

    child.stdin?.write(
      JSON.stringify({ event: "user", message: { role: "user", content: fullPrompt } }) + "\n",
      "utf-8"
    );
    child.stdin?.end();
  });

  let responseText = "";
  let agyError = "";
  for (const line of ndjsonOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.event === "result" && ev.result) {
        if (ev.result.status === "ERROR") {
          agyError = ev.result.error || "Antigravity CLI returned an error";
        } else if (typeof ev.result.response === "string") {
          responseText = ev.result.response;
        }
      }
    } catch {
      // ignore non-JSON line
    }
  }
  if (agyError && !responseText.trim()) {
    throw new Error(agyError);
  }
  return { text: responseText || ndjsonOut, modelUsed: `agy:${targetModel}` };
}

async function callLocalCliRaw(
  modelId: string,
  fullPrompt: string,
  signal?: AbortSignal
): Promise<{ text: string; modelUsed: string }> {
  if (signal?.aborted) throw makeAbortError();
  const [tool, variant = "default"] = (modelId || "agy::gemini-4-hydrogen-medium").split("::");

  if (tool === "agy") {
    const clis = await detectLocalClis();
    const agyExe = clis.agyExe;
    if (!agyExe) {
      throw new Error("Antigravity CLI (agy) is not installed on this machine.");
    }
    const targetModel = variant && variant !== "default" ? variant : "gemini-4-hydrogen-medium";
    try {
      return await runAgyOnceRaw(agyExe, targetModel, fullPrompt, signal);
    } catch (err: any) {
      if (signal?.aborted || err?.name === "AbortError") throw err;
      if (String(err?.message || "").includes("is not recognized as a known model")) {
        // agy occasionally hits transient model registry warm-up; retry once
        await new Promise((r) => setTimeout(r, 1500));
        return await runAgyOnceRaw(agyExe, targetModel, fullPrompt, signal);
      }
      throw err;
    }
  }

  let cmd = "";
  let args: string[] = [];
  let codexOutFile: string | null = null;

  if (tool === "claude") {
    cmd = "claude";
    args = [
      "-p",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--strict-mcp-config",
    ];
    if (variant && variant !== "default") {
      args.push("--model", variant);
    }
  } else if (tool === "codex") {
    cmd = "codex";
    codexOutFile = path.join(os.tmpdir(), `codex_out_${crypto.randomBytes(6).toString("hex")}.txt`);
    args = [
      "exec",
      "--skip-git-repo-check",
      "-c",
      "approval_policy=never",
      "-c",
      "model_reasoning_effort=medium",
      "-o",
      codexOutFile,
    ];
    const codexModel =
      variant && variant !== "default"
        ? variant
        : readCodexCachedModels()[0]?.id.split("::")[1] || "gpt-5.6-luna";
    args.push("-m", codexModel);
    args.push("-");
  } else if (tool === "gemini-cli") {
    cmd = "gemini";
    // Single-token -p avoids Windows shell: true whitespace splitting into positional args
    args = ["-p", "Execute"];
    if (variant && variant !== "default") {
      args.push("-m", variant);
    }
  } else {
    throw new Error(`Unsupported local CLI engine: ${tool}`);
  }

  try {
    const { output, stderr: cliStderr, exitCode } = await new Promise<{
      output: string;
      stderr: string;
      exitCode: number | null;
    }>((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
        shell: process.platform === "win32",
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {}
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeAbortError());
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        if (!settled) {
          settled = true;
          cleanup();
          reject(
            new Error(`Local CLI (${modelId}) timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s.`)
          );
        }
      }, CLI_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (d) => {
        stdout += d.toString();
      });
      child.stderr?.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Failed to launch ${cmd}: ${err.message}`));
      });
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (codexOutFile && fs.existsSync(codexOutFile)) {
          const msg = fs.readFileSync(codexOutFile, "utf-8").trim();
          if (msg) return resolve({ output: msg, stderr, exitCode: code });
        }
        if (code !== 0 && !stdout.trim()) {
          return reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
        }
        return resolve({ output: stdout, stderr, exitCode: code });
      });

      child.stdin?.write(fullPrompt, "utf-8");
      child.stdin?.end();
    });

    const cleanOut = output.trim();
    const cleanErr = cliStderr.trim();
    if ((exitCode !== 0 && !cleanOut) || /^API Error:/i.test(cleanOut)) {
      const detail = (cleanOut || cleanErr || `${cmd} exited with code ${exitCode}`).slice(0, 500);
      throw new Error(`${cmd} (${modelId}) failed: ${detail}`);
    }
    if (exitCode !== 0) {
      // If JSON parses cleanly despite exit code, allow downstream caller to inspect; otherwise throw clear CLI detail
      try {
        safeParseJson(output);
      } catch {
        const detail = (cleanOut || cleanErr || `${cmd} exited with code ${exitCode}`).slice(0, 500);
        throw new Error(`${cmd} (${modelId}) failed: ${detail}`);
      }
    }
    return { text: output, modelUsed: `local-cli:${modelId}` };
  } finally {
    if (codexOutFile && fs.existsSync(codexOutFile)) {
      try {
        fs.unlinkSync(codexOutFile);
      } catch {}
    }
  }
}

export async function callLocalCliJson(
  modelId: string,
  systemInstruction: string,
  userPrompt: string,
  signal?: AbortSignal
): Promise<{ parsed: any; modelUsed: string }> {
  const fullPrompt = `${systemInstruction}

Return ONLY raw valid JSON matching the schema without markdown fences or commentary.

${userPrompt}`;

  const first = await callLocalCliRaw(modelId, fullPrompt, signal);
  try {
    return { parsed: safeParseJson(first.text), modelUsed: first.modelUsed };
  } catch (firstErr: any) {
    if (signal?.aborted || firstErr?.name === "AbortError") throw firstErr;
    // Retry once cleanly with strict JSON escaping reminder if output was malformed
    const retryPrompt = `${fullPrompt}

CRITICAL JSON FORMAT REMINDER: Ensure the response is strictly valid JSON. Escape every inner double-quote inside text as \\" and every line break inside strings as \\n.`;
    const second = await callLocalCliRaw(modelId, retryPrompt, signal);
    return { parsed: safeParseJson(second.text), modelUsed: second.modelUsed };
  }
}

export async function callExternalProviderText(
  provider: string,
  model: string,
  systemInstruction: string,
  userPrompt: string,
  runtimeConfig?: RuntimeAIConfigServer,
  signal?: AbortSignal
): Promise<{ text: string; modelUsed: string } | null> {
  if (provider === "openai") {
    const text = await callOpenAIRaw(model, systemInstruction, userPrompt, {
      apiKey: runtimeConfig?.openaiApiKey,
      baseUrl: runtimeConfig?.openaiBaseUrl,
      signal,
      forceJson: false,
    });
    return { text, modelUsed: model };
  }
  if (provider === "anthropic") {
    const text = await callAnthropicRaw(model, systemInstruction, userPrompt, {
      apiKey: runtimeConfig?.anthropicApiKey,
      signal,
      forceJson: false,
    });
    return { text, modelUsed: model };
  }
  if (provider === "local-cli") {
    const fullPrompt = `${systemInstruction}

${userPrompt}`;
    return await callLocalCliRaw(model, fullPrompt, signal);
  }
  return null;
}

// --- Dynamic Model Discovery ---

const DEFAULT_GEMINI_MODELS: DiscoveredModelOption[] = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen (Recommended)",
    description: "Fast, accurate synthesis & structured summarization.",
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    description: "Ultra-fast, lightweight model for large playlists.",
  },
  {
    id: "gemini-2.5-flash",
    label: "Gemini 2.5 Flash",
    description: "Balanced speed & strong reasoning.",
  },
  {
    id: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    description: "Deep analytical synthesis.",
  },
];

const DEFAULT_OPENAI_MODELS: DiscoveredModelOption[] = [
  { id: "gpt-4o-mini", label: "GPT-4o Mini", description: "Fast & cost-efficient." },
  { id: "gpt-4o", label: "GPT-4o", description: "High-depth synthesis." },
  { id: "gpt-4.1-mini", label: "GPT-4.1 Mini", description: "Fast instruction following." },
  { id: "gpt-4.1", label: "GPT-4.1", description: "Detailed structured synthesis." },
];

const DEFAULT_ANTHROPIC_MODELS: DiscoveredModelOption[] = [
  { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4", description: "Latest balanced Claude model." },
  { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet", description: "High-depth reasoning & prose." },
  { id: "claude-3-5-sonnet-latest", label: "Claude 3.5 Sonnet", description: "Detailed editorial prose." },
  { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku", description: "Fast summarization." },
];

const discoveryCache = new Map<string, { at: number; models: DiscoveredModelOption[] }>();

async function discoverGeminiModels(apiKey: string): Promise<DiscoveredModelOption[]> {
  const cacheKey = `gemini:${apiKey.slice(-6)}`;
  const hit = discoveryCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 300_000) return hit.models;

  const merged = new Map<string, DiscoveredModelOption>();
  for (const m of DEFAULT_GEMINI_MODELS) merged.set(m.id, m);

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=50&key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (resp.ok) {
      const data = await resp.json();
      for (const item of data.models || []) {
        const methods: string[] = item.supportedGenerationMethods || [];
        if (!methods.includes("generateContent")) continue;
        const id = String(item.name || "").replace(/^models\//, "");
        if (!id || id.includes("embedding") || id.includes("tts") || id.includes("imagen")) continue;
        if (!merged.has(id)) {
          merged.set(id, {
            id,
            label: item.displayName || id,
            description: (item.description || "Google Gemini model").slice(0, 90),
          });
        }
      }
    }
  } catch {
    // Keep defaults silently if network discovery fails
  }

  const list = Array.from(merged.values());
  discoveryCache.set(cacheKey, { at: Date.now(), models: list });
  return list;
}

async function discoverOllamaModels(): Promise<DiscoveredModelOption[]> {
  try {
    const resp = await fetch("http://127.0.0.1:11434/api/tags", {
      signal: AbortSignal.timeout(1200),
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.models || []).map((m: any) => ({
      id: m.name,
      label: `Ollama: ${m.name}`,
      description: "Local Ollama open-weight model",
    }));
  } catch {
    return [];
  }
}

async function discoverOpenAIModels(
  apiKey: string,
  baseUrl?: string
): Promise<DiscoveredModelOption[]> {
  const safeBase =
    validateSafeBaseUrl(baseUrl) ||
    validateSafeBaseUrl(getConfiguredSecret("OPENAI_BASE_URL")) ||
    "https://api.openai.com/v1";

  const cacheKey = `openai:${safeBase}:${apiKey.slice(-6)}`;
  const hit = discoveryCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 300_000) return hit.models;

  const isCustomOrLocal = safeBase !== "https://api.openai.com/v1";
  const merged = new Map<string, DiscoveredModelOption>();
  if (!isCustomOrLocal) {
    for (const m of DEFAULT_OPENAI_MODELS) merged.set(m.id, m);
  }

  try {
    const resp = await fetch(`${safeBase}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(3500),
    });
    if (resp.ok) {
      const data = await resp.json();
      const rows = Array.isArray(data.data) ? data.data : [];
      for (const item of rows.slice(0, 40)) {
        const id = String(item.id || "").trim();
        if (!id) continue;
        if (!isCustomOrLocal && !/^(gpt-|o1|o3|o4|chatgpt-)/i.test(id)) continue;
        if (!merged.has(id)) {
          merged.set(id, {
            id,
            label: id,
            description: isCustomOrLocal ? `Model from ${new URL(safeBase).host}` : "OpenAI model",
          });
        }
      }
    }
  } catch {
    // Fallback to defaults if probe fails
  }

  if (merged.size === 0) {
    for (const m of DEFAULT_OPENAI_MODELS) merged.set(m.id, m);
  }

  const list = Array.from(merged.values());
  discoveryCache.set(cacheKey, { at: Date.now(), models: list });
  return list;
}

export async function buildDynamicAIConfig(
  runtimeConfig?: RuntimeAIConfigServer,
  forceRefresh = false
): Promise<{ hasYouTubeApiKey: boolean; providers: AIProviderOptionServer[] }> {
  const serverGemini = getConfiguredSecret("GEMINI_API_KEY");
  const runtimeGemini = (runtimeConfig?.geminiApiKey || "").trim();
  const effectiveGeminiKey = runtimeGemini || serverGemini;

  const serverOpenAI = getConfiguredSecret("OPENAI_API_KEY");
  const runtimeOpenAI = (runtimeConfig?.openaiApiKey || "").trim();
  const effectiveOpenAIKey = runtimeOpenAI || serverOpenAI;
  const effectiveBaseUrl =
    validateSafeBaseUrl(runtimeConfig?.openaiBaseUrl) ||
    validateSafeBaseUrl(getConfiguredSecret("OPENAI_BASE_URL")) ||
    "";

  const serverAnthropic = getConfiguredSecret("ANTHROPIC_API_KEY");
  const runtimeAnthropic = (runtimeConfig?.anthropicApiKey || "").trim();
  const effectiveAnthropicKey = runtimeAnthropic || serverAnthropic;

  const [geminiModels, localClis, ollamaModels] = await Promise.all([
    effectiveGeminiKey
      ? discoverGeminiModels(effectiveGeminiKey)
      : Promise.resolve(DEFAULT_GEMINI_MODELS),
    detectLocalClis(forceRefresh),
    !effectiveOpenAIKey && !effectiveBaseUrl
      ? discoverOllamaModels()
      : Promise.resolve([]),
  ]);

  let openAIModels: DiscoveredModelOption[] = DEFAULT_OPENAI_MODELS;
  let openAIAvailable = Boolean(effectiveOpenAIKey || effectiveBaseUrl);
  let openAISource: AIProviderOptionServer["source"] = runtimeOpenAI
    ? "runtime-key"
    : "server-env";

  if (openAIAvailable) {
    openAIModels = await discoverOpenAIModels(
      effectiveOpenAIKey || "local",
      effectiveBaseUrl || undefined
    );
  } else if (ollamaModels.length > 0) {
    openAIAvailable = true;
    openAIModels = ollamaModels;
    openAISource = "local-ollama";
  }

  const cliModels: DiscoveredModelOption[] = [];
  if (localClis.agyExe) {
    const agyModels = await discoverAgyModels(localClis.agyExe, forceRefresh);
    cliModels.push(...agyModels);
  }
  if (localClis.codex) {
    const codexCached = readCodexCachedModels();
    if (codexCached.length > 0) {
      cliModels.push(...codexCached);
    } else {
      cliModels.push({
        id: "codex::gpt-5.6-luna",
        label: "Codex CLI (gpt-5.6-luna)",
        description: "Runs local OpenAI Codex CLI non-interactively.",
      });
    }
  }
  if (localClis.claude) {
    cliModels.push(
      {
        id: "claude::sonnet",
        label: "Claude Code CLI (Sonnet)",
        description: "Runs local `claude -p` CLI non-interactively.",
      },
      {
        id: "claude::opus",
        label: "Claude Code CLI (Opus)",
        description: "Runs local `claude -p --model opus` CLI.",
      },
      {
        id: "claude::haiku",
        label: "Claude Code CLI (Haiku)",
        description: "Fast local `claude -p --model haiku` CLI.",
      }
    );
  }
  const geminiCliReady = localClis.gemini && isGeminiCliConfigured();
  if (geminiCliReady) {
    cliModels.push({
      id: "gemini-cli::default",
      label: "Gemini CLI (`gemini -p`)",
      description: "Runs local Gemini CLI non-interactively.",
    });
  }

  const cliHintSuffix =
    localClis.gemini && !geminiCliReady
      ? " (Gemini CLI detected on PATH — run `gemini` in a terminal to sign in and enable it.)"
      : "";

  const providers: AIProviderOptionServer[] = [
    {
      id: "gemini",
      label: runtimeGemini
        ? "Google Gemini (Runtime Key / AI Studio)"
        : serverGemini
        ? "Google Gemini (Server Env)"
        : "Google Gemini / AI Studio",
      description: effectiveGeminiKey
        ? "Dynamically lists Gemini models via API key."
        : "Add GEMINI_API_KEY in .env or paste a Google AI Studio key in Settings.",
      available: Boolean(effectiveGeminiKey),
      source: runtimeGemini ? "runtime-key" : "server-env",
      models: geminiModels,
    },
    {
      id: "openai",
      label:
        openAISource === "local-ollama"
          ? "OpenAI-Compatible (Local Ollama Detected)"
          : effectiveBaseUrl
          ? `OpenAI-Compatible (${new URL(effectiveBaseUrl).host})`
          : runtimeOpenAI
          ? "OpenAI (Runtime Key)"
          : "OpenAI / OpenAI-Compatible",
      description:
        openAISource === "local-ollama"
          ? "Local Ollama detected at http://127.0.0.1:11434."
          : openAIAvailable
          ? "Supports OpenAI, OpenRouter, Groq, Ollama, or LM Studio."
          : "Add OPENAI_API_KEY in .env, paste a key/Base URL in Settings, or run local Ollama.",
      available: openAIAvailable,
      source: openAISource,
      models: openAIModels,
    },
    {
      id: "anthropic",
      label: runtimeAnthropic
        ? "Anthropic Claude (Runtime Key)"
        : "Anthropic Claude",
      description: effectiveAnthropicKey
        ? "Uses configured Anthropic API key."
        : "Add ANTHROPIC_API_KEY in .env or paste a key in Settings.",
      available: Boolean(effectiveAnthropicKey),
      source: runtimeAnthropic ? "runtime-key" : "server-env",
      models: DEFAULT_ANTHROPIC_MODELS,
    },
    {
      id: "local-cli",
      label:
        cliModels.length > 0
          ? "Local IDE / Agent CLI (Auto-Detected)"
          : "Local IDE / Agent CLI (Not Detected)",
      description:
        cliModels.length > 0
          ? `Runs installed & signed-in local CLI tools directly using your local IDE/CLI logins.${cliHintSuffix}`
          : localClis.gemini
          ? "Gemini CLI is installed on PATH — run `gemini` in a terminal to sign in, or install `agy`, `codex`, or `claude`."
          : "Install Antigravity (`agy`), Codex (`codex`), Claude Code (`claude`), or Gemini CLI (`gemini`) locally to enable.",
      available: cliModels.length > 0,
      source: "local-cli",
      models:
        cliModels.length > 0
          ? cliModels
          : [
              {
                id: "claude::sonnet",
                label: "Claude Code / Codex / Gemini CLI",
                description: "No supported CLI detected on PATH.",
              },
            ],
    },
    {
      id: "ide-assistant",
      label: "IDE Chat Assistant (Zero-Token Prompt Mode)",
      description:
        "Download .txt prompts or copy ready-made prompts for Antigravity, Codex, Google AI Studio, ChatGPT, or Claude.",
      available: true,
      source: "built-in",
      models: [
        {
          id: "ide-chat",
          label: "Antigravity / Codex / AI Studio Chat",
          description: "Zero-token workflow: download prompt .txt files and paste JSON/Markdown back.",
        },
      ],
    },
  ];

  return {
    hasYouTubeApiKey: Boolean(getConfiguredSecret("YOUTUBE_API_KEY")),
    providers,
  };
}

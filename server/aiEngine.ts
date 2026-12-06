import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import type { Request, Response } from "express";

export type ConnectionMode = "api_key" | "acp";
export type ApiProvider = "google" | "nvidia" | "openai_compatible";
export type ReasoningLevel = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh";

export const MAX_API_KEY_RPM = 30;

export type ModelSettings = {
  modelId: string;
  reasoningLevel: ReasoningLevel;
  rpm: number;
  rpd: number;
  tpm: number;
  tpd: number;
  maxOutputTokens: number;
  temperature: number | null;
};

export type AcpSettings = {
  endpointUrl: string;
  protocol: "jsonrpc" | "rest";
  agentId: string;
  modelId: string;
  customHeaders?: Record<string, string>;
};

export type PublicAiConfig = {
  connectionMode: ConnectionMode;
  apiProvider: ApiProvider;
  customBaseUrl: string;
  secrets: {
    google: { configured: boolean; masked: string };
    nvidia: { configured: boolean; masked: string };
    openai_compatible: { configured: boolean; masked: string };
    acp: { configured: boolean; masked: string };
  };
  modelSettings: ModelSettings;
  acpSettings: AcpSettings;
};

export type DiscoveredModel = {
  id: string;
  displayName: string;
  description?: string;
  ownedBy?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportsThinking?: boolean;
};

export type UsageSnapshot = {
  day: string;
  rpmUsed: number;
  rpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
  tpmUsed: number;
  tpmLimit: number;
  tpdUsed: number;
  tpdLimit: number;
  lastUpdated: number;
};

type StoredVaultData = {
  connectionMode: ConnectionMode;
  apiProvider: ApiProvider;
  customBaseUrl: string;
  rawSecrets: {
    google: string;
    nvidia: string;
    openai_compatible: string;
    acp: string;
  };
  modelSettings: ModelSettings;
  acpSettings: AcpSettings;
  githubOAuth?: {
    clientId: string;
    clientSecret: string;
  };
};

type ChatMessageInput = {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
};

const VAULT_FILE = path.join(os.tmpdir(), "ergo-harness-ai-vault.enc");

function getVaultCipherKey(): Buffer {
  const material =
    process.env.VAULT_SECRET?.trim() ||
    `${process.env.APP_URL || "ergo-harness"}:${os.hostname()}:${process.cwd()}`;
  return crypto.scryptSync(material, "ergo-harness-vault-salt-v1", 32);
}

function defaultVaultData(): StoredVaultData {
  return {
    connectionMode: "api_key",
    apiProvider: "google",
    customBaseUrl: "https://api.openai.com/v1",
    rawSecrets: {
      google: "",
      nvidia: "",
      openai_compatible: "",
      acp: "",
    },
    modelSettings: {
      modelId: "",
      reasoningLevel: "auto",
      rpm: 30,
      rpd: 1500,
      tpm: 250000,
      tpd: 1000000,
      maxOutputTokens: 8192,
      temperature: null,
    },
    acpSettings: {
      endpointUrl: "",
      protocol: "jsonrpc",
      agentId: "default",
      modelId: "",
    },
    githubOAuth: {
      clientId: "",
      clientSecret: "",
    },
  };
}

function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`;
}

function encryptVault(data: StoredVaultData): string {
  const iv = crypto.randomBytes(12);
  const key = getVaultCipherKey();
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

function decryptVault(raw: string): StoredVaultData | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1) return null;
    const key = getVaultCipherKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parsed.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "base64")),
      decipher.final(),
    ]);
    const data = JSON.parse(decrypted.toString("utf8"));
    const def = defaultVaultData();
    return {
      ...def,
      ...data,
      rawSecrets: { ...def.rawSecrets, ...(data.rawSecrets || {}) },
      modelSettings: clampModelSettings({ ...def.modelSettings, ...(data.modelSettings || {}) }, data.connectionMode || def.connectionMode),
      acpSettings: { ...def.acpSettings, ...(data.acpSettings || {}) },
      githubOAuth: {
        clientId: typeof data.githubOAuth?.clientId === "string" ? data.githubOAuth.clientId : "",
        clientSecret: typeof data.githubOAuth?.clientSecret === "string" ? data.githubOAuth.clientSecret : "",
      },
    };
  } catch {
    return null;
  }
}

export function clampModelSettings(
  input: Partial<ModelSettings>,
  connectionMode: ConnectionMode = "api_key"
): ModelSettings {
  const validReasoning: ReasoningLevel[] = ["auto", "minimal", "low", "medium", "high", "xhigh"];
  const rawRpm = Number(input.rpm);
  const clampedRpm =
    connectionMode === "api_key"
      ? Math.min(MAX_API_KEY_RPM, Math.max(1, Number.isFinite(rawRpm) ? Math.round(rawRpm) : MAX_API_KEY_RPM))
      : Math.min(120, Math.max(1, Number.isFinite(rawRpm) ? Math.round(rawRpm) : MAX_API_KEY_RPM));

  const rawRpd = Number(input.rpd);
  const rawTpm = Number(input.tpm);
  const rawTpd = Number(input.tpd);
  const rawMaxOut = Number(input.maxOutputTokens);
  const rawTemp = input.temperature === null || input.temperature === undefined || input.temperature === ("" as any)
    ? null
    : Number(input.temperature);

  return {
    modelId: typeof input.modelId === "string" ? input.modelId.trim().slice(0, 200) : "",
    reasoningLevel: validReasoning.includes(input.reasoningLevel as ReasoningLevel)
      ? (input.reasoningLevel as ReasoningLevel)
      : "auto",
    rpm: clampedRpm,
    rpd: Math.min(1_000_000, Math.max(1, Number.isFinite(rawRpd) ? Math.round(rawRpd) : 1500)),
    tpm: Math.min(50_000_000, Math.max(500, Number.isFinite(rawTpm) ? Math.round(rawTpm) : 250000)),
    tpd: Math.min(500_000_000, Math.max(1000, Number.isFinite(rawTpd) ? Math.round(rawTpd) : 1000000)),
    maxOutputTokens: Math.min(131072, Math.max(128, Number.isFinite(rawMaxOut) ? Math.round(rawMaxOut) : 8192)),
    temperature: rawTemp !== null && Number.isFinite(rawTemp) ? Math.min(2, Math.max(0, rawTemp)) : null,
  };
}

class AiVaultStore {
  private data: StoredVaultData;

  constructor() {
    this.data = this.loadFromDisk();
  }

  private loadFromDisk(): StoredVaultData {
    try {
      if (fs.existsSync(VAULT_FILE)) {
        const content = fs.readFileSync(VAULT_FILE, "utf8");
        const decoded = decryptVault(content);
        if (decoded) return decoded;
      }
    } catch {
      // ignore read errors
    }
    return defaultVaultData();
  }

  private saveToDisk() {
    try {
      fs.writeFileSync(VAULT_FILE, encryptVault(this.data), { encoding: "utf8", mode: 0o600 });
    } catch {
      // ignore disk errors while keeping in-memory state intact
    }
  }

  getInternal(): StoredVaultData {
    return this.data;
  }

  getPublic(): PublicAiConfig {
    return {
      connectionMode: this.data.connectionMode,
      apiProvider: this.data.apiProvider,
      customBaseUrl: this.data.customBaseUrl,
      secrets: {
        google: {
          configured: Boolean(this.data.rawSecrets.google),
          masked: maskSecret(this.data.rawSecrets.google),
        },
        nvidia: {
          configured: Boolean(this.data.rawSecrets.nvidia),
          masked: maskSecret(this.data.rawSecrets.nvidia),
        },
        openai_compatible: {
          configured: Boolean(this.data.rawSecrets.openai_compatible),
          masked: maskSecret(this.data.rawSecrets.openai_compatible),
        },
        acp: {
          configured: Boolean(this.data.rawSecrets.acp),
          masked: maskSecret(this.data.rawSecrets.acp),
        },
      },
      modelSettings: clampModelSettings(this.data.modelSettings, this.data.connectionMode),
      acpSettings: { ...this.data.acpSettings },
    };
  }

  updateConfig(patch: {
    connectionMode?: ConnectionMode;
    apiProvider?: ApiProvider;
    customBaseUrl?: string;
    modelSettings?: Partial<ModelSettings>;
    acpSettings?: Partial<AcpSettings>;
  }) {
    if (patch.connectionMode === "api_key" || patch.connectionMode === "acp") {
      this.data.connectionMode = patch.connectionMode;
    }
    if (
      patch.apiProvider === "google" ||
      patch.apiProvider === "nvidia" ||
      patch.apiProvider === "openai_compatible"
    ) {
      this.data.apiProvider = patch.apiProvider;
    }
    if (typeof patch.customBaseUrl === "string") {
      this.data.customBaseUrl = patch.customBaseUrl.trim().replace(/\/+$/, "");
    }
    if (patch.modelSettings) {
      this.data.modelSettings = clampModelSettings(
        { ...this.data.modelSettings, ...patch.modelSettings },
        this.data.connectionMode
      );
    } else {
      this.data.modelSettings = clampModelSettings(this.data.modelSettings, this.data.connectionMode);
    }
    if (patch.acpSettings) {
      this.data.acpSettings = {
        ...this.data.acpSettings,
        endpointUrl:
          typeof patch.acpSettings.endpointUrl === "string"
            ? patch.acpSettings.endpointUrl.trim().replace(/\/+$/, "")
            : this.data.acpSettings.endpointUrl,
        protocol:
          patch.acpSettings.protocol === "rest" || patch.acpSettings.protocol === "jsonrpc"
            ? patch.acpSettings.protocol
            : this.data.acpSettings.protocol,
        agentId:
          typeof patch.acpSettings.agentId === "string"
            ? patch.acpSettings.agentId.trim().slice(0, 120)
            : this.data.acpSettings.agentId,
        modelId:
          typeof patch.acpSettings.modelId === "string"
            ? patch.acpSettings.modelId.trim().slice(0, 200)
            : this.data.acpSettings.modelId,
      };
    }
    this.saveToDisk();
    return this.getPublic();
  }

  setSecret(target: keyof StoredVaultData["rawSecrets"], secretValue: string) {
    this.data.rawSecrets[target] = secretValue.trim();
    if (target === "acp") {
      this.data.connectionMode = "acp";
    } else {
      this.data.connectionMode = "api_key";
      this.data.apiProvider = target;
    }
    this.saveToDisk();
    return this.getPublic();
  }

  clearSecret(target: keyof StoredVaultData["rawSecrets"]) {
    this.data.rawSecrets[target] = "";
    this.saveToDisk();
    return this.getPublic();
  }

  getGitHubOAuthConfig(): {
    clientId: string;
    clientSecret: string;
    source: "env" | "vault" | "none";
    configured: boolean;
    clientIdMasked: string;
  } {
    const envId = process.env.GITHUB_CLIENT_ID?.trim() || "";
    const envSecret = process.env.GITHUB_CLIENT_SECRET?.trim() || "";
    if (envId && envSecret) {
      return {
        clientId: envId,
        clientSecret: envSecret,
        source: "env",
        configured: true,
        clientIdMasked: maskSecret(envId),
      };
    }
    const vaultId = this.data.githubOAuth?.clientId?.trim() || "";
    const vaultSecret = this.data.githubOAuth?.clientSecret?.trim() || "";
    if (vaultId && vaultSecret) {
      return {
        clientId: vaultId,
        clientSecret: vaultSecret,
        source: "vault",
        configured: true,
        clientIdMasked: maskSecret(vaultId),
      };
    }
    return {
      clientId: vaultId || envId,
      clientSecret: vaultSecret || envSecret,
      source: "none",
      configured: false,
      clientIdMasked: vaultId || envId ? maskSecret(vaultId || envId) : "",
    };
  }

  setGitHubOAuthConfig(clientId: string, clientSecret: string) {
    this.data.githubOAuth = {
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
    };
    this.saveToDisk();
    return this.getGitHubOAuthConfig();
  }

  clearGitHubOAuthConfig() {
    this.data.githubOAuth = { clientId: "", clientSecret: "" };
    this.saveToDisk();
    return this.getGitHubOAuthConfig();
  }
}

class RollingRateLimiter {
  private reqTimestamps: number[] = [];
  private tokenEvents: Array<{ ts: number; tokens: number }> = [];
  private currentDay = new Date().toISOString().slice(0, 10);
  private dailyRequests = 0;
  private dailyTokens = 0;

  private rolloverIfNeeded() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.currentDay) {
      this.currentDay = today;
      this.dailyRequests = 0;
      this.dailyTokens = 0;
    }
    const cutoff = Date.now() - 60_000;
    this.reqTimestamps = this.reqTimestamps.filter(ts => ts > cutoff);
    this.tokenEvents = this.tokenEvents.filter(ev => ev.ts > cutoff);
  }

  snapshot(settings: ModelSettings, connectionMode: ConnectionMode): UsageSnapshot {
    this.rolloverIfNeeded();
    const effectiveRpm =
      connectionMode === "api_key"
        ? Math.min(MAX_API_KEY_RPM, Math.max(1, settings.rpm))
        : Math.max(1, settings.rpm);
    const tpmUsed = this.tokenEvents.reduce((sum, ev) => sum + ev.tokens, 0);
    return {
      day: this.currentDay,
      rpmUsed: this.reqTimestamps.length,
      rpmLimit: effectiveRpm,
      rpdUsed: this.dailyRequests,
      rpdLimit: settings.rpd,
      tpmUsed,
      tpmLimit: settings.tpm,
      tpdUsed: this.dailyTokens,
      tpdLimit: settings.tpd,
      lastUpdated: Date.now(),
    };
  }

  resetDaily() {
    this.currentDay = new Date().toISOString().slice(0, 10);
    this.dailyRequests = 0;
    this.dailyTokens = 0;
    this.reqTimestamps = [];
    this.tokenEvents = [];
  }

  async waitAndReserve(
    settings: ModelSettings,
    connectionMode: ConnectionMode,
    estimatedInputTokens: number,
    signal: AbortSignal,
    onWaitStatus: (message: string) => void
  ): Promise<void> {
    const effectiveRpm =
      connectionMode === "api_key"
        ? Math.min(MAX_API_KEY_RPM, Math.max(1, settings.rpm))
        : Math.max(1, settings.rpm);

    while (true) {
      if (signal.aborted) {
        throw new Error("Request cancelled.");
      }
      this.rolloverIfNeeded();

      if (this.dailyRequests >= settings.rpd) {
        throw new Error(
          `Daily request cap reached (${this.dailyRequests}/${settings.rpd} RPD). Increase RPD or reset daily counters in Settings.`
        );
      }
      if (settings.tpd > 0 && this.dailyTokens >= settings.tpd) {
        throw new Error(
          `Daily token cap reached (${this.dailyTokens.toLocaleString()}/${settings.tpd.toLocaleString()} TPD). Increase TPD or reset daily counters in Settings.`
        );
      }

      const now = Date.now();
      const recentTpm = this.tokenEvents.reduce((sum, ev) => sum + ev.tokens, 0);
      const rpmFull = this.reqTimestamps.length >= effectiveRpm;
      const tpmFull = settings.tpm > 0 && recentTpm >= settings.tpm;

      if (!rpmFull && !tpmFull) {
        this.reqTimestamps.push(now);
        this.dailyRequests += 1;
        return;
      }

      let waitUntil = now + 1000;
      if (rpmFull && this.reqTimestamps.length > 0) {
        waitUntil = Math.max(waitUntil, this.reqTimestamps[0] + 60_150);
      }
      if (tpmFull && this.tokenEvents.length > 0) {
        waitUntil = Math.max(waitUntil, this.tokenEvents[0].ts + 60_150);
      }
      const waitMs = Math.max(250, waitUntil - now);
      const seconds = Math.ceil(waitMs / 1000);
      const reason = rpmFull
        ? `Rate limit pacing (${this.reqTimestamps.length}/${effectiveRpm} RPM cap)`
        : `Token rate pacing (${recentTpm.toLocaleString()}/${settings.tpm.toLocaleString()} TPM)`;
      onWaitStatus(`${reason} — resuming in ${seconds}s...`);

      const sleepMs = Math.min(1000, waitMs);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, sleepMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("Request cancelled."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  recordTokens(tokens: number) {
    const safeTokens = Math.max(0, Math.round(tokens));
    if (safeTokens <= 0) return;
    this.rolloverIfNeeded();
    this.tokenEvents.push({ ts: Date.now(), tokens: safeTokens });
    this.dailyTokens += safeTokens;
  }
}

export const aiVault = new AiVaultStore();
export const aiRateLimiter = new RollingRateLimiter();

function getProviderBaseUrl(provider: ApiProvider, customBaseUrl: string): string {
  if (provider === "google") return "https://generativelanguage.googleapis.com";
  if (provider === "nvidia") return "https://integrate.api.nvidia.com/v1";
  return customBaseUrl.trim().replace(/\/+$/, "");
}

function estimateConversationTokens(messages: ChatMessageInput[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text") chars += p.text.length;
        else chars += 1024;
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

function resolveGeminiThinkingLevel(modelId: string, level: ReasoningLevel): ThinkingLevel | undefined {
  if (level === "auto") return undefined;
  const lower = modelId.toLowerCase();
  const isGemini4NeonOrHydrogen = lower.includes("gemini-4-neon") || lower.includes("gemini-4-hydrogen");
  const isGemini4 = lower.includes("gemini-4");
  const isGemini3 = lower.includes("gemini-3");

  if (!isGemini4 && !isGemini3) {
    return undefined;
  }

  if (level === "xhigh") {
    return isGemini4NeonOrHydrogen ? ThinkingLevel.XHIGH : ThinkingLevel.HIGH;
  }
  if (level === "minimal") {
    if (lower.includes("flash-lite")) return ThinkingLevel.MINIMAL;
    return isGemini4 ? ThinkingLevel.LOW : ThinkingLevel.MINIMAL;
  }
  if (level === "low") return ThinkingLevel.LOW;
  if (level === "medium") return ThinkingLevel.MEDIUM;
  if (level === "high") return ThinkingLevel.HIGH;
  return undefined;
}

export async function discoverModels(
  validateUrl: (raw: string) => Promise<URL>,
  requestedMode?: ConnectionMode,
  requestedProvider?: ApiProvider
): Promise<DiscoveredModel[]> {
  const vault = aiVault.getInternal();
  const mode = requestedMode ?? vault.connectionMode;
  const provider = requestedProvider ?? vault.apiProvider;

  if (mode === "acp") {
    const endpoint = vault.acpSettings.endpointUrl.trim();
    if (!endpoint) {
      throw new Error("Configure an ACP endpoint URL in Settings first.");
    }
    await validateUrl(endpoint);
    const token = vault.rawSecrets.acp;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const models: DiscoveredModel[] = [];
    if (vault.acpSettings.protocol === "jsonrpc") {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          signal: AbortSignal.timeout(10000),
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: crypto.randomUUID(),
            method: "models/list",
            params: { agentId: vault.acpSettings.agentId || "default" },
          }),
        });
        if (res.ok) {
          const data: any = await res.json();
          const list = data?.result?.models ?? data?.models ?? data?.data ?? [];
          if (Array.isArray(list)) {
            for (const m of list) {
              const id = typeof m === "string" ? m : String(m?.id || m?.name || "").trim();
              if (!id) continue;
              models.push({
                id,
                displayName: String(m?.displayName || m?.title || id),
                description: typeof m?.description === "string" ? m.description : undefined,
              });
            }
          }
        }
      } catch {
        // Ignore if ACP server does not implement models/list
      }
    }

    if (models.length === 0) {
      try {
        const modelsUrl = `${endpoint.replace(/\/+$/, "")}/models`;
        await validateUrl(modelsUrl);
        const res = await fetch(modelsUrl, {
          method: "GET",
          signal: AbortSignal.timeout(8000),
          headers,
        });
        if (res.ok) {
          const data: any = await res.json();
          const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
          for (const m of list) {
            const id = typeof m === "string" ? m : String(m?.id || m?.name || "").trim();
            if (!id) continue;
            models.push({
              id,
              displayName: String(m?.displayName || m?.name || id),
              description: typeof m?.description === "string" ? m.description : undefined,
              ownedBy: typeof m?.owned_by === "string" ? m.owned_by : undefined,
            });
          }
        }
      } catch {
        // Ignore if REST /models is unavailable
      }
    }

    if (models.length === 0 && vault.acpSettings.modelId) {
      models.push({
        id: vault.acpSettings.modelId,
        displayName: vault.acpSettings.modelId,
        description: "Configured ACP model",
      });
    }
    return models;
  }

  // API Key mode
  if (provider === "google") {
    const apiKey = vault.rawSecrets.google.trim();
    if (!apiKey) {
      throw new Error("Save your Google AI Studio API key secret in Settings first.");
    }
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    const list: DiscoveredModel[] = [];
    for await (const m of pager) {
      const rawName = String(m.name || "").trim();
      if (!rawName) continue;
      const id = rawName.replace(/^models\//, "");
      const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
      const supportsChat =
        actions.length === 0 ||
        actions.includes("generateContent") ||
        actions.includes("bidiGenerateContent");
      if (!supportsChat) continue;
      list.push({
        id,
        displayName: m.displayName || id,
        description: m.description || undefined,
        inputTokenLimit: m.inputTokenLimit,
        outputTokenLimit: m.outputTokenLimit,
        supportsThinking: Boolean((m as any).thinking) || /gemini-(2\.5|3|4)/i.test(id),
      });
      if (list.length >= 200) break;
    }
    return list.sort((a, b) => a.id.localeCompare(b.id));
  }

  const apiKey = vault.rawSecrets[provider].trim();
  if (!apiKey) {
    const label = provider === "nvidia" ? "NVIDIA NIM" : "API provider";
    throw new Error(`Save your ${label} API key secret in Settings first.`);
  }
  const baseUrl = getProviderBaseUrl(provider, vault.customBaseUrl);
  if (!baseUrl) {
    throw new Error("Enter a valid API Base URL in Settings first.");
  }
  const modelsEndpoint = `${baseUrl}/models`;
  await validateUrl(modelsEndpoint);

  const res = await fetch(modelsEndpoint, {
    method: "GET",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(json?.error?.message || json?.detail || json?.message || `Model listing failed (HTTP ${res.status}).`);
  }
  const rawList = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  const nonChatPattern = /(embed|rerank|nvclip|nemoguard|safety-guard|content-safety|video-detector|gliner|arctic-embed)/i;
  const models: DiscoveredModel[] = [];
  for (const item of rawList) {
    const id = typeof item === "string" ? item : String(item?.id || item?.name || "").trim();
    if (!id) continue;
    if (provider === "nvidia" && nonChatPattern.test(id)) continue;
    models.push({
      id,
      displayName: String(item?.displayName || id),
      ownedBy: typeof item?.owned_by === "string" ? item.owned_by : undefined,
      description: typeof item?.description === "string" ? item.description : undefined,
      supportsThinking: /(thinking|reason|r1|nemotron|gpt-oss|qwq|o1|o3|o4|claude|gemini|glm-5|step-5|kimi)/i.test(id),
    });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

function sendSse(res: Response, payload: Record<string, unknown>) {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

export async function handleChatStreamRequest(
  req: Request,
  res: Response,
  validateUrl: (raw: string) => Promise<URL>
) {
  const messages = Array.isArray(req.body?.messages) ? (req.body.messages as ChatMessageInput[]) : [];
  if (messages.length === 0) {
    res.status(400).json({ error: "No conversation messages provided." });
    return;
  }

  const vault = aiVault.getInternal();
  const mode = vault.connectionMode;
  const provider = vault.apiProvider;
  const settings = clampModelSettings(vault.modelSettings, mode);

  const modelId =
    (typeof req.body?.modelId === "string" && req.body.modelId.trim()) ||
    (mode === "acp" ? vault.acpSettings.modelId : settings.modelId) ||
    "";

  if (mode === "api_key" && !vault.rawSecrets[provider]?.trim()) {
    res.status(400).json({ error: "No API key secret configured for the selected provider. Open Settings to add your API secret." });
    return;
  }
  if (mode === "api_key" && !modelId) {
    res.status(400).json({ error: "No model selected. Open Settings to fetch and pick a model from your API key." });
    return;
  }
  if (mode === "acp" && !vault.acpSettings.endpointUrl.trim()) {
    res.status(400).json({ error: "No ACP endpoint URL configured. Open Settings to configure ACP." });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) {
      abortController.abort();
    }
  };
  res.on("close", onClose);

  const estimatedPromptTokens = estimateConversationTokens(messages);
  let receivedAnyChunk = false;
  let waitSeconds = 0;
  let pacingActive = false;

  sendSse(res, {
    type: "status",
    message: `Connecting to ${modelId || "model"}...`,
  });

  // Keep Cloud Run / reverse proxies from closing idle SSE streams while waiting for RPM window or upstream cold-starts
  const keepaliveTimer = setInterval(() => {
    if (res.writableEnded || abortController.signal.aborted) return;
    res.write(": keepalive\n\n");
    if (pacingActive) return;
    waitSeconds += 3;
    if (!receivedAnyChunk && waitSeconds >= 3) {
      const hint =
        waitSeconds >= 12
          ? `Waiting for ${modelId || "model"} (${waitSeconds}s — upstream provider is queuing/cold-starting; you can switch to a faster model or Minimal reasoning in Settings)...`
          : `Waiting for ${modelId || "model"} response (${waitSeconds}s)...`;
      sendSse(res, {
        type: "status",
        message: hint,
      });
    }
  }, 3000);

  try {
    pacingActive = true;
    await aiRateLimiter.waitAndReserve(
      settings,
      mode,
      estimatedPromptTokens,
      abortController.signal,
      statusMsg => sendSse(res, { type: "status", message: statusMsg })
    );
    pacingActive = false;
    waitSeconds = 0;

    const handleWaitStatus = (msg: string | null) => {
      if (msg) {
        pacingActive = true;
        sendSse(res, { type: "status", message: msg });
      } else {
        pacingActive = false;
        waitSeconds = 0;
      }
    };

    let actualTokens = 0;
    const handleDelta = (text: string) => {
      receivedAnyChunk = true;
      sendSse(res, { type: "delta", text });
    };
    const handleReasoning = (text: string) => {
      receivedAnyChunk = true;
      sendSse(res, { type: "reasoning", text });
    };

    if (mode === "acp") {
      actualTokens = await streamAcpCompletion({
        endpointUrl: vault.acpSettings.endpointUrl,
        protocol: vault.acpSettings.protocol,
        agentId: vault.acpSettings.agentId || "default",
        modelId,
        authToken: vault.rawSecrets.acp,
        messages,
        settings,
        signal: abortController.signal,
        validateUrl,
        onDelta: handleDelta,
      });
    } else if (provider === "google") {
      actualTokens = await streamGoogleCompletion({
        apiKey: vault.rawSecrets.google.trim(),
        modelId,
        messages,
        settings,
        signal: abortController.signal,
        onDelta: handleDelta,
        onReasoning: handleReasoning,
        onWaitStatus: handleWaitStatus,
      });
    } else {
      const baseUrl = getProviderBaseUrl(provider, vault.customBaseUrl);
      actualTokens = await streamOpenAiCompatibleCompletion({
        apiKey: vault.rawSecrets[provider].trim(),
        baseUrl,
        modelId,
        messages,
        settings,
        signal: abortController.signal,
        validateUrl,
        onDelta: handleDelta,
        onReasoning: handleReasoning,
        onWaitStatus: handleWaitStatus,
      });
    }

    aiRateLimiter.recordTokens(actualTokens);
    const snapshot = aiRateLimiter.snapshot(settings, mode);
    sendSse(res, { type: "usage", tokensUsed: actualTokens, usage: snapshot });
    sendSse(res, { type: "done" });
  } catch (err: any) {
    if (!abortController.signal.aborted) {
      sendSse(res, { type: "error", error: err?.message || "Upstream AI request failed." });
    }
  } finally {
    clearInterval(keepaliveTimer);
    res.off("close", onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

async function waitForRateLimitReset(
  waitMs: number,
  reasonPrefix: string,
  signal: AbortSignal,
  onWaitStatus?: (message: string | null) => void
) {
  let remainingMs = Math.max(1000, waitMs);
  while (remainingMs > 0) {
    if (signal.aborted) {
      throw new Error("Request cancelled.");
    }
    const seconds = Math.ceil(remainingMs / 1000);
    onWaitStatus?.(`${reasonPrefix} — resuming in ${seconds}s...`);
    const sleepMs = Math.min(1000, remainingMs);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, sleepMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("Request cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    remainingMs -= sleepMs;
  }
  onWaitStatus?.(null);
}

function parseRetryAfterMs(headerVal: string | null, defaultMs = 60_000): number {
  if (!headerVal) return defaultMs;
  const trimmed = headerVal.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(120_000, Math.ceil(sec * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(120_000, Math.max(1000, dateMs - Date.now()));
  }
  return defaultMs;
}

async function streamGoogleCompletion(opts: {
  apiKey: string;
  modelId: string;
  messages: ChatMessageInput[];
  settings: ModelSettings;
  signal: AbortSignal;
  onDelta: (text: string) => void;
  onReasoning?: (text: string) => void;
  onWaitStatus?: (message: string | null) => void;
}): Promise<number> {
  const { apiKey, modelId, messages, settings, signal, onDelta, onReasoning, onWaitStatus } = opts;
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });

  const systemParts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: any[] }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        systemParts.push(msg.content.trim());
      }
      continue;
    }
    const role = msg.role === "assistant" ? "model" : "user";
    const parts: any[] = [];
    if (typeof msg.content === "string") {
      parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") {
          parts.push({ text: part.text });
        } else if (part.type === "image_url") {
          const parsed = parseDataUrl(part.image_url.url);
          if (parsed) {
            parts.push({ inlineData: parsed });
          }
        }
      }
    }
    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  const cleanModel = modelId.replace(/^models\//, "");
  const isGemini4 = cleanModel.toLowerCase().includes("gemini-4");
  const config: Record<string, any> = {};

  if (systemParts.length > 0) {
    config.systemInstruction = systemParts.join("\n\n");
  }
  if (settings.maxOutputTokens > 0) {
    config.maxOutputTokens = settings.maxOutputTokens;
  }
  if (!isGemini4 && settings.temperature !== null) {
    config.temperature = settings.temperature;
  }

  const thinkingLevel = resolveGeminiThinkingLevel(cleanModel, settings.reasoningLevel);
  if (thinkingLevel) {
    config.thinkingConfig = { thinkingLevel };
  } else if (settings.reasoningLevel !== "auto" && cleanModel.toLowerCase().includes("gemini-2.5")) {
    const budgetMap: Record<ReasoningLevel, number> = {
      auto: -1,
      minimal: 0,
      low: 1024,
      medium: 8192,
      high: 24576,
      xhigh: 24576,
    };
    config.thinkingConfig = { thinkingBudget: budgetMap[settings.reasoningLevel] };
  }

  let totalText = "";
  let totalTokens = 0;

  for (let attempt = 0; attempt < 3; attempt++) {
    let emitted = false;
    try {
      const stream = await ai.models.generateContentStream({
        model: cleanModel,
        contents,
        config,
      });

      for await (const chunk of stream) {
        if (signal.aborted) break;
        const candidateParts = (chunk as any)?.candidates?.[0]?.content?.parts;
        if (Array.isArray(candidateParts) && onReasoning) {
          for (const part of candidateParts) {
            if (part?.thought && typeof part.text === "string" && part.text) {
              emitted = true;
              onReasoning(part.text);
            }
          }
        }
        const text = chunk.text;
        if (text) {
          emitted = true;
          totalText += text;
          onDelta(text);
        }
        const meta = chunk.usageMetadata;
        if (meta?.totalTokenCount) {
          totalTokens = meta.totalTokenCount;
        }
      }
      break;
    } catch (err: any) {
      const msg = String(err?.message || "");
      const is429 = !emitted && attempt < 2 && /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(msg);
      if (!is429) throw err;
      await waitForRateLimitReset(
        60_000,
        "Provider RPM rate limit reached (HTTP 429)",
        signal,
        onWaitStatus
      );
    }
  }

  if (totalTokens === 0) {
    totalTokens = estimateConversationTokens(messages) + Math.ceil(totalText.length / 4);
  }
  return totalTokens;
}

async function streamOpenAiCompatibleCompletion(opts: {
  apiKey: string;
  baseUrl: string;
  modelId: string;
  messages: ChatMessageInput[];
  settings: ModelSettings;
  signal: AbortSignal;
  validateUrl: (raw: string) => Promise<URL>;
  onDelta: (text: string) => void;
  onReasoning?: (text: string) => void;
  onWaitStatus?: (message: string | null) => void;
}): Promise<number> {
  const { apiKey, baseUrl, modelId, messages, settings, signal, validateUrl, onDelta, onReasoning, onWaitStatus } = opts;
  const endpoint = `${baseUrl}/chat/completions`;
  await validateUrl(endpoint);

  const buildPayload = (includeExtras: boolean) => {
    const body: Record<string, any> = {
      model: modelId,
      messages,
      stream: true,
    };
    if (includeExtras) {
      body.stream_options = { include_usage: true };
    }
    if (settings.maxOutputTokens > 0) body.max_tokens = settings.maxOutputTokens;
    if (settings.temperature !== null) body.temperature = settings.temperature;
    if (includeExtras && settings.reasoningLevel !== "auto") {
      if (settings.reasoningLevel === "minimal") {
        body.chat_template_kwargs = { thinking: false, enable_thinking: false };
      } else {
        const effortMap: Record<ReasoningLevel, string> = {
          auto: "medium",
          minimal: "low",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "high",
        };
        body.reasoning_effort = effortMap[settings.reasoningLevel];
      }
    }
    return body;
  };

  let upstream!: globalThis.Response;
  for (let attempt = 0; attempt < 3; attempt++) {
    upstream = await fetch(endpoint, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(buildPayload(true)),
    });

    if (upstream.status === 400) {
      // Some NVIDIA NIM / OpenAI-compatible models reject reasoning_effort, chat_template_kwargs, or stream_options
      upstream = await fetch(endpoint, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(buildPayload(false)),
      });
    }

    if (upstream.status === 429 && attempt < 2) {
      const retryMs = parseRetryAfterMs(upstream.headers.get("retry-after"), 60_000);
      await upstream.body?.cancel().catch(() => {});
      await waitForRateLimitReset(
        retryMs,
        "Provider RPM rate limit reached (HTTP 429)",
        signal,
        onWaitStatus
      );
      continue;
    }
    break;
  }

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    let errMsg = `Provider returned HTTP ${upstream.status}.`;
    try {
      const parsed = JSON.parse(errText);
      errMsg = parsed?.error?.message || parsed?.detail || parsed?.message || errMsg;
    } catch {
      if (errText) errMsg = errText.slice(0, 300);
    }
    throw new Error(errMsg);
  }

  const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const data: any = await upstream.json();
    const reasoning = data?.choices?.[0]?.message?.reasoning_content ?? data?.choices?.[0]?.message?.reasoning ?? "";
    if (reasoning && onReasoning) onReasoning(String(reasoning));
    const content = data?.choices?.[0]?.message?.content ?? "";
    if (content) onDelta(content);
    const used = Number(data?.usage?.total_tokens) || estimateConversationTokens(messages) + Math.ceil((content.length + reasoning.length) / 4);
    return used;
  }

  const reader = upstream.body?.getReader();
  if (!reader) return estimateConversationTokens(messages);

  const decoder = new TextDecoder();
  let buffer = "";
  let totalText = "";
  let totalReasoning = "";
  let totalTokens = 0;

  while (true) {
    if (signal.aborted) break;
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed: any = JSON.parse(payload);
        const deltaObj = parsed?.choices?.[0]?.delta;
        const reasoningChunk = deltaObj?.reasoning_content ?? deltaObj?.reasoning;
        if (typeof reasoningChunk === "string" && reasoningChunk) {
          totalReasoning += reasoningChunk;
          onReasoning?.(reasoningChunk);
        }
        const delta = deltaObj?.content ?? parsed?.choices?.[0]?.message?.content;
        if (typeof delta === "string" && delta) {
          totalText += delta;
          onDelta(delta);
        }
        if (parsed?.usage?.total_tokens) {
          totalTokens = Number(parsed.usage.total_tokens);
        }
      } catch {
        // ignore partial SSE JSON
      }
    }
  }

  if (totalTokens === 0) {
    totalTokens = estimateConversationTokens(messages) + Math.ceil((totalText.length + totalReasoning.length) / 4);
  }
  return totalTokens;
}

async function streamAcpCompletion(opts: {
  endpointUrl: string;
  protocol: "jsonrpc" | "rest";
  agentId: string;
  modelId: string;
  authToken: string;
  messages: ChatMessageInput[];
  settings: ModelSettings;
  signal: AbortSignal;
  validateUrl: (raw: string) => Promise<URL>;
  onDelta: (text: string) => void;
}): Promise<number> {
  const { endpointUrl, protocol, agentId, modelId, authToken, messages, settings, signal, validateUrl, onDelta } = opts;
  await validateUrl(endpointUrl);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    ...(authToken.trim() ? { Authorization: `Bearer ${authToken.trim()}` } : {}),
  };

  const systemText = messages
    .filter(m => m.role === "system" && typeof m.content === "string")
    .map(m => String(m.content))
    .join("\n\n");

  const nonSystem = messages.filter(m => m.role !== "system");
  const lastUser = [...nonSystem].reverse().find(m => m.role === "user");
  const lastPromptText =
    typeof lastUser?.content === "string"
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map(p => (p.type === "text" ? p.text : "[Image attachment]")).join("\n")
        : "";

  const bodyPayload =
    protocol === "jsonrpc"
      ? {
          jsonrpc: "2.0",
          id: crypto.randomUUID(),
          method: "session/prompt",
          params: {
            agentId,
            ...(modelId ? { model: modelId } : {}),
            systemInstruction: systemText || undefined,
            prompt: [{ type: "text", text: lastPromptText }],
            messages: nonSystem,
            config: {
              reasoningLevel: settings.reasoningLevel,
              maxOutputTokens: settings.maxOutputTokens,
              ...(settings.temperature !== null ? { temperature: settings.temperature } : {}),
            },
          },
        }
      : {
          agentId,
          ...(modelId ? { model: modelId } : {}),
          system: systemText || undefined,
          messages,
          prompt: lastPromptText,
          reasoningLevel: settings.reasoningLevel,
          maxOutputTokens: settings.maxOutputTokens,
          ...(settings.temperature !== null ? { temperature: settings.temperature } : {}),
          stream: true,
        };

  const upstream = await fetch(endpointUrl, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify(bodyPayload),
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    throw new Error(`ACP endpoint returned HTTP ${upstream.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`);
  }

  const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream") && upstream.body) {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let totalText = "";
    let totalTokens = 0;

    while (true) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed: any = JSON.parse(payload);
          const chunk =
            parsed?.params?.update?.content?.text ??
            parsed?.result?.text ??
            parsed?.delta ??
            parsed?.text ??
            parsed?.content ??
            parsed?.choices?.[0]?.delta?.content ??
            "";
          if (typeof chunk === "string" && chunk) {
            totalText += chunk;
            onDelta(chunk);
          }
          if (parsed?.usage?.total_tokens) totalTokens = Number(parsed.usage.total_tokens);
        } catch {
          // ignore unparseable event line
        }
      }
    }
    return totalTokens || estimateConversationTokens(messages) + Math.ceil(totalText.length / 4);
  }

  const data: any = await upstream.json();
  if (data?.error) {
    throw new Error(data.error?.message || "ACP server returned an error.");
  }
  const result = data?.result ?? data;
  let textOut = "";
  if (typeof result === "string") {
    textOut = result;
  } else if (typeof result?.text === "string") {
    textOut = result.text;
  } else if (typeof result?.output === "string") {
    textOut = result.output;
  } else if (typeof result?.content === "string") {
    textOut = result.content;
  } else if (Array.isArray(result?.content)) {
    textOut = result.content.map((p: any) => p?.text || "").join("");
  } else if (typeof result?.message?.content === "string") {
    textOut = result.message.content;
  } else if (typeof data?.choices?.[0]?.message?.content === "string") {
    textOut = data.choices[0].message.content;
  }

  if (textOut) onDelta(textOut);
  const used = Number(data?.usage?.total_tokens || result?.usage?.total_tokens) ||
    estimateConversationTokens(messages) + Math.ceil(textOut.length / 4);
  return used;
}

import { useEffect, useMemo, useState } from "react";
import {
  X,
  KeyRound,
  Cpu,
  RefreshCw,
  Check,
  Trash2,
  Search,
  ShieldCheck,
  Gauge,
  Network,
  Sparkles,
  Loader2,
  RotateCcw,
} from "lucide-react";

export type ConnectionMode = "api_key" | "acp";
export type ApiProvider = "google" | "nvidia" | "openai_compatible";
export type ReasoningLevel = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh";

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

type SettingsModalProps = {
  open: boolean;
  onClose: () => void;
  config: PublicAiConfig | null;
  usage: UsageSnapshot | null;
  models: DiscoveredModel[];
  modelsLoading: boolean;
  modelsError: string;
  onSaveConfig: (patch: {
    connectionMode?: ConnectionMode;
    apiProvider?: ApiProvider;
    customBaseUrl?: string;
    modelSettings?: Partial<ModelSettings>;
    acpSettings?: Partial<AcpSettings>;
  }) => Promise<PublicAiConfig | null>;
  onSaveSecret: (target: "google" | "nvidia" | "openai_compatible" | "acp", secret: string) => Promise<PublicAiConfig | null>;
  onClearSecret: (target: "google" | "nvidia" | "openai_compatible" | "acp") => Promise<PublicAiConfig | null>;
  onRefreshModels: (mode?: ConnectionMode, provider?: ApiProvider) => Promise<void>;
  onResetUsage: () => Promise<void>;
};

const PROVIDER_INFO: Record<ApiProvider, { label: string; hint: string; placeholder: string }> = {
  google: {
    label: "Google AI Studio",
    hint: "Gemini models via generativelanguage.googleapis.com",
    placeholder: "AIzaSy...",
  },
  nvidia: {
    label: "NVIDIA NIM",
    hint: "NVIDIA hosted models via integrate.api.nvidia.com/v1",
    placeholder: "nvapi-...",
  },
  openai_compatible: {
    label: "Custom OpenAI API",
    hint: "Any OpenAI-compatible gateway (/v1/models + /chat/completions)",
    placeholder: "sk-...",
  },
};

export default function SettingsModal({
  open,
  onClose,
  config,
  usage,
  models,
  modelsLoading,
  modelsError,
  onSaveConfig,
  onSaveSecret,
  onClearSecret,
  onRefreshModels,
  onResetUsage,
}: SettingsModalProps) {
  const [tab, setTab] = useState<"connection" | "model" | "limits">("connection");
  const [secretInput, setSecretInput] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [acpEndpoint, setAcpEndpoint] = useState("");
  const [acpProtocol, setAcpProtocol] = useState<"jsonrpc" | "rest">("jsonrpc");
  const [acpAgentId, setAcpAgentId] = useState("default");
  const [acpModelId, setAcpModelId] = useState("");
  const [acpSecretInput, setAcpSecretInput] = useState("");

  const [modelFilter, setModelFilter] = useState("");
  const [reasoningLevel, setReasoningLevel] = useState<ReasoningLevel>("auto");
  const [rpm, setRpm] = useState(30);
  const [rpd, setRpd] = useState(1500);
  const [tpm, setTpm] = useState(250000);
  const [tpd, setTpd] = useState(1000000);
  const [maxOutputTokens, setMaxOutputTokens] = useState(8192);
  const [temperatureText, setTemperatureText] = useState("");

  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    if (!open || !config) return;
    setCustomBaseUrl(config.customBaseUrl || "https://api.openai.com/v1");
    setAcpEndpoint(config.acpSettings.endpointUrl || "");
    setAcpProtocol(config.acpSettings.protocol || "jsonrpc");
    setAcpAgentId(config.acpSettings.agentId || "default");
    setAcpModelId(config.acpSettings.modelId || "");
    setReasoningLevel(config.modelSettings.reasoningLevel || "auto");
    setRpm(config.modelSettings.rpm || 30);
    setRpd(config.modelSettings.rpd || 1500);
    setTpm(config.modelSettings.tpm || 250000);
    setTpd(config.modelSettings.tpd || 1000000);
    setMaxOutputTokens(config.modelSettings.maxOutputTokens || 8192);
    setTemperatureText(config.modelSettings.temperature === null ? "" : String(config.modelSettings.temperature));
    setSecretInput("");
    setAcpSecretInput("");
    setLocalError("");
    setStatusMessage("");
  }, [open, config]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      m =>
        m.id.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        (m.description && m.description.toLowerCase().includes(q))
    );
  }, [models, modelFilter]);

  if (!open || !config) return null;

  const isApiKey = config.connectionMode === "api_key";
  const activeProvider = config.apiProvider;
  const activeSecretMeta = config.secrets[activeProvider];
  const hasAnyActiveSecret = isApiKey ? activeSecretMeta.configured : Boolean(config.acpSettings.endpointUrl);

  async function switchMode(nextMode: ConnectionMode) {
    setLocalError("");
    setStatusMessage("");
    setSaving(true);
    try {
      const updated = await onSaveConfig({ connectionMode: nextMode });
      if (updated) {
        await onRefreshModels(nextMode, updated.apiProvider);
      }
    } catch (e: any) {
      setLocalError(e?.message || "Could not switch connection mode.");
    } finally {
      setSaving(false);
    }
  }

  async function switchProvider(nextProvider: ApiProvider) {
    setLocalError("");
    setStatusMessage("");
    setSecretInput("");
    setSaving(true);
    try {
      const updated = await onSaveConfig({
        connectionMode: "api_key",
        apiProvider: nextProvider,
        ...(nextProvider === "openai_compatible" ? { customBaseUrl } : {}),
      });
      if (updated?.secrets[nextProvider].configured) {
        await onRefreshModels("api_key", nextProvider);
      }
    } catch (e: any) {
      setLocalError(e?.message || "Could not switch provider.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveApiSecret() {
    if (!secretInput.trim()) {
      setLocalError("Paste your API key secret first.");
      return;
    }
    setLocalError("");
    setStatusMessage("");
    setSaving(true);
    try {
      if (activeProvider === "openai_compatible") {
        await onSaveConfig({ connectionMode: "api_key", apiProvider: activeProvider, customBaseUrl });
      }
      await onSaveSecret(activeProvider, secretInput.trim());
      setSecretInput("");
      await onRefreshModels("api_key", activeProvider);
      setStatusMessage("API key saved in server vault & models refreshed.");
      setTab("model");
    } catch (e: any) {
      setLocalError(e?.message || "Could not save API secret.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveCustomBaseUrl() {
    setLocalError("");
    setStatusMessage("");
    setSaving(true);
    try {
      await onSaveConfig({ customBaseUrl });
      if (config?.secrets.openai_compatible.configured) {
        await onRefreshModels("api_key", "openai_compatible");
      }
      setStatusMessage("Base URL updated.");
    } catch (e: any) {
      setLocalError(e?.message || "Invalid Base URL.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveAcp() {
    if (!acpEndpoint.trim()) {
      setLocalError("Enter an ACP endpoint URL.");
      return;
    }
    setLocalError("");
    setStatusMessage("");
    setSaving(true);
    try {
      await onSaveConfig({
        connectionMode: "acp",
        acpSettings: {
          endpointUrl: acpEndpoint.trim(),
          protocol: acpProtocol,
          agentId: acpAgentId.trim() || "default",
          modelId: acpModelId.trim(),
        },
      });
      if (acpSecretInput.trim()) {
        await onSaveSecret("acp", acpSecretInput.trim());
        setAcpSecretInput("");
      }
      await onRefreshModels("acp", activeProvider);
      setStatusMessage("ACP settings saved.");
    } catch (e: any) {
      setLocalError(e?.message || "Could not save ACP configuration.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSelectModel(modelId: string) {
    setLocalError("");
    setSaving(true);
    try {
      if (isApiKey) {
        await onSaveConfig({ modelSettings: { modelId } });
      } else {
        setAcpModelId(modelId);
        await onSaveConfig({ acpSettings: { modelId } });
      }
      setStatusMessage(`Selected ${modelId}`);
    } catch (e: any) {
      setLocalError(e?.message || "Failed to select model.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveLimitsAndModelConfig() {
    setLocalError("");
    setStatusMessage("");
    setSaving(true);
    try {
      const clampedRpm = isApiKey ? Math.min(30, Math.max(1, Math.round(rpm))) : Math.max(1, Math.round(rpm));
      setRpm(clampedRpm);
      const parsedTemp = temperatureText.trim() === "" ? null : Number(temperatureText);
      await onSaveConfig({
        modelSettings: {
          reasoningLevel,
          rpm: clampedRpm,
          rpd: Math.max(1, Math.round(rpd)),
          tpm: Math.max(500, Math.round(tpm)),
          tpd: Math.max(1000, Math.round(tpd)),
          maxOutputTokens: Math.max(128, Math.round(maxOutputTokens)),
          temperature: parsedTemp !== null && Number.isFinite(parsedTemp) ? parsedTemp : null,
        },
      });
      setStatusMessage("Model tuning & rate limits saved.");
    } catch (e: any) {
      setLocalError(e?.message || "Failed to save model settings.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card settings-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="AI Settings & Secrets">
        <div className="modal-header">
          <div className="modal-title-row">
            <span className="github-badge">
              <KeyRound size={19} />
            </span>
            <div>
              <h2>AI Settings &amp; Secrets</h2>
              <p>Connect via API Key (30 RPM cap) or ACP agent endpoint</p>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <X size={19} />
          </button>
        </div>

        <div className="modal-body">
          <div className="gh-tabs">
            <button type="button" className={tab === "connection" ? "active" : ""} onClick={() => setTab("connection")}>
              <KeyRound size={14} /> Connection &amp; Secrets
            </button>
            <button type="button" className={tab === "model" ? "active" : ""} onClick={() => setTab("model")}>
              <Cpu size={14} /> Models ({models.length})
            </button>
            <button type="button" className={tab === "limits" ? "active" : ""} onClick={() => setTab("limits")}>
              <Gauge size={14} /> Reasoning &amp; Limits
            </button>
          </div>

          {localError && (
            <div className="error-banner" style={{ marginBottom: 0 }}>
              <span>{localError}</span>
              <button type="button" onClick={() => setLocalError("")}><X size={14} /></button>
            </div>
          )}
          {statusMessage && (
            <div className="settings-success-banner">
              <Check size={14} />
              <span>{statusMessage}</span>
            </div>
          )}

          {tab === "connection" && (
            <div className="settings-section">
              <div className="settings-label">Connection Mode</div>
              <div className="mode-card-grid">
                <button
                  type="button"
                  className={`mode-card ${isApiKey ? "active" : ""}`}
                  onClick={() => switchMode("api_key")}
                  disabled={saving}
                >
                  <KeyRound size={17} />
                  <div>
                    <strong>API Key (BYOK)</strong>
                    <span>Google AI Studio, NVIDIA NIM, or Custom · Capped at 30 RPM</span>
                  </div>
                </button>
                <button
                  type="button"
                  className={`mode-card ${!isApiKey ? "active" : ""}`}
                  onClick={() => switchMode("acp")}
                  disabled={saving}
                >
                  <Network size={17} />
                  <div>
                    <strong>ACP Endpoint</strong>
                    <span>Agent Context / Client Protocol (JSON-RPC or REST)</span>
                  </div>
                </button>
              </div>

              {isApiKey ? (
                <>
                  <div className="settings-label" style={{ marginTop: 6 }}>API Provider</div>
                  <div className="provider-pills">
                    {(["google", "nvidia", "openai_compatible"] as ApiProvider[]).map(p => (
                      <button
                        key={p}
                        type="button"
                        className={`provider-pill ${activeProvider === p ? "active" : ""}`}
                        onClick={() => switchProvider(p)}
                        disabled={saving}
                      >
                        <span>{PROVIDER_INFO[p].label}</span>
                        {config.secrets[p].configured && <span className="secret-dot" title="Secret saved" />}
                      </button>
                    ))}
                  </div>
                  <p className="settings-hint">{PROVIDER_INFO[activeProvider].hint}</p>

                  {activeProvider === "openai_compatible" && (
                    <div className="field-block">
                      <label htmlFor="custom-base-url">API Base URL</label>
                      <div className="field-inline">
                        <input
                          id="custom-base-url"
                          type="url"
                          value={customBaseUrl}
                          onChange={e => setCustomBaseUrl(e.target.value)}
                          placeholder="https://api.openai.com/v1"
                        />
                        <button type="button" className="mini-btn" onClick={handleSaveCustomBaseUrl} disabled={saving}>
                          Save URL
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="secret-vault-box">
                    <div className="secret-vault-head">
                      <div>
                        <strong>{PROVIDER_INFO[activeProvider].label} API Secret</strong>
                        <span>
                          {activeSecretMeta.configured
                            ? `Saved in server vault: ${activeSecretMeta.masked}`
                            : "No secret saved yet"}
                        </span>
                      </div>
                      {activeSecretMeta.configured && (
                        <button
                          type="button"
                          className="gh-disconnect-btn"
                          onClick={async () => {
                            setSaving(true);
                            await onClearSecret(activeProvider);
                            setStatusMessage("API key secret cleared.");
                            setSaving(false);
                          }}
                          disabled={saving}
                        >
                          <Trash2 size={13} /> Clear
                        </button>
                      )}
                    </div>
                    <div className="field-inline">
                      <input
                        type="password"
                        value={secretInput}
                        onChange={e => setSecretInput(e.target.value)}
                        placeholder={
                          activeSecretMeta.configured
                            ? "Paste a new key to replace saved secret..."
                            : PROVIDER_INFO[activeProvider].placeholder
                        }
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="gh-primary-btn compact"
                        onClick={handleSaveApiSecret}
                        disabled={saving || !secretInput.trim()}
                      >
                        {saving ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
                        Save Secret
                      </button>
                    </div>
                    <p className="settings-hint">
                      Secrets stay encrypted on the server and are never exposed back to the browser. API key &amp; Agent requests are capped at max 30 RPM.
                    </p>
                  </div>
                </>
              ) : (
                <div className="acp-form">
                  <div className="field-block">
                    <label htmlFor="acp-endpoint">ACP Endpoint URL</label>
                    <input
                      id="acp-endpoint"
                      type="url"
                      value={acpEndpoint}
                      onChange={e => setAcpEndpoint(e.target.value)}
                      placeholder="https://your-acp-agent.example.com/acp"
                    />
                  </div>
                  <div className="field-grid-2">
                    <div className="field-block">
                      <label htmlFor="acp-protocol">ACP Protocol</label>
                      <select
                        id="acp-protocol"
                        value={acpProtocol}
                        onChange={e => setAcpProtocol(e.target.value as "jsonrpc" | "rest")}
                      >
                        <option value="jsonrpc">JSON-RPC 2.0 (session/prompt)</option>
                        <option value="rest">REST / SSE Context POST</option>
                      </select>
                    </div>
                    <div className="field-block">
                      <label htmlFor="acp-agent-id">Agent ID</label>
                      <input
                        id="acp-agent-id"
                        type="text"
                        value={acpAgentId}
                        onChange={e => setAcpAgentId(e.target.value)}
                        placeholder="default"
                      />
                    </div>
                  </div>
                  <div className="field-block">
                    <label htmlFor="acp-model-id">Model / Profile ID (optional)</label>
                    <input
                      id="acp-model-id"
                      type="text"
                      value={acpModelId}
                      onChange={e => setAcpModelId(e.target.value)}
                      placeholder="Leave blank or pick from Models tab"
                    />
                  </div>
                  <div className="secret-vault-box">
                    <div className="secret-vault-head">
                      <div>
                        <strong>ACP Bearer Token Secret (optional)</strong>
                        <span>
                          {config.secrets.acp.configured
                            ? `Saved in server vault: ${config.secrets.acp.masked}`
                            : "No bearer token saved"}
                        </span>
                      </div>
                      {config.secrets.acp.configured && (
                        <button
                          type="button"
                          className="gh-disconnect-btn"
                          onClick={async () => {
                            setSaving(true);
                            await onClearSecret("acp");
                            setStatusMessage("ACP token cleared.");
                            setSaving(false);
                          }}
                        >
                          <Trash2 size={13} /> Clear
                        </button>
                      )}
                    </div>
                    <input
                      type="password"
                      value={acpSecretInput}
                      onChange={e => setAcpSecretInput(e.target.value)}
                      placeholder={config.secrets.acp.configured ? "Paste new bearer token to replace..." : "Optional Bearer token"}
                      autoComplete="off"
                    />
                  </div>
                  <button type="button" className="gh-primary-btn" onClick={handleSaveAcp} disabled={saving}>
                    {saving ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                    Save ACP Settings
                  </button>
                </div>
              )}
            </div>
          )}

          {tab === "model" && (
            <div className="settings-section">
              <div className="gh-search-row">
                <div className="gh-search-input">
                  <Search size={15} />
                  <input
                    type="text"
                    placeholder="Filter available models..."
                    value={modelFilter}
                    onChange={e => setModelFilter(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => onRefreshModels(config.connectionMode, config.apiProvider)}
                  disabled={modelsLoading}
                >
                  <RefreshCw size={13} className={modelsLoading ? "spin" : ""} /> Refresh
                </button>
              </div>

              {modelsError && (
                <div className="error-banner" style={{ marginBottom: 0 }}>
                  <span>{modelsError}</span>
                </div>
              )}

              <div className="gh-list" style={{ maxHeight: 320 }}>
                {modelsLoading ? (
                  <div className="gh-empty">
                    <Loader2 size={18} className="spin" style={{ marginBottom: 6 }} />
                    <div>Loading all models available with your API key...</div>
                  </div>
                ) : filteredModels.length === 0 ? (
                  <div className="gh-empty">
                    {hasAnyActiveSecret
                      ? "No models matched your filter. Click Refresh to query the provider."
                      : "Save your API Key secret (or ACP endpoint) first to list all available models."}
                  </div>
                ) : (
                  filteredModels.map(m => {
                    const selectedId = isApiKey ? config.modelSettings.modelId : config.acpSettings.modelId;
                    const isSelected = selectedId === m.id;
                    return (
                      <div key={m.id} className={`gh-item ${isSelected ? "selected" : ""}`}>
                        <button type="button" className="gh-item-main" onClick={() => handleSelectModel(m.id)}>
                          <div className="gh-item-title">
                            <span>{m.displayName || m.id}</span>
                            {m.displayName !== m.id && <span className="gh-tag">{m.id}</span>}
                            {m.supportsThinking && (
                              <span className="gh-tag"><Sparkles size={11} /> Reasoning</span>
                            )}
                            {m.inputTokenLimit && (
                              <span className="gh-tag">{Math.round(m.inputTokenLimit / 1000)}k ctx</span>
                            )}
                            {m.ownedBy && <span className="gh-tag">{m.ownedBy}</span>}
                          </div>
                          {m.description && <p>{m.description}</p>}
                        </button>
                        {isSelected && (
                          <span className="gh-tag" style={{ background: "#5366c5", color: "#fff" }}>
                            Active
                          </span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {tab === "limits" && (
            <div className="settings-section">
              {usage && (
                <div className="usage-grid">
                  <div className="usage-card">
                    <span>RPM</span>
                    <strong>{usage.rpmUsed} / {usage.rpmLimit}</strong>
                  </div>
                  <div className="usage-card">
                    <span>RPD ({usage.day})</span>
                    <strong>{usage.rpdUsed} / {usage.rpdLimit}</strong>
                  </div>
                  <div className="usage-card">
                    <span>TPM</span>
                    <strong>{usage.tpmUsed.toLocaleString()} / {usage.tpmLimit.toLocaleString()}</strong>
                  </div>
                  <div className="usage-card">
                    <span>TPD</span>
                    <strong>{usage.tpdUsed.toLocaleString()} / {usage.tpdLimit.toLocaleString()}</strong>
                  </div>
                </div>
              )}

              <div className="field-grid-2">
                <div className="field-block">
                  <label htmlFor="reasoning-level">Reasoning / Thinking Level</label>
                  <select
                    id="reasoning-level"
                    value={reasoningLevel}
                    onChange={e => setReasoningLevel(e.target.value as ReasoningLevel)}
                  >
                    <option value="auto">Auto (Model Default)</option>
                    <option value="minimal">Minimal / Off</option>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                    <option value="xhigh">Extra High (XHigh)</option>
                  </select>
                </div>

                <div className="field-block">
                  <label htmlFor="rpm-limit">
                    Requests Per Minute (RPM){isApiKey ? " — Max 30" : ""}
                  </label>
                  <input
                    id="rpm-limit"
                    type="number"
                    min={1}
                    max={isApiKey ? 30 : 120}
                    value={rpm}
                    onChange={e => {
                      const val = Number(e.target.value);
                      setRpm(isApiKey ? Math.min(30, Math.max(1, val || 1)) : Math.max(1, val || 1));
                    }}
                  />
                </div>

                <div className="field-block">
                  <label htmlFor="rpd-limit">Requests Per Day (RPD)</label>
                  <input
                    id="rpd-limit"
                    type="number"
                    min={1}
                    max={1000000}
                    value={rpd}
                    onChange={e => setRpd(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>

                <div className="field-block">
                  <label htmlFor="tpm-limit">Tokens Per Minute (TPM)</label>
                  <input
                    id="tpm-limit"
                    type="number"
                    min={500}
                    step={1000}
                    value={tpm}
                    onChange={e => setTpm(Math.max(500, Number(e.target.value) || 500))}
                  />
                </div>

                <div className="field-block">
                  <label htmlFor="tpd-limit">Tokens Per Day (TPD)</label>
                  <input
                    id="tpd-limit"
                    type="number"
                    min={1000}
                    step={10000}
                    value={tpd}
                    onChange={e => setTpd(Math.max(1000, Number(e.target.value) || 1000))}
                  />
                </div>

                <div className="field-block">
                  <label htmlFor="max-output-tokens">Max Output Tokens</label>
                  <input
                    id="max-output-tokens"
                    type="number"
                    min={128}
                    max={131072}
                    step={256}
                    value={maxOutputTokens}
                    onChange={e => setMaxOutputTokens(Math.max(128, Number(e.target.value) || 128))}
                  />
                </div>
              </div>

              <div className="field-block">
                <label htmlFor="temp-input">Temperature (optional, blank = model default; omitted for Gemini 4)</label>
                <input
                  id="temp-input"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  placeholder="Default"
                  value={temperatureText}
                  onChange={e => setTemperatureText(e.target.value)}
                />
              </div>

              <div className="settings-footer-actions">
                <button
                  type="button"
                  className="mini-btn"
                  onClick={async () => {
                    await onResetUsage();
                    setStatusMessage("Usage counters reset.");
                  }}
                >
                  <RotateCcw size={13} /> Reset Counters
                </button>
                <button
                  type="button"
                  className="gh-primary-btn compact"
                  onClick={handleSaveLimitsAndModelConfig}
                  disabled={saving}
                >
                  {saving ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                  Save Model Settings
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

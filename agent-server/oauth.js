// OAuth (MCP authorization spec) support for remote MCP servers.
// Tokens and client registrations are stored on the rig only, in <configDir>/oauth/<server>.json (0600).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class FileOAuthProvider {
  constructor({ dir, server, redirectUrl, onAuthUrl }) {
    this.dir = dir;
    this.server = server;
    this._redirectUrl = redirectUrl;
    this.onAuthUrl = onAuthUrl;
    this.file = path.join(dir, server.replace(/[^\w.-]/g, "_") + ".json");
    this.data = this._load();
    // A client registered for a different redirect URL (e.g. a new quick-tunnel URL) must re-register.
    if (this.data.redirectUrl && this.data.redirectUrl !== redirectUrl) { delete this.data.clientInformation; }
    this.data.redirectUrl = redirectUrl;
  }
  _load() { try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return {}; } }
  _save() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }
  get redirectUrl() { return this._redirectUrl; }
  get clientMetadata() {
    return {
      client_name: "LM Studio Web Agent",
      redirect_uris: [this._redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    this.data.pendingState = crypto.randomBytes(16).toString("hex");
    this._save();
    return this.data.pendingState;
  }
  clientInformation() { return this.data.clientInformation; }
  saveClientInformation(info) { this.data.clientInformation = info; this._save(); }
  tokens() { return this.data.tokens; }
  saveTokens(tokens) { this.data.tokens = tokens; this.data.savedAt = Date.now(); this._save(); }
  redirectToAuthorization(url) { this.data.authUrl = url.toString(); this._save(); this.onAuthUrl?.(url.toString()); }
  saveCodeVerifier(v) { this.data.codeVerifier = v; this._save(); }
  codeVerifier() { if (!this.data.codeVerifier) throw new Error("No code verifier saved"); return this.data.codeVerifier; }
  saveDiscoveryState(s) { this.data.discovery = s; this._save(); }
  discoveryState() { return this.data.discovery; }
  invalidateCredentials(scope) {
    if (scope === "all" || scope === "client") delete this.data.clientInformation;
    if (scope === "all" || scope === "tokens") delete this.data.tokens;
    if (scope === "all" || scope === "verifier") delete this.data.codeVerifier;
    if (scope === "all" || scope === "discovery") delete this.data.discovery;
    this._save();
  }
  get hasTokens() { return !!this.data.tokens?.access_token; }
  get pendingState() { return this.data.pendingState; }
  clear() { this.data = { redirectUrl: this._redirectUrl }; try { fs.unlinkSync(this.file); } catch {} }
}

"use strict";

/**
 * Minimal iCloud web client for the Find My service.
 *
 * Implements Apple's current web sign-in flow (SRP-6a + two-factor authentication + trust token)
 * as used by icloud.com, pyicloud and ioBroker.icloud. Requires Node.js >= 22 (native fetch,
 * webcrypto, Headers.getSetCookie).
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const CLIENT_ID = "d39ba9916b7251055b22c7f910e2ea796ee65e98b2ddecea8f5dde8d9d1a815d";
const AUTH_ENDPOINT = "https://idmsa.apple.com/appleauth/auth/";
const SETUP_ENDPOINT = "https://setup.icloud.com/setup/ws/1/";

// idmsa.apple.com (SRP) needs a browser UA, setup.icloud.com / Find My the pyicloud UA.
const CHROME_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";
const PYICLOUD_USER_AGENT = "python-requests/2.31.0";

const DEFAULT_HEADERS = {
    "User-Agent": PYICLOUD_USER_AGENT,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Origin": "https://www.icloud.com",
    "Referer": "https://www.icloud.com/"
};

const AUTH_HEADERS = {
    "User-Agent": CHROME_USER_AGENT,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Origin": "https://www.icloud.com",
    "Referer": "https://www.icloud.com/",
    "X-Apple-Widget-Key": CLIENT_ID,
    "X-Apple-OAuth-Client-Id": CLIENT_ID,
    "X-Apple-OAuth-Client-Type": "firstPartyAuth",
    "X-Apple-OAuth-Redirect-URI": "https://www.icloud.com",
    "X-Apple-OAuth-Require-Grant-Code": "true",
    "X-Apple-OAuth-Response-Type": "code",
    "X-Apple-OAuth-Response-Mode": "web_message"
};

const SESSION_HEADER_MAP = {
    "x-apple-id-account-country": "accountCountry",
    "x-apple-id-session-id": "sessionId",
    "x-apple-auth-attributes": "authAttributes",
    "x-apple-session-token": "sessionToken",
    "x-apple-twosv-trust-token": "trustToken",
    "scnt": "scnt"
};

const STATUS = Object.freeze({
    IDLE: "idle",
    AUTHENTICATING: "authenticating",
    MFA_REQUIRED: "mfa_required",
    VERIFYING: "verifying",
    READY: "ready",
    ERROR: "error"
});

const MIN_AUTH_TIMEOUT_MS = 30000;
const ERROR_RETRY_DELAY_MS = 5 * 60 * 1000;
const RATE_LIMIT_RETRY_DELAY_MS = 30 * 60 * 1000;
const ACCOUNT_LOCKED_MESSAGE = "Apple has locked this Apple ID for security reasons. Unlock it at iforgot.apple.com.";

class ICloudError extends Error {
    constructor(code, message, httpStatus) {
        super(message);
        this.name = "ICloudError";
        this.code = code;
        this.httpStatus = httpStatus;
    }
}

// ── SRP-6a (Apple GSA variant, SHA-256, 2048-bit group) ──────────────────────

const SRP_N = BigInt("0xac6bdb41324a9a9bf166de5e1389582faf72b6651987ee07fc3192943db56050a37329cbb4a099ed8193e0757767a13dd52312ab4b03310dcd7f48a9da04fd50e8083969edb767b0cf6095179a163ab3661a05fbd5faaae82918a9962f0b93b855f97993ec975eeaa80d740adbf4ff747359d041d5c33ea71d281e446b14773bca97b43a23fb801676bd207a436c6481f1d2b9078717461a5b9d32e688f87748544523b524b0d57d5ea77a2775d2ecfa032cfbdbf52fb3786160279004e57ae6af874e7303ce53299ccc041c7bc308d82a5698f3a8d0c38271ae35f8e9dbfbb694b5c803d89f7ae435de236d525f54759b65e372fcd68ef20fa7111f9e4aff73");
const SRP_G = 2n;
const SRP_N_BYTES = 256;

function bigintToBuffer(n) {
    let hex = n.toString(16);
    if (hex.length % 2) hex = "0" + hex;
    return Buffer.from(hex, "hex");
}

function bufferToBigint(buf) {
    return buf.length ? BigInt("0x" + Buffer.from(buf).toString("hex")) : 0n;
}

function pad(n) {
    const raw = bigintToBuffer(n);
    if (raw.length >= SRP_N_BYTES) return raw;
    return Buffer.concat([Buffer.alloc(SRP_N_BYTES - raw.length), raw]);
}

function sha256(...parts) {
    const h = crypto.createHash("sha256");
    for (const p of parts) h.update(p);
    return h.digest();
}

function modPow(base, exp, mod) {
    if (mod === 1n) return 0n;
    base = ((base % mod) + mod) % mod;
    let result = 1n;
    for (; exp > 0n; exp >>= 1n) {
        if (exp & 1n) result = (result * base) % mod;
        base = (base * base) % mod;
    }
    return result;
}

function srpDerivePassword(protocol, password, salt, iterations) {
    let passHash = sha256(Buffer.from(password, "utf8"));
    if (protocol === "s2k_fo") {
        passHash = Buffer.from(passHash.toString("hex"), "utf8");
    }
    return crypto.pbkdf2Sync(passHash, salt, iterations, 32, "sha256");
}

class SrpClient {
    constructor(username) {
        this.username = username;
        this.a = bufferToBigint(crypto.randomBytes(SRP_N_BYTES));
        this.A = modPow(SRP_G, this.a, SRP_N);
    }

    getInit() {
        return {
            a: bigintToBuffer(this.A).toString("base64"),
            accountName: this.username,
            protocols: ["s2k", "s2k_fo"]
        };
    }

    getComplete(password, serverData) {
        if (serverData.protocol !== "s2k" && serverData.protocol !== "s2k_fo") {
            throw new ICloudError("AUTH_FAILED", "Unsupported SRP protocol: " + serverData.protocol);
        }
        const salt = Buffer.from(serverData.salt, "base64");
        const B = bufferToBigint(Buffer.from(serverData.b, "base64"));
        if (B % SRP_N === 0n) {
            throw new ICloudError("AUTH_FAILED", "Invalid SRP server value");
        }
        const k = bufferToBigint(sha256(bigintToBuffer(SRP_N), pad(SRP_G)));
        const u = bufferToBigint(sha256(pad(this.A), pad(B)));
        const p = srpDerivePassword(serverData.protocol, password, salt, serverData.iteration);
        // Apple GSA mode: the identity part of the inner hash is empty.
        const x = bufferToBigint(sha256(salt, sha256(Buffer.from(":"), p)));
        const S = modPow(B - k * modPow(SRP_G, x, SRP_N), this.a + u * x, SRP_N);
        const K = sha256(bigintToBuffer(S));

        const hN = sha256(bigintToBuffer(SRP_N));
        const hG = sha256(pad(SRP_G));
        const hNxorG = Buffer.alloc(hN.length);
        for (let i = 0; i < hN.length; i++) hNxorG[i] = hN[i] ^ hG[i];

        const M1 = sha256(hNxorG, sha256(Buffer.from(this.username, "utf8")), salt, bigintToBuffer(this.A), bigintToBuffer(B), K);
        const M2 = sha256(bigintToBuffer(this.A), M1, K);
        return {
            accountName: this.username,
            m1: M1.toString("base64"),
            m2: M2.toString("base64"),
            c: serverData.c
        };
    }
}

// ── Minimal persistent cookie jar ────────────────────────────────────────────

class CookieJar {
    constructor(cookies) {
        this.cookies = Array.isArray(cookies) ? cookies : [];
        this.purgeExpired();
    }

    purgeExpired() {
        const now = Date.now();
        this.cookies = this.cookies.filter(c => c.expires == null || c.expires > now);
    }

    store(url, setCookieHeaders) {
        if (!setCookieHeaders || !setCookieHeaders.length) return;
        const host = new URL(url).hostname.toLowerCase();
        for (const header of setCookieHeaders) {
            const parts = header.split(";");
            const eq = parts[0].indexOf("=");
            if (eq <= 0) continue;
            const cookie = {
                name: parts[0].slice(0, eq).trim(),
                value: parts[0].slice(eq + 1).trim(),
                domain: host,
                hostOnly: true,
                path: "/",
                expires: null,
                secure: false
            };
            let maxAge = null;
            for (const attr of parts.slice(1)) {
                const i = attr.indexOf("=");
                const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
                const val = i < 0 ? "" : attr.slice(i + 1).trim();
                if (key === "domain" && val) {
                    const domain = val.replace(/^\./, "").toLowerCase();
                    if (host === domain || host.endsWith("." + domain)) {
                        cookie.domain = domain;
                        cookie.hostOnly = false;
                    }
                } else if (key === "path" && val.startsWith("/")) {
                    cookie.path = val;
                } else if (key === "expires") {
                    const t = Date.parse(val);
                    if (!isNaN(t)) cookie.expires = t;
                } else if (key === "max-age") {
                    const n = parseInt(val, 10);
                    if (!isNaN(n)) maxAge = n;
                } else if (key === "secure") {
                    cookie.secure = true;
                }
            }
            if (maxAge !== null) cookie.expires = Date.now() + maxAge * 1000;
            this.cookies = this.cookies.filter(c => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
            if (cookie.expires == null || cookie.expires > Date.now()) {
                this.cookies.push(cookie);
            }
        }
    }

    header(url) {
        this.purgeExpired();
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        const reqPath = u.pathname || "/";
        return this.cookies
            .filter(c => (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith("." + c.domain)))
            .filter(c => reqPath === c.path || reqPath.startsWith(c.path.endsWith("/") ? c.path : c.path + "/"))
            .filter(c => !c.secure || u.protocol === "https:")
            .map(c => c.name + "=" + c.value)
            .join("; ");
    }

    clear() {
        this.cookies = [];
    }

    toJSON() {
        return this.cookies;
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function parseServiceErrors(body) {
    try {
        const data = JSON.parse(body);
        const errors = data && (data.serviceErrors || data.service_errors);
        return Array.isArray(errors) ? errors : [];
    } catch (e) {
        return [];
    }
}

function isAccountLocked(body) {
    if (parseServiceErrors(body).some(e => String(e && e.code) === "-20209")) return true;
    return /"code"\s*:\s*"?-20209"?/.test(body || "");
}

function requiresMfa(accountInfo) {
    if (!accountInfo) return true;
    const hsaVersion = (accountInfo.dsInfo && accountInfo.dsInfo.hsaVersion) || 0;
    return hsaVersion >= 2 && (accountInfo.hsaChallengeRequired === true || accountInfo.hsaTrustedBrowser === false);
}

// ── iCloud client ────────────────────────────────────────────────────────────

class ICloudClient extends EventEmitter {
    /**
     * @param {object} options
     * @param {string} options.username Apple ID
     * @param {string} options.password Apple ID password
     * @param {string} options.dataDir Directory used to persist the session (trust token, cookies)
     * @param {number} [options.timeout] Request timeout in milliseconds
     * @param {function} [options.log] Debug logger
     */
    constructor(options) {
        super();
        this.username = (options.username || "").trim();
        this.password = options.password || "";
        this.dataDir = options.dataDir;
        this.timeout = options.timeout > 0 ? options.timeout : 10000;
        this.log = typeof options.log === "function" ? options.log : function() {};

        this.status = STATUS.IDLE;
        this.lastError = null;
        this.retryAfter = 0;
        this.accountInfo = null;
        this.trustedPhones = [];
        this.smsVerification = null;
        this._authPromise = null;
        this.closed = false;

        this.session = {};
        this.jar = new CookieJar();
        this._load();
        if (!this.session.clientId) {
            this.session.clientId = "auth-" + crypto.randomUUID().toLowerCase();
        }
    }

    // ── Persistence ──

    get sessionFile() {
        const id = crypto.createHash("sha256").update(this.username.toLowerCase()).digest("hex").slice(0, 32);
        return path.join(this.dataDir, id + ".json");
    }

    _load() {
        if (!this.dataDir || !this.username) return;
        try {
            const data = JSON.parse(fs.readFileSync(this.sessionFile, "utf8"));
            this.session = data.session || {};
            this.jar = new CookieJar(data.cookies);
        } catch (e) {
            // No persisted session yet.
        }
    }

    _save() {
        if (!this.dataDir || !this.username || this.closed) return;
        try {
            fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(this.sessionFile, JSON.stringify({ session: this.session, cookies: this.jar.toJSON() }), { mode: 0o600 });
        } catch (e) {
            this.log("Unable to persist iCloud session: " + e.message);
        }
    }

    _clearStaleSession() {
        const { clientId, trustToken } = this.session;
        this.session = { clientId, trustToken };
        this.jar.clear();
        this._save();
    }

    /** Removes all persisted session data, including the trust token. */
    clearSession() {
        this.session = { clientId: this.session.clientId };
        this.jar.clear();
        this.accountInfo = null;
        try {
            fs.unlinkSync(this.sessionFile);
        } catch (e) {
            // File may not exist.
        }
    }

    close() {
        this.closed = true;
        this.removeAllListeners();
    }

    // ── State ──

    _setStatus(status, error) {
        this.status = status;
        this.lastError = error || null;
        if (status === STATUS.ERROR && error) {
            if (error.code === "AUTH_FAILED" || error.code === "ACCOUNT_LOCKED") {
                // Retrying with wrong credentials would get the Apple ID locked.
                this.retryAfter = Infinity;
            } else if (error.code === "RATE_LIMITED") {
                this.retryAfter = Date.now() + RATE_LIMIT_RETRY_DELAY_MS;
            } else {
                this.retryAfter = Date.now() + ERROR_RETRY_DELAY_MS;
            }
        } else {
            this.retryAfter = 0;
        }
        if (!this.closed) this.emit("status", this.getStatus());
    }

    getStatus() {
        const phone = this.trustedPhones[0];
        return {
            status: this.status,
            message: this.lastError ? this.lastError.message : null,
            errorCode: this.lastError ? this.lastError.code : null,
            trustedPhone: phone ? (phone.numberWithDialCode || phone.obfuscatedNumber || null) : null
        };
    }

    // ── HTTP ──

    _extractSessionHeaders(headers) {
        for (const [header, prop] of Object.entries(SESSION_HEADER_MAP)) {
            const value = headers.get(header);
            if (value) this.session[prop] = value;
        }
        if (!headers.get("x-apple-id-session-id")) {
            const fallback = headers.get("x-apple-session-token");
            if (fallback) this.session.sessionId = fallback;
        }
    }

    async _request(url, options) {
        options = options || {};
        let method = options.method || "GET";
        let body = options.body;
        const headers = options.headers || {};
        const timeout = options.timeout || this.timeout;
        let current = url;

        for (let redirects = 0; redirects < 5; redirects++) {
            const reqHeaders = Object.assign({}, headers);
            const cookie = this.jar.header(current);
            if (cookie) reqHeaders.Cookie = cookie;

            let res;
            let text;
            try {
                res = await fetch(current, {
                    method,
                    headers: reqHeaders,
                    body,
                    redirect: "manual",
                    signal: AbortSignal.timeout(timeout)
                });
                this.jar.store(current, res.headers.getSetCookie());
                this._extractSessionHeaders(res.headers);
                text = await res.text();
            } catch (e) {
                if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
                    throw new ICloudError("TIMEOUT", "Request to " + new URL(current).hostname + " timed out");
                }
                throw new ICloudError("NETWORK", "Request to " + new URL(current).hostname + " failed: " + (e && e.message));
            }

            const location = res.headers.get("location");
            if ([301, 302, 303, 307, 308].includes(res.status) && location) {
                current = new URL(location, current).toString();
                if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
                    method = "GET";
                    body = undefined;
                }
                continue;
            }

            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch (e) {
                data = null;
            }
            return { status: res.status, ok: res.ok, text, data };
        }
        throw new ICloudError("NETWORK", "Too many redirects");
    }

    _authHeaders() {
        const h = Object.assign({}, AUTH_HEADERS, {
            "X-Apple-OAuth-State": this.session.clientId,
            // Required by Apple since 2026-12-11, otherwise signin/init answers with a 503.
            "X-Apple-Frame-Id": this.session.clientId
        });
        if (this.session.scnt) h.scnt = this.session.scnt;
        if (this.session.sessionId) h["X-Apple-ID-Session-Id"] = this.session.sessionId;
        return h;
    }

    _mfaHeaders() {
        const h = this._authHeaders();
        h.Referer = "https://idmsa.apple.com";
        if (this.session.authAttributes) h["X-Apple-Auth-Attributes"] = this.session.authAttributes;
        return h;
    }

    get _authTimeout() {
        return Math.max(this.timeout, MIN_AUTH_TIMEOUT_MS);
    }

    // ── Authentication ──

    /**
     * Signs in to iCloud. Resolves when the session is ready or when a 2FA code is required
     * (check `status`). Rejects with an ICloudError on failure.
     */
    authenticate() {
        if (this._authPromise) return this._authPromise;
        this._authPromise = (async () => {
            this._setStatus(STATUS.AUTHENTICATING);
            try {
                await this._authenticate();
            } catch (e) {
                const err = e instanceof ICloudError ? e : new ICloudError("ERROR", e.message);
                this._setStatus(STATUS.ERROR, err);
                throw err;
            } finally {
                this._authPromise = null;
            }
        })();
        return this._authPromise;
    }

    async _authenticate() {
        if (!this.username || !this.password) {
            throw new ICloudError("AUTH_FAILED", "Apple ID and password are required");
        }

        if (this.session.sessionToken && await this._validateSession()) {
            this._save();
            this._setStatus(STATUS.READY);
            return;
        }

        const hadSession = !!(this.session.scnt || this.session.sessionId);
        let res;
        for (let attempt = 0; attempt < 2; attempt++) {
            res = await this._srpSignIn();
            if ((res.status === 401 || res.status === 403) && hadSession && attempt === 0 && !isAccountLocked(res.text)) {
                this.log("Sign-in rejected with a stale session, retrying with a fresh one");
                this._clearStaleSession();
                continue;
            }
            break;
        }

        if (res.status === 200) {
            this._save();
            const login = await this._accountLogin();
            if (login.status !== 200) {
                throw this._describeHttpError("iCloud account login", login);
            }
            if (requiresMfa(this.accountInfo)) {
                await this._startMfa();
            } else {
                this._setStatus(STATUS.READY);
            }
        } else if (res.status === 409) {
            this._save();
            // accountLogin triggers the 2FA push to trusted devices as a side effect.
            let login = null;
            try {
                login = await this._accountLogin();
            } catch (e) {
                if (e.code === "ACCOUNT_LOCKED") throw e;
                this.log("accountLogin after 409 failed: " + e.message);
            }
            if (login && login.status === 200 && !requiresMfa(this.accountInfo)) {
                this._setStatus(STATUS.READY);
            } else {
                await this._startMfa();
            }
        } else if (isAccountLocked(res.text)) {
            throw new ICloudError("ACCOUNT_LOCKED", ACCOUNT_LOCKED_MESSAGE);
        } else if (res.status === 401 || res.status === 403) {
            this._clearStaleSession();
            throw new ICloudError("AUTH_FAILED", "Apple rejected the sign-in (HTTP " + res.status + "). Please check your Apple ID and password.", res.status);
        } else if (res.status === 503) {
            this._save();
            throw new ICloudError("RATE_LIMITED", "Apple temporarily blocked sign-in (HTTP 503). Please wait 30-60 minutes before trying again.", 503);
        } else {
            throw this._describeHttpError("Sign-in", res);
        }
    }

    async _validateSession() {
        try {
            const res = await this._request(SETUP_ENDPOINT + "validate", {
                method: "POST",
                headers: DEFAULT_HEADERS,
                body: "null",
                timeout: this._authTimeout
            });
            if (res.status === 200 && res.data && res.data.webservices) {
                this.accountInfo = res.data;
                return !requiresMfa(this.accountInfo);
            }
            this.log("Stored iCloud session is no longer valid (HTTP " + res.status + ")");
        } catch (e) {
            this.log("Session validation failed: " + e.message);
        }
        return false;
    }

    async _srpSignIn() {
        let completeData = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            const srp = new SrpClient(this.username);
            const init = await this._request(AUTH_ENDPOINT + "signin/init", {
                method: "POST",
                headers: this._authHeaders(),
                body: JSON.stringify(srp.getInit()),
                timeout: this._authTimeout
            });
            if (init.ok && init.data) {
                completeData = srp.getComplete(this.password, init.data);
                break;
            }
            if (isAccountLocked(init.text)) {
                throw new ICloudError("ACCOUNT_LOCKED", ACCOUNT_LOCKED_MESSAGE);
            }
            if (init.status === 409 && attempt === 0) {
                // The persisted session is stuck in an unfinished 2FA phase: discard it and retry.
                this._clearStaleSession();
                continue;
            }
            if (init.status === 503) {
                this._save();
                throw new ICloudError("RATE_LIMITED", "Apple temporarily blocked sign-in (HTTP 503). Please wait 30-60 minutes before trying again.", 503);
            }
            if (init.status === 409) this._clearStaleSession();
            throw this._describeHttpError("Sign-in (SRP init)", init);
        }

        const body = Object.assign({}, completeData, {
            trustTokens: this.session.trustToken ? [this.session.trustToken] : [],
            rememberMe: true
        });
        return this._request(AUTH_ENDPOINT + "signin/complete?isRememberMeEnabled=true", {
            method: "POST",
            headers: this._authHeaders(),
            body: JSON.stringify(body),
            timeout: this._authTimeout
        });
    }

    async _accountLogin() {
        const res = await this._request(SETUP_ENDPOINT + "accountLogin", {
            method: "POST",
            headers: DEFAULT_HEADERS,
            body: JSON.stringify({
                accountCountryCode: this.session.accountCountry,
                dsWebAuthToken: this.session.sessionToken,
                extended_login: true,
                trustToken: this.session.trustToken || ""
            }),
            timeout: this._authTimeout
        });
        this._save();
        if (res.status === 200 && res.data) {
            this.accountInfo = res.data;
        } else if (isAccountLocked(res.text)) {
            throw new ICloudError("ACCOUNT_LOCKED", ACCOUNT_LOCKED_MESSAGE);
        }
        return res;
    }

    async _refreshAuthOptions() {
        const res = await this._request(AUTH_ENDPOINT.replace(/\/$/, ""), {
            headers: this._mfaHeaders(),
            timeout: this._authTimeout
        });
        const options = res.data || {};
        const verification = options.phoneNumberVerification || {};
        const list = options.trustedPhoneNumbers || verification.trustedPhoneNumbers;
        const primary = options.trustedPhoneNumber || verification.trustedPhoneNumber;
        const phones = Array.isArray(list) ? list.filter(p => p && p.id !== undefined) : [];
        if (primary && primary.id !== undefined) {
            this.trustedPhones = [primary].concat(phones.filter(p => String(p.id) !== String(primary.id)));
        } else if (phones.length) {
            this.trustedPhones = phones;
        }
        return res;
    }

    async _startMfa() {
        try {
            await this._refreshAuthOptions();
            // Explicitly ask Apple to push the code to the trusted devices.
            await this._request(AUTH_ENDPOINT + "verify/trusteddevice", {
                method: "PUT",
                headers: this._mfaHeaders(),
                timeout: this._authTimeout
            });
        } catch (e) {
            this.log("Requesting the 2FA push failed: " + e.message);
        }
        this.smsVerification = null;
        this._save();
        this._setStatus(STATUS.MFA_REQUIRED);
    }

    /**
     * Asks Apple to send the 2FA code by SMS to the primary trusted phone number.
     * @returns {Promise<string|null>} The (obfuscated) phone number the code was sent to.
     */
    async requestSmsCode() {
        if (this.status !== STATUS.MFA_REQUIRED) {
            throw new ICloudError("INVALID_STATE", "No 2FA code is currently requested. Start the sign-in first.");
        }
        try {
            await this._refreshAuthOptions();
        } catch (e) {
            this.log("Refreshing 2FA options failed: " + e.message);
        }
        const phone = this.trustedPhones[0];
        const payload = { id: phone ? phone.id : 1 };
        if (phone && typeof phone.nonFTEU === "boolean") payload.nonFTEU = phone.nonFTEU;

        let sent = payload;
        let res = await this._putVerifyPhone(payload);
        if (!res.ok && res.status >= 500 && phone) {
            sent = Object.assign({}, phone, { id: phone.id });
            res = await this._putVerifyPhone(sent);
        }
        this._save();
        if (!res.ok) {
            throw this._describeHttpError("SMS request", res);
        }
        const mode = (res.data && (res.data.mode || (res.data.phoneNumber && res.data.phoneNumber.pushMode))) || "sms";
        this.smsVerification = { phoneNumber: sent, mode };
        return phone ? (phone.numberWithDialCode || phone.obfuscatedNumber || null) : null;
    }

    _putVerifyPhone(phoneNumber) {
        return this._request(AUTH_ENDPOINT + "verify/phone", {
            method: "PUT",
            headers: this._mfaHeaders(),
            body: JSON.stringify({ phoneNumber, mode: "sms" }),
            timeout: this._authTimeout
        });
    }

    /**
     * Submits the 6-digit 2FA code, trusts this client and finishes the iCloud login.
     */
    async verifyCode(code) {
        code = String(code || "").replace(/\D/g, "");
        if (code.length !== 6) {
            throw new ICloudError("INVALID_CODE", "The verification code must have 6 digits");
        }
        if (this.status !== STATUS.MFA_REQUIRED) {
            throw new ICloudError("INVALID_STATE", "No 2FA code is currently requested. Start the sign-in first.");
        }
        this._setStatus(STATUS.VERIFYING);

        try {
            // Apple issues different codes for the device push and the SMS channel and each
            // endpoint only knows its own code, so both endpoints are tried.
            const primary = this.smsVerification ? "sms" : "device";
            const channels = [primary, primary === "sms" ? "device" : "sms"];
            let last = null;
            let accepted = false;
            for (const channel of channels) {
                last = await this._submitCode(channel, code);
                const codes = parseServiceErrors(last.text).map(e => String(e && e.code));
                if (last.status === 200 || last.status === 204 || (last.status === 409 && !codes.includes("-21669") && !codes.includes("-21670"))) {
                    accepted = true;
                    break;
                }
                if (codes.includes("-21670")) break;
            }
            if (!accepted) {
                const codes = parseServiceErrors(last && last.text).map(e => String(e && e.code));
                let message;
                if (codes.includes("-21670")) {
                    message = "Too many failed attempts. Apple has temporarily locked code entry; please sign in again later.";
                } else if (codes.includes("-21669")) {
                    message = "Apple rejected the verification code (wrong or expired). Request a new code and try again.";
                } else {
                    message = "Code verification failed (HTTP " + (last ? last.status : "?") + ")";
                }
                // Keep the 2FA state so the user can retry with a new code.
                this._save();
                this._setStatus(STATUS.MFA_REQUIRED, new ICloudError("INVALID_CODE", message, last && last.status));
                throw this.lastError;
            }

            // Trust this client so future sign-ins skip 2FA (trust token).
            await this._request(AUTH_ENDPOINT + "2sv/trust", {
                headers: this._mfaHeaders(),
                timeout: this._authTimeout
            });
            this._save();

            const login = await this._accountLogin();
            if (login.status !== 200) {
                throw this._describeHttpError("iCloud account login", login);
            }
            if (requiresMfa(this.accountInfo)) {
                throw new ICloudError("ERROR", "Apple still requires two-factor authentication after verifying the code. Please sign in again.");
            }
            this.smsVerification = null;
            this.trustedPhones = [];
            this._setStatus(STATUS.READY);
        } catch (e) {
            if (this.status === STATUS.VERIFYING) {
                const err = e instanceof ICloudError ? e : new ICloudError("ERROR", e.message);
                this._setStatus(STATUS.ERROR, err);
                throw err;
            }
            throw e;
        }
    }

    _submitCode(channel, code) {
        if (channel === "sms") {
            const phone = this.trustedPhones[0];
            let phoneNumber;
            if (this.smsVerification) {
                phoneNumber = this.smsVerification.phoneNumber;
            } else {
                phoneNumber = { id: phone ? phone.id : 1 };
                if (phone && typeof phone.nonFTEU === "boolean") phoneNumber.nonFTEU = phone.nonFTEU;
            }
            const mode = (this.smsVerification && this.smsVerification.mode) || (phone && phone.pushMode) || "sms";
            return this._request(AUTH_ENDPOINT + "verify/phone/securitycode", {
                method: "POST",
                headers: this._mfaHeaders(),
                body: JSON.stringify({ phoneNumber, securityCode: { code }, mode }),
                timeout: this._authTimeout
            });
        }
        return this._request(AUTH_ENDPOINT + "verify/trusteddevice/securitycode", {
            method: "POST",
            headers: this._mfaHeaders(),
            body: JSON.stringify({ securityCode: { code } }),
            timeout: this._authTimeout
        });
    }

    _describeHttpError(what, res) {
        const errors = parseServiceErrors(res.text);
        const appleMessage = errors.map(e => e && e.message).filter(Boolean)[0];
        let detail = appleMessage;
        if (!detail && res.text && !/^\s*</.test(res.text)) detail = res.text.slice(0, 200);
        return new ICloudError("HTTP_ERROR", what + " failed (HTTP " + res.status + ")" + (detail ? ": " + detail : ""), res.status);
    }

    /**
     * Makes sure there is a usable iCloud session. Signs in automatically when possible.
     * Rejects with code MFA_REQUIRED when a 2FA code must be entered first.
     */
    async ensureReady() {
        if (this.status === STATUS.READY) return;
        if (this._authPromise) {
            await this._authPromise;
        } else if (this.status === STATUS.MFA_REQUIRED || this.status === STATUS.VERIFYING) {
            throw new ICloudError("MFA_REQUIRED", "Two-factor authentication code required");
        } else if (this.status === STATUS.ERROR && Date.now() < this.retryAfter) {
            throw this.lastError;
        } else {
            await this.authenticate();
        }
        if (this.status === STATUS.MFA_REQUIRED) {
            throw new ICloudError("MFA_REQUIRED", "Two-factor authentication code required");
        }
        if (this.status !== STATUS.READY) {
            throw this.lastError || new ICloudError("ERROR", "iCloud session is not ready");
        }
    }

    // ── Find My ──

    _findMyUrl() {
        const ws = this.accountInfo && this.accountInfo.webservices;
        const url = ws && ws.findme && ws.findme.url;
        if (!url) {
            throw new ICloudError("SERVICE_UNAVAILABLE", "The Find My service is not available for this Apple ID");
        }
        return url.replace(/\/$/, "");
    }

    async _findMyPost(endpoint, payload) {
        await this.ensureReady();
        const send = () => this._request(this._findMyUrl() + "/fmipservice/client/web/" + endpoint, {
            method: "POST",
            headers: DEFAULT_HEADERS,
            body: JSON.stringify(payload)
        });

        let res = await send();
        if ([401, 403, 421, 450, 500].includes(res.status)) {
            // Session expired or webservices moved: refresh them and retry once.
            this.log("Find My answered HTTP " + res.status + ", refreshing the iCloud session");
            let refreshed = false;
            try {
                const login = await this._accountLogin();
                refreshed = login.status === 200 && !requiresMfa(this.accountInfo);
            } catch (e) {
                this.log("Refreshing iCloud webservices failed: " + e.message);
            }
            if (!refreshed) {
                this.status = STATUS.IDLE;
                await this.ensureReady();
            }
            res = await send();
        }

        if (res.status === 450 && this.accountInfo && this.accountInfo.termsUpdateNeeded) {
            throw new ICloudError("TERMS_UPDATE", "Please sign in at icloud.com and accept the updated iCloud terms", 450);
        }
        if (!res.ok) {
            throw new ICloudError("HTTP_ERROR", "Find My request '" + endpoint + "' failed (HTTP " + res.status + ")", res.status);
        }
        return res.data || {};
    }

    /** Returns the list of devices (same format as the former fmipmobile initClient content). */
    async refreshDevices() {
        const data = await this._findMyPost("refreshClient", {
            clientContext: {
                fmly: false,
                shouldLocate: true,
                deviceListVersion: 1,
                selectedDevice: "all"
            }
        });
        return Array.isArray(data.content) ? data.content : [];
    }

    playSound(deviceId, subject) {
        return this._findMyPost("playSound", {
            device: deviceId,
            subject: subject || "Find My iPhone Alert",
            clientContext: { fmly: true }
        });
    }

    sendMessage(deviceId, options) {
        options = options || {};
        return this._findMyPost("sendMessage", {
            device: deviceId,
            subject: options.subject || "Find My iPhone Alert",
            sound: !!options.sound,
            userText: true,
            text: options.text || ""
        });
    }
}

module.exports = { ICloudClient, ICloudError, STATUS, SrpClient, CookieJar };

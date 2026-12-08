"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const child_process_1 = require("child_process");
// ─── Antigravity CLI (`agy usage --json`) ─────────────────────────────────────
let cachedAgyBinary = null;
function getCandidateAgyBinaries() {
    const candidates = [];
    const config = vscode.workspace.getConfiguration('quoto');
    const configuredPath = (config.get('agyPath', '') || '').trim();
    if (configuredPath) {
        candidates.push(configuredPath);
    }
    const home = os.homedir();
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'agy.exe' : 'agy';
    // Prefer Antigravity IDE's auto-updated managed binary first
    candidates.push(path.join(home, '.gemini', 'bin', binName));
    // Platform-specific common install locations
    if (isWin) {
        const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        candidates.push(path.join(localAppData, 'agy', 'bin', binName));
        candidates.push(path.join(localAppData, 'Programs', 'agy', binName));
    }
    else {
        candidates.push(path.join(home, '.local', 'bin', binName));
        candidates.push('/usr/local/bin/agy');
        candidates.push('/opt/homebrew/bin/agy');
    }
    // Fallback to PATH lookup
    candidates.push(binName);
    const seen = new Set();
    const resolved = [];
    for (const candidate of candidates) {
        const key = isWin ? candidate.toLowerCase() : candidate;
        if (seen.has(key))
            continue;
        if (candidate === binName || fs.existsSync(candidate)) {
            seen.add(key);
            resolved.push(candidate);
        }
    }
    return resolved;
}
function normalizeAgyUsageResponse(raw) {
    const groups = raw.command?.data?.groups;
    if (Array.isArray(groups) && groups.length > 0) {
        return {
            response: {
                description: raw.command?.data?.description,
                groups: groups.map((g) => ({
                    displayName: g.name ?? '',
                    description: g.description ?? '',
                    buckets: (g.buckets ?? []).map((b) => ({
                        bucketId: b.id ?? '',
                        displayName: b.name ?? '',
                        description: b.description ?? '',
                        window: b.window ?? '',
                        remainingFraction: b.remaining_fraction ?? 0,
                        resetTime: b.reset_time ?? ''
                    }))
                }))
            }
        };
    }
    // Fallback: parse tab-separated text response if structured command.data.groups is absent
    if (typeof raw.response === 'string' && raw.response.trim().length > 0) {
        const groupMap = new Map();
        const lines = raw.response.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (const line of lines) {
            const parts = line.split('\t');
            if (parts.length < 4)
                continue;
            const [groupName, bucketName, percentStr, resetTime] = parts;
            const pct = parseFloat(percentStr.replace('%', ''));
            if (isNaN(pct))
                continue;
            let group = groupMap.get(groupName);
            if (!group) {
                group = { displayName: groupName, description: '', buckets: [] };
                groupMap.set(groupName, group);
            }
            const lowerBucket = bucketName.toLowerCase();
            const window = lowerBucket.includes('weekly')
                ? 'weekly'
                : (lowerBucket.includes('five hour') || lowerBucket.includes('5-hour') || lowerBucket.includes('5h'))
                    ? '5h'
                    : '';
            group.buckets.push({
                bucketId: `${groupName.toLowerCase().replace(/\s+/g, '-')}-${window || 'other'}`,
                displayName: bucketName,
                description: '',
                window,
                remainingFraction: pct / 100,
                resetTime
            });
        }
        if (groupMap.size > 0) {
            return { response: { groups: Array.from(groupMap.values()) } };
        }
    }
    throw new Error('Unexpected response format from agy usage.');
}
function runAgyUsage(binaryPath) {
    return new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(binaryPath, ['usage', '--json'], {
            timeout: 20000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true
        }, (err, stdout, stderr) => {
            if (err) {
                const detail = (stderr || err.message || '').trim();
                reject(new Error(detail || `Failed to run ${binaryPath}`));
                return;
            }
            const trimmed = stdout.trim();
            if (!trimmed) {
                reject(new Error(`Empty output from ${binaryPath} usage --json`));
                return;
            }
            try {
                // Handle case where CLI outputs log lines before/after the JSON payload
                const jsonLine = trimmed.startsWith('{')
                    ? trimmed
                    : (trimmed.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{')) ?? trimmed);
                const parsed = JSON.parse(jsonLine);
                if (parsed.status && parsed.status !== 'SUCCESS') {
                    reject(new Error(`agy usage returned status ${parsed.status}`));
                    return;
                }
                resolve(normalizeAgyUsageResponse(parsed));
            }
            catch (parseErr) {
                reject(new Error(`Failed to parse agy usage JSON: ${parseErr}`));
            }
        });
    });
}
async function fetchUserQuotaSummaryFromCli() {
    const candidates = getCandidateAgyBinaries();
    const ordered = [];
    if (cachedAgyBinary) {
        ordered.push(cachedAgyBinary);
    }
    for (const c of candidates) {
        if (!ordered.includes(c)) {
            ordered.push(c);
        }
    }
    if (ordered.length === 0) {
        throw new Error('Antigravity CLI (agy) not found.');
    }
    let lastError = null;
    for (const binary of ordered) {
        try {
            const summary = await runAgyUsage(binary);
            cachedAgyBinary = binary;
            return summary;
        }
        catch (err) {
            if (cachedAgyBinary === binary) {
                cachedAgyBinary = null;
            }
            lastError = err instanceof Error ? err : new Error(String(err));
        }
    }
    throw lastError ?? new Error('Failed to fetch quota from Antigravity CLI.');
}
// ─── Legacy Language Server Discovery (Fallback for older Antigravity IDE) ───
let cachedLsInfo = null;
/**
 * Resolves potential log directories across Windows, macOS, and Linux
 */
function getCandidateLogDirs() {
    const home = os.homedir();
    const platform = process.platform;
    const dirs = [];
    if (platform === 'win32') {
        const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
        dirs.push(path.join(appData, 'Antigravity IDE', 'logs'));
        dirs.push(path.join(appData, 'Antigravity', 'logs'));
        dirs.push(path.join(home, '.gemini', 'antigravity-ide', 'logs'));
    }
    else if (platform === 'darwin') {
        dirs.push(path.join(home, 'Library', 'Application Support', 'Antigravity IDE', 'logs'));
        dirs.push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs'));
        dirs.push(path.join(home, '.gemini', 'antigravity-ide', 'logs'));
    }
    else {
        // Linux and other Unix-like systems
        const configDir = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
        dirs.push(path.join(configDir, 'Antigravity IDE', 'logs'));
        dirs.push(path.join(configDir, 'Antigravity', 'logs'));
        dirs.push(path.join(home, '.gemini', 'antigravity-ide', 'logs'));
    }
    return dirs.filter(d => fs.existsSync(d));
}
/**
 * Reads up to maxBytes from the beginning of a file to avoid loading huge logs into memory.
 */
function readLogHeader(filePath, maxBytes = 64 * 1024) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const buffer = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
        return buffer.toString('utf8', 0, bytesRead);
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            }
            catch {
                // ignore close error
            }
        }
    }
}
/**
 * Finds the Antigravity Language Server port and CSRF token from the latest ls-main.log
 */
function findLanguageServerInfo() {
    const candidateDirs = getCandidateLogDirs();
    if (candidateDirs.length === 0) {
        return null;
    }
    let newestFile = null;
    let newestMtime = 0;
    for (const logsDir of candidateDirs) {
        try {
            const dirs = fs.readdirSync(logsDir);
            for (const d of dirs) {
                const candidate = path.join(logsDir, d, 'ls-main.log');
                if (fs.existsSync(candidate)) {
                    const stat = fs.statSync(candidate);
                    if (stat.mtimeMs > newestMtime) {
                        newestMtime = stat.mtimeMs;
                        newestFile = candidate;
                    }
                }
            }
        }
        catch {
            continue;
        }
    }
    if (!newestFile) {
        return null;
    }
    try {
        const content = readLogHeader(newestFile);
        const csrfMatch = content.match(/--csrf_token\s+([a-f0-9-]+)/i);
        const portMatch = content.match(/LS started on port\s+(\d+)/i) ||
            content.match(/listening on random port at\s+(\d+)\s+for HTTPS/i);
        if (csrfMatch && portMatch) {
            return {
                csrfToken: csrfMatch[1],
                port: parseInt(portMatch[1], 10),
                sourceFile: newestFile
            };
        }
    }
    catch {
        return null;
    }
    return null;
}
/**
 * Legacy fallback: fetches the user quota summary from Antigravity Language Server via Connect RPC
 */
async function fetchUserQuotaSummaryFromLegacyLS(forceRefresh = false) {
    if (!cachedLsInfo) {
        cachedLsInfo = findLanguageServerInfo();
    }
    if (!cachedLsInfo) {
        throw new Error('Antigravity Language Server not detected in logs.');
    }
    const payload = JSON.stringify({ forceRefresh });
    const options = {
        hostname: '127.0.0.1',
        port: cachedLsInfo.port,
        path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': cachedLsInfo.csrfToken,
            'Content-Length': Buffer.byteLength(payload)
        },
        rejectUnauthorized: false,
        timeout: 8000
    };
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        const parsed = JSON.parse(data);
                        resolve(parsed);
                    }
                    catch (e) {
                        reject(new Error(`Failed to parse response JSON: ${e}`));
                    }
                }
                else {
                    // If 401 or 400, cached LS info might be stale
                    cachedLsInfo = null;
                    reject(new Error(`Server returned HTTP ${res.statusCode}: ${data}`));
                }
            });
        });
        req.on('error', (err) => {
            cachedLsInfo = null; // Re-detect on next attempt
            reject(err);
        });
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request to Antigravity Language Server timed out'));
        });
        req.write(payload);
        req.end();
    });
}
/**
 * Fetches the user quota summary using the Antigravity CLI (`agy usage --json`),
 * falling back to the legacy local Language Server RPC if needed.
 */
async function fetchUserQuotaSummary(forceRefresh = false) {
    try {
        return await fetchUserQuotaSummaryFromCli();
    }
    catch (cliErr) {
        try {
            return await fetchUserQuotaSummaryFromLegacyLS(forceRefresh);
        }
        catch {
            throw cliErr;
        }
    }
}
// ─── Data Extraction Helpers ──────────────────────────────────────────────────
function parseModelBucket(group) {
    if (!group.buckets || group.buckets.length === 0) {
        return undefined;
    }
    const weeklyBucket = group.buckets.find(b => b.window === 'weekly' ||
        b.bucketId.includes('weekly') ||
        b.displayName.toLowerCase().includes('weekly'));
    const fiveHourBucket = group.buckets.find(b => b.window === '5h' ||
        b.bucketId.includes('5h') ||
        b.displayName.toLowerCase().includes('five hour') ||
        b.displayName.toLowerCase().includes('5-hour'));
    if (!weeklyBucket) {
        return undefined;
    }
    return {
        weeklyPercent: Math.round((weeklyBucket.remainingFraction ?? 0) * 100),
        weeklyResetTime: weeklyBucket.resetTime,
        fiveHourPercent: fiveHourBucket ? Math.round((fiveHourBucket.remainingFraction ?? 0) * 100) : undefined,
        fiveHourResetTime: fiveHourBucket?.resetTime
    };
}
function parseQuotaSummary(data) {
    const groups = data.response?.groups ?? [];
    let gemini;
    let claude;
    for (const group of groups) {
        const name = group.displayName.toLowerCase();
        if (name.includes('gemini')) {
            gemini = parseModelBucket(group);
        }
        else if (name.includes('claude') || name.includes('gpt') || name.includes('3p')) {
            claude = parseModelBucket(group);
        }
    }
    return { gemini, claude };
}
/**
 * Returns true when an ISO timestamp represents an active reset window
 * (filters out empty strings, invalid dates, and Unix epoch placeholders like 1970-01-01T00:00:00Z).
 */
function isValidResetTime(isoDateStr) {
    if (!isoDateStr) {
        return false;
    }
    const target = new Date(isoDateStr).getTime();
    return !isNaN(target) && target > 86400000;
}
/**
 * Converts a target ISO timestamp into a human-readable countdown string (e.g. "3d 8h", "4h 18m", "31m")
 */
function formatTimeRemaining(isoDateStr) {
    if (!isValidResetTime(isoDateStr)) {
        return '--';
    }
    const target = new Date(isoDateStr).getTime();
    const diff = target - Date.now();
    if (diff <= 0) {
        return '0m';
    }
    const totalMinutes = Math.floor(diff / (60 * 1000));
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) {
        return `${days}d ${hours}h`;
    }
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    }
    return `${minutes}m`;
}
/**
 * Formats a local time string for reset timestamps
 */
function formatLocalResetDate(isoDateStr) {
    if (!isValidResetTime(isoDateStr))
        return 'Not started';
    try {
        const d = new Date(isoDateStr);
        return d.toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
        });
    }
    catch {
        return isoDateStr;
    }
}
// ─── Extension Controller ─────────────────────────────────────────────────────
class QuotooExtension {
    constructor(context) {
        this.state = null;
        this.fetchIntervalTimer = null;
        this.uiTickTimer = null;
        this.isFetching = false;
        this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this.statusBarItem.command = 'quoto.showDetails';
        context.subscriptions.push(this.statusBarItem);
        // Register commands
        context.subscriptions.push(vscode.commands.registerCommand('quoto.refresh', async () => {
            await this.refresh(true, true);
        }), vscode.commands.registerCommand('quoto.showDetails', () => {
            this.showDetailsModal();
        }));
        // Listen for config changes
        context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('quoto.refreshIntervalSeconds')) {
                this.restartFetchTimer();
            }
            if (e.affectsConfiguration('quoto.agyPath')) {
                cachedAgyBinary = null;
                this.refresh(true, false);
            }
        }));
        // Initial load
        this.updateStatusConnecting();
        this.statusBarItem.show();
        this.refresh(false, false);
        // Start background timers
        this.restartFetchTimer();
        this.startUiTickTimer();
    }
    updateStatusConnecting() {
        this.statusBarItem.text = '$(sync~spin) Quotoo: Connecting...';
        this.statusBarItem.tooltip = 'Connecting to Antigravity to fetch quota...';
    }
    async refresh(forceServerRefresh = false, userInitiated = false) {
        if (this.isFetching)
            return;
        this.isFetching = true;
        if (userInitiated) {
            this.statusBarItem.text = '$(sync~spin) Refreshing...';
        }
        try {
            const summary = await fetchUserQuotaSummary(forceServerRefresh);
            const { gemini, claude } = parseQuotaSummary(summary);
            this.state = {
                gemini,
                claude,
                lastUpdated: new Date(),
                rawResponse: summary
            };
            this.render();
            if (userInitiated) {
                vscode.window.showInformationMessage('Quotoo: Quota successfully refreshed!');
            }
        }
        catch (err) {
            if (!this.state) {
                this.statusBarItem.text = '$(warning) Quotoo: Offline';
                this.statusBarItem.tooltip = `Could not fetch quota: ${err.message}\nClick to retry.`;
            }
            if (userInitiated) {
                vscode.window.showErrorMessage(`Failed to refresh quota: ${err.message}`);
            }
        }
        finally {
            this.isFetching = false;
        }
    }
    render() {
        if (!this.state)
            return;
        const { gemini, claude } = this.state;
        // Gemini weekly format
        const geminiText = gemini
            ? (isValidResetTime(gemini.weeklyResetTime)
                ? `W Gemini: ${gemini.weeklyPercent}% 🕐 ${formatTimeRemaining(gemini.weeklyResetTime)}`
                : `W Gemini: ${gemini.weeklyPercent}%`)
            : 'W Gemini: --';
        // Claude weekly format
        const claudeText = claude
            ? (isValidResetTime(claude.weeklyResetTime)
                ? `W Claude: ${claude.weeklyPercent}% 🕐 ${formatTimeRemaining(claude.weeklyResetTime)}`
                : `W Claude: ${claude.weeklyPercent}%`)
            : 'W Claude: --';
        // Status bar compact display: "W Gemini: 69% 🕐 3d 8h | W Claude: 76% 🕐 5d 10h"
        this.statusBarItem.text = `${geminiText}  |  ${claudeText}`;
        // Rich Markdown Tooltip
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.supportThemeIcons = true;
        md.appendMarkdown('### **Quotoo — AI Model Quotas**\n\n');
        if (gemini) {
            md.appendMarkdown('#### **Gemini Models**\n');
            md.appendMarkdown(`- **Weekly Limit Remaining:** **${gemini.weeklyPercent}%**\n`);
            if (isValidResetTime(gemini.weeklyResetTime)) {
                md.appendMarkdown(`  - *Refreshes in:* **${formatTimeRemaining(gemini.weeklyResetTime)}** (${formatLocalResetDate(gemini.weeklyResetTime)})\n`);
            }
            else {
                md.appendMarkdown(`  - *Window:* Full (not started)\n`);
            }
            if (gemini.fiveHourPercent !== undefined) {
                md.appendMarkdown(`- **5-Hour Limit Remaining:** ${gemini.fiveHourPercent}%\n`);
                if (isValidResetTime(gemini.fiveHourResetTime)) {
                    md.appendMarkdown(`  - *Refreshes in:* ${formatTimeRemaining(gemini.fiveHourResetTime)}\n`);
                }
            }
            md.appendMarkdown('\n');
        }
        if (claude) {
            md.appendMarkdown('#### **Claude & GPT Models**\n');
            md.appendMarkdown(`- **Weekly Limit Remaining:** **${claude.weeklyPercent}%**\n`);
            if (isValidResetTime(claude.weeklyResetTime)) {
                md.appendMarkdown(`  - *Refreshes in:* **${formatTimeRemaining(claude.weeklyResetTime)}** (${formatLocalResetDate(claude.weeklyResetTime)})\n`);
            }
            else {
                md.appendMarkdown(`  - *Window:* Full (not started)\n`);
            }
            if (claude.fiveHourPercent !== undefined) {
                md.appendMarkdown(`- **5-Hour Limit Remaining:** ${claude.fiveHourPercent}%\n`);
                if (isValidResetTime(claude.fiveHourResetTime)) {
                    md.appendMarkdown(`  - *Refreshes in:* ${formatTimeRemaining(claude.fiveHourResetTime)}\n`);
                }
            }
            md.appendMarkdown('\n');
        }
        md.appendMarkdown('---\n');
        const timeStr = this.state.lastUpdated.toLocaleTimeString();
        md.appendMarkdown(`*Updated at ${timeStr} • [Refresh Now](command:quoto.refresh)*\n`);
        this.statusBarItem.tooltip = md;
    }
    showDetailsModal() {
        if (!this.state) {
            this.refresh(true, true);
            return;
        }
        const { gemini, claude } = this.state;
        const items = [];
        if (gemini) {
            items.push({
                label: `Gemini Models: ${gemini.weeklyPercent}% Weekly Remaining`,
                description: isValidResetTime(gemini.weeklyResetTime)
                    ? `Refreshes in ${formatTimeRemaining(gemini.weeklyResetTime)}`
                    : 'Full (window not started)',
                detail: gemini.fiveHourPercent !== undefined
                    ? (isValidResetTime(gemini.fiveHourResetTime)
                        ? `5-Hour Limit: ${gemini.fiveHourPercent}% remaining (refresh in ${formatTimeRemaining(gemini.fiveHourResetTime)})`
                        : `5-Hour Limit: ${gemini.fiveHourPercent}% remaining`)
                    : undefined
            });
        }
        if (claude) {
            items.push({
                label: `Claude/GPT Models: ${claude.weeklyPercent}% Weekly Remaining`,
                description: isValidResetTime(claude.weeklyResetTime)
                    ? `Refreshes in ${formatTimeRemaining(claude.weeklyResetTime)}`
                    : 'Full (window not started)',
                detail: claude.fiveHourPercent !== undefined
                    ? (isValidResetTime(claude.fiveHourResetTime)
                        ? `5-Hour Limit: ${claude.fiveHourPercent}% remaining (refresh in ${formatTimeRemaining(claude.fiveHourResetTime)})`
                        : `5-Hour Limit: ${claude.fiveHourPercent}% remaining`)
                    : undefined
            });
        }
        items.push({
            label: '$(refresh) Refresh Quota Now',
            description: 'Fetch the latest limits from Antigravity'
        });
        vscode.window.showQuickPick(items, {
            title: 'Quotoo — Model Quota Details',
            placeHolder: 'Select an action or view quota details'
        }).then(selected => {
            if (selected && selected.label.includes('Refresh')) {
                this.refresh(true, true);
            }
        });
    }
    restartFetchTimer() {
        if (this.fetchIntervalTimer) {
            clearInterval(this.fetchIntervalTimer);
            this.fetchIntervalTimer = null;
        }
        const config = vscode.workspace.getConfiguration('quoto');
        const intervalSec = Math.max(10, config.get('refreshIntervalSeconds', 30));
        this.fetchIntervalTimer = setInterval(() => {
            this.refresh(false, false);
        }, intervalSec * 1000);
    }
    startUiTickTimer() {
        if (this.uiTickTimer) {
            clearInterval(this.uiTickTimer);
        }
        // Update countdown timers every 15 seconds
        this.uiTickTimer = setInterval(() => {
            if (this.state && !this.isFetching) {
                this.render();
            }
        }, 15000);
    }
    dispose() {
        if (this.fetchIntervalTimer)
            clearInterval(this.fetchIntervalTimer);
        if (this.uiTickTimer)
            clearInterval(this.uiTickTimer);
        this.statusBarItem.dispose();
    }
}
// ─── Extension Entry Points ───────────────────────────────────────────────────
let tracker = null;
function activate(context) {
    tracker = new QuotooExtension(context);
}
function deactivate() {
    if (tracker) {
        tracker.dispose();
        tracker = null;
    }
}
//# sourceMappingURL=extension.js.map
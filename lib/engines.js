import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ENGINE_IDS = ['doubao', 'workbuddy', 'workbuddy-cn'];

const ENGINE_NAMES = {
  doubao: '豆包',
  workbuddy: 'WorkBuddy',
  'workbuddy-cn': 'WorkBuddy CN',
};

const DOUBAO_ENTRY = ['node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs'];
const BOOTSTRAP_PATH = fileURLToPath(new URL('./workbuddy-bootstrap.cjs', import.meta.url));

function exists(value) {
  try {
    return Boolean(value) && fs.existsSync(value);
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function findDoubaoEntry(config) {
  const override = process.env.DSH_AGENTHOST_DOUBAO_ENTRY || config.doubaoEntry;
  if (override) return exists(override) ? path.resolve(override) : null;
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extraDirs = [
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'pnpm') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming', 'npm') : '',
  ].filter(Boolean);
  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, ...DOUBAO_ENTRY);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function findNpmCli(node) {
  const candidates = [process.env.npm_execpath];
  if (process.platform === 'win32') {
    // Doubao's run.cjs looks for npm on the command line and beside the
    // node executable. Keep the same values when we bypass the wrapper.
    candidates.push(
      path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(path.dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    );
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    }
  } else {
    candidates.push(
      path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(path.dirname(node), '../lib/node_modules/npm/bin/npm-cli.js'),
    );
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, 'node_modules/npm/bin/npm-cli.js'));
      candidates.push(path.join(dir, 'npm'));
    }
  }
  for (const file of candidates) {
    if (!file) continue;
    try {
      const resolved = fs.realpathSync(file);
      if (path.basename(resolved) === 'npm-cli.js' && fs.statSync(resolved).isFile()) return resolved;
    } catch { /* Try the next npm location. */ }
  }
  return '';
}

// The npm wrapper spawns the installed native CLI without windowsHide, so
// Windows shows a console window for every Doubao turn and closing it kills
// the engine (0xC000013A). Launch the native executable directly (our ACP
// client already passes windowsHide) while preserving the environment that
// run.cjs would have supplied. Custom/overridden entries that are not the
// genuine @bytedance/doubao-cli package keep using the wrapper.
function doubaoNativeLauncher(entry) {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
  let realEntry;
  let packageDir;
  let manifest;
  let binary;
  try {
    realEntry = fs.realpathSync(entry);
    packageDir = path.dirname(path.dirname(realEntry));
    manifest = readJson(path.join(packageDir, 'package.json'));
    if (manifest?.name !== '@bytedance/doubao-cli') return null;
    binary = path.join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe');
    if (!exists(binary)) return null;
  } catch {
    return null;
  }
  return {
    binary,
    packageDir,
    env: {
      DOUBAO_CLI_NPM_INSTALLATION: crypto.createHash('sha256').update(packageDir).digest('hex'),
      DOUBAO_CLI_NPM_NODE: process.env.DSH_NODE_EXECUTABLE || process.execPath,
      DOUBAO_CLI_NPM_PACKAGE: packageDir,
      npm_execpath: findNpmCli(process.env.DSH_NODE_EXECUTABLE || process.execPath),
    },
  };
}

function doubaoEngine(config) {
  const entry = findDoubaoEntry(config);
  const name = ENGINE_NAMES.doubao;
  if (!entry) {
    return {
      id: 'doubao', name, available: false,
      reason: '找不到豆包 CLI 的 ACP 入口。请先安装 @bytedance/doubao-cli，或设置 DSH_AGENTHOST_DOUBAO_ENTRY 指向 scripts/run.cjs。',
      auth: 'unknown',
    };
  }
  const node = process.env.DSH_NODE_EXECUTABLE || process.execPath;
  const native = doubaoNativeLauncher(entry);
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    DOUBAO_CLI_NO_UPDATE_CHECK: '1',
    ...(native?.env || {}),
  };
  return {
    id: 'doubao',
    name,
    available: true,
    auth: 'ready',
    command: native ? native.binary : node,
    args: native ? ['acp', 'serve'] : [entry, 'acp', 'serve'],
    env,
    filterStdout: false,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    meta: { entry, ...(native ? { native: native.binary, packageDir: native.packageDir } : {}) },
  };
}

function versionCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function workBuddyAppNames(kind) {
  // The CN and global builds have different executable names. Do not fall
  // back across builds: a newer global install must never be launched for CN.
  return kind === 'cn' ? ['WorkBuddy-app.exe'] : ['WorkBuddyAI-app.exe'];
}

function workBuddyCliFor(appExe) {
  const versionDir = path.dirname(appExe);
  const cli = path.join(versionDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
  return exists(cli) ? cli : null;
}

function scanWorkBuddyRoot(root, kind) {
  const found = [];
  if (!exists(root)) return found;
  let stat;
  try { stat = fs.statSync(root); } catch { return found; }
  if (stat.isFile()) {
    // An explicit override may point at either the launcher or the versioned
    // app executable. Only the latter is used for ACP.
    if (path.basename(root).toLowerCase().endsWith('-app.exe')) {
      const cli = workBuddyCliFor(root);
      if (cli) found.push({ appExe: root, cli, versionDir: path.dirname(root), version: path.basename(path.dirname(root)) });
      return found;
    }
    if (path.basename(root).toLowerCase().endsWith('.exe')) {
      return scanWorkBuddyRoot(path.dirname(root), kind);
    }
    return found;
  }
  const names = workBuddyAppNames(kind);
  const versionsDir = path.join(root, 'versions');
  if (exists(versionsDir)) {
    let entries = [];
    try { entries = fs.readdirSync(versionsDir, { withFileTypes: true }); } catch { /* ignore */ }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const versionDir = path.join(versionsDir, entry.name);
      for (const name of names) {
        const appExe = path.join(versionDir, name);
        const cli = workBuddyCliFor(appExe);
        if (cli) {
          found.push({ appExe, cli, versionDir, version: entry.name });
          break;
        }
      }
    }
  }
  // Some installers keep the versioned app directly under the root.
  for (const name of names) {
    const appExe = path.join(root, name);
    const cli = workBuddyCliFor(appExe);
    if (cli) found.push({ appExe, cli, versionDir: root, version: path.basename(root) });
  }
  return found;
}

function workBuddyRootCandidates(kind, config) {
  const id = kind === 'cn' ? 'workbuddy-cn' : 'workbuddy';
  const roots = [];
  const add = (value) => { if (typeof value === 'string' && value.trim()) roots.push(value.trim()); };
  if (kind === 'cn') {
    add(process.env.DSH_AGENTHOST_WORKBUDDY_CN_APP);
    add(config.workbuddyCnApp);
    add(process.env.CODEXHOST_WORKBUDDYCN_COMMAND);
  } else {
    add(process.env.DSH_AGENTHOST_WORKBUDDY_APP);
    add(config.workbuddyApp);
    add(process.env.CODEXHOST_WORKBUDDY_COMMAND);
  }
  // Optional read-only path hint from a CodexHost installation. No CodexHost
  // process or API is used.
  const hintFile = path.join(os.homedir(), '.codexhost', 'harness-launch-settings', `${id}.json`);
  const hint = readJson(hintFile);
  if (typeof hint === 'string') add(hint);
  else if (hint && typeof hint === 'object') {
    add(hint.command);
    add(hint.path);
    add(hint.executable);
    add(hint.appPath);
  }
  const local = process.env.LOCALAPPDATA;
  const pf = process.env.ProgramFiles;
  const pf86 = process.env['ProgramFiles(x86)'];
  for (const base of [local ? path.join(local, 'Programs') : '', local || '', pf || '', pf86 || '']) {
    if (!base) continue;
    add(path.join(base, 'WorkBuddy'));
    add(path.join(base, 'WorkBuddyAI'));
    add(path.join(base, 'WorkBuddy CN'));
  }
  // Last-resort roots seen in this workspace's Windows installations.
  if (kind === 'cn') add('F:/LenovoSoftstore/Install/WorkBuddy');
  else add('E:/workbuddyAi');
  return roots;
}

function findAuthFile(authDir, kind) {
  const names = kind === 'cn'
    ? ['workbuddy-desktop.info', 'workbuddy-desktop.info.migrated', 'workbuddy-desktop.info.logged-out', 'workbuddy-desktop-ai.info']
    : ['workbuddy-desktop-ai.info', 'workbuddy-desktop-ai.info.migrated', 'workbuddy-desktop-ai.info.logged-out', 'workbuddy-desktop.info'];
  for (const name of names) {
    const file = path.join(authDir, name);
    if (exists(file)) return file;
  }
  return '';
}

function workBuddyAuth(authDir, kind) {
  let entries = [];
  try { entries = fs.readdirSync(authDir); } catch { /* no auth directory yet */ }
  const hasInfo = entries.some((name) => name.endsWith('.info'));
  const hasLoggedOut = entries.some((name) => name.endsWith('.logged-out'));
  if (hasInfo) return 'ready';
  if (hasLoggedOut || entries.some((name) => name.endsWith('.migrated'))) return 'login-required';
  return 'unknown';
}

function workBuddyEngine(id, config) {
  const kind = id === 'workbuddy-cn' ? 'cn' : 'global';
  const name = ENGINE_NAMES[id];
  const loginHint = kind === 'cn'
    ? 'WorkBuddy CN 尚未检测到登录凭据。请先打开 WorkBuddy CN 桌面端完成登录，然后重试。'
    : 'WorkBuddy 尚未检测到登录凭据。请先打开 WorkBuddy 桌面端完成登录，然后重试。';
  if (!exists(BOOTSTRAP_PATH)) {
    return { id, name, available: false, auth: 'unknown', reason: '插件缺少 lib/workbuddy-bootstrap.cjs，无法启动 WorkBuddy ACP。' };
  }
  const candidates = [];
  const seen = new Set();
  for (const raw of workBuddyRootCandidates(kind, config)) {
    let resolved;
    try { resolved = path.resolve(raw); } catch { continue; }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    candidates.push(...scanWorkBuddyRoot(resolved, kind));
  }
  if (!candidates.length) {
    return {
      id, name, available: false, auth: 'unknown',
      reason: `找不到 WorkBuddy 的已安装应用（需要 versions/*/${workBuddyAppNames(kind)[0]} 及 resources/app.asar.unpacked/cli/bin/codebuddy）。可在插件配置中设置 ${kind === 'cn' ? 'workbuddyCnApp' : 'workbuddyApp'}，或设置对应环境变量。`,
    };
  }
  candidates.sort((a, b) => versionCompare(b.version, a.version));
  const chosen = candidates[0];
  const cliDir = path.dirname(path.dirname(chosen.cli)); // .../cli
  const lite = exists(path.join(cliDir, 'dist', 'codebuddy-lite-wb.mjs'));
  const configDir = kind === 'cn'
    ? (process.env.WORKBUDDYCN_CONFIG_DIR || config.workbuddyCnConfigDir || path.join(os.homedir(), '.workbuddy'))
    : (process.env.WORKBUDDY_CONFIG_DIR || config.workbuddyConfigDir || path.join(os.homedir(), '.workbuddy-ai'));
  const authDir = path.join(configDir, 'auth');
  const authFile = findAuthFile(authDir, kind);
  const auth = workBuddyAuth(authDir, kind);
  let bootstrap;
  try { bootstrap = fs.readFileSync(BOOTSTRAP_PATH, 'utf8'); } catch (error) {
    return { id, name, available: false, auth: 'unknown', reason: `无法读取 WorkBuddy bootstrap: ${error?.message || error}` };
  }
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    CODEBUDDY_CONFIG_DIR: configDir,
    WORKBUDDY_CONFIG_DIR: configDir,
    DISABLE_AUTOUPDATER: '1',
    CODEBUDDY_INCLUDE_TOPIC_MESSAGE: '1',
    CODEBUDDY_GATEWAY_AUTH: 'password',
    CODEBUDDY_GATEWAY_PASSWORD: crypto.randomBytes(32).toString('base64url'),
    CODEBUDDY_GATEWAY_BASE_PATH: '',
  };
  if (kind === 'cn' && authFile) env.CODEBUDDY_AUTH_FILE_PATH = authFile;
  if (lite) env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  const args = ['--eval', `${bootstrap}\nrequire(process.argv[1]);`, chosen.cli, '--acp'];
  if (lite) args.push('--serve', '--host', '127.0.0.1', '--port', '0', '--auth', 'password');
  return {
    id,
    name,
    available: true,
    auth,
    ...(auth === 'login-required' ? { hint: loginHint } : {}),
    command: chosen.appExe,
    args,
    env,
    filterStdout: true,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      _meta: { 'codebuddy.ai': { question: true } },
    },
    meta: {
      app: chosen.appExe,
      cli: chosen.cli,
      version: chosen.version,
      configDir,
      authFile: authFile || '',
      lite,
    },
  };
}

export function discoverEngine(id, config = {}) {
  if (!ENGINE_IDS.includes(id)) {
    throw new Error(`agenthost: agent must be one of ${ENGINE_IDS.join(', ')}`);
  }
  return id === 'doubao' ? doubaoEngine(config) : workBuddyEngine(id, config);
}

export function publicEngineInfo(engine) {
  return {
    id: engine.id,
    name: engine.name,
    available: Boolean(engine.available),
    auth: engine.auth || 'unknown',
    ...(engine.reason ? { reason: engine.reason } : {}),
    ...(engine.hint ? { hint: engine.hint } : {}),
    ...(engine.meta?.version ? { version: engine.meta.version } : {}),
  };
}

export function engineIdFromAgent(agent) {
  return String(agent || '');
}

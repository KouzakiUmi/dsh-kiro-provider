import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

export const profileNames = ['local', 'managed', 'key'];
const cliName = process.platform === 'win32' ? 'kiro-cli.exe' : 'kiro-cli';
// 官方二进制命名：3.x 单一 kiro-cli；2.x Windows 桌面应用内核为版本化 chat-cli-x.y.z。
const cliFilePattern = process.platform === 'win32' ? /^(?:kiro-cli|chat-cli-\d+\.\d+\.\d+)\.exe$/i : /^kiro-cli$/;
const DENY = 'rules:\n  - capability: all\n    effect: deny\n';
export const AGENT_ID = 'dsh-provider-text';
const AGENT = JSON.stringify({ name: AGENT_ID, description: 'DSH text conversation', tools: [], includeMcpJson: false, includePowers: false, resources: [], permissions: { rules: [{ capability: 'all', effect: 'deny' }] } });
const BASIC_ENV = /^(?:path|systemroot|windir|comspec|pathext|home|userprofile|localappdata|appdata|programdata|programfiles(?:\(x86\))?|tmp|temp|tmpdir|lang|lc_[a-z]+|xdg_(?:config|cache|runtime|data|state)_home|https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i;

export class KiroProblem extends Error {
  constructor(message, code = 'INVALID_REQUEST', facts) {
    super(message); this.code = code;
    // Numeric provider facts only: never carry upstream bodies, paths or credentials.
    if (Number.isInteger(facts?.status) && facts.status >= 100 && facts.status <= 599) this.status = facts.status;
    if (Number.isFinite(facts?.retryAfterMs) && facts.retryAfterMs > 0) this.retryAfterMs = facts.retryAfterMs;
  }
}

const modelRejected = text => /model.{0,170}(?:not available|unavailable|not found|not supported|unsupported)|invalid.model|(?:cannot|failed to|could not|unable to) (?:set|select|switch to|confirm).{0,35}model/i.test(text);
const ambiguousModel = text => /(?:\bwarn(?:ing)?\b[^\r\n]{0,256}\bmodel\b|\bmodel\b[^\r\n]{0,140}(?:fall(?:ing)? ?back|fallback|default instead|not confirmed|unconfirmed)|(?:fall(?:ing)? ?back|fallback)[^\r\n]{0,100}\bmodel\b)/i.test(text);

export function classifyCliFailure(text) {
  if (/no longer supported|update to the latest version/i.test(text)) return new KiroProblem('请更新官方 Kiro CLI 后重试。', 'CLIENT_UPGRADE_REQUIRED');
  if (/context.?window.{0,50}(?:exceed|overflow)|(?:does not|doesn't) fit.{0,40}context window|input.{0,5}too.long/i.test(text)) return new KiroProblem('请求超过 Kiro 模型的上下文窗口。', 'CONTEXT_WINDOW_EXCEEDED');
  if (/credit.*(?:exhausted|limit exceeded)|(?:quota|usage.?limit|monthly.?limit).?exceeded/i.test(text)) return new KiroProblem('Kiro 额度已耗尽。', 'QUOTA');
  if (/throttl|rate.?limit|too many requests/i.test(text)) return new KiroProblem('Kiro 正在限流，请稍后重试。', 'RATE_LIMIT');
  if (/invalid.{0,20}api key|not (?:logged|signed) in|unauthenticated|authentication.?required|login required|must (?:log|sign) in|no (?:valid )?credentials/i.test(text)) return new KiroProblem('Kiro 登录不可用；请重新登录或检查 API Key。', 'AUTH');
  if (modelRejected(text)) return new KiroProblem('Kiro 未能使用所选模型，未采用替代模型的回答。', 'MODEL_UNSUPPORTED');
  if (/effort.{0,100}(?:not available|not supported|unsupported|invalid)|(?:failed to|could not|unable to) set.{0,30}effort/i.test(text)) return new KiroProblem('Kiro 未能使用指定的模型思考档位。', 'UNSUPPORTED_OPTION');
  return new KiroProblem('Kiro CLI 操作失败；请检查连接方式后重试。', 'TRANSPORT');
}

export async function resolveCli(configured = '', path = process.env.PATH ?? '') {
  const fileName = name => process.platform === 'win32' ? name.toLowerCase() : name;
  if (configured && (!isAbsolute(configured) || !cliFilePattern.test(fileName(basename(configured))))) {
    throw new KiroProblem('请在插件配置中指定 kiro-cli 原生可执行文件的绝对路径。');
  }
  const dirs = path.split(process.platform === 'win32' ? ';' : ':');
  const candidates = configured ? [configured] : dirs.map(s => s.replace(/^"|"$/g, '')).filter(isAbsolute).map(dir => join(dir, cliName));
  for (const candidate of candidates) {
    try {
      const target = await realpath(candidate);
      if (!(await lstat(target)).isFile()) continue;
      await access(target, constants.X_OK);
      return target;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error?.code)) throw error;
    }
  }
  if (!configured && process.platform === 'win32') {
    // 2.x Windows 桌面应用的自更新布局：%LOCALAPPDATA%\kiro-cli\run\chat-cli-<version>.exe（PATH 无 shim）。
    // 3.x 起官方改为单一 kiro-cli 走 PATH，这里仅作兼容回退；多版本共存时取最高版本号。
    const local = process.env.LOCALAPPDATA;
    if (local && isAbsolute(local)) {
      let names;
      try {
        names = await readdir(join(local, 'kiro-cli', 'run'));
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error?.code)) throw error;
      }
      const versioned = (names ?? [])
        .map(name => /^chat-cli-(\d+)\.(\d+)\.(\d+)\.exe$/i.exec(name))
        .filter(Boolean)
        .sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3]);
      // 逐候选容错与 PATH 循环同语义：断链/权限拒绝只跳过该版本，不放弃次高版本。
      for (const match of versioned) {
        try {
          const candidate = join(local, 'kiro-cli', 'run', match[0]);
          const target = await realpath(candidate);
          if (!(await lstat(target)).isFile()) continue;
          await access(target, constants.X_OK);
          return target;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error?.code)) throw error;
        }
      }
    }
  }
  throw new KiroProblem('找不到官方 Kiro CLI。请先安装，或在插件配置中设置 cliPath。');
}

function ownedEnvironment(profile, home, key, source) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => BASIC_ENV.test(key)));
  if (profile !== 'local') env.KIRO_HOME = home;
  else if (source.KIRO_HOME && isAbsolute(source.KIRO_HOME)) env.KIRO_HOME = source.KIRO_HOME;
  if (profile === 'key' && key) env.KIRO_API_KEY = key;
  env.KIRO_LOG_LEVEL = 'error';
  env.KIRO_LOG_NO_COLOR = '1';
  return env;
}

async function checkDirectory(path, allowed = []) {
  const item = await lstat(path);
  if (!item.isDirectory() || item.isSymbolicLink() || (await readdir(path)).some(name => !allowed.includes(name))) {
    throw new KiroProblem('Kiro 隔离工作目录含额外文件，已停止启动。');
  }
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const item = await lstat(path);
  if (!item.isDirectory() || item.isSymbolicLink()) throw new KiroProblem('Kiro 隔离目录指向了外部位置，已停止启动。');
}

async function writeOwned(path, data) {
  try { await writeFile(path, data, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const item = await lstat(path);
    if (!item.isFile() || item.isSymbolicLink() || item.size !== Buffer.byteLength(data)) throw new KiroProblem('Kiro 隔离配置已更改，已停止启动。');
    if (await readFile(path, 'utf8') !== data) throw new KiroProblem('Kiro 隔离配置已更改，已停止启动。');
  }
}

export async function cliOptions(root, profile, key, source = process.env) {
  if (!profileNames.includes(profile) || !isAbsolute(root)) throw new Error('Kiro 连接配置无效。');
  const base = join(root, profile);
  const cwd = join(base, 'empty-workspace');
  const home = join(base, 'kiro-home');
  await ensureDirectory(root);
  await ensureDirectory(base);
  await ensureDirectory(cwd);
  await checkDirectory(cwd, ['.kiro']);
  const project = join(cwd, '.kiro');
  const projectAgents = join(project, 'agents');
  await ensureDirectory(project);
  await checkDirectory(project, ['agents']);
  await ensureDirectory(projectAgents);
  await checkDirectory(projectAgents, [`${AGENT_ID}.json`]);
  await writeOwned(join(projectAgents, `${AGENT_ID}.json`), AGENT);
  if (profile !== 'local') {
    await ensureDirectory(home);
    for (const dir of ['settings', 'agents']) await ensureDirectory(join(home, dir));
    await writeOwned(join(home, 'settings', 'permissions.yaml'), DENY);
    await writeOwned(join(home, 'agents', `${AGENT_ID}.json`), AGENT);
  }
  // V3 startup (including newer ACP servers) may upgrade global V2 agent files.
  // Restrict the documented agent discovery/upgrade root to our own V3 agent.
  const env = ownedEnvironment(profile, home, key, source);
  env.KIRO_AGENT_CONFIG_DIR = projectAgents;
  if (profile === 'key') env.KIRO_LOG_LEVEL = 'warn'; // Model selection failures may be stderr warnings even on exit 0.
  return { cwd, env };
}

export function spawnKiro(binary, args, options) {
  return spawn(binary, args, { ...options, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

// Reap only the spawned CLI, even when it ignores SIGTERM. Both transports own their child.
export function terminateKiro(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const kill = signal => { try { child.kill(signal); } catch { /* The bounded ACP close handles a broken/dead handle. */ } };
  const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) kill('SIGKILL'); }, 1000);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
  kill();
}

export function runKiro(binary, args, options, { input, signal, timeout = 20_000, idle = false, limit = 2_000_000 } = {}) {
  if (signal?.aborted) return Promise.reject(new KiroProblem('Kiro 操作已取消。', 'ABORTED'));
  return new Promise((resolve, reject) => {
    const child = spawnKiro(binary, args, options);
    const chunks = [];
    let size = 0;
    const headless = args.includes('--no-interactive') && args.includes('--model');
    let failure;
    let diagnostic = Buffer.alloc(0), diagnosticProblem;
    const stop = (message, code) => {
      if (failure) return;
      failure = new KiroProblem(message, code);
      terminateKiro(child);
      // terminateKiro has a SIGKILL fallback, but a broken child shim/OS may never
      // emit close. Never leave the caller waiting on that signal.
      const fallback = setTimeout(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(failure);
      }, 2_000);
      fallback.unref?.();
      child.once('close', () => clearTimeout(fallback));
    };
    const abort = () => stop('Kiro 操作已取消。', 'ABORTED');
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stop('等待 Kiro CLI 响应超时。', 'TIMEOUT'), timeout);
    };
    arm();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      if (idle) arm();
      size += chunk.length;
      if (size > limit) stop('Kiro CLI 返回的数据超过上限。');
      else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (idle) arm();
      // Inspect warning fragments as they arrive; a later 4 KiB of noise must not erase a rejected --model.
      const bytes = Buffer.concat([diagnostic, chunk]);
      const text = bytes.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      // Scan model assertions independently: a preceding quota/rate-limit diagnostic
      // in the same stderr chunk must not mask a later model fallback warning.
      const problem = headless && (modelRejected(text) || ambiguousModel(text))
        ? new KiroProblem('Kiro CLI 对模型选择发出了警告，无法确认所选模型。', 'MODEL_UNSUPPORTED')
        : classifyCliFailure(text);
      if (!['MODEL_UNSUPPORTED', 'UNSUPPORTED_OPTION'].includes(diagnosticProblem?.code) && problem.code !== 'TRANSPORT') diagnosticProblem = problem;
      diagnostic = Buffer.from(bytes.subarray(-512));
    });
    child.stdin.on('error', () => {});
    child.once('error', () => { failure ??= new KiroProblem('无法启动 Kiro CLI。', 'TRANSPORT'); });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else {
        const problem = code === 4 && args.includes('--no-interactive')
          ? new KiroProblem('Kiro CLI 未启用指定的 DSH 限制代理；已丢弃本次输出。', 'AGENT_UNAVAILABLE')
          : diagnosticProblem ?? classifyCliFailure('');
        resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'),
          failure: code !== 0 || ['MODEL_UNSUPPORTED', 'UNSUPPORTED_OPTION'].includes(problem.code) ? problem : undefined });
      }
    });
    child.stdin.end(input);
  });
}

// Plugin support floor, not the first release to offer the V3 harness. Optional methods are negotiated.
export function supportedCli(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(version ?? '');
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major >= 3 || (major === 2 && minor >= 37);
}

export async function cliVersion(binary, options, signal) {
  const { code, stdout } = await runKiro(binary, ['--version'], options, { signal, timeout: 5_000, limit: 2048 });
  const match = /^kiro(?:[- ]cli)?[ \t]+((\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?)[ \t]*\r?$/im.exec(stdout);
  if (code !== 0 || !match || !supportedCli(match[1])) {
    throw new KiroProblem('Kiro Provider 需要官方 Kiro CLI 2.37+ 或 3.x。');
  }
  return match[1];
}

// Only bounded errors authored by this plugin reach settings responses, never provider output or paths.
export function safeProblem(error) {
  if (error instanceof KiroProblem) return error.message;
  return '无法完成 Kiro 设置操作；请检查连接配置后重试。';
}

// The isolated home is a Kiro configuration boundary, not an OS sandbox.
export async function checkRuntimeHome(env) {
  const home = env.KIRO_HOME || join(homedir(), '.kiro');
  for (const path of [join(home, 'hooks'), join(home, 'settings', 'mcp.json')]) {
    try {
      const item = await lstat(path);
      if (!item.isSymbolicLink() && item.isDirectory() && !(await readdir(path)).length) continue;
      throw new KiroProblem('所选 Kiro 配置含 Hooks 或全局 MCP；请选择干净的 Kiro 登录配置。');
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

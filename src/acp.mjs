import { StringDecoder } from 'node:string_decoder';
import { classifyCliFailure, KiroProblem, spawnKiro, terminateKiro } from './cli.mjs';
import metadata from '../package.json' with { type: 'json' };

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const MAX_LINE = 2_000_000;

export async function initializeAcp(connection) {
  const hello = await connection.request('initialize', {
    protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: metadata.name, version: metadata.version },
  });
  if (hello?.protocolVersion !== 1) throw new KiroProblem('Kiro ACP 协议版本不兼容。', 'UNSUPPORTED_PROTOCOL');
  return hello;
}

// Account metadata only: no authenticate, session/new, prompt, or token callbacks.
// kiro.dev/docs/cli/v3/acp-migration/#6-replace-command-apis
export async function readAcpUsage(target, signal, { connect = (...args) => new AcpConnection(...args) } = {}) {
  if (!['local', 'managed'].includes(target.mode)) throw new KiroProblem('当前连接不能使用 CLI 登录身份读取额度。', 'UNSUPPORTED_OPTION');
  if (signal?.aborted) throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
  const connection = connect(target.binary, target.process, { signal });
  try {
    const hello = await initializeAcp(connection);
    const method = '_kiro/account/getUsage';
    const methods = hello.agentCapabilities?._meta?.kiro?.extensionMethods;
    if (!Array.isArray(methods) || !methods.includes(method)) {
      throw new KiroProblem('当前 Kiro CLI 未提供 ACP 额度查询；请用同一登录配置打开 kiro-cli chat，再输入 /usage。', 'UNSUPPORTED_OPTION');
    }
    const reply = await connection.request(method, {}, 30_000);
    if (reply?.success !== true) {
      const problem = classifyCliFailure(typeof reply?.message === 'string' ? reply.message : '');
      throw problem.code !== 'TRANSPORT' ? problem : new KiroProblem('Kiro CLI 没有返回账户额度；请用同一登录配置在 /usage 中核对。', 'INVALID_RESPONSE');
    }
    if (reply.data != null && !isRecord(reply.data)) throw new KiroProblem('Kiro ACP 额度格式无效。', 'INVALID_RESPONSE');
    return reply.data ?? null; // Some administrator-managed accounts do not expose a numeric breakdown.
  } finally { await connection.close(); }
}

export function lineReader(stream, handle, fail, limit = MAX_LINE) {
  const decoder = new StringDecoder('utf8');
  let pending = '', failed = false;
  const overflow = () => { failed = true; pending = ''; fail(new KiroProblem('Kiro 返回的单条消息超过上限。', 'INVALID_RESPONSE')); };
  stream.on('data', chunk => {
    if (failed) return;
    pending += decoder.write(chunk);
    for (let pos = pending.indexOf('\n'); pos >= 0; pos = pending.indexOf('\n')) {
      if (pos > limit) { overflow(); return; }
      const line = pending.slice(0, pos).trim();
      pending = pending.slice(pos + 1);
      if (line) handle(line);
    }
    if (pending.length > limit) overflow();
  });
}

function permissionResult(params) {
  const reject = Array.isArray(params?.options) && params.options.find(x => x?.kind === 'reject_once' && typeof x.optionId === 'string');
  return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
}

export class AcpConnection {
  #child;
  #next = 0;
  #pending = new Map();
  #listeners = new Set();
  #failure;
  #closed;
  #prompt;
  #cancelling = false;
  #cancelTimer;
  #activity;
  #signal;
  #onAbort;

  constructor(binary, options, { spawn = spawnKiro, signal } = {}) {
    if (signal?.aborted) throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
    this.#signal = signal;
    this.#child = spawn(binary, ['acp', '--agent-engine=v3', '--auth-method=cli'], options);
    const closed = new Promise(resolve => this.#child.once('close', resolve));
    this.#closed = closed;
    this.#onAbort = () => this.#cancelPrompt();
    signal?.addEventListener('abort', this.#onAbort, { once: true });
    this.#child.once('close', () => {
      signal?.removeEventListener('abort', this.#onAbort);
      this.#fail(new KiroProblem('Kiro ACP 连接已关闭。', 'TRANSPORT'));
    });
    this.#child.on('error', () => this.#fail(new KiroProblem('无法启动 Kiro CLI。', 'TRANSPORT')));
    this.#child.stdin.on('error', () => this.#fail(new KiroProblem('无法写入 Kiro ACP 连接。', 'TRANSPORT')));
    this.#child.stderr.resume();
    lineReader(this.#child.stdout, line => this.#line(line), error => this.#fail(error));
    if (signal?.aborted) this.#onAbort();
  }

  #send(frame) {
    if (this.#failure) return;
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  }

  #line(line) {
    if (this.#failure) return;
    let message;
    try { message = JSON.parse(line); } catch { this.#fail(new KiroProblem('Kiro ACP 返回了无效消息。', 'INVALID_RESPONSE')); return; }
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string') {
        if (message.method === 'session/request_permission') this.#send({ id: message.id, result: this.#cancelling ? { outcome: { outcome: 'cancelled' } } : permissionResult(message.params) });
        else this.#send({ id: message.id, error: { code: -32601, message: 'Method not available in DSH' } });
        return;
      }
      if (message.method === 'session/update') {
        if (message.params?.sessionId === this.#prompt) this.#activity?.();
        for (const notify of this.#listeners) notify(message.params);
      } else if (message.method === '_kiro.dev/metadata' && isRecord(message.params)) {
        if (message.params.sessionId === this.#prompt) this.#activity?.();
        for (const notify of this.#listeners) notify({ ...message.params, _notification: message.method });
      }
      return;
    }
    const request = this.#pending.get(message.id);
    if (!request) return;
    if (this.#cancelling) request.reject(new KiroProblem('Kiro 请求已取消。', 'ABORTED'));
    else if (isRecord(message.error)) {
      // Kiro 3.5+ classifies prompt errors in data; never expose free-form upstream strings.
      const detail = message.error.data;
      const failure = [detail?.errorType, detail?.retryErrorType, message.error.message]
        .filter(x => typeof x === 'string').map(classifyCliFailure).find(x => x.code !== 'TRANSPORT');
      request.reject(message.error.code === -32000 ? classifyCliFailure('authentication required') : failure ?? new KiroProblem('Kiro 拒绝了 ACP 请求。', 'TRANSPORT'));
    } else if (Object.hasOwn(message, 'result')) request.resolve(message.result);
    else request.reject(new KiroProblem('Kiro ACP 返回缺少结果。', 'INVALID_RESPONSE'));
  }

  #cancelPrompt() {
    if (this.#failure || this.#cancelling) return;
    if (!this.#prompt) { this.#fail(new KiroProblem('Kiro 请求已取消。', 'ABORTED')); return; }
    this.#cancelling = true;
    // Give the agent a chance to abort the turn. A hung server cannot hold the caller forever.
    this.#cancelTimer = setTimeout(() => this.#fail(new KiroProblem('Kiro 请求已取消。', 'ABORTED')), 500);
    this.#send({ method: 'session/cancel', params: { sessionId: this.#prompt } });
  }

  #fail(error) {
    if (this.#failure) return;
    clearTimeout(this.#cancelTimer);
    this.#failure = this.#cancelling ? new KiroProblem('Kiro 请求已取消。', 'ABORTED') : error;
    for (const request of this.#pending.values()) request.reject(this.#failure);
    this.#listeners.clear();
    terminateKiro(this.#child);
  }

  request(method, params = {}, timeout = 20_000, { idle = false } = {}) {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#cancelling) return Promise.reject(new KiroProblem('Kiro 请求已取消。', 'ABORTED'));
    return new Promise((resolve, reject) => {
      const id = ++this.#next;
      const prompt = method === 'session/prompt';
      if (prompt) this.#prompt = params.sessionId;
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => this.#fail(new KiroProblem('等待 Kiro ACP 响应超时。', 'TIMEOUT')), timeout);
      };
      if (prompt && idle) this.#activity = arm;
      arm();
      const release = next => result => {
        clearTimeout(timer);
        if (prompt && this.#activity === arm) this.#activity = undefined;
        this.#pending.delete(id);
        if (prompt) this.#prompt = undefined;
        next(result);
        if (this.#cancelling) this.#fail(new KiroProblem('Kiro 请求已取消。', 'ABORTED'));
      };
      this.#pending.set(id, { resolve: release(resolve), reject: release(reject) });
      this.#send({ id, method, params });
    });
  }

  subscribe(callback) {
    this.#listeners.add(callback);
    return () => this.#listeners.delete(callback);
  }

  async close() {
    if (this.#prompt || this.#cancelling) this.#cancelPrompt();
    else {
      this.#child.stdin.end();
      this.#fail(new KiroProblem('Kiro ACP 连接已关闭。', 'TRANSPORT'));
    }
    // terminateKiro has its own SIGKILL fallback, but a broken child shim/OS may
    // never emit close. Cleanup must not hang provider unload or the caller forever.
    let timer;
    try {
      await Promise.race([this.#closed, new Promise(resolve => { timer = setTimeout(resolve, 2_000); timer.unref?.(); })]);
    } finally { clearTimeout(timer); }
    // If close never fires (broken child shim), the bounded race still returns;
    // don't leave the cancellation listener attached to the caller's signal.
    this.#signal?.removeEventListener('abort', this.#onAbort);
  }
}

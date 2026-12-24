import { randomUUID } from 'node:crypto';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import { KiroProblem } from './cli.mjs';
import { refreshGrant, validateGrantSession } from './oauth-wire.mjs';
import { pluginId } from './remote.mjs';

const recordKey = credentialKey(pluginId, 'oauth');
const authProblem = message => new KiroProblem(message, 'AUTH');
const payload = rec => rec?.kind === 'grant' && rec.payload?.version === 1 ? rec.payload : undefined;
const fresh = grant => Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() + 45_000;

export function oauthGrants(credentials, refresh = refreshGrant) {
  function store() {
    const service = credentials();
    if (typeof service?.modifyRecord !== 'function' || typeof service.readRecord !== 'function') throw authProblem('此 Profile 的 DSH 凭据服务未就绪。');
    return service;
  }
  async function auth(signal) {
    signal?.throwIfAborted();
    const service = store();
    let grant = payload(await service.readRecord(recordKey));
    if (!grant) throw authProblem('请先在 Kiro Provider 中完成浏览器登录。');
    if (!fresh(grant)) {
      const latest = await service.modifyRecord(recordKey, async current => {
        signal?.throwIfAborted();
        const saved = payload(current);
        if (!saved || fresh(saved)) return undefined;
        // Once refresh starts, commit its rotated token even if the requesting turn is cancelled.
        // The refresh transport has its own deadline and this mutation holds the credential lock.
        const renewed = await refresh(saved);
        return { kind: 'grant', payload: renewed };
      });
      grant = payload(latest);
      if (!grant) throw authProblem('Kiro 登录已断开，请重新登录。');
    }
    signal?.throwIfAborted();
    return validateGrantSession(grant);
  }
  async function refreshNow(signal) {
    signal?.throwIfAborted();
    const service = store();
    // Once refresh starts, commit its rotated token even if the requesting turn is cancelled.
    const latest = await service.modifyRecord(recordKey, async current => {
      signal?.throwIfAborted();
      const saved = payload(current);
      if (!saved) return undefined;
      const renewed = await refresh(saved);
      return { kind: 'grant', payload: renewed };
    });
    const grant = payload(latest);
    if (!grant) throw authProblem('Kiro 登录已断开，请重新登录。');
    signal?.throwIfAborted();
    return validateGrantSession(grant);
  }
  return {
    auth,
    refresh: refreshNow,
    // Random login namespace, not an identifier derived from the user's account or secrets.
    // Token renewal preserves it. Existing grants remain usable without rewriting credentials.
    async scope() {
      const service = credentials();
      if (typeof service?.readRecord !== 'function') throw authProblem('此 Profile 的 DSH 凭据服务未就绪。');
      const grant = payload(await service.readRecord(recordKey));
      if (!grant) return null;
      return typeof grant.cacheScope === 'string' && /^[0-9a-f-]{36}$/.test(grant.cacheScope) ? grant.cacheScope : '';
    },
    checkWritable() { store(); },
    async connected() {
      const service = credentials();
      return typeof service?.describeRecord === 'function' && (await service.describeRecord(recordKey))?.kind === 'grant';
    },
    async save(grant, signal) {
      const service = store();
      await service.modifyRecord(recordKey, async () => {
        signal?.throwIfAborted();
        return { kind: 'grant', payload: { ...grant, cacheScope: randomUUID() } };
      });
    },
    async forget() { await store().deleteRecord(recordKey); },
  };
}

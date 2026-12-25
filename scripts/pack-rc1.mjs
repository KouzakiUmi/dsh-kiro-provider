// Offline release gate: one unmodified manifest; no install, publish, profile or exemption.
// Run on Node 24.22.1: node scripts/pack-rc1.mjs [--check|--pack]. Evidence stays in .backups/.
// RC1_DSH_ROOT is the distributed phone host (default /opt/dsh). The modern peers are the repo's
// locked node_modules; RC1_MODERN_NODE defaults to the local toolchain below. If the modern peers
// lack app-boot, RC1_MODERN_DSH_ROOT can supply it for a native modern manifest gate too.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && ['--check', '--pack'].includes(args[0])), 'Usage: node scripts/pack-rc1.mjs [--check|--pack]');
const pack = args[0] === '--pack';
const rc = '0.2.2-rc.1', alpha = '0.2.3-alpha.3', oldNode = '24.22.1', newNode = '24.22.3';
const engines = { node: `${oldNode} || ^${newNode} || >=26.13.1`, dsh: `>=${rc}` };
function peerSet(dsh, cordis, schema, pi) {
  return { ...Object.fromEntries(['llm', 'llm-pi-ai', 'home-paths', 'credentials', 'typert-protocol'].map(p => [`@deepseek-ai/dsh-${p}`, dsh])),
    '@deepseek-ai/cordis': cordis, '@deepseek-ai/schemastery': schema, '@earendil-works/pi-ai': pi };
}
assert.equal(process.versions.node, oldNode, 'Run from the target mobile Node; do not override engine checks');
const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const backup = join(root, '.backups');
await mkdir(backup, { recursive: true });
assert.equal(await realpath(backup), backup, 'Refusing external .backups symlink');
const release = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
assert.match(release, /^\d+\.\d+\.\d+$/, 'Expected a stable release version');
const run = await mkdtemp(join(backup, `unified-${release}-`)), artifacts = join(run, 'artifacts');
console.log(`Gate workspace (stages, logs and verified.json): ${relative(root, run)}`);
const modernNode = await realpath(process.env.RC1_MODERN_NODE || join(backup, 'toolchain/node_modules/node-linux-arm64/bin/node'));
const modern = { id: 'modern', node: modernNode, version: newNode, dsh: alpha, modules: await realpath(join(root, 'node_modules')),
  peers: peerSet(alpha, '4.2.0-alpha.2', '3.20.0-alpha.2', '1.7.0') };
const mobile = { id: 'mobile', node: process.execPath, version: oldNode, dsh: rc, modules: await realpath(join(process.env.RC1_DSH_ROOT || '/opt/dsh', 'node_modules')),
  peers: peerSet(rc, '4.1.0', '3.19.0', '1.5.0') };
const hosts = [modern, mobile];
// A standalone modern Node binary need not ship npm. Always run the npm CLI with modern Node,
// including nested `npm run build` / `npm test`; don't fall back to a different interpreter.
const modernNpm = join(dirname(modern.node), 'npm');
const npm = await realpath(existsSync(modernNpm) ? modernNpm : join(dirname(mobile.node), 'npm'));
const inputs = ['src', 'test', 'scripts/build.mjs', 'scripts/pack-rc1.mjs', 'package.json', 'package-lock.json', 'README.md', 'CHANGELOG.md', 'docs', 'locale', 'cordis.patch.yml', 'icon.svg'];
const payload = ['package.json', 'lib', 'README.md', 'CHANGELOG.md', 'docs', 'locale', 'cordis.patch.yml', 'icon.svg'];
const smoke = 'test/mobile-compat.test.mjs';
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = files => hash(JSON.stringify(files));

async function inventory(base, names) {
  const out = Object.create(null);
  async function visit(name) {
    const path = join(base, name), stat = await lstat(path);
    if (stat.isFile()) out[name] = hash(await readFile(path));
    else if (stat.isDirectory()) for (const child of (await readdir(path)).sort()) await visit(`${name}/${child}`);
    else throw Error(`Refusing non-regular release input: ${path}`);
  }
  for (const name of [...names].sort()) await visit(name);
  return out;
}
async function copyInputs(from, to, names) {
  for (const name of names) {
    const dest = join(to, name);
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(from, name), dest, { recursive: true, errorOnExist: true, force: false });
  }
}
const guard = join(run, 'loopback-fetch.mjs');
await writeFile(guard, `if (process.versions.node !== process.env.GATE_NODE_VERSION) throw Error('Wrong Node in release gate');
const fetch = globalThis.fetch; globalThis.fetch = (input, init) => {
  const u = new URL(input instanceof Request ? input.url : input);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') throw Error('Offline verification: refused non-fixture fetch');
  return fetch(input, { ...init, redirect: init?.redirect === 'manual' ? 'manual' : 'error' });
};\n`); // synthetic OAuth callbacks only; never follow a redirect off the loopback listener
await mkdir(artifacts);
const snapshot = await inventory(root, inputs);
for (const host of hosts) {
  host.stage = join(run, host.id);
  const home = join(run, `${host.id}-home`), bin = join(home, 'bin'), tmp = join(home, 'tmp');
  await mkdir(bin, { recursive: true }); await mkdir(tmp);
  for (const [name, file] of Object.entries({ node: host.node, npm, sh: '/bin/sh' })) await symlink(file, join(bin, name));
  host.env = { PATH: bin, HOME: home, DSH_HOME: join(home, '.dsh'), TMPDIR: tmp, LANG: 'C.UTF-8', NO_COLOR: '1',
    GATE_NODE_VERSION: host.version, KIRO_REQUIRE_MOBILE_REPORTED: host.id === 'mobile' ? '1' : '0', NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`,
    npm_config_cache: join(home, '.npm'), npm_config_globalconfig: join(home, 'global.npmrc'), npm_config_userconfig: join(home, 'user.npmrc'),
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
  await copyInputs(host === modern ? root : modern.stage, host.stage, inputs);
  assert.deepEqual(await inventory(host.stage, inputs), snapshot, `${host.id}: source snapshot drift`);
  await symlink(host.modules, join(host.stage, 'node_modules'), 'dir'); // no writes or installs in the real peer trees
}
async function command(host, label, argv, cwd = host.stage, program = host.node) {
  const log = join(run, `${host.id}-${label}.log`);
  console.log(`[${host.id}/${label}] cwd=${relative(run, cwd)}; log=${relative(root, log)}`);
  const env = program === 'tar' ? { ...host.env, PATH: '/usr/bin:/bin' } : host.env;
  const r = spawnSync(program, argv, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  await writeFile(log, `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}\n` : ''}`);
  if (r.error || r.status !== 0) throw Error(`${host.id}/${label} failed (${r.error?.code ?? r.status ?? r.signal}); see ${relative(root, log)}`);
  return r.stdout;
}
async function tests(host, label, argv, cwd, full = false) {
  const log = await command(host, label, argv, cwd);
  const counts = Object.fromEntries([...log.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped|todo|cancelled) (\d+)$/gm)].map(([, k, n]) => [k, Number(n)]));
  const skips = log.split('\n').filter(s => /# SKIP\b/i.test(s));
  assert.ok(counts.pass > 0 && counts.pass + counts.skipped === counts.tests && counts.fail === 0 && counts.todo === 0 && counts.cancelled === 0, 'Missing or incomplete test summary');
  assert.ok(skips.length === counts.skipped && skips.length <= (full ? 1 : 0) && skips.every(s => s.includes('LOCALAPPDATA')), 'Only the Windows discovery skip is allowed');
  console.log(`  ${counts.pass}/${counts.tests} passed; ${counts.skipped} platform skip(s)`);
  return counts;
}

const base = await json(join(modern.stage, 'package.json')), lock = await json(join(modern.stage, 'package-lock.json'));
assert.equal(base.name, 'dsh-kiro-provider'); assert.equal(base.version, release); assert.notEqual(base.private, true);
assert.deepEqual(base.engines, engines);
assert.deepEqual(base.peerDependencies, peerSet('>=0.2.2-rc.1 || >=0.2.3-alpha.3 || >=0.3.0-alpha.1 || >=0.4.0-alpha.1', '4.1.0 || ~4.2.0-alpha.2 || 4.2.1 || ~4.2.2-alpha.3', '3.19.0 || ~3.20.0-alpha.2 || 3.20.0 || ~3.20.2-alpha.3', '^1.3.0'));
for (const key of ['name', 'version']) assert.equal(lock[key], base[key], `lock ${key}`);
for (const key of ['name', 'version', 'engines', 'peerDependencies']) assert.deepEqual(lock.packages[''][key], base[key], `lock root ${key}`);
const proof = { mode: pack ? 'pack' : 'check', name: base.name, version: base.version, engines, sourceSha256: digest(snapshot),
  npm: (await command(modern, 'npm-version', [npm, '--version'])).trim(), hosts: {}, tarball: null, sha256: null };
const boot = '@deepseek-ai/dsh-app-boot';
for (const host of hosts) {
  const node = (await command(host, 'node-version', ['-p', 'process.versions.node'])).trim();
  assert.equal(node, host.version);
  const observed = {}, coreEntrySha256 = {};
  for (const [name, want] of Object.entries(host.peers)) {
    const peer = await json(join(host.modules, name, 'package.json'));
    assert.equal(peer.name, name); assert.equal(peer.version, want, `${host.id}: ${name}`);
    if (host === modern) assert.equal(peer.version, lock.packages[`node_modules/${name}`].version, `locked ${name}`);
    observed[name] = peer.version;
  }
  for (const name of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai']) {
    coreEntrySha256[name] = hash(await readFile(createRequire(join(host.modules, name, 'package.json')).resolve(name)));
  }
  proof.hosts[host.id] = { node, dsh: host.dsh, peers: observed, coreEntrySha256 };
}
for (const name of ['@deepseek-ai/dsh', boot, ...base.dsh.client.inject]) {
  assert.equal((await json(join(mobile.modules, name, 'package.json'))).version, rc, `distributed mobile ${name}`);
}
proof.hosts.modern.suite = await tests(modern, 'check', [npm, 'run', 'check'], modern.stage, true);
await command(mobile, 'build', ['scripts/build.mjs']);
proof.hosts.mobile.suite = await tests(mobile, 'check', ['--test'], mobile.stage, true);
assert.deepEqual(proof.hosts.mobile.suite, proof.hosts.modern.suite, 'The complete source suites must agree');
const contents = await inventory(modern.stage, payload);
for (const host of hosts) {
  const files = await inventory(host.stage, payload);
  assert.deepEqual(files, contents, `${host.id}: build or manifest differs from the checked modern build`);
  proof.hosts[host.id].buildInventorySha256 = digest(files);
}
proof.inventory = contents; proof.files = Object.keys(contents).length; proof.inventorySha256 = digest(contents);

// The lightweight locked peer set may not include app-boot. In that case report the actual phone
// evaluator's explicit-version check, never call that a native modern app-boot check.
const modernBootModules = process.env.RC1_MODERN_DSH_ROOT ? await realpath(join(process.env.RC1_MODERN_DSH_ROOT, 'node_modules'))
  : existsSync(join(modern.modules, boot, 'package.json')) ? modern.modules : undefined;
async function compatibility(host, cwd) {
  const native = host === mobile || !!modernBootModules;
  const modules = host === modern && native ? modernBootModules : mobile.modules;
  const resolver = createRequire(await realpath(join(modules, boot, 'package.json')));
  const entry = pathToFileURL(resolver.resolve(boot)).href;
  const result = await command(host, 'compatibility', ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'; import pkg from './package.json' with { type: 'json' };
    const [entry, wantBoot, target] = process.argv.slice(1);
    const { evaluatePluginCompatibility: gate, getDshRuntimeVersion } = await import(entry);
    const appBoot = getDshRuntimeVersion(), native = appBoot === target;
    assert.equal(appBoot, wantBoot);
    assert.equal(native ? gate(pkg, {}) : gate(pkg, {}, target), undefined);
    for (const v of ['0.2.2-rc.2', '0.2.3-alpha.3', '0.3.0-rc.5', '0.4.0-alpha.1', '0.5.0-alpha.1']) assert.equal(gate(pkg, {}, v), undefined);
    const excluded = ['0.2.2-rc.0'];
    for (const v of excluded) {
      const issue = gate(pkg, {}, v); assert.equal(issue?.exempted, false);
      assert.deepEqual(issue.requirements, { 'engines.dsh': pkg.engines.dsh });
    }
    console.log(JSON.stringify({ appBoot, target, mode: native ? 'native' : 'explicit-version', compatible: true, exemptions: 0, excluded }));
  `, entry, native ? host.dsh : rc, host.dsh], cwd);
  return JSON.parse(result);
}

const name = `${base.name}-${base.version}.tgz`, artifact = join(artifacts, name);
try {
  // Exactly one invocation: --check inspects npm's dry-run inventory; --pack verifies the bytes written by npm.
  const result = JSON.parse(await command(modern, 'pack', [npm, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', artifacts, ...(pack ? [] : ['--dry-run'])]));
  assert.equal(result.length, 1); assert.equal(result[0].filename, name); assert.equal(result[0].id, `${base.name}@${base.version}`);
  assert.deepEqual(result[0].files.map(f => f.path).sort(), Object.keys(contents).sort(), 'Unexpected npm pack inventory');
  assert.deepEqual(await readdir(artifacts), pack ? [name] : [], 'Unexpected files in artifact directory');
  if (pack) {
    proof.tarball = relative(run, artifact); proof.sha256 = hash(await readFile(artifact));
  }
  for (const host of hosts) {
    const gate = proof.hosts[host.id];
    let cwd = host.stage;
    if (pack) {
      cwd = join(run, `packed-${host.id}`); await mkdir(cwd);
      assert.equal(hash(await readFile(artifact)), proof.sha256, 'Artifact changed before extraction');
      await command(host, 'extract', ['-xzf', artifact, '--strip-components=1'], cwd, 'tar');
      const files = await inventory(cwd, await readdir(cwd));
      assert.deepEqual(files, contents, `${host.id}: unpacked files differ from checked release payload`);
      gate.packedInventorySha256 = digest(files);
      await symlink(host.modules, join(cwd, 'node_modules'), 'dir');
      await copyInputs(host.stage, cwd, [smoke]); // only the external test driver; all plugin code is from the archive
      gate.packedSmoke = await tests(host, 'packed-smoke', ['--test', smoke], cwd);
    }
    gate.compatibility = await compatibility(host, cwd);
    console.log(`  ${host.id} DSH ${host.dsh} / Node ${host.version}: compatible (${gate.compatibility.mode}, no exemptions)`);
  }
  if (pack) assert.equal(hash(await readFile(artifact)), proof.sha256, 'Artifact changed during verification');
  for (const dir of [modern.stage, mobile.stage, root]) assert.deepEqual(await inventory(dir, inputs), snapshot, 'Source changed during verification; rerun');
  await writeFile(join(run, 'verified.json'), `${JSON.stringify(proof, null, 2)}\n`, { flag: 'wx' });
} catch (error) {
  if (pack && dirname(artifact) === artifacts && await realpath(artifact).catch(() => '') === artifact) await unlink(artifact);
  throw error;
}
console.log(`Identical ${proof.files}-file inventories: ${proof.inventorySha256}\nEvidence: ${relative(root, join(run, 'verified.json'))}`);
console.log(pack ? `Verified single artifact: ${relative(root, artifact)}\nSHA-256 ${proof.sha256}` : 'Dry-run inventory verified. No tarball written.');

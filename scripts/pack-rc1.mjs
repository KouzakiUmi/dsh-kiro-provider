// Offline, local-only release gate. No install, publish, profile edits or version exemptions.
// On the phone: node scripts/pack-rc1.mjs [--check|--pack] (default: check; --pack writes only in .backups).
// Prerequisites: this Node 24.22.1 + its npm, the distributed /opt/dsh, repo's npm-ci modern peers,
// and local Node 24.22.3 at RC1_MODERN_NODE (default .backups/toolchain/node_modules/node-linux-arm64/bin/node).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && ['--check', '--pack'].includes(args[0])), 'Usage: node scripts/pack-rc1.mjs [--check|--pack]');
const pack = args[0] === '--pack';
const oldNode = '24.22.1', newNode = '24.22.3', rc = '0.2.2-rc.1';
assert.equal(process.versions.node, oldNode, 'Run from the target mobile Node; never override engine checks');
const peers = Object.fromEntries([...['llm', 'llm-pi-ai', 'home-paths', 'credentials', 'typert-protocol'].map(p => [`@deepseek-ai/dsh-${p}`, rc]),
  ['@deepseek-ai/cordis', '4.1.0'], ['@deepseek-ai/schemastery', '3.19.0'], ['@earendil-works/pi-ai', '1.5.0']]);
const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const backup = join(root, '.backups');
await mkdir(backup, { recursive: true });
assert.equal(await realpath(backup), backup, 'Refusing external .backups symlink');
const run = await mkdtemp(join(backup, 'mobile-rc1-'));
console.log(`Private test workspace: ${relative(root, run)}`);
const modern = join(run, 'modern'), old = join(run, 'rc1');
const npm = await realpath(join(dirname(process.execPath), 'npm'));
const modernNode = await realpath(process.env.RC1_MODERN_NODE || join(backup, 'toolchain/node_modules/node-linux-arm64/bin/node'));
const hostModules = await realpath(join(process.env.RC1_DSH_ROOT || '/opt/dsh', 'node_modules'));
const modernModules = await realpath(join(root, 'node_modules'));
const inputs = ['src', 'test', 'scripts/build.mjs', 'scripts/pack-rc1.mjs', 'package.json', 'package-lock.json', 'README.md', 'CHANGELOG.md', 'docs', 'locale', 'cordis.patch.yml', 'icon.svg'];
const payload = ['package.json', 'lib', 'README.md', 'CHANGELOG.md', 'docs', 'locale', 'cordis.patch.yml', 'icon.svg'];
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Compare exactly the same source snapshot on both engines; fail if the worktree changes mid-gate.
async function inventory(base, names) {
  const out = {};
  async function visit(name) {
    const path = join(base, name), stat = await lstat(path);
    if (stat.isFile()) out[name] = hash(await readFile(path));
    else if (stat.isDirectory()) for (const file of (await readdir(path)).sort()) await visit(`${name}/${file}`);
    else throw Error(`Refusing non-regular input: ${name}`);
  }
  for (const name of names) await visit(name);
  return out;
}
async function copyInputs(from, to, names) {
  for (const name of names) {
    const dest = join(to, name);
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(from, name), dest, { recursive: true, errorOnExist: true, force: false });
  }
}
const snapshot = await inventory(root, inputs);
await copyInputs(root, modern, inputs);
assert.deepEqual(await inventory(modern, inputs), snapshot);
await copyInputs(modern, old, inputs.filter(n => n !== 'package-lock.json'));
await symlink(modernModules, join(modern, 'node_modules'), 'dir');
await symlink(hostModules, join(old, 'node_modules'), 'dir'); // read-only usage, no npm install/build in host or peer dirs
const base = await json(join(modern, 'package.json')), lock = await json(join(modern, 'package-lock.json'));
assert.equal(base.name, 'dsh-kiro-provider');
assert.deepEqual(base.engines, { node: '^24.22.3 || >=26.13.1', dsh: '^0.2.3-alpha.3' });
assert.equal(base.version, lock.packages[''].version);
assert.deepEqual(base.peerDependencies, lock.packages[''].peerDependencies);
assert.deepEqual(Object.keys(base.peerDependencies).sort(), Object.keys(peers).sort(), 'Review added/removed peers before claiming rc1 support');
for (const [name, pinned] of Object.entries(peers)) {
  assert.equal((await json(join(hostModules, name, 'package.json'))).version, pinned, `Host peer ${name}`);
  assert.equal((await json(join(modernModules, name, 'package.json'))).version, lock.packages[`node_modules/${name}`].version, `Modern locked peer ${name}`);
}
for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot', ...base.dsh.client.inject]) {
  assert.equal((await json(join(hostModules, name, 'package.json'))).version, rc, `Host bundle ${name}`);
}
const ver = /^(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/.exec(base.version);
assert.ok(ver, 'Review the release naming scheme before packing');
const variant = { ...base, version: `${ver[1]}-mobile.${ver[2] ?? '1'}`, private: true,
  engines: { node: oldNode, dsh: rc }, peerDependencies: peers };
await writeFile(join(old, 'package.json'), `${JSON.stringify(variant, null, 2)}\n`);
const variantNote = `> **本机兼容构建 ${variant.version}**（源码 ${base.version}）：仅验证 DSH ${rc}、Node ${oldNode} 与该手机已分发的精确 peers。正文所述现代版本门槛适用于原版。此包在构建时把 20 张图的预留策略折算为旧 Core 接受的单图字节数；旧 Core 自身不会按张数分配。已离线验证注册、图片序列化与模拟 CLI 的 ACP，不代表真实账号、实际安装或手机界面已验收。`;
const readme = join(old, 'README.md');
const upstreamReadme = await readFile(readme, 'utf8');
assert.ok(upstreamReadme.startsWith('# Kiro Provider\n'), 'Review the variant README header');
await writeFile(readme, upstreamReadme.replace('# Kiro Provider\n', `# Kiro Provider\n\n${variantNote}\n`));

const guard = join(run, 'loopback-fetch.mjs');
await writeFile(guard, `const fetch = globalThis.fetch; globalThis.fetch = (input, init) => {
  const u = new URL(input instanceof Request ? input.url : input);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') throw Error('Offline verification: refused non-fixture fetch');
  return fetch(input, init);
};\n`); // loopback is needed by existing synthetic OAuth callback tests
for (const dir of ['modern-home', 'old-home', 'tmp', 'artifacts']) await mkdir(join(run, dir));
function command(label, program, argv, cwd, node = process.execPath) {
  const home = join(run, node === modernNode ? 'modern-home' : 'old-home');
  const env = { PATH: `${dirname(node)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, DSH_HOME: join(home, '.dsh'),
    TMPDIR: join(run, 'tmp'), LANG: 'C.UTF-8', NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`,
    npm_config_cache: join(home, '.npm'), npm_config_globalconfig: join(home, 'global.npmrc'), npm_config_userconfig: join(home, 'user.npmrc'),
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false', npm_config_offline: 'true' };
  const result = spawnSync(program, argv, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${label} failed (${result.status ?? result.signal}):\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
async function tests(label, cwd, node, argv) {
  const log = command(label, node, argv, cwd, node);
  await writeFile(join(run, `${label}.log`), log);
  console.log(`${label}: ${log.split('\n').filter(x => /^(?:ℹ|#) (?:tests|pass|fail|skipped) /.test(x)).join(' · ')}`);
}
assert.equal(command('modern Node', modernNode, ['-v'], modern, modernNode).trim(), `v${newNode}`);
const npmVersion = command('npm version', process.execPath, [npm, '--version'], old).trim();
const modernOnly = [ // run unmodified in modern-check; mobile-compat.test replaces BOTH expectations on rc1
  'registered direct adapter reports finite imageRequestTarget values that follow the byte budget',
  'direct stream translates contextUsageEvent and metadata tokenUsage into DSH usage chunks',
];
const directTest = await readFile(join(old, 'test/direct.test.mjs'), 'utf8');
for (const name of modernOnly) assert.equal(directTest.split(`test('${name}',`).length, 2, 'Re-evaluate mobile matrix when modern tests change');
const files = (await readdir(join(old, 'test'))).filter(n => n.endsWith('.test.mjs')).sort().map(n => `test/${n}`);
assert.ok(files.includes('test/mobile-compat.test.mjs') && files.includes('test/provider.test.mjs'));
await tests('modern-check', modern, modernNode, [npm, 'run', 'check']);
command('build rc1 staging copy', process.execPath, ['scripts/build.mjs'], old);
// Only the STAGED build gets this additive profile field. No runtime probing, obsolete engine range,
// overwritten tests or second copy of the transport. rc1 has a single static cap; reserving 20
// slots is OUR compatibility policy matching the modern byte budget (not an rc1 calculation).
const direct = join(old, 'lib/direct.mjs'), built = await readFile(direct, 'utf8');
const signature = 'export function directProfile(row, route, retryPolicy, tuning = {}) {';
assert.equal(built.split(signature).length, 2, 'Review directProfile contract; refusing a stale transform');
await writeFile(direct, built.replace(signature, `export function directProfile(...args) {
  const profile = modernProfile(...args);
  const requestImageMaxBytes = Math.min(profile.maxImageBytes, Math.floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3);
  if (!Number.isSafeInteger(requestImageMaxBytes) || requestImageMaxBytes < 1) throw new KiroProblem('Kiro 图片预算无效。', 'INVALID_CONFIG');
  return { ...profile, requestImageMaxBytes };
}
${signature.replace('export function directProfile', 'function modernProfile')}`));
for (const file of await readdir(join(old, 'lib'))) command(`syntax ${file}`, process.execPath, ['--check', `lib/${file}`], old);
// This public API only evaluates the two manifests; no Profile object or profile files exist.
command('host version gate', process.execPath, ['--input-type=module', '-e', `
  import assert from 'node:assert/strict'; import { evaluatePluginCompatibility as gate, getDshRuntimeVersion as version } from '@deepseek-ai/dsh-app-boot';
  assert.equal(version(), ${JSON.stringify(rc)}); const denied = gate(${JSON.stringify(base)}, {});
  assert.equal(denied.exempted, false); assert.equal(denied.requirements['engines.dsh'], ${JSON.stringify(base.engines.dsh)});
  assert.equal(gate(${JSON.stringify(variant)}, {}), undefined);`], old);
await tests('rc1-check', old, process.execPath, ['--test', `--test-skip-pattern=^(?:${modernOnly.join('|')})$`, ...files]);
const contents = await inventory(old, payload);
const packArgs = [npm, 'pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', join(run, 'artifacts')];
const [preview] = JSON.parse(command('pack dry run', process.execPath, [...packArgs, '--dry-run'], old));
assert.deepEqual(preview.files.map(x => x.path).sort(), Object.keys(contents).sort(), 'Refusing incomplete or unexpected tarball contents');
assert.deepEqual(await inventory(root, inputs), snapshot, 'Source changed during validation; rerun');
const proof = { mode: pack ? 'pack' : 'check', sourceVersion: base.version, version: variant.version, sourceSha256: hash(JSON.stringify(snapshot)),
  target: variant.engines, peers, modernNode: newNode, npm: npmVersion, oldCoreEntrySha256: {}, modernOnly, files: Object.keys(contents).length };
for (const p of ['dsh-llm', 'dsh-llm-pi-ai']) proof.oldCoreEntrySha256[p] = hash(await readFile(join(hostModules, '@deepseek-ai', p, 'lib/index.js')));
if (pack) {
  const name = `${variant.name}-${variant.version}.tgz`, artifact = join(run, 'artifacts', name);
  assert.equal(preview.filename, name);
  try {
    const [packed] = JSON.parse(command('pack local variant', process.execPath, packArgs, old));
    assert.equal(packed.filename, name);
    const consumer = join(run, 'packed-smoke'); await mkdir(consumer);
    command('extract new local tarball', 'tar', ['-xzf', artifact, '--strip-components=1', '-C', consumer], old);
    assert.deepEqual(await inventory(consumer, await readdir(consumer)), contents, 'Tarball bytes differ from approved staging files');
    await symlink(hostModules, join(consumer, 'node_modules'), 'dir');
    await copyInputs(old, consumer, ['test/mobile-compat.test.mjs']);
    await tests('packed-rc1-smoke', consumer, process.execPath, ['--test', 'test/mobile-compat.test.mjs']);
    proof.sha256 = hash(await readFile(artifact)); proof.tarball = `artifacts/${name}`;
  } catch (error) {
    if (await realpath(artifact).catch(() => '') === artifact && dirname(artifact) === join(run, 'artifacts')) await unlink(artifact);
    throw error;
  }
}
await writeFile(join(run, 'verified.json'), `${JSON.stringify(proof, null, 2)}\n`);
console.log(pack ? `Verified: ${relative(root, join(run, proof.tarball))}\nSHA-256 ${proof.sha256}` : 'Checks passed. No tarball written.');

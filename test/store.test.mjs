import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/store.mjs';
import { validateCatalog } from '../src/catalog.mjs';

const validate = (kind, value) => kind === 'catalog' ? validateCatalog(value) : undefined;
const catalog = id => ({ rows: [{ id, name: id, efforts: [] }], cli: null });
const tempFile = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kiro-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'state.json') };
};

test('store persists atomically, validates entries and tolerates corruption', async t => {
  const { dir, file } = await tempFile(t);
  const store = createStore({ file, validate });
  await store.load();
  assert.equal(store.get('catalog', 'k'), undefined);
  await store.set('catalog', 'k', catalog('m'));
  assert.deepEqual((await readdir(dir)).sort(), ['state.json']);
  const again = createStore({ file, validate });
  await again.load();
  assert.equal(again.get('catalog', 'k').value.rows[0].id, 'm');
  await assert.rejects(store.set('catalog', 'bad', { rows: [], cli: null }), /快照无效/);
  await assert.rejects(store.set('unknown', 'k', {}), /快照无效/);
  await writeFile(file, '{broken');
  const broken = createStore({ file, validate });
  await broken.load();
  assert.equal(broken.get('catalog', 'k'), undefined);
  await broken.set('catalog', 'k2', catalog('n'));
  assert.equal(broken.get('catalog', 'k2').value.rows[0].id, 'n');
  store.dispose();
  await assert.rejects(store.set('catalog', 'k3', catalog('x')), /已关闭/);
});

test('cold catalogs retain only usable reasoning fields, without inventing choices in legacy rows', () => {
  const row = { id: 'fixture', name: 'fixture', efforts: ['low', 'high'], reasoningSummaries: ['auto', 'not-a-mode', 'auto'] };
  const read = (overrides = {}, cli = null) => validateCatalog({ rows: [{ ...row, ...overrides }], cli }).rows[0];
  assert.deepEqual(read({ effortField: 'reasoning' }).reasoningSummaries, ['auto']);
  assert.deepEqual(read({ effortField: 'reasoning' }).efforts, ['low', 'high']);
  assert.deepEqual(read().efforts, []); // Missing direct wire field, including old snapshots.
  assert.deepEqual(read({ efforts: [], reasoningSummaries: undefined }), { id: 'fixture', name: 'fixture', efforts: [] });
  assert.deepEqual(read({ effortField: 'output_config', adaptive: false }).efforts, []);
  const cli = read({}, '3.8.1');
  assert.deepEqual(cli.efforts, ['low', 'high']); // CLI transport does not use a direct-HTTP routing field.
  assert.ok(!('reasoningSummaries' in cli));
});

test('store serializes writes and merges entries from other instances', async t => {
  const { file } = await tempFile(t);
  const a = createStore({ file, validate });
  const b = createStore({ file, validate });
  await a.load();
  await b.load();
  await Promise.all([a.set('catalog', 'one', catalog('a')), b.set('catalog', 'two', catalog('b'))]);
  await a.whenIdle();
  await b.whenIdle();
  const reader = createStore({ file, validate });
  await reader.load();
  assert.equal(reader.get('catalog', 'one').value.rows[0].id, 'a');
  assert.equal(reader.get('catalog', 'two').value.rows[0].id, 'b');
  await a.remove('catalog', 'one');
  const after = createStore({ file, validate });
  await after.load();
  assert.equal(after.get('catalog', 'one'), undefined);
  assert.equal(after.get('catalog', 'two').value.rows[0].id, 'b');
  // Invalidation hides the entry from reads immediately, before the disk write settles.
  b.invalidate('catalog', 'two');
  assert.equal(b.get('catalog', 'two'), undefined);
  await b.whenIdle();
  const final = createStore({ file, validate });
  await final.load();
  assert.equal(final.get('catalog', 'two'), undefined);
});

test('pending load and earlier writes cannot reveal a synchronously invalidated record, even on unload', async t => {
  const { file } = await tempFile(t);
  const seed = createStore({ file, validate });
  await seed.set('catalog', 'account', catalog('old'));
  const live = createStore({ file, validate });
  const loading = live.load();
  const earlier = live.set('catalog', 'other', catalog('other'));
  live.invalidate('catalog', 'account');
  await loading;
  assert.equal(live.get('catalog', 'account'), undefined);
  await earlier;
  assert.equal(live.get('catalog', 'account'), undefined, 'an earlier writer publishes its old disk image');
  live.dispose(); await live.whenIdle();
  const reopened = createStore({ file, validate });
  await reopened.load();
  assert.equal(reopened.get('catalog', 'account'), undefined);
  assert.equal(reopened.get('catalog', 'other').value.rows[0].id, 'other');
  await assert.rejects(reopened.set('catalog', 'bad', catalog('m'), Infinity), /快照无效/);
});

test('store lock contention fails bounded without touching the file', async t => {
  const { file } = await tempFile(t);
  const store = createStore({ file, validate });
  await store.load();
  await store.set('catalog', 'k', catalog('m'));
  await writeFile(`${file}.lock`, '');
  await assert.rejects(store.set('catalog', 'k', catalog('changed')), /其他实例/);
  const reader = createStore({ file, validate });
  await reader.load();
  assert.equal(reader.get('catalog', 'k').value.rows[0].id, 'm');
});
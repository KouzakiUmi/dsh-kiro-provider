import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('DSH host gate has only a minimum; npm peers admit released RC and alpha tuples', () => {
  // App boot checks engines.dsh with includePrerelease:true. npm defaults
  // exclude prereleases of a different tuple, hence the explicit lower bounds
  // for the released tuples on host-owned peer packages (no upper bound).
  assert.equal(manifest.engines.dsh, '>=0.2.2-rc.1')
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(range, '>=0.2.2-rc.1 || >=0.2.3-alpha.3 || >=0.3.0-alpha.1 || >=0.4.0-alpha.1', name)
  }
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.deepEqual(lock.packages[''].engines, manifest.engines)
  assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies)
})

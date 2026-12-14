import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('DSH 0.3.0-alpha.1 and 0.3.0-rc.1 are admitted explicitly by each host package peer', () => {
  for (const name of [
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-llm-pi-ai',
    '@deepseek-ai/dsh-home-paths',
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-typert-protocol',
  ]) {
    const alternatives = manifest.peerDependencies[name].split(/\s*\|\|\s*/)
    assert.ok(alternatives.includes('>=0.3.0-alpha.1 <0.3.0-alpha.2'), name)
    assert.ok(alternatives.includes('0.3.0-rc.1'), name)
  }
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies)
})

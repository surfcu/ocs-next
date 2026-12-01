#!/usr/bin/env node
/**
 * Verify all DXF/DWG fixtures parse strictly in Open CAD Studio's worker WASM
 * and assert structural *D anonymous dimension-block properties documented in
 * docs/UPSTREAM_ISSUES.md and docs/ROUNDTRIP_LOG.md.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function analyzeDxfDimBlocks(dxfText) {
  const lines = dxfText.replace(/\r\n/g, '\n').split('\n')
  const pairs = []
  for (let i = 0; i + 1 < lines.length; i += 2) {
    pairs.push([lines[i].trim(), lines[i + 1].trim()])
  }

  let section = null
  const blocks = new Map() // UPPER -> { name, entities }
  const btrHandles = new Map() // UPPER name -> handle
  const dimRefs = new Map() // UPPER blockName -> [dimHandle]
  const insertRefs = new Set()
  const contextBlockHandles = new Set()

  for (let i = 0; i < pairs.length; i += 1) {
    const [code, val] = pairs[i]
    if (code === '0' && val === 'SECTION' && i + 1 < pairs.length && pairs[i + 1][0] === '2') {
      section = pairs[i + 1][1]
      continue
    }
    if (code === '0' && val === 'ENDSEC') {
      section = null
      continue
    }

    if (section === 'TABLES' && code === '0' && val === 'BLOCK_RECORD') {
      let handle = ''
      let name = ''
      let j = i + 1
      while (j < pairs.length && pairs[j][0] !== '0') {
        if (pairs[j][0] === '5' && !handle) handle = pairs[j][1]
        if (pairs[j][0] === '2') name = pairs[j][1]
        j += 1
      }
      if (name && handle) btrHandles.set(name.toUpperCase(), handle.toUpperCase())
      i = j - 1
      continue
    }

    if (section === 'BLOCKS' && code === '0' && val === 'BLOCK') {
      let name = null
      let entities = 0
      let j = i + 1
      while (j < pairs.length && !(pairs[j][0] === '0' && pairs[j][1] === 'ENDBLK')) {
        if (name === null && pairs[j][0] === '2') {
          name = pairs[j][1]
        } else if (pairs[j][0] === '0') {
          entities += 1
        }
        j += 1
      }
      if (name) {
        blocks.set(name.toUpperCase(), { name, entities })
      }
      i = j
      continue
    }

    if (section === 'ENTITIES' && code === '0' && val === 'DIMENSION') {
      let handle = ''
      let blockName = ''
      let j = i + 1
      while (j < pairs.length && pairs[j][0] !== '0') {
        if (pairs[j][0] === '5' && !handle) handle = pairs[j][1]
        if (pairs[j][0] === '2') blockName = pairs[j][1]
        j += 1
      }
      const key = blockName.toUpperCase()
      if (!dimRefs.has(key)) dimRefs.set(key, [])
      dimRefs.get(key).push(handle)
      i = j - 1
      continue
    }

    if ((section === 'ENTITIES' || section === 'BLOCKS') && code === '0' && val === 'INSERT') {
      let blockName = ''
      let j = i + 1
      while (j < pairs.length && pairs[j][0] !== '0') {
        if (pairs[j][0] === '2') blockName = pairs[j][1]
        j += 1
      }
      if (blockName) insertRefs.add(blockName.toUpperCase())
      i = j - 1
      continue
    }

    if (section === 'OBJECTS' && code === '0' && val.toUpperCase().includes('CONTEXTDATA')) {
      let j = i + 1
      while (j < pairs.length && pairs[j][0] !== '0') {
        if (pairs[j][0] === '2') contextBlockHandles.add(pairs[j][1].toUpperCase())
        if (pairs[j][0] === '340') contextBlockHandles.add(pairs[j][1].toUpperCase())
        j += 1
      }
      i = j - 1
    }
  }

  const missingDimBlocks = []
  for (const [bUpper] of dimRefs.entries()) {
    if (bUpper && !blocks.has(bUpper)) missingDimBlocks.push(bUpper)
  }

  const sharedDimBlocks = []
  for (const [bUpper, handles] of dimRefs.entries()) {
    if (bUpper.startsWith('*D') && handles.length > 1) {
      sharedDimBlocks.push([blocks.get(bUpper)?.name || bUpper, handles])
    }
  }

  const orphanedDimBlocks = []
  for (const [bUpper, info] of blocks.entries()) {
    if (!bUpper.startsWith('*D')) continue
    const btr = btrHandles.get(bUpper)
    if (!dimRefs.has(bUpper) && !insertRefs.has(bUpper) && (!btr || !contextBlockHandles.has(btr))) {
      orphanedDimBlocks.push(info.name)
    }
  }

  return {
    blocks,
    dimRefs,
    missingDimBlocks,
    orphanedDimBlocks,
    sharedDimBlocks,
  }
}

async function main() {
  const workerWasmPath = resolve(ROOT_DIR, 'public/wasm/worker_pkg/ocs_web_worker_bg.wasm')
  const workerMod = await import(new URL('../public/wasm/worker_pkg/ocs_web_worker.js', import.meta.url).href)
  workerMod.initSync({ module: await readFile(workerWasmPath) })

  const strictFixtures = [
    'viewport_associations.dxf',
    'page-setups-metric.dxf',
    'page-setups-metric.dwg',
    'embedded-image-print.dxf',
    'repro-shared-dim-block.dxf',
  ]

  for (const fn of strictFixtures) {
    const bytes = await readFile(resolve(ROOT_DIR, 'tests/fixtures', fn))
    const encoded = workerMod.parse_document(fn, bytes, false, '', () => {})
    const prefixHex = Buffer.from(encoded.slice(0, 6)).toString('hex')
    assert.equal(
      prefixHex,
      '070000000000',
      `${fn}: expected strict protocol v7 Ok prefix 070000000000, got ${prefixHex}`
    )
    console.log(`PASS: worker strict parse ${fn} (${bytes.byteLength} B -> ${encoded.byteLength} B bincode)`)
  }

  const vpAnalysis = analyzeDxfDimBlocks(
    await readFile(resolve(ROOT_DIR, 'tests/fixtures/viewport_associations.dxf'), 'utf8')
  )
  assert.deepEqual(vpAnalysis.dimRefs.get('*D0'), ['201', '202', '203', '204', '205', '206', '207'])
  assert.deepEqual(vpAnalysis.missingDimBlocks, ['*D0'])
  console.log('PASS: viewport_associations.dxf has 7 DIMENSION entities referencing missing *D0')

  const psAnalysis = analyzeDxfDimBlocks(
    await readFile(resolve(ROOT_DIR, 'tests/fixtures/page-setups-metric.dxf'), 'utf8')
  )
  assert.deepEqual(psAnalysis.dimRefs.get('*D3'), ['22B'])
  assert.deepEqual(psAnalysis.orphanedDimBlocks.sort(), ['*D1', '*D2'])
  console.log('PASS: page-setups-metric.dxf has detached *D1, *D2 (10 entities each) and referenced *D3')

  const reproAnalysis = analyzeDxfDimBlocks(
    await readFile(resolve(ROOT_DIR, 'tests/fixtures/repro-shared-dim-block.dxf'), 'utf8')
  )
  assert.equal(reproAnalysis.missingDimBlocks.length, 0)
  assert.deepEqual(reproAnalysis.sharedDimBlocks, [['*D0', ['201', '202']]])
  console.log('PASS: repro-shared-dim-block.dxf has existing *D0 shared by DIMENSION handles 201 and 202')

  console.log('ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED')
}

main().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})

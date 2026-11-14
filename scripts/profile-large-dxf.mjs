#!/usr/bin/env node
/**
 * Profile Open CAD Studio WASM worker (ocs_web_worker.js) parse time,
 * per-stage breakdown, bincode payload size, and WASM linear memory growth
 * across real repository fixtures and synthetic 20–50 MiB+ AC1027 DXFs.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  let sizesMib = [20, 50]
  let includeFixtures = true
  let jsonOut = false

  for (const arg of argv) {
    if (arg.startsWith('--sizes-mib=')) {
      sizesMib = arg
        .slice('--sizes-mib='.length)
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    } else if (arg === '--skip-fixtures') {
      includeFixtures = false
    } else if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: profile-large-dxf.mjs [--sizes-mib=20,50] [--skip-fixtures] [--json]')
      process.exit(0)
    }
  }
  return { sizesMib, includeFixtures, jsonOut }
}

function buildSyntheticDxf(templateText, targetBytes) {
  const handseedNeedle = '  9\n$HANDSEED\n  5\n35D\n'
  const entitiesNeedle = '  0\nSECTION\n  2\nENTITIES\n  0\nENDSEC\n'
  const entitiesIdx = templateText.indexOf(entitiesNeedle)
  assert(entitiesIdx !== -1, 'Could not find empty ENTITIES section in resources/blank.dxf')
  assert(templateText.includes(handseedNeedle), 'Could not find $HANDSEED marker in resources/blank.dxf')

  const entitiesHead = '  0\nSECTION\n  2\nENTITIES\n'
  const entitiesTail = '  0\nENDSEC\n'
  const beforeEntities = templateText.slice(0, entitiesIdx)
  const afterEntities = templateText.slice(entitiesIdx + entitiesNeedle.length)

  const prefixBytes = Buffer.byteLength(beforeEntities + entitiesHead + entitiesTail + afterEntities, 'utf8')
  const chunks = []
  let bodyBytes = 0
  let handle = 0x1000
  let entityCount = 0

  while (prefixBytes + bodyBytes < targetBytes) {
    const batchLines = []
    for (let k = 0; k < 250 && prefixBytes + bodyBytes < targetBytes; k += 1) {
      const idx = entityCount
      const row = Math.floor(idx / 500)
      const col = idx % 500
      const x0 = (col * 12).toFixed(1)
      const y0 = (row * 12).toFixed(1)
      const x1 = (col * 12 + 10).toFixed(1)
      const y1 = (row * 12 + 8).toFixed(1)
      const hHex = handle.toString(16).toUpperCase()
      handle += 1
      entityCount += 1

      const kind = idx % 3
      let ent
      if (kind === 0) {
        ent =
          `  0\nLINE\n  5\n${hHex}\n330\n1F\n100\nAcDbEntity\n  8\n0\n100\nAcDbLine\n` +
          ` 10\n${x0}\n 20\n${y0}\n 30\n0.0\n 11\n${x1}\n 21\n${y1}\n 31\n0.0\n`
      } else if (kind === 1) {
        const cx = (col * 12 + 5).toFixed(1)
        const cy = (row * 12 + 4).toFixed(1)
        ent =
          `  0\nCIRCLE\n  5\n${hHex}\n330\n1F\n100\nAcDbEntity\n  8\n0\n100\nAcDbCircle\n` +
          ` 10\n${cx}\n 20\n${cy}\n 30\n0.0\n 40\n3.5\n`
      } else {
        ent =
          `  0\nLWPOLYLINE\n  5\n${hHex}\n330\n1F\n100\nAcDbEntity\n  8\n0\n100\nAcDbPolyline\n` +
          ` 90\n4\n 70\n1\n 43\n0.0\n` +
          ` 10\n${x0}\n 20\n${y0}\n` +
          ` 10\n${x1}\n 20\n${y0}\n` +
          ` 10\n${x1}\n 20\n${y1}\n` +
          ` 10\n${x0}\n 20\n${y1}\n`
      }
      batchLines.push(ent)
      bodyBytes += Buffer.byteLength(ent, 'utf8')
    }
    chunks.push(batchLines.join(''))
  }

  const nextSeedHex = handle.toString(16).toUpperCase()
  const updatedBefore = beforeEntities.replace(handseedNeedle, `  9\n$HANDSEED\n  5\n${nextSeedHex}\n`)
  const dxfString = updatedBefore + entitiesHead + chunks.join('') + entitiesTail + afterEntities
  return {
    bytes: Buffer.from(dxfString, 'utf8'),
    entityCount,
  }
}

async function profileCase(caseIndex, wasmModule, { label, fileName, bytes, entityCount }) {
  const workerUrl = new URL(`../public/wasm/worker_pkg/ocs_web_worker.js?case=${caseIndex}`, import.meta.url)
  const workerMod = await import(workerUrl.href)
  const wasmOut = workerMod.initSync({ module: wasmModule })
  const wasmMemBeforeBytes = wasmOut.memory.buffer.byteLength

  const stageMarks = []
  let activeStage = null
  let stageStart = performance.now()
  const onStage = (stageName) => {
    const now = performance.now()
    if (activeStage !== null) {
      stageMarks.push({ stage: activeStage, ms: Number((now - stageStart).toFixed(2)) })
    }
    activeStage = stageName
    stageStart = now
  }

  const tStart = performance.now()
  const encoded = workerMod.parse_document(fileName, bytes, false, '', onStage)
  const tEnd = performance.now()
  if (activeStage !== null) {
    stageMarks.push({ stage: activeStage, ms: Number((tEnd - stageStart).toFixed(2)) })
  }

  const prefixHex = Buffer.from(encoded.slice(0, 6)).toString('hex')
  assert.equal(
    prefixHex,
    '050000000000',
    `${label}: expected strict protocol v5 Ok prefix 050000000000, got ${prefixHex}`
  )

  const wasmMemAfterBytes = wasmOut.memory.buffer.byteLength
  const shaStart = performance.now()
  workerMod.sha256_document(bytes)
  const shaMs = performance.now() - shaStart

  const stageMap = {}
  for (const m of stageMarks) {
    stageMap[m.stage] = m.ms
  }

  return {
    label,
    fileName,
    inputBytes: bytes.byteLength,
    inputMiB: Number((bytes.byteLength / (1024 * 1024)).toFixed(2)),
    entityCount,
    bincodeBytes: encoded.byteLength,
    bincodeMiB: Number((encoded.byteLength / (1024 * 1024)).toFixed(2)),
    parseTotalMs: Number((tEnd - tStart).toFixed(1)),
    stagesMs: stageMap,
    sha256Ms: Number(shaMs.toFixed(1)),
    wasmMemBeforeMiB: Number((wasmMemBeforeBytes / (1024 * 1024)).toFixed(2)),
    wasmMemAfterMiB: Number((wasmMemAfterBytes / (1024 * 1024)).toFixed(2)),
    wasmMemGrowthMiB: Number(((wasmMemAfterBytes - wasmMemBeforeBytes) / (1024 * 1024)).toFixed(2)),
  }
}

async function main() {
  const { sizesMib, includeFixtures, jsonOut } = parseArgs(process.argv.slice(2))
  const workerWasmPath = resolve(ROOT_DIR, 'public/wasm/worker_pkg/ocs_web_worker_bg.wasm')
  const workerWasmBytes = await readFile(workerWasmPath)
  const wasmModule = new WebAssembly.Module(workerWasmBytes)

  const cases = []
  if (includeFixtures) {
    for (const fn of [
      'viewport_associations.dxf',
      'page-setups-metric.dxf',
      'page-setups-metric.dwg',
      'embedded-image-print.dxf',
    ]) {
      const buf = await readFile(resolve(ROOT_DIR, 'tests/fixtures', fn))
      cases.push({ label: `fixture:${fn}`, fileName: fn, bytes: buf, entityCount: null })
    }
  }

  const templateText = await readFile(resolve(ROOT_DIR, 'resources/blank.dxf'), 'utf8')
  for (const mib of sizesMib) {
    const targetBytes = Math.round(mib * 1024 * 1024)
    const genStart = performance.now()
    const { bytes, entityCount } = buildSyntheticDxf(templateText, targetBytes)
    const genMs = Number((performance.now() - genStart).toFixed(1))
    if (!jsonOut) {
      console.error(
        `Generated synthetic ${mib} MiB DXF: ${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB (${entityCount} entities) in ${genMs} ms`
      )
    }
    cases.push({
      label: `synthetic:${mib}MiB`,
      fileName: `synthetic-${mib}mib.dxf`,
      bytes,
      entityCount,
    })
  }

  const results = []
  for (let i = 0; i < cases.length; i += 1) {
    results.push(await profileCase(i + 1, wasmModule, cases[i]))
  }

  if (jsonOut) {
    console.log(JSON.stringify(results, null, 2))
    return
  }

  console.log('')
  console.log('| Case | Input Size | Entities | Parse + Serialize (Worker) | Bincode Out | WASM Mem (Before -> After) |')
  console.log('| :--- | ---: | ---: | ---: | ---: | ---: |')
  for (const r of results) {
    const entLabel = r.entityCount === null ? '—' : r.entityCount.toLocaleString('en-US')
    console.log(
      `| ${r.label} | ${r.inputMiB.toFixed(2)} MiB | ${entLabel} | ${r.parseTotalMs.toFixed(1)} ms | ${r.bincodeMiB.toFixed(2)} MiB | ${r.wasmMemBeforeMiB.toFixed(2)} -> ${r.wasmMemAfterMiB.toFixed(2)} MiB (+${r.wasmMemGrowthMiB.toFixed(2)}) |`
    )
  }
  console.log('')
  for (const r of results) {
    if (r.label.startsWith('synthetic:')) {
      console.log(
        `DETAILS ${r.label}: total=${r.parseTotalMs}ms stages=${JSON.stringify(r.stagesMs)} sha256=${r.sha256Ms}ms input=${r.inputBytes}B bincode=${r.bincodeBytes}B`
      )
    }
  }
}

main().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})

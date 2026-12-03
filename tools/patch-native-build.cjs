#!/usr/bin/env node
/*
 * patch-native-build.cjs
 *
 * Applies two local patches that are needed to compile the native modules
 * (node-pty, better-sqlite3) on Windows toolchains the bundled node-gyp
 * does not know about, or that lack the optional Spectre-mitigated CRT.
 *
 * Runs from `postinstall` BEFORE `electron-rebuild`, and is idempotent.
 *
 * 1. @electron/node-gyp (bundled by @electron/rebuild) is based on node-gyp 10,
 *    which only recognises Visual Studio 2017/2019/2022. Visual Studio 2026
 *    reports itself as version 18, which node-gyp 10 treats as "unknown
 *    version" and refuses to build with. We backport the upstream node-gyp
 *    changes: accept 2026 in the supported-year lists, map versionMajor 18 to
 *    versionYear 2026, and expose the matching v145 toolset.
 *
 * 2. node-pty forces `SpectreMitigation: 'Spectre'` on MSVC, which fails with
 *    MSB8040 unless the "Spectre-mitigated libs" component is installed in
 *    Visual Studio. When those libs are missing we disable the mitigation so
 *    the build can proceed (no functional change for the app).
 *
 * Skipped entirely on non-Windows platforms.
 */
'use strict'

const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const log = (msg) => console.log(`[patch-native-build] ${msg}`)

const read = (file) => fs.readFileSync(file, 'utf8')
const write = (file, text) => fs.writeFileSync(file, text.replace(/\r\n/g, '\n'))
const exists = (file) => fs.existsSync(file)

if (process.platform !== 'win32') {
  log('not Windows, nothing to patch')
  process.exit(0)
}

/* ------------------------------------------------------------------ *
 * 1. node-gyp: Visual Studio 2026 (version 18) support
 * ------------------------------------------------------------------ */

const findVsFile = path.join(
  root,
  'node_modules',
  '@electron',
  'node-gyp',
  'lib',
  'find-visualstudio.js'
)

function patchNodeGyp () {
  if (!exists(findVsFile)) {
    log('@electron/node-gyp not installed, skipping VS detection patch')
    return
  }

  let src = read(findVsFile)
  if (src.includes('versionMajor === 18')) {
    log('node-gyp already knows Visual Studio 2026')
    return
  }

  const edits = [
    {
      // [2019, 2022] -> [2019, 2022, 2026] (three call sites)
      from: '[2019, 2022]',
      to: '[2019, 2022, 2026]',
      all: true
    },
    {
      from: `    if (ret.versionMajor === 17) {
      ret.versionYear = 2022
      return ret
    }
`,
      to: `    if (ret.versionMajor === 17) {
      ret.versionYear = 2022
      return ret
    }
    if (ret.versionMajor === 18) {
      ret.versionYear = 2026
      return ret
    }
`
    },
    {
      from: `    } else if (versionYear === 2022) {
      return 'v143'
    }
`,
      to: `    } else if (versionYear === 2022) {
      return 'v143'
    } else if (versionYear === 2026) {
      return 'v145'
    }
`
    }
  ]

  for (const edit of edits) {
    if (!src.includes(edit.from)) {
      log(`WARNING: could not find expected node-gyp snippet, skipped:\n${edit.from}`)
      continue
    }
    src = edit.all ? src.split(edit.from).join(edit.to) : src.replace(edit.from, edit.to)
  }

  write(findVsFile, src)
  log('patched node-gyp to support Visual Studio 2026 (v145 toolset)')
}

/* ------------------------------------------------------------------ *
 * 2. node-pty: drop the Spectre requirement when the libs are missing
 * ------------------------------------------------------------------ */

/** True when any MSVC toolset ships Spectre-mitigated libs. */
function hasSpectreLibs () {
  const vcRoots = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Microsoft Visual Studio'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files',
      'Microsoft Visual Studio')
  ]
  for (const vcRoot of vcRoots) {
    if (!exists(vcRoot)) continue
    // .../Microsoft Visual Studio/<version>/<edition>/VC/Tools/MSVC/<toolset>/lib/spectre
    for (const version of fs.readdirSync(vcRoot)) {
      const versionDir = path.join(vcRoot, version)
      if (!exists(versionDir) || !fs.statSync(versionDir).isDirectory()) continue
      for (const edition of fs.readdirSync(versionDir)) {
        const msvc = path.join(versionDir, edition, 'VC', 'Tools', 'MSVC')
        if (!exists(msvc)) continue
        for (const toolset of fs.readdirSync(msvc)) {
          if (exists(path.join(msvc, toolset, 'lib', 'spectre'))) return true
        }
      }
    }
  }
  return false
}

function patchNodePty () {
  const gypFiles = [
    path.join(root, 'node_modules', 'node-pty', 'binding.gyp'),
    path.join(root, 'node_modules', 'node-pty', 'deps', 'winpty', 'src', 'winpty.gyp')
  ]

  const present = gypFiles.filter(exists)
  if (present.length === 0) {
    log('node-pty not installed, skipping Spectre patch')
    return
  }

  const needsPatch = present.some((file) => read(file).includes("'SpectreMitigation': 'Spectre'"))
  if (!needsPatch) {
    log('node-pty Spectre mitigation already patched')
    return
  }

  if (hasSpectreLibs()) {
    log('Spectre-mitigated MSVC libs found, keeping node-pty mitigation on')
    return
  }

  for (const file of present) {
    const src = read(file)
    if (!src.includes("'SpectreMitigation': 'Spectre'")) continue
    write(file, src.split("'SpectreMitigation': 'Spectre'").join("'SpectreMitigation': 'false'"))
    log(`disabled Spectre mitigation in ${path.relative(root, file)} ` +
      '(install the VS "Spectre-mitigated libs" component to re-enable it)')
  }
}

patchNodeGyp()
patchNodePty()
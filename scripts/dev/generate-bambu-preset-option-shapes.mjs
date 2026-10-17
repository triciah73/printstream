#!/usr/bin/env node
/**
 * Generates a COMPLETE key -> { vector, stringLike } shape table for every option BambuStudio's
 * `PrintConfig.cpp` defines, via `this->add(...)` or the override-key loops.
 *
 * WHY THIS EXISTS: `packages/shared/src/bambu-preset-codec.ts` converts between Bambu Cloud's
 * serialized `ConfigOption::serialize()` string form and a local preset's array form. Getting an
 * option's shape wrong mis-encodes it SILENTLY: a numeric vector treated as string-like gets
 * c-style-quoted and semicolon-joined instead of comma-joined, corrupting the value on push (and
 * leaving it un-split on pull). The codec used to fall back to a hand-maintained exception list
 * (`UNCATALOGUED_OPTION_SHAPES`) for options the per-kind settings catalogs omit (filament/process/
 * machine-settings.generated.ts are scoped to what their TUNE DIALOG exposes, not to round-trip
 * fidelity), and that list kept missing real options (`hotend_cooling_rate`, `nozzle_flush_dataset`,
 * `physical_extruder_map`, `grab_length`, `hotend_heating_rate`, none of them in any per-kind
 * catalog or the exception list). This generator scans literally every `this->add()` in the
 * vendored source instead, so a newly-vendored BambuStudio option is covered automatically on the
 * next regeneration rather than silently falling through to a guessed shape.
 *
 * A handful of keys the codec also needs (`name`, `version`, `from`, `filament_id`) are NOT
 * `PrintConfig` options (`filament_id` in particular is read via a runtime `dynamic_cast` rather
 * than declared with `this->add()`), so those stay a small manual list in the codec itself; this
 * generator only ever emits what it can verify from the source.
 *
 * Usage:
 *   node scripts/dev/generate-bambu-preset-option-shapes.mjs [--src <bambustudio-src>]
 *
 * Output: packages/shared/src/generated/bambu-preset-option-shapes.generated.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { indexOptionBlocks, mapType } from './lib/bambu-config-parse.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

/**
 * Whether a vector option's serialized form is c-style-escaped and semicolon-joined rather than
 * comma-joined. Only `ConfigOptionStrings` is: enum and point vectors serialize comma-joined
 * (`ConfigOptionEnumsGeneric::serialize`, `ConfigOptionPoints::serialize`), and `load_from_json`
 * likewise only switches to `;` + escaping for `coStrings`. `coPointsGroups` joins on `#`, which the
 * codec has no split for, so it stays string-like: its serialized value is kept as one element.
 */
function isStringLike(coType) {
  return /^coStrings?(Nullable)?$/.test(coType) || /^coPointsGroups/.test(coType)
}

/**
 * Option keys PrintConfig.cpp declares in a LOOP rather than with their own `this->add("key")`:
 * `def = this->add_nullable(opt_key, it_opt->second.type)` over these vectors, each key copying the
 * type of the printer/process option it shadows (the key minus its `filament_` prefix). Without
 * them the table missed every filament retraction/wipe/z-hop/overhang override, and the codec left
 * their cloud form (`"nil,nil"`) un-split.
 */
const LOOP_DECLARED_OVERRIDE_LISTS = ['filament_extruder_override_keys', 'filament_overhang_override_keys']

function extractCppStringList(content, name) {
  const decl = `${name} = {`
  const start = content.indexOf(decl)
  if (start === -1) throw new Error(`${name} not found: PrintConfig.cpp changed shape`)
  const end = content.indexOf('};', start)
  const body = content.slice(start + decl.length, end).replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  return [...body.matchAll(/"([A-Za-z_0-9]+)"/g)].map((m) => m[1])
}

function parseArgs(argv) {
  let src = path.join(repoRoot, 'tmp', 'bambustudio-src')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--src') src = path.resolve(argv[++i])
  }
  return { src }
}

function main() {
  const { src } = parseArgs(process.argv.slice(2))
  const printConfigPath = path.join(src, 'src', 'libslic3r', 'PrintConfig.cpp')
  let content
  try {
    content = readFileSync(printConfigPath, 'utf8')
  } catch {
    console.error(`Could not read ${printConfigPath}. Pass --src <bambustudio-src>.`)
    process.exit(1)
  }

  const { blocks } = indexOptionBlocks(content)

  const shapes = {}
  for (const [key, { coType }] of blocks) {
    shapes[key] = { vector: mapType(coType).vector, stringLike: isStringLike(coType) }
  }
  for (const list of LOOP_DECLARED_OVERRIDE_LISTS) {
    for (const key of extractCppStringList(content, list)) {
      if (shapes[key]) continue
      const base = blocks.get(key.replace(/^filament_/, ''))
      if (!base) throw new Error(`${list} entry ${key} has no base option to copy its type from`)
      shapes[key] = { vector: mapType(base.coType).vector, stringLike: isStringLike(base.coType) }
    }
  }

  const sortedKeys = Object.keys(shapes).sort()
  const lines = sortedKeys.map((key) => `  ${JSON.stringify(key)}: { vector: ${shapes[key].vector}, stringLike: ${shapes[key].stringLike} }`)

  const outDir = path.join(repoRoot, 'packages', 'shared', 'src', 'generated')
  mkdirSync(outDir, { recursive: true })
  const outPath = path.join(outDir, 'bambu-preset-option-shapes.generated.ts')
  const header = `/**
 * GENERATED by scripts/dev/generate-bambu-preset-option-shapes.mjs: do not edit.
 *
 * Every option BambuStudio's \`PrintConfig.cpp\` defines (${sortedKeys.length} keys), mapped to
 * whether it is a VECTOR option and whether its elements are STRING-LIKE (c-style-escaped,
 * semicolon-joined) as opposed to comma-joined (numeric, boolean, enum, point). Consumed by
 * \`bambu-preset-codec.ts\` to convert between Bambu Cloud's serialized \`ConfigOption::serialize()\`
 * string form and a local preset's array form without guessing at an unrecognized option's shape.
 *
 * Complete by construction: scans every \`this->add()\` in the vendored source rather than a
 * hand-maintained exception list, so re-running after vendoring a newer BambuStudio is what keeps
 * this current, not remembering to add a key by hand.
 */
export const BAMBU_PRESET_OPTION_SHAPES: Readonly<Record<string, { vector: boolean; stringLike: boolean }>> = {
${lines.join(',\n')}
}
`
  writeFileSync(outPath, header)
  console.log(`Wrote ${sortedKeys.length} option shapes to ${outPath}`)
}

main()

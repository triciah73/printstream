import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { BAMBU_PRESET_OPTION_SHAPES, PRESSURE_ADVANCE_MODE_SETTING, type SlicingPresetFile } from '@printstream/shared'
import { prepareProfileArgs } from './cli-profile-materialization.js'
import { CLOUD_SYNCED_P1S_FILAMENT } from './fixtures/cloud-synced-p1s-filament.js'
import { writeZip } from './zip-io.js'

test('two slots sharing a preset get separate materialized files and tunes', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'printstream-profile-args-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const profileDir = path.join(directory, 'catalogue')
  await mkdir(path.join(profileDir, 'filament_full'), { recursive: true })
  await writeFile(path.join(profileDir, 'filament_full', 'PLA.json'), JSON.stringify({ name: 'PLA' }))
  const inputPath = path.join(directory, 'input.3mf')
  await writeZip(inputPath, [{
    name: 'Metadata/project_settings.config',
    buffer: Buffer.from('{"filament_settings_id":["PLA","PLA"]}')
  }])

  const args = await prepareProfileArgs({
    profileFiles: [{ id: 'filament-pla', source: 'builtin', kind: 'filament', name: 'PLA' }],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [
      { projectFilamentId: 1, profileId: 'filament-pla' },
      { projectFilamentId: 2, profileId: 'filament-pla' }
    ],
    perMaterialFilamentOverrides: {
      1: { nozzle_temperature: ['200'] },
      2: { nozzle_temperature: ['220'] }
    }
  })

  assert.equal(args[0], '--load-filaments')
  const paths = args[1]?.split(';') ?? []
  assert.equal(paths.length, 2)
  assert.notEqual(paths[0], paths[1])
  assert.deepEqual(JSON.parse(await readFile(paths[0] as string, 'utf8')).nozzle_temperature, ['200'])
  assert.deepEqual(JSON.parse(await readFile(paths[1] as string, 'utf8')).nozzle_temperature, ['220'])
})

test('prepared input skips request filament profiles before reading embedded settings', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'printstream-profile-args-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })

  const args = await prepareProfileArgs({
    profileFiles: [],
    workDir: directory,
    profileDir: directory,
    inputPath: path.join(directory, 'missing.3mf'),
    filamentSlots: [{ projectFilamentId: 1, profileId: null }],
    includeFilamentProfiles: false
  })

  assert.deepEqual(args, [])
})

const POLYSONIC_NAME = 'Polymaker PLA Polysonic PLA Pro @Bambu Lab P1S 0.4 nozzle'
const CLOUD_FILAMENT: SlicingPresetFile = {
  id: 'custom:polysonic',
  source: 'custom',
  kind: 'filament',
  name: POLYSONIC_NAME,
  content: JSON.stringify(CLOUD_SYNCED_P1S_FILAMENT)
}

/** A two-variant bundled P1S preset, trimmed to the keys these tests read. */
const BUILTIN_TWO_VARIANT_PLA = {
  name: 'Generic PLA @BBL P1S Test',
  from: 'system',
  filament_id: 'GFL99',
  setting_id: 'GFSL99',
  instantiation: 'true',
  inherits: '',
  filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive High Flow'],
  filament_settings_id: ['Generic PLA @BBL P1S Test'],
  nozzle_temperature: ['220', '220'],
  nozzle_temperature_initial_layer: ['220', '220'],
  filament_max_volumetric_speed: ['21', '21'],
  filament_retraction_length: ['nil', 'nil'],
  filament_wipe: ['nil', 'nil'],
  slow_down_layer_time: ['4'],
  compatible_printers: ['Bambu Lab P1S 0.4 nozzle']
}

async function profileFixture(t: { after: (fn: () => Promise<void>) => void }, slotPresetNames: string[]) {
  const directory = await mkdtemp(path.join(tmpdir(), 'printstream-profile-shapes-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const profileDir = path.join(directory, 'catalogue')
  for (const kind of ['filament', 'process', 'machine']) await mkdir(path.join(profileDir, `${kind}_full`), { recursive: true })
  await writeFile(path.join(profileDir, 'filament_full', `${BUILTIN_TWO_VARIANT_PLA.name}.json`), JSON.stringify(BUILTIN_TWO_VARIANT_PLA))
  const inputPath = path.join(directory, 'input.3mf')
  await writeZip(inputPath, [{
    name: 'Metadata/project_settings.config',
    buffer: Buffer.from(JSON.stringify({ filament_settings_id: slotPresetNames }))
  }])
  return { directory, profileDir, inputPath }
}

async function readLoaded(args: string[], flag: string): Promise<Array<Record<string, unknown>>> {
  const index = args.indexOf(flag)
  assert.notEqual(index, -1, `${flag} missing from ${args.join(' ')}`)
  const paths = (args[index + 1] ?? '').split(';')
  return Promise.all(paths.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>))
}

/** Every value in the shape BambuStudio's `load_from_json` and its bundled presets use. */
function assertCliShapes(record: Record<string, unknown>) {
  for (const key of ['name', 'from', 'type', 'filament_id', 'setting_id', 'inherits', 'instantiation']) {
    if (key in record) assert.equal(typeof record[key], 'string', `${key} must be a JSON string`)
  }
  for (const [key, value] of Object.entries(record)) {
    if (BAMBU_PRESET_OPTION_SHAPES[key]?.vector) assert.ok(Array.isArray(value), `${key} is a vector option, got ${JSON.stringify(value)}`)
  }
}

test('a cloud-synced custom filament with a calibration temperature override loads as CLI-shaped JSON', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME])

  const args = await prepareProfileArgs({
    profileFiles: [CLOUD_FILAMENT],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: CLOUD_FILAMENT.id }],
    // Exactly what the temperature calibration run sends: scalar strings for vector options.
    perMaterialFilamentOverrides: { 1: { nozzle_temperature: '240', nozzle_temperature_initial_layer: '240' } }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  // The exit-251 trigger: an array where the CLI reads a std::string.
  assert.equal(slot.filament_id, 'P6c152cb')
  // The override is kept at 240 and written to both P1S variants (Standard + High Flow).
  assert.deepEqual(slot.nozzle_temperature, ['240', '240'])
  assert.deepEqual(slot.nozzle_temperature_initial_layer, ['240', '240'])
  // Serialized cloud strings become the arrays they encode, nil (inherit-from-printer) included.
  assert.deepEqual(slot.filament_bridge_speed, ['25', '25'])
  assert.deepEqual(slot.filament_overhang_2_4_speed, ['50', '50'])
  assert.deepEqual(slot.filament_enable_overhang_speed, ['1', '1'])
  assert.deepEqual(slot.filament_retraction_speed, ['nil', 'nil'])
  assert.deepEqual(slot.filament_deretraction_speed, ['nil', 'nil'])
  assert.deepEqual(slot.filament_z_hop_types, ['nil', 'nil'])
  assert.deepEqual(slot.filament_wipe, ['nil', 'nil'])
  // Legitimate multi-value arrays and scalar strings are untouched.
  assert.deepEqual(slot.filament_extruder_variant, ['Direct Drive Standard', 'Direct Drive High Flow'])
  assert.deepEqual(slot.filament_dev_ams_drying_temperature, ['45', '45', '45', '45'])
  assert.equal(slot.compatible_printers_condition, '')
  assert.equal(slot.filament_notes, '')
  // The preset's own temperature range is not widened to make room for the calibration value.
  assert.deepEqual(slot.nozzle_temperature_range_high, ['230'])
  assert.equal(slot.from, 'User')
})

test('every calibration override kind survives materialization on a two-variant preset', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME])

  const args = await prepareProfileArgs({
    profileFiles: [CLOUD_FILAMENT],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: CLOUD_FILAMENT.id }],
    // The retraction and max-volumetric-speed calibration overrides from run-manager.ts.
    filamentSettingOverrides: {
      filament_retraction_length: '0.8', filament_retract_restart_extra: '0',
      filament_wipe: '0', filament_retract_before_wipe: '0',
      filament_retraction_minimum_travel: '1', filament_retract_when_changing_layer: '1',
      filament_max_volumetric_speed: '60', slow_down_layer_time: '0', filament_flow_ratio: '0.98'
    }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  assert.deepEqual(slot.filament_retraction_length, ['0.8', '0.8'])
  assert.deepEqual(slot.filament_retract_restart_extra, ['0', '0'])
  assert.deepEqual(slot.filament_wipe, ['0', '0'])
  assert.deepEqual(slot.filament_retract_before_wipe, ['0', '0'])
  assert.deepEqual(slot.filament_retraction_minimum_travel, ['1', '1'])
  assert.deepEqual(slot.filament_retract_when_changing_layer, ['1', '1'])
  assert.deepEqual(slot.filament_max_volumetric_speed, ['60', '60'])
  assert.deepEqual(slot.filament_flow_ratio, ['0.98', '0.98'])
  // Not a per-variant option, so a single value stays a single value.
  assert.deepEqual(slot.slow_down_layer_time, ['0'])
  // Untouched overrides keep their nil (use the printer's value).
  assert.deepEqual(slot.filament_z_hop, ['nil', 'nil'])
})

test('a builtin filament with overrides gets the same schema-aware merge', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [BUILTIN_TWO_VARIANT_PLA.name])

  const args = await prepareProfileArgs({
    profileFiles: [{ id: 'builtin:pla', source: 'builtin', kind: 'filament', name: BUILTIN_TWO_VARIANT_PLA.name }],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: 'builtin:pla' }],
    filamentSettingOverrides: { nozzle_temperature: '240', filament_retraction_length: '0.8' }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  assert.deepEqual(slot.nozzle_temperature, ['240', '240'])
  assert.deepEqual(slot.nozzle_temperature_initial_layer, ['220', '220'])
  assert.deepEqual(slot.filament_retraction_length, ['0.8', '0.8'])
  assert.equal(slot.filament_id, 'GFL99')
  assert.equal(slot.setting_id, 'GFSL99')
})

test('an explicit per-variant override array is written verbatim, not broadcast', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [BUILTIN_TWO_VARIANT_PLA.name])

  const args = await prepareProfileArgs({
    profileFiles: [{ id: 'builtin:pla', source: 'builtin', kind: 'filament', name: BUILTIN_TWO_VARIANT_PLA.name }],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: 'builtin:pla' }],
    filamentSettingOverrides: { nozzle_temperature: ['230', '235'], compatible_printers: ['Bambu Lab P1S 0.4 nozzle'] }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.deepEqual(slot?.nozzle_temperature, ['230', '235'])
  // A list-valued string option is never widened to the variant count.
  assert.deepEqual(slot?.compatible_printers, ['Bambu Lab P1S 0.4 nozzle'])
})

test('multiple slots each get their own correctly-shaped file and their own overrides', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME, BUILTIN_TWO_VARIANT_PLA.name])

  const args = await prepareProfileArgs({
    profileFiles: [CLOUD_FILAMENT, { id: 'builtin:pla', source: 'builtin', kind: 'filament', name: BUILTIN_TWO_VARIANT_PLA.name }],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [
      { projectFilamentId: 1, profileId: CLOUD_FILAMENT.id },
      { projectFilamentId: 2, profileId: 'builtin:pla' }
    ],
    perMaterialFilamentOverrides: { 1: { nozzle_temperature: '240' }, 2: { nozzle_temperature: '205' } }
  })

  const slots = await readLoaded(args, '--load-filaments')
  assert.equal(slots.length, 2)
  for (const slot of slots) assertCliShapes(slot)
  assert.equal(slots[0]?.filament_id, 'P6c152cb')
  assert.deepEqual(slots[0]?.nozzle_temperature, ['240', '240'])
  assert.deepEqual(slots[0]?.filament_bridge_speed, ['25', '25'])
  assert.equal(slots[1]?.filament_id, 'GFL99')
  assert.deepEqual(slots[1]?.nozzle_temperature, ['205', '205'])
})

test('scalar strings containing commas, and string-vector elements containing commas, are not split', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, ['Comma PLA'])
  const content = {
    ...CLOUD_SYNCED_P1S_FILAMENT,
    filament_settings_id: ['Comma PLA'],
    filament_notes: 'Dry 8h at 55C, then print at 240, slowly',
    compatible_printers_condition: 'nozzle_diameter[0]==0.4 and printer_model=~/.*P1S.*/, legacy',
    // A string vector in serialized form: `;`-joined, so its comma is part of the one element.
    compatible_printers: 'Bambu Lab P1S 0.4 nozzle, rev B',
    filament_vendor: ['Polymaker, Inc.']
  }
  const profile: SlicingPresetFile = { id: 'custom:comma', source: 'custom', kind: 'filament', name: 'Comma PLA', content: JSON.stringify(content) }

  const args = await prepareProfileArgs({
    profileFiles: [profile],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: profile.id }]
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  assert.equal(slot.filament_notes, 'Dry 8h at 55C, then print at 240, slowly')
  assert.equal(slot.compatible_printers_condition, 'nozzle_diameter[0]==0.4 and printer_model=~/.*P1S.*/, legacy')
  assert.deepEqual(slot.compatible_printers, ['Bambu Lab P1S 0.4 nozzle, rev B'])
  assert.deepEqual(slot.filament_vendor, ['Polymaker, Inc.'])
})

test('a single-variant preset takes a scalar override as a one-element vector', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, ['A1M PLA'])
  const content = {
    ...CLOUD_SYNCED_P1S_FILAMENT,
    filament_settings_id: ['A1M PLA'],
    filament_extruder_variant: ['Direct Drive Standard'],
    nozzle_temperature: ['220'],
    filament_bridge_speed: '25'
  }
  const profile: SlicingPresetFile = { id: 'custom:a1m', source: 'custom', kind: 'filament', name: 'A1M PLA', content: JSON.stringify(content) }

  const args = await prepareProfileArgs({
    profileFiles: [profile],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: profile.id }],
    filamentSettingOverrides: { nozzle_temperature: '240' }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.deepEqual(slot?.nozzle_temperature, ['240'])
  assert.deepEqual(slot?.filament_bridge_speed, ['25'])
})

test('machine and process overrides keep scalar options scalar and leave other settings alone', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [])
  const machine = {
    name: 'My P1S', from: 'User', inherits: '', printer_settings_id: 'My P1S',
    nozzle_diameter: ['0.4'], printable_area: ['0x0', '256x0', '256x256', '0x256'],
    use_relative_e_distances: '0', retraction_length: ['0.8'], printer_notes: 'shop, bench 2'
  }
  const process = {
    name: 'My 0.20', from: 'User', inherits: '', print_settings_id: 'My 0.20',
    layer_height: '0.28', spiral_mode: '1', bridge_speed: ['50'], wall_sequence: 'inner wall/outer wall'
  }

  const args = await prepareProfileArgs({
    profileFiles: [
      { id: 'custom:machine', source: 'custom', kind: 'machine', name: machine.name, content: JSON.stringify(machine) },
      { id: 'custom:process', source: 'custom', kind: 'process', name: process.name, content: JSON.stringify(process) }
    ],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [],
    machineSettingOverrides: { use_relative_e_distances: '1', use_firmware_retraction: '0' },
    processSettingOverrides: { layer_height: '0.2', initial_layer_print_height: '0.2', spiral_mode: '0', bridge_speed: '30' }
  })

  const [loadedMachine, loadedProcess] = await readLoaded(args, '--load-settings')
  assert.ok(loadedMachine && loadedProcess)
  assertCliShapes(loadedMachine)
  assertCliShapes(loadedProcess)
  assert.equal(loadedMachine.use_relative_e_distances, '1')
  assert.equal(loadedMachine.use_firmware_retraction, '0')
  assert.deepEqual(loadedMachine.printable_area, ['0x0', '256x0', '256x256', '0x256'])
  assert.deepEqual(loadedMachine.retraction_length, ['0.8'])
  assert.equal(loadedMachine.printer_notes, 'shop, bench 2')
  assert.equal(loadedProcess.layer_height, '0.2')
  assert.equal(loadedProcess.initial_layer_print_height, '0.2')
  assert.equal(loadedProcess.spiral_mode, '0')
  assert.deepEqual(loadedProcess.bridge_speed, ['30'])
  assert.equal(loadedProcess.wall_sequence, 'inner wall/outer wall')
})

test('Bambu P1S with all five calibrations materializes K into filament_start_gcode and strips metadata', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME])

  const args = await prepareProfileArgs({
    profileFiles: [CLOUD_FILAMENT],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: CLOUD_FILAMENT.id }],
    perMaterialFilamentOverrides: {
      1: {
        nozzle_temperature: '210',
        nozzle_temperature_initial_layer: '210',
        filament_flow_ratio: '0.931',
        enable_pressure_advance: '1',
        pressure_advance: '0.0060',
        [PRESSURE_ADVANCE_MODE_SETTING]: 'native',
        filament_retraction_length: '1.0',
        filament_max_volumetric_speed: '25'
      }
    }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  assert.equal(slot.filament_id, 'P6c152cb')
  assert.deepEqual(slot.nozzle_temperature, ['210', '210'])
  assert.deepEqual(slot.nozzle_temperature_initial_layer, ['210', '210'])
  assert.deepEqual(slot.filament_flow_ratio, ['0.931', '0.931'])
  assert.deepEqual(slot.filament_retraction_length, ['1.0', '1.0'])
  assert.deepEqual(slot.filament_max_volumetric_speed, ['25', '25'])
  assert.deepEqual(slot.enable_pressure_advance, ['1'])
  assert.deepEqual(slot.pressure_advance, ['0.0060'])
  // Ensure PrintStream internal setting is not leaked to the slicer
  assert.equal(slot[PRESSURE_ADVANCE_MODE_SETTING], undefined)
  // Ensure start G-code has the M400 / M900 K0.006 block
  assert.ok(Array.isArray(slot.filament_start_gcode))
  assert.match((slot.filament_start_gcode as string[])[0]!, /; PrintStream pressure advance begin\nM400\nM900 K0\.006\n; PrintStream pressure advance end/)
})

test('filament without pressure-advance calibration leaves filament_start_gcode untouched', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME])

  const args = await prepareProfileArgs({
    profileFiles: [CLOUD_FILAMENT],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: CLOUD_FILAMENT.id }],
    perMaterialFilamentOverrides: {
      1: {
        nozzle_temperature: '210',
        filament_flow_ratio: '0.931'
      }
    }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assertCliShapes(slot)
  assert.deepEqual(slot.nozzle_temperature, ['210', '210'])
  assert.deepEqual(slot.filament_flow_ratio, ['0.931', '0.931'])
  assert.doesNotMatch((slot.filament_start_gcode as string[])[0]!, /PrintStream pressure advance/)
})

test('multi-material: slot 1 with PA and slot 2 without PA', async (t) => {
  const { directory, profileDir, inputPath } = await profileFixture(t, [POLYSONIC_NAME, BUILTIN_TWO_VARIANT_PLA.name])

  const args = await prepareProfileArgs({
    profileFiles: [
      CLOUD_FILAMENT,
      { id: 'builtin:pla', source: 'builtin', kind: 'filament', name: BUILTIN_TWO_VARIANT_PLA.name }
    ],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [
      { projectFilamentId: 1, profileId: CLOUD_FILAMENT.id },
      { projectFilamentId: 2, profileId: 'builtin:pla' }
    ],
    perMaterialFilamentOverrides: {
      1: {
        enable_pressure_advance: '1',
        pressure_advance: '0.0060',
        [PRESSURE_ADVANCE_MODE_SETTING]: 'linear'
      },
      2: {
        filament_flow_ratio: '0.98'
      }
    }
  })

  const slots = await readLoaded(args, '--load-filaments')
  assert.equal(slots.length, 2)
  // Slot 1 has linear PA
  assert.match((slots[0]?.filament_start_gcode as string[])[0]!, /M900 K0\.006 L1000 M10/)
  assert.equal(slots[0]?.[PRESSURE_ADVANCE_MODE_SETTING], undefined)
  // Slot 2 does not have PA
  assert.doesNotMatch((slots[1]?.filament_start_gcode as string[])?.[0] ?? '', /PrintStream pressure advance/)
  assert.deepEqual(slots[1]?.filament_flow_ratio, ['0.98', '0.98'])
})

test('non-Bambu machine preserves native pressure advance without metadata and leaves start gcode intact', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'printstream-profile-voron-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const profileDir = path.join(directory, 'catalogue')
  await mkdir(path.join(profileDir, 'filament_full'), { recursive: true })
  const voronFilament = {
    name: 'Generic PLA @Voron',
    from: 'system',
    filament_id: 'VORON01',
    setting_id: 'VORON_SETTING',
    inherits: '',
    compatible_printers: ['Voron 2.4 0.4 nozzle'],
    filament_start_gcode: ['; voron start gcode\n'],
    nozzle_temperature: ['210'],
    filament_settings_id: ['Generic PLA @Voron']
  }
  await writeFile(path.join(profileDir, 'filament_full', 'Generic PLA @Voron.json'), JSON.stringify(voronFilament))
  const inputPath = path.join(directory, 'input.3mf')
  await writeZip(inputPath, [{
    name: 'Metadata/project_settings.config',
    buffer: Buffer.from(JSON.stringify({ filament_settings_id: ['Generic PLA @Voron'] }))
  }])

  const args = await prepareProfileArgs({
    profileFiles: [{ id: 'voron:pla', source: 'builtin', kind: 'filament', name: 'Generic PLA @Voron' }],
    workDir: directory,
    profileDir,
    inputPath,
    filamentSlots: [{ projectFilamentId: 1, profileId: 'voron:pla' }],
    perMaterialFilamentOverrides: {
      1: {
        enable_pressure_advance: '1',
        pressure_advance: '0.045',
        [PRESSURE_ADVANCE_MODE_SETTING]: 'native'
      }
    }
  })

  const [slot] = await readLoaded(args, '--load-filaments')
  assert.ok(slot)
  assert.deepEqual(slot.enable_pressure_advance, ['1'])
  assert.deepEqual(slot.pressure_advance, ['0.045'])
  assert.equal(slot[PRESSURE_ADVANCE_MODE_SETTING], undefined)
  // Voron doesn't use Bambu M900 injection in filament_start_gcode
  assert.doesNotMatch((slot.filament_start_gcode as string[])[0]!, /PrintStream pressure advance/)
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { strFromU8, unzipSync, zipSync } from 'fflate'
import {
  buildBuiltinSlicingPresetId,
  extractFilamentOverriddenKeys,
  extractProcessOverriddenKeys,
  extractProjectFilamentConfig,
  extractProjectProcessConfig,
  normalizeFilamentVendorLabel,
  resolveBestCalibrationValue,
  type ProfileRecord,
  type SaveArrangedThreeMf,
  type SceneEdit,
  type SlicingPresetSummary
} from '@printstream/shared'
import { parseProjectFilaments } from './index-parser.js'
import { bakePassesFor, bakeOptionsFor } from '../../../../apps/web/src/plugins/model-studio/lib/editorBakePasses.js'
import { bakeCompleteProjectThreeMf } from '../../../../apps/web/src/plugins/model-studio/lib/clientThreeMfBake.js'
import { openThreeMfArchive } from '../../../../apps/web/src/plugins/model-studio/lib/threeMfArchive.js'

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url))
const SAMPLE_3MF_PATH = join(THIS_DIR, 'fixtures', 'bambu-p1s-project.3mf')

/**
 * Calibrated parameters for Polymaker PolySonic PLA Pro
 */
const CALIBRATION_CANDIDATES = [
  {
    scope: 'identity' as const,
    brand: 'Polymaker',
    filamentType: 'PLA',
    materialSubtype: 'PLA Pro',
    colorName: null,
    spoolId: null,
    flowRatio: 0.931,
    pressureAdvance: 0.006,
    nozzleTemperature: 210,
    retractionDistance: 1.0,
    maxVolumetricSpeed: 25
  }
]

test('Integration: Save and Save As preserve process profile, overrides, and filament calibrations', async () => {
  // 1. Read real representative Bambu Studio 3MF
  const originalBytes = readFileSync(SAMPLE_3MF_PATH)
  const initialArchive = await openThreeMfArchive(new Blob([originalBytes]))

  const initialProjectSettingsRaw = initialArchive.entryText('Metadata/project_settings.config')
  assert.ok(initialProjectSettingsRaw, 'base 3mf contains project_settings.config')
  const initialProjectSettings = JSON.parse(initialProjectSettingsRaw) as ProfileRecord
  assert.equal(initialProjectSettings.printer_settings_id, 'Bambu Lab P1S 0.4 nozzle')
  assert.equal(initialProjectSettings.print_settings_id, '0.20mm Standard @BBL X1C')

  // 2. Configure intended modifications:
  //    - Change process profile to "0.08mm Extra Fine @BBL P1S" (without changing printer)
  //    - Set process overrides: supports enabled, infill 35%, wall loops 4, brim outer_only
  //    - Change filament to calibrated Polymaker PolySonic PLA Pro
  const newProcessPresetName = '0.08mm Extra Fine @BBL P1S'
  const newProcessPresetId = buildBuiltinSlicingPresetId('process', newProcessPresetName)

  const processOverrides = {
    enable_support: '1',
    sparse_infill_density: '35%',
    wall_loops: '4',
    brim_type: 'outer_only'
  }

  const filamentConfig = {
    filament_settings_id: ['Polymaker PolySonic PLA Pro @BBL P1S 0.4 nozzle'],
    filament_vendor: ['Polymaker'],
    filament_type: ['PLA'],
    nozzle_temperature: ['210'],
    nozzle_temperature_initial_layer: ['210'],
    filament_flow_ratio: ['0.931'],
    filament_density: ['1.24'],
    filament_diameter: ['1.75'],
    filament_max_volumetric_speed: ['25'],
    filament_retraction_length: ['1.0']
  }

  const filamentChoice = {
    color: '#E0E0E0',
    type: 'PLA',
    vendor: 'Polymaker',
    settingsId: 'Polymaker PolySonic PLA Pro @BBL P1S 0.4 nozzle',
    filamentId: 'P6c152cb',
    sourceIndex: 0,
    config: filamentConfig
  }

  const sceneEdit: SceneEdit = {
    plates: [{ index: 1 }],
    instances: [],
    filaments: [filamentChoice]
  }

  const savePayload: SaveArrangedThreeMf = {
    mode: 'newVersion',
    baseFileId: 'proj-1',
    sceneEdit,
    processSettingOverrides: processOverrides,
    retarget: {
      printerModel: 'Bambu Lab P1S',
      printerProfileId: buildBuiltinSlicingPresetId('machine', 'Bambu Lab P1S 0.4 nozzle'),
      nozzleDiameters: [0.4],
      processProfileId: newProcessPresetId,
      processSettingOverrides: processOverrides
    }
  }

  const options = {
    resolvers: {
      canResolve: () => true,
      machine: async () => ({
        name: 'Bambu Lab P1S 0.4 nozzle',
        config: {
          printer_model: ['Bambu Lab P1S'],
          nozzle_diameter: ['0.4']
        }
      }),
      process: async () => ({
        name: newProcessPresetName,
        config: {
          print_settings_id: newProcessPresetName,
          layer_height: '0.08',
          compatible_printers: ['Bambu Lab P1S 0.4 nozzle']
        }
      }),
      filament: async () => ({
        name: filamentChoice.settingsId,
        config: filamentConfig
      })
    },
    filamentPresets: async () => [
      {
        id: buildBuiltinSlicingPresetId('filament', filamentChoice.settingsId),
        kind: 'filament' as const,
        name: filamentChoice.settingsId,
        source: 'builtin' as const,
        filamentVendor: 'Polymaker',
        filamentIds: ['P6c152cb']
      }
    ]
  }

  // -------------------------------------------------------------
  // TEST 1: SAVE OPERATION
  // -------------------------------------------------------------
  const bakeOptions = bakeOptionsFor(savePayload)
  const bakePasses = bakePassesFor(savePayload, options)

  const { bytes: savedBytes } = await bakeCompleteProjectThreeMf(
    initialArchive,
    savePayload.sceneEdit,
    [],
    bakeOptions,
    bakePasses,
    'save'
  )

  // Verify reopening saved file independently
  const savedArchive = await openThreeMfArchive(new Blob([new Uint8Array(savedBytes)]))
  const savedSettingsRaw = savedArchive.entryText('Metadata/project_settings.config')
  assert.ok(savedSettingsRaw, 'saved 3mf contains project_settings.config')
  const savedSettings = JSON.parse(savedSettingsRaw) as ProfileRecord

  // Category 1: Selected process profile preserved
  assert.equal(
    savedSettings.print_settings_id,
    newProcessPresetName,
    'Category 1: Process profile is updated to newly selected preset'
  )
  assert.equal(
    savedSettings.printer_settings_id,
    'Bambu Lab P1S 0.4 nozzle',
    'Printer profile is unchanged'
  )

  // Category 2: Process overrides preserved and recorded in different_settings_to_system[0]
  assert.equal(savedSettings.enable_support, '1', 'Category 2: supports enabled override')
  assert.equal(savedSettings.sparse_infill_density, '35%', 'Category 2: infill density override')
  assert.equal(savedSettings.wall_loops, '4', 'Category 2: wall loops override')
  assert.equal(savedSettings.brim_type, 'outer_only', 'Category 2: brim override')

  const savedOverriddenKeys = extractProcessOverriddenKeys(savedSettings.different_settings_to_system)
  assert.ok(savedOverriddenKeys.includes('enable_support'), 'different_settings_to_system[0] records enable_support')
  assert.ok(savedOverriddenKeys.includes('sparse_infill_density'), 'different_settings_to_system[0] records sparse_infill_density')
  assert.ok(savedOverriddenKeys.includes('wall_loops'), 'different_settings_to_system[0] records wall_loops')
  assert.ok(savedOverriddenKeys.includes('brim_type'), 'different_settings_to_system[0] records brim_type')

  // Category 3: Filament vendor and calibrations preserved
  const savedFilaments = parseProjectFilaments(savedSettingsRaw)
  assert.equal(savedFilaments.length, 1)
  assert.equal(savedFilaments[0].filamentPresetName, filamentChoice.settingsId)
  assert.equal(savedFilaments[0].filamentVendor, 'Polymaker', 'Category 3: filamentVendor is authored as Polymaker')

  // Verify brand normalization and calibration resolution
  const resolvedBrand = normalizeFilamentVendorLabel(savedFilaments[0].filamentVendor)
  assert.equal(resolvedBrand, 'Polymaker')

  const matchedCalibration = resolveBestCalibrationValue(CALIBRATION_CANDIDATES, {
    brand: resolvedBrand,
    filamentType: savedFilaments[0].type ?? 'PLA',
    materialSubtype: 'PLA Pro'
  })
  assert.ok(matchedCalibration, 'Category 3: Calibration record successfully matches after reopen')
  assert.equal(matchedCalibration.flowRatio, 0.931)
  assert.equal(matchedCalibration.pressureAdvance, 0.006)
  assert.equal(matchedCalibration.nozzleTemperature, 210)

  // Effective slicing configuration matches editor state before saving
  const savedProcessConfig = extractProjectProcessConfig(savedSettings)
  assert.ok(savedProcessConfig, 'effective process configuration extracted')
  assert.equal(savedProcessConfig.presetName, newProcessPresetName)
  assert.equal(savedProcessConfig.config.enable_support, '1')
  assert.equal(savedProcessConfig.config.sparse_infill_density, '35%')
  assert.equal(savedProcessConfig.config.wall_loops, '4')
  assert.equal(savedProcessConfig.config.brim_type, 'outer_only')

  const savedFilamentConfig = extractProjectFilamentConfig(savedSettings, 1)
  assert.ok(savedFilamentConfig, 'effective filament configuration extracted')
  assert.equal(savedFilamentConfig.presetName, filamentChoice.settingsId)
  assert.equal(savedFilamentConfig.config.nozzle_temperature, '210')
  assert.equal(savedFilamentConfig.config.filament_flow_ratio, '0.931')

  // -------------------------------------------------------------
  // TEST 2: SAVE AS OPERATION & ORIGINAL UNMODIFIED ASSERTION
  // -------------------------------------------------------------
  // Verify that the original source bytes were NOT modified
  const currentSourceBytes = readFileSync(SAMPLE_3MF_PATH)
  assert.deepEqual(
    currentSourceBytes,
    originalBytes,
    'Original source file must remain completely unmodified by Save As'
  )

  // Perform Save As to new file
  const saveAsPayload: SaveArrangedThreeMf = {
    ...savePayload,
    mode: 'saveAs',
    name: 'cube-calibrated-copy.3mf'
  }
  const saveAsOptions = bakeOptionsFor(saveAsPayload)
  const saveAsPasses = bakePassesFor(saveAsPayload, options)

  const { bytes: saveAsBytes } = await bakeCompleteProjectThreeMf(
    initialArchive,
    saveAsPayload.sceneEdit,
    [],
    saveAsOptions,
    saveAsPasses,
    'save'
  )

  // Independently reopen Save As output
  const saveAsArchive = await openThreeMfArchive(new Blob([new Uint8Array(saveAsBytes)]))
  const saveAsSettingsRaw = saveAsArchive.entryText('Metadata/project_settings.config')
  assert.ok(saveAsSettingsRaw, 'Save As 3mf contains project_settings.config')
  const saveAsSettings = JSON.parse(saveAsSettingsRaw) as ProfileRecord

  // Verify all 3 categories persist in Save As
  assert.equal(saveAsSettings.print_settings_id, newProcessPresetName)
  assert.equal(saveAsSettings.enable_support, '1')
  assert.equal(saveAsSettings.sparse_infill_density, '35%')
  assert.equal(saveAsSettings.wall_loops, '4')
  assert.equal(saveAsSettings.brim_type, 'outer_only')

  const saveAsOverriddenKeys = extractProcessOverriddenKeys(saveAsSettings.different_settings_to_system)
  assert.ok(saveAsOverriddenKeys.includes('enable_support'))
  assert.ok(saveAsOverriddenKeys.includes('sparse_infill_density'))
  assert.ok(saveAsOverriddenKeys.includes('wall_loops'))
  assert.ok(saveAsOverriddenKeys.includes('brim_type'))

  const saveAsFilaments = parseProjectFilaments(saveAsSettingsRaw)
  assert.equal(saveAsFilaments[0].filamentVendor, 'Polymaker')

  const saveAsMatchedCalibration = resolveBestCalibrationValue(CALIBRATION_CANDIDATES, {
    brand: normalizeFilamentVendorLabel(saveAsFilaments[0].filamentVendor),
    filamentType: saveAsFilaments[0].type ?? 'PLA',
    materialSubtype: 'PLA Pro'
  })
  assert.ok(saveAsMatchedCalibration, 'Calibrations survive Save As and reopen')
  assert.equal(saveAsMatchedCalibration.pressureAdvance, 0.006)
  assert.equal(saveAsMatchedCalibration.flowRatio, 0.931)
  assert.equal(saveAsMatchedCalibration.nozzleTemperature, 210)

  // Effective slicing configuration matches editor state in Save As
  const saveAsProcessConfig = extractProjectProcessConfig(saveAsSettings)
  assert.ok(saveAsProcessConfig, 'effective process configuration extracted from Save As')
  assert.equal(saveAsProcessConfig.presetName, newProcessPresetName)
  assert.equal(saveAsProcessConfig.config.enable_support, '1')
  assert.equal(saveAsProcessConfig.config.sparse_infill_density, '35%')
  assert.equal(saveAsProcessConfig.config.wall_loops, '4')
  assert.equal(saveAsProcessConfig.config.brim_type, 'outer_only')

  const saveAsFilamentConfig = extractProjectFilamentConfig(saveAsSettings, 1)
  assert.ok(saveAsFilamentConfig, 'effective filament configuration extracted from Save As')
  assert.equal(saveAsFilamentConfig.presetName, filamentChoice.settingsId)
  assert.equal(saveAsFilamentConfig.config.nozzle_temperature, '210')
  assert.equal(saveAsFilamentConfig.config.filament_flow_ratio, '0.931')

  // -------------------------------------------------------------
  // TEST 3: PRESERVE UNRELATED EXISTING OVERRIDES
  // -------------------------------------------------------------
  // Create a base project that already has an unrelated existing override in slot 0 (e.g. ironing_type)
  const projectWithUnrelatedOverride: ProfileRecord = {
    ...savedSettings,
    different_settings_to_system: ['ironing_type;wall_loops', '']
  }
  const entries: Record<string, Uint8Array> = {
    ...unzipSync(savedBytes),
    'Metadata/project_settings.config': new TextEncoder().encode(JSON.stringify(projectWithUnrelatedOverride))
  }
  const customArchive = await openThreeMfArchive(new Blob([new Uint8Array(zipSync(entries))]))

  // User only updates sparse_infill_density
  const partialUpdatePayload: SaveArrangedThreeMf = {
    mode: 'newVersion',
    baseFileId: 'proj-1',
    sceneEdit: { plates: [{ index: 1 }], instances: [] },
    processSettingOverrides: { sparse_infill_density: '40%' }
  }
  const partialBakeOptions = bakeOptionsFor(partialUpdatePayload)
  const partialBakePasses = bakePassesFor(partialUpdatePayload, options)

  const { bytes: updatedBytes } = await bakeCompleteProjectThreeMf(
    customArchive,
    partialUpdatePayload.sceneEdit,
    [],
    partialBakeOptions,
    partialBakePasses,
    'save'
  )

  const updatedArchive = await openThreeMfArchive(new Blob([new Uint8Array(updatedBytes)]))
  const updatedSettings = JSON.parse(updatedArchive.entryText('Metadata/project_settings.config')!) as ProfileRecord
  const updatedKeys = extractProcessOverriddenKeys(updatedSettings.different_settings_to_system)

  assert.ok(updatedKeys.includes('sparse_infill_density'), 'Newly added override is recorded')
  assert.ok(updatedKeys.includes('ironing_type'), 'Unrelated existing override is preserved')
})

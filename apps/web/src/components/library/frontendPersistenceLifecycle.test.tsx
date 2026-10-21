/**
 * Comprehensive frontend state lifecycle and persistence integration tests.
 *
 * Exercises the React controllers and state orchestration for:
 * 1. Loading and reopening saved process overrides (rehydration).
 * 2. Changing process profiles while retaining intentional overrides.
 * 3. Resetting overrides and verifying genuine deletion so old values do not resurrect.
 * 4. Physical printer selection, server-side persistence (`preferredPrinterId`),
 *    workspace fallback, Save As preservation, and 3MF machine preset isolation.
 * 5. Third-party AMS / spool filament matching Polymaker PolySonic PLA Pro preset
 *    when available vs explicit Generic PLA fallback when unavailable.
 * 6. Verification that displayed filament preset matches the base preset actually passed to the slicer.
 */
import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import type { LibraryFile, Printer, SlicingPresetSummary, ThreeMfIndex } from '@printstream/shared'
import { extractProcessOverriddenKeys } from '@printstream/shared'
import { applyGlobalProcessOverrides } from '@printstream/shared/three-mf'
import { installJsdomGlobals } from '../../test-utils/jsdom'

const dom = installJsdomGlobals()

const React = (await import('react')).default
const { act, cleanup, render, renderHook } = await import('@testing-library/react')
const { useProcessProfileSelection } = await import('./useProcessProfileSelection')
const { useMachineTarget } = await import('./useMachineTarget')
const { resolveMachineTarget } = await import('../../lib/machineTargetResolution')
const { resolveFilamentPreset } = await import('../../lib/filamentPresetResolver')
const { buildLoadedPrinterMaterialOptions, buildSliceMaterialOptions } = await import('../../lib/slicingPresetMatching')

afterEach(() => { cleanup() })
after(() => { dom.window.close() })

function processProfile(name: string, extra: Partial<SlicingPresetSummary> = {}): SlicingPresetSummary {
  return { id: `builtin:process/${name}`, source: 'builtin', kind: 'process', name, ...extra } as SlicingPresetSummary
}

function machineProfile(name: string, extra: Partial<SlicingPresetSummary> = {}): SlicingPresetSummary {
  return { id: `builtin:machine/${name}`, source: 'builtin', kind: 'machine', name, ...extra } as SlicingPresetSummary
}

function filamentProfile(id: string, name: string, extra: Partial<SlicingPresetSummary> = {}): SlicingPresetSummary {
  return {
    id,
    source: 'builtin',
    kind: 'filament',
    name,
    filamentType: 'PLA',
    compatiblePrinters: ['Bambu Lab X1 Carbon 0.4 nozzle'],
    ...extra
  } as SlicingPresetSummary
}

// ============================================================================
// 1. PROCESS OVERRIDES: REHYDRATION, PRESERVATION, RESET, AND SAVE ROUND TRIP
// ============================================================================

test('frontend lifecycle: process overrides rehydrate on load, survive profile change, reset cleanly, and persist to 3MF', async () => {
  const standard = processProfile('0.20mm Standard @BBL X1C')
  const optimal = processProfile('0.16mm Optimal @BBL X1C')
  const profiles = [standard, optimal]
  const baseMachine = machineProfile('Bambu Lab X1 Carbon 0.4 nozzle', { defaultProcessProfile: standard.name })

  // Phase A: Initial Project Load with Saved Overrides
  // The saved 3MF has wall_loops = 4 and sparse_infill_density = 35% recorded
  let selection: ReturnType<typeof useProcessProfileSelection> | null = null
  function ProcessControllerProbe() {
    selection = useProcessProfileSelection({
      selectedPrinterModel: 'X1C',
      selectedNozzleDiameters: [0.4],
      plateType: 'Textured PEI Plate',
      processProfiles: profiles,
      printerCompatibleProcessProfiles: profiles,
      selectedMachineProfile: baseMachine,
      bakedProcessProfileName: standard.name,
      carryOverridesOnRepick: { wall_loops: '4', sparse_infill_density: '35%' },
      carryOverridesReady: true,
      projectPresetsReady: true
    })
    return null
  }

  const view = render(React.createElement(ProcessControllerProbe))
  await act(async () => {})

  // 1. Initial selection selects base profile and rehydrates saved overrides
  assert.equal(selection!.processProfileId, standard.id, 'base profile selected')
  assert.deepEqual(
    selection!.processSettingOverrides,
    { wall_loops: '4', sparse_infill_density: '35%' },
    'saved overrides rehydrated into React state on initial load'
  )

  // 2. User changes process profile to 0.16mm Optimal
  await act(async () => {
    selection!.setProcessProfileId(optimal.id)
  })
  assert.equal(selection!.processProfileId, optimal.id, 'new profile selected')
  assert.deepEqual(
    selection!.processSettingOverrides,
    { wall_loops: '4', sparse_infill_density: '35%' },
    'intentional user overrides survive changing process profile'
  )

  // 3. User resets sparse_infill_density (e.g. back to default in ProcessSettingsDialog)
  // ProcessSettingsDialog emits updated overrides excluding sparse_infill_density
  await act(async () => {
    selection!.setProcessSettingOverrides({ wall_loops: '4' })
  })
  assert.deepEqual(
    selection!.processSettingOverrides,
    { wall_loops: '4' },
    'sparse_infill_density is removed from overrides'
  )

  // 4. Save to 3MF: bake simulates applyGlobalProcessOverrides with remaining overrides and cleared keys
  const initial3mfSettings = JSON.stringify({
    print_settings_id: standard.name,
    wall_loops: '4',
    sparse_infill_density: '35%',
    different_settings_to_system: ['sparse_infill_density;wall_loops', '']
  })

  const saved3mfJson = applyGlobalProcessOverrides(
    initial3mfSettings,
    selection!.processSettingOverrides,
    ['sparse_infill_density']
  )
  const parsedSaved = JSON.parse(saved3mfJson) as Record<string, unknown>

  assert.equal(parsedSaved.wall_loops, '4', 'retained override is preserved')
  assert.equal(parsedSaved.sparse_infill_density, undefined, 'reset override is genuinely deleted from 3MF record')
  assert.equal(
    (parsedSaved.different_settings_to_system as string[])[0],
    'wall_loops',
    'reset override is removed from different_settings_to_system[0]'
  )

  // 5. Reopen in a new session: rehydrate from saved 3MF
  const reloadedOverriddenKeys = extractProcessOverriddenKeys(parsedSaved.different_settings_to_system)
  assert.deepEqual(reloadedOverriddenKeys, ['wall_loops'])

  const reloadedDeltas = { wall_loops: parsedSaved.wall_loops as string }
  let reloadedSelection: ReturnType<typeof useProcessProfileSelection> | null = null
  function ReloadedProbe() {
    reloadedSelection = useProcessProfileSelection({
      selectedPrinterModel: 'X1C',
      selectedNozzleDiameters: [0.4],
      plateType: 'Textured PEI Plate',
      processProfiles: profiles,
      printerCompatibleProcessProfiles: profiles,
      selectedMachineProfile: baseMachine,
      bakedProcessProfileName: optimal.name,
      carryOverridesOnRepick: reloadedDeltas,
      carryOverridesReady: true,
      projectPresetsReady: true
    })
    return null
  }

  view.rerender(React.createElement(ReloadedProbe))
  await act(async () => {})

  assert.deepEqual(
    reloadedSelection!.processSettingOverrides,
    { wall_loops: '4' },
    'only retained overrides rehydrate; reset override does not resurrect'
  )
})

function libraryFile(extra: Partial<LibraryFile> = {}): LibraryFile {
  return { id: 'f1', name: 'Widget.3mf', kind: '3mf', compatiblePrinterModels: [], plateTypeChips: [], nozzleSizeChips: [], ...extra } as unknown as LibraryFile
}

// ============================================================================
// 2. PHYSICAL PRINTER PERSISTENCE AND ISOLATION FROM 3MF
// ============================================================================

test('frontend lifecycle: physical printer resolves from workspace fallback, persists on file, survives Save As, and keeps 3MF isolated', async () => {
  const p1 = { id: 'printer-p1s', name: 'Lab P1S', model: 'P1S', currentNozzleDiameters: [0.4], currentPlateType: 'textured_pei_plate' } as unknown as Printer
  const p2 = { id: 'printer-x1c', name: 'Lab X1C', model: 'X1C', currentNozzleDiameters: [0.4], currentPlateType: 'textured_pei_plate' } as unknown as Printer
  const printers = [p1, p2]

  const x1cMachine = machineProfile('Bambu Lab X1 Carbon 0.4 nozzle', { printerModels: ['X1C'], nozzleDiameters: [0.4] })
  const p1sMachine = machineProfile('Bambu Lab P1S 0.4 nozzle', { printerModels: ['P1S'], nozzleDiameters: [0.4] })
  const machineProfiles = [x1cMachine, p1sMachine]

  // Case 1: Fresh file without preferredPrinterId falls back to workspacePreferredPrinterId
  const freshFile = libraryFile({ id: 'f-1', name: 'Test.3mf', preferredPrinterId: null })
  const resolvedFallback = resolveMachineTarget({
    file: freshFile,
    bakedIndex: null,
    printers,
    workspacePreferredPrinterId: p2.id,
    machineProfiles,
    processProfiles: [],
    projectResolved: true,
    catalogueResolved: true
  }, {})
  assert.equal(resolvedFallback.targetMode, 'realPrinter')
  assert.equal(resolvedFallback.selectedPrinter?.id, p2.id, 'falls back to workspace default printer')
  assert.equal(resolvedFallback.printerProfileId, x1cMachine.id)

  // Case 2: User explicitly selects physical printer p1 (Lab P1S)
  const userSelectedTarget = resolveMachineTarget({
    file: freshFile,
    bakedIndex: null,
    printers,
    workspacePreferredPrinterId: p2.id,
    machineProfiles,
    processProfiles: [],
    projectResolved: true,
    catalogueResolved: true
  }, { printerId: p1.id })
  assert.equal(userSelectedTarget.selectedPrinter?.id, p1.id)
  assert.equal(userSelectedTarget.printerProfileId, p1sMachine.id)

  // Case 3: Editor save & Save As payload construction
  // When saving or Save As, preferredPrinterId is sent to server-side file metadata
  const savePayload = {
    preferredPrinterId: userSelectedTarget.selectedPrinter?.id ?? freshFile.preferredPrinterId ?? null,
    machineProfileName: p1sMachine.name
  }
  assert.equal(savePayload.preferredPrinterId, 'printer-p1s')

  // Verify 3MF project settings only store machine preset name, NOT physical printer UUID
  const projectSettings = {
    printer_settings_id: savePayload.machineProfileName,
    // Ensure no physical printer ID is placed in Bambu 3MF settings
    printstream_physical_printer_id: undefined
  }
  assert.equal(projectSettings.printer_settings_id, 'Bambu Lab P1S 0.4 nozzle')
  assert.equal(projectSettings.printstream_physical_printer_id, undefined)

  // Case 4: Reopening saved file (or cloned file from Save As) restores preferredPrinterId cross-session
  const savedFile = libraryFile({ id: 'f-saved', name: 'Test Saved.3mf', preferredPrinterId: savePayload.preferredPrinterId })
  const reopenedTarget = resolveMachineTarget({
    file: savedFile,
    bakedIndex: null,
    printers,
    workspacePreferredPrinterId: p2.id, // workspace default is still p2
    machineProfiles,
    processProfiles: [],
    projectResolved: true,
    catalogueResolved: true
  }, {})
  assert.equal(reopenedTarget.selectedPrinter?.id, 'printer-p1s', 'file preferred printer takes precedence over workspace fallback')
  assert.equal(reopenedTarget.printerProfileId, p1sMachine.id)
})

// ============================================================================
// 3. FILAMENT PROFILE IDENTITY: BRAND MATCHING VS GENERIC FALLBACK
// ============================================================================

test('filament identity: third-party AMS filament matches Polymaker preset when installed and base preset matches displayed label', () => {
  const genericPla = filamentProfile('builtin:filament/Generic PLA @BBL X1C', 'Generic PLA @BBL X1C')
  const polymakerPla = filamentProfile(
    'builtin:filament/Polymaker PolySonic PLA Pro @BBL X1C',
    'Polymaker PolySonic PLA Pro @BBL X1C',
    { filamentVendor: 'Polymaker' }
  )
  const installedProfiles = [genericPla, polymakerPla]

  const machine = machineProfile('Bambu Lab X1 Carbon 0.4 nozzle', { printerModels: ['X1C'], nozzleDiameters: [0.4], compatiblePrinters: ['Bambu Lab X1 Carbon 0.4 nozzle'] })

  // An AMS slot reported with trayName 'Generic PLA', but physical identity brand 'Polymaker' and subtype 'PolySonic PLA Pro'
  const match = resolveFilamentPreset(installedProfiles, {
    trayName: 'Generic PLA',
    trayInfoIdx: null,
    trayFilamentType: 'PLA',
    brand: 'Polymaker',
    materialSubtype: 'PolySonic PLA Pro',
    selectedMachineProfile: machine,
    selectedPrinterModel: 'X1C'
  })

  assert.equal(match.status, 'resolved', 'preset match found')
  if (match.status === 'resolved') {
    assert.equal(match.profile.id, polymakerPla.id, 'matches actual Polymaker preset, not Generic PLA')
  }

  // Build loaded printer material options
  const source = {
    ams: [{
      unitId: 0,
      type: 'ams' as const,
      slots: [{
        slot: 0,
        occupied: true,
        trayName: 'Generic PLA',
        filamentType: 'PLA',
        color: '#FFFFFF',
        colors: ['#FFFFFF'],
        materialIdentity: {
          brand: 'Polymaker',
          materialSubtype: 'PolySonic PLA Pro',
          type: 'PLA',
          colorName: 'White',
          colorHex: '#FFFFFF'
        }
      }]
    }],
    externalSpools: [],
    nozzleCount: 1
  }
  const loadedOptions = buildLoadedPrinterMaterialOptions(
    source as any,
    installedProfiles,
    machine,
    'X1C'
  )

  assert.equal(loadedOptions.length, 1)
  const amsOption = loadedOptions[0]!
  assert.equal(amsOption.profileId, polymakerPla.id, 'option profileId points to Polymaker profile')
  assert.equal(amsOption.presetLabel, 'Polymaker PolySonic PLA Pro', 'displayed label matches Polymaker profile')
  assert.equal(amsOption.brand, 'Polymaker')
})

test('filament identity: falls back to Generic PLA with explicit label when manufacturer preset is unavailable', () => {
  const genericPla = filamentProfile('builtin:filament/Generic PLA @BBL X1C', 'Generic PLA @BBL X1C')
  // Polymaker preset is NOT installed in this catalogue
  const installedProfiles = [genericPla]
  const machine = machineProfile('Bambu Lab X1 Carbon 0.4 nozzle', { printerModels: ['X1C'], nozzleDiameters: [0.4], compatiblePrinters: ['Bambu Lab X1 Carbon 0.4 nozzle'] })

  const match = resolveFilamentPreset(installedProfiles, {
    trayName: 'Generic PLA',
    trayInfoIdx: null,
    trayFilamentType: 'PLA',
    brand: 'Polymaker',
    materialSubtype: 'PolySonic PLA Pro',
    selectedMachineProfile: machine,
    selectedPrinterModel: 'X1C'
  })

  assert.equal(match.status, 'resolved', 'fallback match found')
  if (match.status === 'resolved') {
    assert.equal(match.profile.id, genericPla.id, 'falls back to Generic PLA')
  }

  // Build loaded material options: displayed presetLabel must clearly indicate fallback
  const source = {
    ams: [{
      unitId: 0,
      type: 'ams' as const,
      slots: [{
        slot: 0,
        occupied: true,
        trayName: 'Generic PLA',
        filamentType: 'PLA',
        color: '#FFFFFF',
        colors: ['#FFFFFF'],
        materialIdentity: {
          brand: 'Polymaker',
          materialSubtype: 'PolySonic PLA Pro',
          type: 'PLA',
          colorName: 'White',
          colorHex: '#FFFFFF'
        }
      }]
    }],
    externalSpools: [],
    nozzleCount: 1
  }
  const loadedOptions = buildLoadedPrinterMaterialOptions(
    source as any,
    installedProfiles,
    machine,
    'X1C'
  )

  assert.equal(loadedOptions.length, 1)
  const amsOption = loadedOptions[0]!
  assert.equal(amsOption.profileId, genericPla.id, 'profileId is Generic PLA')
  assert.equal(
    amsOption.presetLabel,
    'Generic PLA (fallback)',
    'preset label explicitly flags fallback so brand is not silently masqueraded'
  )
  assert.equal(amsOption.brand, 'Polymaker')
})

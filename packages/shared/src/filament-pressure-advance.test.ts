import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withFilamentPressureAdvance } from './filament-pressure-advance.js'
import { applyFilamentSlotOverrides } from './filament-rebind.js'
import { bambuPressureAdvanceGcode, PRESSURE_ADVANCE_MODE_SETTING } from './pressure-advance-gcode.js'

test('linear K uses the same command as the tower, strips metadata, and can be deselected', () => {
  const settings = { enable_pressure_advance: '1', pressure_advance: '0.045', [PRESSURE_ADVANCE_MODE_SETTING]: 'linear' }
  const record = { printer_model: 'H2D', filament_start_gcode: ['; user script\n'] }
  const result = withFilamentPressureAdvance(record, { 1: settings }, [])
  assert.ok(String(result[1]!.filament_start_gcode).includes(bambuPressureAdvanceGcode(0.045, 'linear')))
  assert.match(String(result[1]!.filament_start_gcode), /M900 K0.045 L1000 M10/)
  assert.equal(result[1]![PRESSURE_ADVANCE_MODE_SETTING], undefined)
  const authored = { ...record, filament_start_gcode: [result[1]!.filament_start_gcode] }
  const native = withFilamentPressureAdvance(authored, { 1: { ...settings, [PRESSURE_ADVANCE_MODE_SETTING]: 'native' } }, [])
  assert.doesNotMatch(String(native[1]!.filament_start_gcode), /L1000|M10/)
  const off = withFilamentPressureAdvance(authored, { 1: { enable_pressure_advance: '0' } }, [])
  assert.equal(off[1]!.filament_start_gcode, '; user script\n')
})

test('K and flow reach the authored project together without changing other materials', () => {
  const record = {
    printer_model: 'Bambu Lab H2D',
    filament_colour: ['#FF0000', '#FFFFFF'],
    filament_settings_id: ['PETG', 'PLA'],
    filament_type: ['PETG', 'PLA'],
    filament_flow_ratio: ['0.95', '0.98'],
    filament_start_gcode: ['M106 S10\n', '; other material\n'],
    enable_pressure_advance: ['0', '0'],
    pressure_advance: ['0.02', '0.02']
  }
  const next = applyFilamentSlotOverrides(record, {
    1: { filament_flow_ratio: '1.14', enable_pressure_advance: '1', pressure_advance: '0.032' }
  }, [null, null])
  assert.deepEqual(next.filament_flow_ratio, ['1.14', '0.98'])
  assert.match((next.filament_start_gcode as string[])[0]!, /^M106 S10\n.*\nM400\nM900 K0.032\n/)
  assert.equal((next.filament_start_gcode as string[])[1], '; other material\n')
  assert.equal(record.filament_start_gcode[0], 'M106 S10\n')
})

test('re-authoring replaces generated K, preserves custom commands, and supports explicit Off', () => {
  const record = { printer_model: 'H2D', filament_start_gcode: ['M900 K0.01\n'] }
  const first = withFilamentPressureAdvance(record, { 1: { enable_pressure_advance: '1', pressure_advance: '0.025' } }, [])
  const authored = { ...record, filament_start_gcode: [first[1]!.filament_start_gcode] }
  const changed = withFilamentPressureAdvance(authored, { 1: { enable_pressure_advance: '1', pressure_advance: '0.035' } }, [])
  assert.equal(String(changed[1]!.filament_start_gcode).includes('K0.025'), false)
  assert.match(String(changed[1]!.filament_start_gcode), /M900 K0.01\n/)
  const off = withFilamentPressureAdvance(authored, { 1: { enable_pressure_advance: '0' } }, [])
  assert.equal(off[1]!.filament_start_gcode, 'M900 K0.01\n')
})

test('no selection leaves scripts alone, and non-Bambu machines keep native pressure advance without metadata', () => {
  assert.deepEqual(withFilamentPressureAdvance({ printer_model: 'H2D' }, {}, []), {})
  const overrides = { 1: { enable_pressure_advance: '1', pressure_advance: '0.03', [PRESSURE_ADVANCE_MODE_SETTING]: 'linear' } }
  const result = withFilamentPressureAdvance({ printer_model: 'Voron' }, overrides, [])
  assert.deepEqual(result, { 1: { enable_pressure_advance: '1', pressure_advance: '0.03' } })
  assert.equal(result[1]![PRESSURE_ADVANCE_MODE_SETTING], undefined)
  assert.throws(() => withFilamentPressureAdvance({ printer_model: 'H2D' }, {
    1: { enable_pressure_advance: '1', pressure_advance: 'NaN' }
  }, []), /K value/)
})

test('Bambu P1S detects printer via compatible_printers and applies K = 0.0060', () => {
  const filamentPreset = {
    compatible_printers: ['Bambu Lab P1S 0.4 nozzle'],
    filament_start_gcode: ['; default start\n']
  }
  const overrides = {
    1: {
      enable_pressure_advance: '1',
      pressure_advance: '0.0060',
      [PRESSURE_ADVANCE_MODE_SETTING]: 'native',
      nozzle_temperature: '210',
      filament_flow_ratio: '0.931',
      filament_retraction_length: '1.0',
      filament_max_volumetric_speed: '25'
    }
  }
  const result = withFilamentPressureAdvance(filamentPreset, overrides, [])
  assert.equal(result[1]![PRESSURE_ADVANCE_MODE_SETTING], undefined)
  assert.match(String(result[1]!.filament_start_gcode), /M400\nM900 K0\.006\n/)
  assert.doesNotMatch(String(result[1]!.filament_start_gcode), /L1000/)
  assert.equal(result[1]!.nozzle_temperature, '210')
  assert.equal(result[1]!.filament_flow_ratio, '0.931')
  assert.equal(result[1]!.filament_retraction_length, '1.0')
  assert.equal(result[1]!.filament_max_volumetric_speed, '25')
})

test('legacy calibration metadata without pressureAdvanceMode defaults to native', () => {
  const record = { printer_model: 'P1S', filament_start_gcode: ['; default\n'] }
  const overrides = { 1: { enable_pressure_advance: '1', pressure_advance: '0.0060' } }
  const result = withFilamentPressureAdvance(record, overrides, [])
  assert.match(String(result[1]!.filament_start_gcode), /M400\nM900 K0\.006\n/)
  assert.doesNotMatch(String(result[1]!.filament_start_gcode), /L1000/)
})

test('multi-material: slot 1 calibrated, slot 2 uncalibrated', () => {
  const record = {
    printer_model: 'Bambu Lab P1S',
    filament_start_gcode: ['; slot1\n', '; slot2\n']
  }
  const overrides = {
    1: { enable_pressure_advance: '1', pressure_advance: '0.0060', [PRESSURE_ADVANCE_MODE_SETTING]: 'linear' },
    2: { filament_flow_ratio: '0.98' }
  }
  const result = withFilamentPressureAdvance(record, overrides, [])
  assert.match(String(result[1]!.filament_start_gcode), /M900 K0\.006 L1000 M10/)
  assert.equal(result[1]![PRESSURE_ADVANCE_MODE_SETTING], undefined)
  assert.equal(result[2]!.filament_start_gcode, undefined)
  assert.equal(result[2]!.filament_flow_ratio, '0.98')
})

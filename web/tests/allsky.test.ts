import { describe, expect, it } from 'vitest';
import type { AllSkyMode } from '../src/lib/allsky';
import {
  DEFAULT_CALIBRATION,
  DEFAULT_DISPLAY,
  buildAllSkyMap,
  calibrationCommands,
  formatAllSkyLine,
  lookupSources,
  normalizeCalibration,
  parseAllSkyLine,
  planeToAltAz,
  projectFrames,
  projectPixel,
} from '../src/lib/allsky';

// Referenční hodnoty spočtené Python modelem (sw/amsky_allsky.py) se stejnými konstantami.
const PY_REF: [AllSkyMode, boolean, number, number, number, number, number, number, number][] = [["simple", true, 0, 0, 0, 0.826618122, -0.155340367, 75.6978732, 259.3569463], ["simple", true, 0, 23, 31, -0.462697309, -0.19945079, 45.3469104, 113.3189923], ["simple", true, 1, 5, 17.3, -0.115357907, 0.070047014, 12.1463431, 58.7332619], ["simple", true, 1, 12, 2, 0.328325875, 0.508301849, 54.4606836, 327.1404922], ["simple", false, 0, 0, 0, -0.826618122, -0.155340367, 75.6978732, 259.3569463], ["simple", false, 0, 23, 31, 0.462697309, -0.19945079, 45.3469104, 113.3189923], ["simple", false, 1, 5, 17.3, 0.115357907, 0.070047014, 12.1463431, 58.7332619], ["simple", false, 1, 12, 2, -0.328325875, 0.508301849, 54.4606836, 327.1404922], ["calibrated", true, 0, 0, 0, 0.906792497, -0.189218537, 83.3691665, 258.2133373], ["calibrated", true, 0, 23, 31, -0.483410674, -0.20060425, 47.1043135, 112.5373196], ["calibrated", true, 1, 5, 17.3, -0.143339745, 0.076666471, 14.6299229, 61.8595256], ["calibrated", true, 1, 12, 2, 0.287460337, 0.537047593, 54.8227494, 331.8416181], ["calibrated", false, 0, 0, 0, -0.906792497, -0.189218537, 83.3691665, 258.2133373], ["calibrated", false, 0, 23, 31, 0.483410674, -0.20060425, 47.1043135, 112.5373196], ["calibrated", false, 1, 5, 17.3, 0.143339745, 0.076666471, 14.6299229, 61.8595256], ["calibrated", false, 1, 12, 2, -0.287460337, 0.537047593, 54.8227494, 331.8416181]];
const PY_CAL = normalizeCalibration({ overlap: 15, north_az: 30, s1_roll: 2, s1_cross: -1.5, s2_tilt: 1, s2_point_x: 2, s1_point_y: -1 });

describe('projectPixel', () => {
  it('matches the Python model', () => {
    for (const [mode, eastLeft, sensor, r, c, px, py, zenith, az] of PY_REF) {
      const g = { cal: PY_CAL, display: { ...DEFAULT_DISPLAY, mode, eastLeft } };
      const p = projectPixel(g, sensor, r, c, 24, 32);
      expect(p.px).toBeCloseTo(px, 6);
      expect(p.py).toBeCloseTo(py, 6);
      expect(p.zenith).toBeCloseTo(zenith, 5);
      expect(p.az).toBeCloseTo(az, 5);
    }
  });

  it('puts the seam rows of both sensors at the zenith with zero overlap', () => {
    const g = { cal: { ...DEFAULT_CALIBRATION, overlap: 0 }, display: DEFAULT_DISPLAY };
    expect(projectPixel(g, 0, 23.5, 15.5, 24, 32).zenith).toBeCloseTo(0, 4);
    expect(projectPixel(g, 1, -0.5, 15.5, 24, 32).zenith).toBeCloseTo(0, 4);
  });
});

describe('all-sky map', () => {
  const g = { cal: DEFAULT_CALIBRATION, display: DEFAULT_DISPLAY };
  const map = buildAllSkyMap(g, 24, 32, 151);

  it('finds both sensors at the zenith (overlap) and blends them', () => {
    const sources = lookupSources(map, 0, 0);
    expect(sources.map((s) => s.sensor)).toEqual([0, 1]);
    const a = new Float32Array(768).fill(1);
    const b = new Float32Array(768).fill(3);
    const img = projectFrames(map, [a, b], 'average');
    const centre = 75 * 151 + 75;
    expect(img[centre]).toBeCloseTo(2, 6);
    expect(projectFrames(map, [a, b], 'sensor2')[centre]).toBe(3);
    expect(projectFrames(map, [a, null], 'feather')[centre]).toBe(1);
  });

  it('leaves the corners of the square empty', () => {
    const img = projectFrames(map, [new Float32Array(768), new Float32Array(768)], 'feather');
    expect(Number.isNaN(img[0])).toBe(true);
  });

  it('converts plane coordinates back to altitude/azimuth', () => {
    const p = projectPixel(g, 1, 3, 20, 24, 32);
    const back = planeToAltAz(g, p.px, p.py);
    expect(back.alt).toBeCloseTo(90 - p.zenith, 6);
    expect(back.az).toBeCloseTo(p.az, 6);
  });
});

describe('$ALLSKY', () => {
  it('parses the firmware line and keeps defaults for missing keys', () => {
    const info = parseAllSkyLine('$ALLSKY,1,eeprom,overlap=17.500,s2_roll=1.250,bogus=3,k_x=nan')!;
    expect(info.source).toBe('eeprom');
    expect(info.values.overlap).toBe(17.5);
    expect(info.values.s2_roll).toBe(1.25);
    expect(info.values.k_x).toBe(DEFAULT_CALIBRATION.k_x);
    expect(parseAllSkyLine('$ALLSKY,2,eeprom,overlap=1')).toBeNull();
  });

  it('round-trips through formatAllSkyLine', () => {
    const info = { source: 'modified', values: { ...DEFAULT_CALIBRATION, north_az: 12.5 } };
    expect(parseAllSkyLine(formatAllSkyLine(info))).toEqual(info);
  });

  it('writes only changed constants and saves', () => {
    const next = { ...DEFAULT_CALIBRATION, overlap: 20, s1_tilt: -1.5 };
    expect(calibrationCommands(next, DEFAULT_CALIBRATION)).toEqual([
      'allsky_set overlap 20.0000',
      'allsky_set s1_tilt -1.5000',
      'allsky_save',
    ]);
  });
});

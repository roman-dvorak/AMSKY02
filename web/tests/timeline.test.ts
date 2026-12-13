import { describe, expect, it } from 'vitest';
import {
  absHourParts,
  fileAbsHour,
  filesPerPeriod,
  latestHour,
  periodHours,
  periodOfAbsHour,
  shiftNames,
  shiftSelection,
} from '../src/lib/timeline';
import type { H5FileEntry } from '../src/lib/types';

const f = (name: string, source?: string): H5FileEntry => ({ filename: name, url: `u/${name}`, source });
const files = [
  f('A_20261210_22.h5'),
  f('A_20261210_23.h5'),
  f('A_20261211_00.h5'),
  f('A_20261211_01.h5'),
  // díra 02–04
  f('A_20261211_05.h5'),
  f('A_20261212_05.h5'),
];

describe('timeline', () => {
  it('converts file names to absolute hours and back', () => {
    const abs = fileAbsHour('A_20261211_05.h5')!;
    expect(absHourParts(abs)).toEqual({ dateKey: '20261211', hour: 5 });
    expect(fileAbsHour('A_20261211_00.h5')! - fileAbsHour('A_20261210_23.h5')!).toBe(1);
  });

  it('lists period hours for day and night', () => {
    expect(periodHours('20261211', 'daytime').map((h) => absHourParts(h).hour)).toEqual(
      Array.from({ length: 24 }, (_, i) => i),
    );
    const night = periodHours('20261211', 'night').map(absHourParts);
    expect(night[0]).toEqual({ dateKey: '20261210', hour: 12 });
    expect(night[23]).toEqual({ dateKey: '20261211', hour: 11 });
    expect(periodOfAbsHour(fileAbsHour('A_20261210_22.h5')!, 'night')).toBe('20261211');
  });

  it('steps a single hour across midnight', () => {
    const next = shiftSelection(files, ['A_20261210_23.h5'], 1)!;
    expect(next.names).toEqual(['A_20261211_00.h5']);
    expect(absHourParts(next.anchor).dateKey).toBe('20261211');
  });

  it('skips gaps when stepping', () => {
    expect(shiftSelection(files, ['A_20261211_01.h5'], 1)!.names).toEqual(['A_20261211_05.h5']);
    expect(shiftSelection(files, ['A_20261211_05.h5'], -1)!.names).toEqual(['A_20261211_01.h5']);
    expect(shiftSelection(files, ['A_20261212_05.h5'], 1)).toBeNull();
  });

  it('steps a range by its span', () => {
    const next = shiftSelection(files, ['A_20261210_22.h5', 'A_20261210_23.h5'], 1)!;
    expect(next.names).toEqual(['A_20261211_00.h5', 'A_20261211_01.h5']);
  });

  it('keeps sources apart', () => {
    const multi = [f('A_20261211_00.h5', 'A'), f('B_20261211_01.h5', 'B'), f('A_20261211_01.h5', 'A')];
    expect(shiftSelection(multi, ['A_20261211_00.h5'], 1)!.names).toEqual(['A_20261211_01.h5']);
  });

  it('keeps the same hours on another day', () => {
    expect(shiftNames(files, ['A_20261211_05.h5'], 24)).toEqual(['A_20261212_05.h5']);
    expect(shiftNames(files, ['A_20261211_00.h5'], 24)).toEqual([]);
  });

  it('finds the latest hour and counts files per period', () => {
    expect(latestHour(files)!.names).toEqual(['A_20261212_05.h5']);
    expect(Object.fromEntries(filesPerPeriod(files, 'daytime'))).toEqual({ '20261210': 2, '20261211': 3, '20261212': 1 });
    expect(Object.fromEntries(filesPerPeriod(files, 'night'))).toEqual({ '20261211': 5, '20261212': 1 });
  });
});

describe('empty files', () => {
  const withEmpty: H5FileEntry[] = [
    { ...f('A_20261211_00.h5'), size: 1000 },
    { ...f('A_20261211_01.h5'), size: 0 },
    { ...f('A_20261211_02.h5'), size: 1000 },
    { ...f('A_20261211_03.h5'), size: 0 },
  ];
  it('skips empty files when stepping and finding the latest hour', () => {
    expect(shiftSelection(withEmpty, ['A_20261211_00.h5'], 1)!.names).toEqual(['A_20261211_02.h5']);
    expect(latestHour(withEmpty)!.names).toEqual(['A_20261211_02.h5']);
    expect(filesPerPeriod(withEmpty, 'daytime').get('20261211')).toBe(2);
  });
});

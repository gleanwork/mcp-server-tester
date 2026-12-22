import { describe, expect, it } from 'vitest';
import { coordinatorRunArgs } from './index.js';

describe('coordinatorRunArgs', () => {
  it("passes a detached run's selection and recording to its coordinator", () => {
    expect(
      coordinatorRunArgs({
        config: 'eval.json',
        case: ['a'],
        trials: '2',
        record: 'screen',
        allowLiveWrites: true,
      })
    ).toEqual([
      '--case',
      'a',
      '--trials',
      '2',
      '--record',
      'screen',
      '--allow-live-writes',
    ]);
  });

  it('passes neither to a coordinator that resumes the run as it was started', () => {
    expect(
      coordinatorRunArgs({
        config: 'eval.json',
        resume: 'r1',
        trials: '2',
        record: 'screen',
      })
    ).toEqual([]);
  });

  it('refuses a recording mode it does not know', () => {
    expect(() =>
      coordinatorRunArgs({ config: 'eval.json', record: 'video' })
    ).toThrow('--record must be "screen", got "video"');
  });
});

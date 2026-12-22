/**
 * What a run records of each trial (`run.record`, `mst run --record`; ADR
 * 0023). In a module of its own, without imports: the eval config's schema
 * and the recorder both read it.
 */
export const RECORD_MODES = ['screen'] as const;
export type RecordMode = (typeof RECORD_MODES)[number];

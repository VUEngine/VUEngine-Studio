import { DataSection } from '../../../Common/CommonTypes';
import { clamp, nanoid } from '../../../Common/Utils';
import {
    VSU_ENVELOPE_STEP_TIME_MAX,
    VSU_ENVELOPE_STEP_TIME_MIN,
    VSU_INTERVAL_MAX,
    VSU_INTERVAL_MIN,
    VSU_SWEEP_MODULATION_FREQUENCY_MIN,
    VSU_SWEEP_MODULATION_INTERVAL_MIN,
    VSU_SWEEP_MODULATION_SHIFT_MAX,
    VSU_SWEEP_MODULATION_SHIFT_MIN,
    VsuChannelEnvelopeData,
    VsuChannelIntervalData,
    VsuEnvelopeDirection,
    VsuSweepDirection,
    VsuSweepModulationFunction,
    VSU_NOISE_TAP,
    WaveformData
} from '../../Emulator/VsuTypes';
import { snapTempo } from '../../Other/tempo';
import { DEFAULT_STEREO_LEVELS, getVolumeAndPanningFromStereoLevels } from '../../Other/volume';
import {
    EventsMap,
    InstrumentConfig,
    INSTRUMENT_PANNING_MAX,
    InstrumentMap,
    MASTER_VOLUME_DEFAULT,
    MASTER_VOLUME_EVENT_MAX,
    NOTES_LABELS_REVERSED,
    NOTES_SPECTRUM,
    PatternConfig,
    SoundData,
    SoundEditorTrackType,
    SoundEvent,
    SoundEventMap,
    SoundGroup,
    SUB_NOTE_RESOLUTION,
    TEMPO_DEFAULT,
    TIMER_RESOLUTION_DEFAULT,
    TRACK_PRIORITY_DEFAULT,
    TrackConfig
} from '../../SoundEditorTypes';
import { DutyInstrument, NoiseInstrument, PatternCell, Song, WaveInstrument } from './ugeHelper';
import { EffectCommandType } from './ugeTypes';

const GB_NOTE_OFFSET = 12 - 12; // adjust for frequency ranges (+12) and transpose down an octave (-12)
const CONVERTED_PATTERN_SIZE = 64;

const WAVE_CHANNEL_VOLUME_LOOKUP = [0, 15, 7, 3];
const WAVE_TRACK_INDEX = 2;
const NOISE_TRACK_INDEX = 3;
const GB_VOLUME_MAX = 15;
const GB_MASTER_VOLUME_STEPS = 8;
// hUGETracker ticks on every frame (59.73 Hz), but GB Studio, which most songs are made for, ticks at 64 Hz,
// and so does the timer interrupt, which counts at 4096 Hz, when a song enables it
const GB_TICK_RATE = 64;
const GB_TIMER_RATE = 4096;
const GB_TIMER_COUNTER_MAX = 256;
const GB_PERIOD_MAX = 2047;
const GB_ENVELOPE_PACE_RANGE = 8;
// the length counter counts at 256 Hz
const GB_LENGTH_RATE = 256;
// all channels on both sides
const GB_PANNING_REGISTER_DEFAULT = 0xFF;
// the periods of the notes, as in hUGEDriver's note table
const GB_NOTE_PERIODS = [
    44, 156, 262, 363, 457, 547, 631, 710, 786, 854, 923, 986, 1046, 1102, 1155, 1205, 1253, 1297, 1339, 1379, 1417, 1452, 1486, 1517,
    1546, 1575, 1602, 1627, 1650, 1673, 1694, 1714, 1732, 1750, 1767, 1783, 1798, 1812, 1825, 1837, 1849, 1860, 1871, 1881, 1890, 1899, 1907, 1915,
    1923, 1930, 1936, 1943, 1949, 1954, 1959, 1964, 1969, 1974, 1978, 1982, 1985, 1988, 1992, 1995, 1998, 2001, 2004, 2006, 2009, 2011, 2013, 2015,
];

const DUTY_WAVEFORMS: WaveformData[] = [
    [0, 0, 0, 0, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63], // Pulse (12.5%)
    [0, 0, 0, 0, 0, 0, 0, 0, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63], // Pulse (25%)
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63], // Pulse (50%)
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 63, 63, 63, 63, 63, 63, 63, 63], // Pulse (75%)
];

const DUTY_COLORS = [1, 16, 31, 46, 2, 17, 32, 47, 3, 18, 33, 48, 4, 19, 34, 49];
const WAVE_COLORS = [6, 21, 36, 51, 7, 22, 37, 52, 8, 23, 38, 53, 9, 24, 39, 54];
const NOISE_COLORS = [11, 26, 41, 56, 12, 27, 42, 57, 13, 28, 43, 58, 14, 29, 44, 59];

interface ConvertedInstrument {
    id: string
    instrumentConfig: InstrumentConfig
}

interface ConvertedPattern {
    id: string
    patternConfig: PatternConfig
}

// a part of a pattern as it gets played, which jumps and pattern breaks can cut short
interface PlaybackSegment {
    patternIndex: number
    startRow: number
    endRow: number
    startColumn: number
}

export const convertUgeSong = (song: Song): SoundData => {
    const result: SoundData = {
        name: song.name,
        author: song.artist,
        comment: song.comment,
        tracks: [],
        patterns: {},
        instruments: {},
        size: 0,
        tempo: TEMPO_DEFAULT,
        timerResolution: TIMER_RESOLUTION_DEFAULT,
        timeSignature: {
            0: '4/4'
        },
        loop: true,
        loopPoint: 0,
        volume: MASTER_VOLUME_DEFAULT,
        events: {},
        section: DataSection.ROM,
        group: SoundGroup.None,
    };

    const dutyInstrumentsLookup = convertDutyInstruments(song.duty_instruments);
    const waveInstrumentsLookup = convertWaveInstruments(song.wave_instruments, song.waves);
    const noiseInstrumentsLookup = convertNoiseInstruments(song.noise_instruments);

    const instrumentsLookup: ConvertedInstrument[][] = [
        dutyInstrumentsLookup,
        dutyInstrumentsLookup,
        waveInstrumentsLookup,
        noiseInstrumentsLookup,
    ];
    const playback = getPlaybackSegments(song);
    applyTempoEffects(song, playback.segments, result);
    result.loopPoint = playback.loopColumn;
    result.size = playback.size;

    const patternsLookup = convertPatterns(song.patterns, instrumentsLookup, getTicksPerRowAtPatternStarts(song, playback.segments));
    const segmentPatterns = getSegmentPatterns(playback.segments, patternsLookup);

    // add patterns to song
    segmentPatterns.forEach(convertedPatterns => {
        convertedPatterns.forEach(p => {
            result.patterns[p.id] = p.patternConfig;
        });
    });

    // add instruments to song
    Object.values(instrumentsLookup).forEach(convertedInstruments => {
        convertedInstruments.forEach(i => {
            result.instruments[i.id] = i.instrumentConfig;
        });
    });

    const tracks: TrackConfig[] = [
        // Duty 1
        {
            skippable: true,
            priority: TRACK_PRIORITY_DEFAULT,
            instrument: '',
            sequence: {},
            type: SoundEditorTrackType.SWEEPMOD
        },
        // Duty 2
        {
            skippable: true,
            priority: TRACK_PRIORITY_DEFAULT,
            instrument: '',
            sequence: {},
            type: SoundEditorTrackType.WAVE
        },
        // Wave
        {
            skippable: true,
            priority: TRACK_PRIORITY_DEFAULT,
            instrument: '',
            sequence: {},
            type: SoundEditorTrackType.WAVE
        },
        // Noise
        {
            skippable: true,
            priority: TRACK_PRIORITY_DEFAULT,
            instrument: '',
            sequence: {},
            type: SoundEditorTrackType.NOISE
        }];
    playback.segments.forEach((segment, segmentIndex) => {
        [...Array(tracks.length)].map((h, trackIndex) => {
            const foundPattern = segmentPatterns[segmentIndex][trackIndex];
            if (Object.keys(foundPattern.patternConfig.events).length > 0) {
                // add pattern to sequence
                tracks[trackIndex].sequence[segment.startColumn] = foundPattern.id;
            }
        });
    });

    // find and set default instruments
    tracks.forEach((t, trackIndex) => {
        if (Object.keys(t.sequence).length > 0) {
            // ... to either the first defined instrument for the track type
            let defaultInstrument: ConvertedInstrument = instrumentsLookup[trackIndex][0];
            // ... or to the instrument set on the very first note for the track
            const firstSequencePatternId = Object.values(t.sequence)[0];
            if (firstSequencePatternId !== undefined) {
                const firstSequencePattern = result.patterns[firstSequencePatternId];
                const firstSequencePatternFirstEvent = Object.values(firstSequencePattern.events)[0];
                if (firstSequencePatternFirstEvent !== undefined && firstSequencePatternFirstEvent[SoundEvent.Instrument] !== undefined) {
                    const initialInstrumentId = firstSequencePatternFirstEvent[SoundEvent.Instrument];
                    const initialInstrument = instrumentsLookup[trackIndex].filter(i => i.id === initialInstrumentId)[0];
                    if (initialInstrument !== undefined) {
                        defaultInstrument = initialInstrument;
                    }
                }
            }

            // set default instrument
            t.instrument = defaultInstrument.id;
        }
    });

    applyMasterVolumeEffects(song, playback.segments, result);
    setImplicitInstruments(song, playback.segments, segmentPatterns, tracks, instrumentsLookup);
    applyVolumeEffects(song, playback.segments, segmentPatterns, tracks, instrumentsLookup, result.instruments);
    applyPanningEffects(song, playback.segments, segmentPatterns, tracks, result.instruments);

    // remove explicit default instrument assignments from notes
    tracks.forEach(t => {
        Object.keys(t.sequence).forEach(step => {
            const stepInt = parseInt(step);
            const patternId = t.sequence[stepInt];
            Object.keys(result.patterns[patternId].events).forEach(eventStep => {
                const eventStepInt = parseInt(eventStep);
                const event = result.patterns[patternId].events[eventStepInt];
                if (event[SoundEvent.Instrument] !== undefined) {
                    if (event[SoundEvent.Instrument] === t.instrument) {
                        delete event[SoundEvent.Instrument];
                    }
                }
            });
        });
    });

    applyTickEffects(song, playback.segments, segmentPatterns, tracks, result.instruments);

    // drop steps which the conversion left without events, like those which only set the default instrument
    Object.values(result.patterns).forEach(pattern => {
        Object.keys(pattern.events).forEach(step => {
            if (Object.keys(pattern.events[parseInt(step)]).length === 0) {
                delete pattern.events[parseInt(step)];
            }
        });
    });

    // add non-empty tracks to song
    tracks.forEach(t => {
        if (Object.keys(t.sequence).length > 0) {
            // add track to song
            result.tracks.push(t);
        }
    });

    return result;
};

// hUGETracker's volume sweep change is 8 minus the pace of the envelope, which steps the volume every pace / 64 s,
// close to the VSU's envelope, which steps it every (step time + 1) * 15.4 ms
const getEnvelopeStepTime = (volumeSweepChange: number): number => clamp(
    GB_ENVELOPE_PACE_RANGE - Math.abs(volumeSweepChange) - 1,
    VSU_ENVELOPE_STEP_TIME_MIN,
    VSU_ENVELOPE_STEP_TIME_MAX
);

// The game boy's length counter ends notes after length / 256 s, the VSU's interval after (value + 1) * 3.84 ms. Longer
// lengths than the interval allows get no interval, their notes get shortened instead, see applyTickEffects.
const getInterval = (length: number | null): VsuChannelIntervalData => length !== null && length <= VSU_INTERVAL_MAX + 1
    ? { enabled: true, value: clamp(length - 1, VSU_INTERVAL_MIN, VSU_INTERVAL_MAX) }
    : { enabled: false, value: 0 };

// the length in ms of notes of the given instrument, if the VSU's interval can not reproduce it
const getEmulatedLength = (length: number | null): number | undefined => length !== null && length > VSU_INTERVAL_MAX + 1
    ? length * 1000 / GB_LENGTH_RATE
    : undefined;

const convertWaveform = (wave: Uint8Array): number[] => {
    const result: number[] = [];

    Object.values(wave).forEach(i => {
        result.push(
            i > 0
                ? ((i + 1) * 4) - 1
                : 0
        );
    });

    return result;
};

const convertDutyInstruments = (instruments: DutyInstrument[]): ConvertedInstrument[] => {
    const result: ConvertedInstrument[] = [];

    instruments.forEach((i, index) => {
        // TODO: subpattern support
        const envelope: VsuChannelEnvelopeData = {
            direction: i.volume_sweep_change > 0
                ? VsuEnvelopeDirection.Grow
                : VsuEnvelopeDirection.Decay,
            enabled: i.volume_sweep_change !== 0,
            initialValue: i.initial_volume,
            repeat: false,
            stepTime: getEnvelopeStepTime(i.volume_sweep_change),
        };
        result.push({
            id: nanoid(),
            instrumentConfig: {
                color: DUTY_COLORS[index],
                envelope,
                interval: getInterval(i.length),
                modulationData: [
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
                ],
                name: i.name,
                sweepMod: {
                    direction: i.frequency_sweep_shift > 0
                        ? VsuSweepDirection.Up
                        : VsuSweepDirection.Down,
                    enabled: i.frequency_sweep_shift !== 0,
                    frequency: 1, // ≈ 7.68 ms (130.2 Hz)
                    function: VsuSweepModulationFunction.Sweep,
                    interval: i.frequency_sweep_time,
                    repeat: false,
                    shift: clamp(
                        Math.abs(i.frequency_sweep_shift) - 1,
                        VSU_SWEEP_MODULATION_SHIFT_MIN,
                        VSU_SWEEP_MODULATION_SHIFT_MAX
                    )
                },
                tap: 0,
                type: index === 0
                    ? SoundEditorTrackType.SWEEPMOD
                    : SoundEditorTrackType.WAVE,
                ...getVolumeAndPanningFromStereoLevels(DEFAULT_STEREO_LEVELS, envelope),
                waveform: DUTY_WAVEFORMS[i.duty_cycle],
            },
        });
    });

    return result;
};

const convertWaveInstruments = (instruments: WaveInstrument[], waves: Uint8Array[]): ConvertedInstrument[] => {
    const result: ConvertedInstrument[] = [];

    instruments.forEach((i, index) => {
        // TODO: subpattern support
        const volume = WAVE_CHANNEL_VOLUME_LOOKUP[i.volume];
        const envelope: VsuChannelEnvelopeData = {
            direction: VsuEnvelopeDirection.Decay,
            enabled: false,
            initialValue: volume,
            repeat: false,
            stepTime: VSU_ENVELOPE_STEP_TIME_MIN
        };
        result.push({
            id: nanoid(),
            instrumentConfig: {
                color: WAVE_COLORS[index],
                envelope,
                interval: getInterval(i.length),
                modulationData: [
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
                ],
                name: i.name,
                sweepMod: {
                    direction: VsuSweepDirection.Down,
                    enabled: false,
                    frequency: VSU_SWEEP_MODULATION_FREQUENCY_MIN,
                    function: VsuSweepModulationFunction.Sweep,
                    interval: VSU_SWEEP_MODULATION_INTERVAL_MIN,
                    repeat: false,
                    shift: VSU_SWEEP_MODULATION_SHIFT_MIN
                },
                tap: 0,
                type: SoundEditorTrackType.WAVE,
                ...getVolumeAndPanningFromStereoLevels(DEFAULT_STEREO_LEVELS, envelope),
                waveform: convertWaveform(waves[(i as WaveInstrument).wave_index]),
            },
        });
    });

    return result;
};

const convertNoiseInstruments = (instruments: NoiseInstrument[]): ConvertedInstrument[] => {
    const result: ConvertedInstrument[] = [];

    instruments.forEach((i, index) => {
        // TODO: subpattern support
        const envelope: VsuChannelEnvelopeData = {
            direction: (i.volume_sweep_change) > 0
                ? VsuEnvelopeDirection.Grow
                : VsuEnvelopeDirection.Decay,
            enabled: (i.volume_sweep_change) !== 0,
            initialValue: Math.round(i.initial_volume * 0.9),
            repeat: false,
            stepTime: getEnvelopeStepTime(i.volume_sweep_change),
        };
        result.push({
            id: nanoid(),
            instrumentConfig: {
                color: NOISE_COLORS[index],
                envelope,
                interval: getInterval(i.length),
                modulationData: [
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
                ],
                name: i.name,
                sweepMod: {
                    direction: VsuSweepDirection.Down,
                    enabled: false,
                    frequency: VSU_SWEEP_MODULATION_FREQUENCY_MIN,
                    function: VsuSweepModulationFunction.Sweep,
                    interval: VSU_SWEEP_MODULATION_INTERVAL_MIN,
                    repeat: false,
                    shift: VSU_SWEEP_MODULATION_SHIFT_MIN
                },
                tap: getNoiseTap(i.bit_count),
                type: SoundEditorTrackType.NOISE,
                ...getVolumeAndPanningFromStereoLevels(DEFAULT_STEREO_LEVELS, envelope),
                waveform: [
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
                ],
            },
        });
    });

    return result;
};

const convertPatterns = (
    patterns: PatternCell[][][],
    instrumentsLookup: ConvertedInstrument[][],
    ticksPerRowAtPatternStarts: number[]
): ConvertedPattern[][] => {
    const result: ConvertedPattern[][] = [];
    patterns.forEach((pattern, index) => {
        const displayIndex = index + 1;
        const newPattern: ConvertedPattern[] = [{
            id: nanoid(),
            patternConfig: {
                events: {},
                name: `Duty1-${displayIndex}`,
                size: CONVERTED_PATTERN_SIZE,
                type: SoundEditorTrackType.SWEEPMOD,
            }
        }, {
            id: nanoid(),
            patternConfig: {
                events: {},
                name: `Duty2-${displayIndex}`,
                size: CONVERTED_PATTERN_SIZE,
                type: SoundEditorTrackType.WAVE,
            }
        }, {
            id: nanoid(),
            patternConfig: {
                events: {},
                name: `Wave-${displayIndex}`,
                size: CONVERTED_PATTERN_SIZE,
                type: SoundEditorTrackType.WAVE,
            }
        }, {
            id: nanoid(),
            patternConfig: {
                events: {},
                name: `Noise-${displayIndex}`,
                size: CONVERTED_PATTERN_SIZE,
                type: SoundEditorTrackType.NOISE,
            }
        }];

        // the ticks per row of each of the pattern's rows
        const rowTicks: number[] = [];
        pattern.reduce((ticksPerRow, row) => {
            rowTicks.push(getTicksPerRow(row, ticksPerRow));
            return rowTicks[rowTicks.length - 1];
        }, ticksPerRowAtPatternStarts[index]);

        pattern.forEach((tick, tickIndex) => {
            tick.forEach((channelTick, trackIndex) => {
                const adjustedTickIndex = tickIndex * SUB_NOTE_RESOLUTION;
                const event: SoundEventMap = {};

                if (isNoteRow(channelTick, rowTicks[tickIndex])) {
                    // on the game boy, the wave channel sounds an octave lower than the others, since its period spans the
                    // 32 samples of a waveform instead of the 8 steps of a duty cycle. It is kept in the octave of the others
                    // nevertheless, since the VSU can not play the lowest notes, and an octave lower sounds too low on it.
                    event[SoundEvent.Note] = NOTES_LABELS_REVERSED[clamp(channelTick.note! + GB_NOTE_OFFSET, 0, NOTES_SPECTRUM - 1)];

                    let length = 1;
                    while (pattern[tickIndex + length] && !isNoteRow(pattern[tickIndex + length][trackIndex], rowTicks[tickIndex + length])) {
                        length++;
                    }
                    event[SoundEvent.Duration] = length * SUB_NOTE_RESOLUTION;
                }

                if (channelTick.instrument !== null) {
                    event[SoundEvent.Instrument] = instrumentsLookup[trackIndex][channelTick.instrument].id;
                }

                // pitch effects and note delays get applied tick by tick, see applyTickEffects

                if (Object.keys(event).length > 0) {
                    newPattern[trackIndex].patternConfig.events[adjustedTickIndex] = event;
                }
            });
        });

        newPattern.forEach((convertedPattern, trackIndex) =>
            applyNoteCuts(pattern, trackIndex, convertedPattern.patternConfig.events, rowTicks)
        );

        result.push(newPattern);
    });

    return result;
};

// removes the note at the given step, keeping other events there
const removeNote = (events: EventsMap, step: number): void => {
    const event = events[step];
    if (!event) {
        return;
    }
    delete event[SoundEvent.Note];
    delete event[SoundEvent.Duration];
    delete event[SoundEvent.NoteSlide];
    delete event[SoundEvent.NoteSlideSteps];
    delete event[SoundEvent.Instrument];
    if (Object.keys(event).length === 0) {
        delete events[step];
    }
};

// Whether a note starts in the given cell. Tone portamentos (3xx) slide the playing note towards their note instead, and note
// delays (7xx) of 0 ticks or of at least a row's ticks never play theirs.
const isNoteRow = (cell: PatternCell, ticksPerRow: number): boolean =>
    cell.note !== null &&
    cell.effectcode !== EffectCommandType.TonePortamento &&
    !(cell.effectcode === EffectCommandType.NoteDelay && (!cell.effectparam || cell.effectparam >= ticksPerRow));

// the tick of its row on which the given cell ends the playing note, if it does
const getNoteCutTick = (cell: PatternCell, ticksPerRow: number): number | undefined =>
    cell.effectcode === EffectCommandType.NoteCut && cell.effectparam !== null && cell.effectparam < ticksPerRow
        ? cell.effectparam
        : cell.effectcode === EffectCommandType.SetVolume && cell.effectparam !== null && (cell.effectparam & 0x0F) === 0
            ? 0
            : undefined;

// Note cuts (Exx) end the playing note on tick xx of their row, like setting the volume to 0 (C00) does on the first one.
// This only works within the pattern, as notes end with their pattern in the editor.
const applyNoteCuts = (pattern: PatternCell[][], trackIndex: number, events: EventsMap, rowTicks: number[]): void => {
    let noteRow = -1;

    pattern.forEach((row, rowIndex) => {
        const ticksPerRow = rowTicks[rowIndex];
        const cell = row[trackIndex];
        if (isNoteRow(cell, ticksPerRow)) {
            noteRow = rowIndex;
        }

        const noteStep = noteRow * SUB_NOTE_RESOLUTION;
        const noteEvent = events[noteStep];
        const rowStep = rowIndex * SUB_NOTE_RESOLUTION;
        if (noteRow === -1 || noteEvent?.[SoundEvent.Duration] === undefined || noteStep + noteEvent[SoundEvent.Duration] <= rowStep) {
            return;
        }

        const cutTick = getNoteCutTick(cell, ticksPerRow);
        if (cutTick !== undefined) {
            const duration = rowStep + Math.round(cutTick * SUB_NOTE_RESOLUTION / ticksPerRow) - noteStep;
            if (duration > 0) {
                noteEvent[SoundEvent.Duration] = duration;
            } else {
                removeNote(events, noteStep);
                noteRow = -1;
            }
        }
    });
};

// Set master volume (5xy) writes the game boy's master volume register, which scales all channels by (x + 1) / 8 on the
// left and (y + 1) / 8 on the right on the row's first tick. It becomes a global master volume event, without the
// panning, which master volume events do not have, so the louder side counts.
const applyMasterVolumeEffects = (song: Song, segments: PlaybackSegment[], soundData: SoundData): void => {
    let masterVolume = MASTER_VOLUME_EVENT_MAX;
    segments.forEach(segment => {
        forEachSegmentRow(song, segment, (tick, step, column) => {
            // channels get processed in order, so the last one wins
            tick.forEach(cell => {
                if (cell.effectcode !== EffectCommandType.SetMasterVolume || cell.effectparam === null) {
                    return;
                }
                const level = Math.max((cell.effectparam >> 4) & 0x07, cell.effectparam & 0x07);
                const value = Math.round((level + 1) * MASTER_VOLUME_EVENT_MAX / GB_MASTER_VOLUME_STEPS);
                if (value !== masterVolume) {
                    const globalStep = column * SUB_NOTE_RESOLUTION;
                    soundData.events[globalStep] = {
                        ...soundData.events[globalStep],
                        [SoundEvent.MasterVolume]: value,
                    };
                    masterVolume = value;
                }
            });
        });
    });
};

// In hUGETracker, notes without an instrument play the last one set, while in the SoundEditor, they play the track's default
// instrument. So these notes explicitly get the instrument they play with, if it is not the default one anyway.
// Patterns used more than once keep the instruments of their first occurence.
const setImplicitInstruments = (
    song: Song,
    segments: PlaybackSegment[],
    segmentPatterns: ConvertedPattern[][],
    tracks: TrackConfig[],
    instrumentsLookup: ConvertedInstrument[][],
): void => {
    tracks.forEach((track, trackIndex) => {
        if (track.instrument === '') {
            return;
        }

        let instrumentId = track.instrument;
        const visitedPatternIds = new Set<string>();

        segments.forEach((segment, segmentIndex) => {
            const convertedPattern = segmentPatterns[segmentIndex][trackIndex];
            const isInSequence = track.sequence[segment.startColumn] === convertedPattern.id;
            const isFirstOccurence = !visitedPatternIds.has(convertedPattern.id);
            visitedPatternIds.add(convertedPattern.id);
            const events = convertedPattern.patternConfig.events;

            forEachSegmentRow(song, segment, (tick, step) => {
                const cell = tick[trackIndex];
                if (cell.instrument !== null) {
                    instrumentId = instrumentsLookup[trackIndex][cell.instrument]?.id ?? instrumentId;
                } else if (
                    cell.note !== null && isInSequence && isFirstOccurence && instrumentId !== track.instrument &&
                    events[step]?.[SoundEvent.Note] !== undefined
                ) {
                    events[step] = {
                        ...events[step],
                        [SoundEvent.Instrument]: instrumentId,
                    };
                }
            });
        });
    });
};

// Follows the order list like hUGEDriver does: position jumps (Bxx) continue with order xx, or the next one for B00, and
// pattern breaks (Dxx) with row xx - 1 of the next order, D00 doing nothing. After the last order, the first one follows.
// As soon as playback reaches a place it already played, the song loops there.
const getPlaybackSegments = (song: Song): { segments: PlaybackSegment[], loopColumn: number, size: number } => {
    const segments: PlaybackSegment[] = [];
    const visited: Record<string, number> = {};
    let position = 0;
    let startRow = 0;
    let column = 0;

    while (song.sequence.length > 0) {
        const key = `${position}-${startRow}`;
        if (visited[key] !== undefined) {
            return { segments, loopColumn: visited[key], size: column };
        }
        visited[key] = column;

        const patternIndex = song.sequence[position];
        let endRow = CONVERTED_PATTERN_SIZE - 1;
        let nextPosition = position + 1;
        let nextRow = 0;
        for (let row = startRow; row < CONVERTED_PATTERN_SIZE; row++) {
            let jump: number | undefined;
            let rowBreak: number | undefined;
            song.patterns[patternIndex][row].forEach(cell => {
                if (cell.effectparam === null) {
                    return;
                }
                if (cell.effectcode === EffectCommandType.PositionJump) {
                    jump = cell.effectparam;
                } else if (cell.effectcode === EffectCommandType.PatternBreak && cell.effectparam > 0) {
                    rowBreak = cell.effectparam;
                }
            });
            if (jump !== undefined || rowBreak !== undefined) {
                endRow = row;
                nextPosition = jump ? jump - 1 : position + 1;
                nextRow = rowBreak !== undefined ? clamp(rowBreak - 1, 0, CONVERTED_PATTERN_SIZE - 1) : 0;
                break;
            }
        }

        segments.push({ patternIndex, startRow, endRow, startColumn: column });
        column += endRow - startRow + 1;
        position = nextPosition < song.sequence.length ? nextPosition : 0;
        startRow = nextRow;
    }

    return { segments, loopColumn: 0, size: 0 };
};

// calls the given function for each of the segment's rows, with the step and the column it plays at
const forEachSegmentRow = (
    song: Song,
    segment: PlaybackSegment,
    callback: (row: PatternCell[], step: number, column: number) => void,
): void => {
    for (let rowIndex = segment.startRow; rowIndex <= segment.endRow; rowIndex++) {
        const offset = rowIndex - segment.startRow;
        callback(song.patterns[segment.patternIndex][rowIndex], offset * SUB_NOTE_RESOLUTION, segment.startColumn + offset);
    }
};

// the converted patterns played by each segment, which are copies of just the played rows for segments that are cut short
const getSegmentPatterns = (segments: PlaybackSegment[], patternsLookup: ConvertedPattern[][]): ConvertedPattern[][] => {
    const copies: Record<string, ConvertedPattern[]> = {};

    return segments.map(segment => {
        const size = segment.endRow - segment.startRow + 1;
        if (size === CONVERTED_PATTERN_SIZE) {
            return patternsLookup[segment.patternIndex];
        }

        const key = `${segment.patternIndex}-${segment.startRow}-${segment.endRow}`;
        if (!copies[key]) {
            const startStep = segment.startRow * SUB_NOTE_RESOLUTION;
            copies[key] = patternsLookup[segment.patternIndex].map(convertedPattern => ({
                id: nanoid(),
                patternConfig: {
                    ...convertedPattern.patternConfig,
                    name: `${convertedPattern.patternConfig.name} (${segment.startRow + 1}-${segment.endRow + 1})`,
                    size,
                    events: Object.fromEntries(Object.entries(convertedPattern.patternConfig.events)
                        .map(([step, event]) => [parseInt(step) - startStep, { ...event }] as const)
                        .filter(([step]) => step >= 0 && step < size * SUB_NOTE_RESOLUTION)
                        // notes end with the copy, as they do with any pattern in the editor
                        .map(([step, event]) => [step, event[SoundEvent.Duration] !== undefined
                            ? { ...event, [SoundEvent.Duration]: Math.min(event[SoundEvent.Duration], size * SUB_NOTE_RESOLUTION - step) }
                            : event
                        ] as const)
                    ),
                },
            }));
        }

        return copies[key];
    });
};

// the panning register (NR51), as set by a set panning effect (8xx) in the given row, which applies to all channels.
// Its upper bits route the channels to the left, its lower bits to the right.
const getPanningRegister = (row: PatternCell[], panningRegister: number): number => {
    let result = panningRegister;
    row.forEach(cell => {
        if (cell.effectcode === EffectCommandType.SetPanning && cell.effectparam !== null) {
            result = cell.effectparam;
        }
    });

    return result;
};

const isChannelAudible = (panningRegister: number, trackIndex: number): boolean =>
    (panningRegister & ((0x10 | 0x01) << trackIndex)) !== 0;

// the editor's panning of a channel which the panning register routes to one or both sides
const getPanningFromRegister = (panningRegister: number, trackIndex: number): number => {
    const left = (panningRegister & (0x10 << trackIndex)) !== 0;
    const right = (panningRegister & (0x01 << trackIndex)) !== 0;

    return left && !right
        ? -INSTRUMENT_PANNING_MAX
        : right && !left
            ? INSTRUMENT_PANNING_MAX
            : 0;
};

// Set panning (8xx) routes the channels to the left and/or right, which lasts until the next set panning effect, while
// in the editor, a panning event lasts until a note's instrument differs from the previous note's one. So it has to be
// followed through the song, adding panning events wherever the panning differs from what the editor would play.
// Patterns used more than once keep the panning events of their first occurence.
const applyPanningEffects = (
    song: Song,
    segments: PlaybackSegment[],
    segmentPatterns: ConvertedPattern[][],
    tracks: TrackConfig[],
    instruments: InstrumentMap,
): void => {
    tracks.forEach((track, trackIndex) => {
        if (track.instrument === '') {
            return;
        }

        let panningRegister = GB_PANNING_REGISTER_DEFAULT;
        let editorInstrumentId = track.instrument;
        let editorPanning: number | undefined;
        const visitedSteps = new Set<string>();

        segments.forEach((segment, segmentIndex) => {
            const convertedPattern = segmentPatterns[segmentIndex][trackIndex];
            const isInSequence = track.sequence[segment.startColumn] === convertedPattern.id;
            const events = convertedPattern.patternConfig.events;

            forEachSegmentRow(song, segment, (row, step) => {
                const previousPanning = getPanningFromRegister(panningRegister, trackIndex);
                panningRegister = getPanningRegister(row, panningRegister);
                const targetPanning = getPanningFromRegister(panningRegister, trackIndex);
                if (!isInSequence) {
                    return;
                }

                const stepKey = `${convertedPattern.id}-${step}`;
                const isFirstVisit = !visitedSteps.has(stepKey);
                visitedSteps.add(stepKey);

                const hasNote = events[step]?.[SoundEvent.Note] !== undefined;
                if (hasNote) {
                    const instrumentId = events[step][SoundEvent.Instrument] ?? track.instrument;
                    if (instrumentId !== editorInstrumentId) {
                        editorInstrumentId = instrumentId;
                        editorPanning = undefined;
                    }
                }

                if (!isFirstVisit) {
                    editorPanning = events[step]?.[SoundEvent.Panning] ?? editorPanning;
                    return;
                }
                if (!hasNote && targetPanning === previousPanning) {
                    return;
                }

                const instrumentPanning = instruments[editorInstrumentId]?.panning ?? 0;
                if (targetPanning !== (editorPanning ?? instrumentPanning)) {
                    events[step] = {
                        ...events[step],
                        [SoundEvent.Panning]: targetPanning,
                    };
                    editorPanning = targetPanning;
                }
            });
        });
    });
};

// the ticks per row, as changed by a set speed effect (Fxx) in the given row, which already applies to its own row,
// as it works on the row's first tick
const getTicksPerRow = (row: PatternCell[], ticksPerRow: number): number => {
    let result = ticksPerRow;
    row.forEach(cell => {
        if (cell.effectcode === EffectCommandType.SetSpeed && cell.effectparam) {
            result = cell.effectparam;
        }
    });

    return result;
};

// the ticks per row at the start of each pattern's first occurence in the sequence
const getTicksPerRowAtPatternStarts = (song: Song, segments: PlaybackSegment[]): number[] => {
    const result: number[] = song.patterns.map(() => song.ticks_per_row);
    const visitedPatterns = new Set<number>();
    let ticksPerRow = song.ticks_per_row;
    segments.forEach(segment => {
        if (!visitedPatterns.has(segment.patternIndex) && segment.startRow === 0) {
            visitedPatterns.add(segment.patternIndex);
            result[segment.patternIndex] = ticksPerRow;
        }
        forEachSegmentRow(song, segment, row => {
            ticksPerRow = getTicksPerRow(row, ticksPerRow);
        });
    });

    return result;
};

// the duration of a tick in ms
const getTickDuration = (song: Song): number => song.timer_enabled
    ? (GB_TIMER_COUNTER_MAX - song.timer_divider) * 1000 / GB_TIMER_RATE
    : 1000 / GB_TICK_RATE;

// The duration of a row in ms is the editor's tempo. Set speed effects (Fxx) change the number of ticks per row, which
// become tempo events, while the sound's tempo is the one at its start.
const applyTempoEffects = (song: Song, segments: PlaybackSegment[], soundData: SoundData): void => {
    const tickDuration = getTickDuration(song);
    // as close as the timer resolution allows
    const getTempo = (ticks: number) => snapTempo(ticks * tickDuration, soundData.timerResolution);

    let ticksPerRow = song.ticks_per_row;
    soundData.tempo = getTempo(ticksPerRow);
    let tempo: number | undefined;
    segments.forEach(segment => {
        forEachSegmentRow(song, segment, (row, step, column) => {
            ticksPerRow = getTicksPerRow(row, ticksPerRow);
            const rowTempo = getTempo(ticksPerRow);
            if (tempo === undefined) {
                soundData.tempo = rowTempo;
            } else if (rowTempo !== tempo) {
                const globalStep = column * SUB_NOTE_RESOLUTION;
                soundData.events[globalStep] = {
                    ...soundData.events[globalStep],
                    [SoundEvent.Tempo]: rowTempo,
                };
            }
            tempo = rowTempo;
        });
    });
};

// the noise tap with the sequence length closest to the one of the game boy's noise generator in its 15 or 7 bit mode
const getNoiseTap = (bitCount: number): number => {
    const sequenceLength = 2 ** bitCount - 1;
    const getDistance = (tap: number) => Math.abs(Math.log2(VSU_NOISE_TAP[tap][1] / sequenceLength));
    let result = 0;
    VSU_NOISE_TAP.forEach((_, tap) => {
        if (getDistance(tap) < getDistance(result)) {
            result = tap;
        }
    });

    return result;
};

// the editor's volume for the given volume register value (0-15) of the game boy, which is what instruments start with
const getVolumeFromGbVolume = (gbVolume: number, trackIndex: number): number => {
    const initialValue = trackIndex === WAVE_TRACK_INDEX
        // the wave channel's volume is quantized to 100%, 50% and 25%
        ? WAVE_CHANNEL_VOLUME_LOOKUP[gbVolume >= 10 ? 1 : gbVolume >= 5 ? 2 : gbVolume > 0 ? 3 : 0]
        : trackIndex === NOISE_TRACK_INDEX
            ? Math.round(gbVolume * 0.9)
            : gbVolume;

    return getVolumeAndPanningFromStereoLevels(DEFAULT_STEREO_LEVELS, {
        direction: VsuEnvelopeDirection.Decay,
        enabled: false,
        initialValue,
        repeat: false,
        stepTime: VSU_ENVELOPE_STEP_TIME_MIN,
    }).volume;
};

// the volume register values (0-15) the instruments of each channel start with
const getGbInstrumentVolumes = (song: Song): number[][] => [
    song.duty_instruments.map(i => i.initial_volume),
    song.duty_instruments.map(i => i.initial_volume),
    song.wave_instruments.map(i => WAVE_CHANNEL_VOLUME_LOOKUP[i.volume]),
    song.noise_instruments.map(i => i.initial_volume),
];

// Set volume (Cxy) and volume slide (Axy) effects change the volume register on the row's first tick, the latter relative
// to its current value, and setting an instrument resets it. In the editor, a volume event lasts until a note's instrument
// differs from the previous note's one, which is the track's default instrument for notes without one. So the effects have
// to be followed through the sequence, adding volume events wherever the volume differs from what the editor would play.
// Patterns used more than once keep the volume events of their first occurence.
const applyVolumeEffects = (
    song: Song,
    segments: PlaybackSegment[],
    segmentPatterns: ConvertedPattern[][],
    tracks: TrackConfig[],
    instrumentsLookup: ConvertedInstrument[][],
    instruments: InstrumentMap,
): void => {
    const gbInstrumentVolumes = getGbInstrumentVolumes(song);
    // instruments with an envelope that grows are audible even when starting at volume 0
    const gbInstrumentGrows = [
        song.duty_instruments.map(i => i.volume_sweep_change > 0),
        song.duty_instruments.map(i => i.volume_sweep_change > 0),
        song.wave_instruments.map(() => false),
        song.noise_instruments.map(i => i.volume_sweep_change > 0),
    ];

    tracks.forEach((track, trackIndex) => {
        if (track.instrument === '') {
            return;
        }

        let gbInstrumentIndex = instrumentsLookup[trackIndex].findIndex(i => i.id === track.instrument);
        let gbVolume = gbInstrumentVolumes[trackIndex][gbInstrumentIndex] ?? GB_VOLUME_MAX;
        // whether an effect changed the volume since the last instrument got set
        let volumeEffectActive = false;
        let editorInstrumentId = track.instrument;
        let editorVolume: number | undefined;
        let panningRegister = GB_PANNING_REGISTER_DEFAULT;
        const visitedSteps = new Set<string>();

        segments.forEach((segment, segmentIndex) => {
            const convertedPattern = segmentPatterns[segmentIndex][trackIndex];
            const isInSequence = track.sequence[segment.startColumn] === convertedPattern.id;
            const events = convertedPattern.patternConfig.events;

            forEachSegmentRow(song, segment, (tick, step) => {
                const cell = tick[trackIndex];
                // a channel which the panning register routes to neither side is silent
                const wasAudible = isChannelAudible(panningRegister, trackIndex);
                panningRegister = getPanningRegister(tick, panningRegister);
                const isAudible = isChannelAudible(panningRegister, trackIndex);

                if (cell.instrument !== null) {
                    gbInstrumentIndex = cell.instrument;
                    gbVolume = gbInstrumentVolumes[trackIndex][cell.instrument] ?? gbVolume;
                    volumeEffectActive = false;
                }
                const hasVolumeEffect = cell.effectparam !== null && (
                    cell.effectcode === EffectCommandType.SetVolume ||
                    // the volume slide works on the envelope registers, which the wave channel does not have
                    cell.effectcode === EffectCommandType.VolumeSlide && trackIndex !== WAVE_TRACK_INDEX
                );
                if (hasVolumeEffect) {
                    gbVolume = cell.effectcode === EffectCommandType.SetVolume
                        ? cell.effectparam! & 0x0F
                        : clamp(Math.max(gbVolume - (cell.effectparam! & 0x0F), 0) + (cell.effectparam! >> 4), 0, GB_VOLUME_MAX);
                    volumeEffectActive = true;
                }

                if (!isInSequence) {
                    return;
                }

                const stepKey = `${convertedPattern.id}-${step}`;
                const isFirstVisit = !visitedSteps.has(stepKey);
                visitedSteps.add(stepKey);

                // notes that start at volume 0 are silent, like those of instruments which are only used to end notes
                const isSilentNote = cell.note !== null && gbVolume === 0 && !gbInstrumentGrows[trackIndex][gbInstrumentIndex];
                if (isFirstVisit && isSilentNote) {
                    removeNote(events, step);
                }

                if (events[step]?.[SoundEvent.Note] !== undefined) {
                    const instrumentId = events[step][SoundEvent.Instrument] ?? track.instrument;
                    if (instrumentId !== editorInstrumentId) {
                        editorInstrumentId = instrumentId;
                        editorVolume = undefined;
                    }
                }

                if (!isFirstVisit) {
                    editorVolume = events[step]?.[SoundEvent.Volume] ?? editorVolume;
                    return;
                }
                if (isSilentNote || (cell.note === null && cell.instrument === null && !hasVolumeEffect && isAudible === wasAudible)) {
                    return;
                }

                const instrumentVolume = instruments[editorInstrumentId]?.volume;
                const targetVolume = !isAudible
                    ? 0
                    : volumeEffectActive
                        ? getVolumeFromGbVolume(gbVolume, trackIndex)
                        : instrumentVolume;
                if (targetVolume !== undefined && targetVolume !== (editorVolume ?? instrumentVolume)) {
                    events[step] = {
                        ...events[step],
                        [SoundEvent.Volume]: targetVolume,
                    };
                    editorVolume = targetVolume;
                }
            });
        });
    });
};

// the game boy's instrument tables, which hUGETracker calls subpatterns, have 32 rows, see getTable
const GB_TABLE_ROWS = 32;
// table notes are offsets to the playing note, by which much they are higher than this
const GB_TABLE_NOTE_OFFSET_ZERO = 36;
// noise macros, which older songs have instead of tables, have 6 steps, and wrap at 7 ticks at most
const GB_NOISE_MACRO_WRAP_MAX = 7;

interface TableRow {
    note: number | null
    // the row to continue with, plus one, or 0 for the next row
    jump: number
    effectcode: number | null
    effectparam: number | null
}

const EMPTY_TABLE_ROW: TableRow = { note: null, jump: 0, effectcode: null, effectparam: null };

// The table of an instrument, as GB Studio exports it for hUGEDriver: with its first 32 rows, of which the last one jumps
// back to the first, unless it has no jump at all. Noise macros become tables like GB Studio converts them.
const getTable = (instrument: DutyInstrument | WaveInstrument | NoiseInstrument | undefined, ticksPerRow: number): TableRow[] | undefined => {
    if (!instrument) {
        return undefined;
    }

    if (instrument.subpattern_enabled) {
        return instrument.subpattern.slice(0, GB_TABLE_ROWS).map((cell, rowIndex) => ({
            note: cell.note,
            jump: rowIndex === GB_TABLE_ROWS - 1 && cell.jump !== null ? 1 : (cell.jump ?? 0),
            effectcode: cell.effectcode,
            effectparam: cell.effectparam,
        }));
    }

    // older songs have noise macros instead of tables
    // eslint-disable-next-line deprecation/deprecation
    const noiseMacro = (instrument as NoiseInstrument).noise_macro;
    if (noiseMacro?.some(value => value !== 0)) {
        const table: TableRow[] = [...Array(GB_TABLE_ROWS)].map(() => ({ ...EMPTY_TABLE_ROW }));
        noiseMacro.forEach((value, index) => {
            table[index + 1].note = value + GB_TABLE_NOTE_OFFSET_ZERO;
        });
        const wrapPoint = clamp(ticksPerRow, 1, GB_NOISE_MACRO_WRAP_MAX);
        table[wrapPoint - 1].jump = wrapPoint;
        return table;
    }

    return undefined;
};

const getNotePeriod = (note: number): number => GB_NOTE_PERIODS[clamp(note, 0, GB_NOTE_PERIODS.length - 1)];

// the pitch in semitones of the given period, relative to an arbitrary reference, as the frequency is proportional to 1 / (2048 - period)
const getPeriodPitch = (period: number): number => -12 * Math.log2(GB_PERIOD_MAX + 1 - clamp(period, 0, GB_PERIOD_MAX));

// the state of a channel of hUGEDriver
interface ChannelState {
    // the note the pattern played last, which arpeggios, vibratos and tables relate to
    note: number
    // the period of the duty and wave channels
    period: number
    // the note the noise channel's frequency got set from
    noiseNote: number
    // the period a tone portamento slides towards
    target: number
    table?: TableRow[]
    tableRow: number
    instrument: number
    gbVolume: number
    // whether a set volume (Cxy) or volume slide (Axy) effect changed the volume since the last instrument got set
    volumeEffectActive: boolean
    // the volume the table set last, if it changed the volume since the editor's volume last matched the game boy's one
    tableVolume?: number
}

// a note of the editor, which plays
interface SoundingNote {
    // the events of the pattern which has the note
    events: EventsMap
    step: number
    // the step within the song
    globalStep: number
    // the pitch of the note it plays, which pitch offsets relate to
    basePitch: number
    pitchOffset: number
    // whether this is the first time the note's pattern plays, as patterns used more than once keep the events of their first occurence
    writable: boolean
    // the step within the song at which the note's pattern ends, which notes must not reach beyond
    patternEnd: number
    // how much longer the instrument's length lets it play, if the VSU's interval does not take care of that
    lengthLeft?: number
}

const getNoteEnd = (note: SoundingNote): number =>
    note.globalStep + (note.events[note.step]?.[SoundEvent.Note] !== undefined ? note.events[note.step][SoundEvent.Duration] ?? 0 : 0);

const setNoteEnd = (note: SoundingNote, globalStep: number): void => {
    const event = note.events[note.step];
    const end = Math.min(globalStep, note.patternEnd);
    if (note.writable && event?.[SoundEvent.Note] !== undefined && end > note.globalStep) {
        event[SoundEvent.Duration] = end - note.globalStep;
    }
};

// moves the note at the given step to the other one, keeping the pitch offsets of the playing note
const moveNote = (events: EventsMap, fromStep: number, toStep: number): void => {
    const { [SoundEvent.PitchOffset]: pitchOffset, ...noteEvents } = events[fromStep];
    const duration = (noteEvents[SoundEvent.Duration] ?? 0) - (toStep - fromStep);
    if (pitchOffset !== undefined) {
        events[fromStep] = { [SoundEvent.PitchOffset]: pitchOffset };
    } else {
        delete events[fromStep];
    }
    if (duration > 0) {
        events[toStep] = {
            ...events[toStep],
            ...noteEvents,
            [SoundEvent.Duration]: duration,
        };
    }
};

// Plays the song like hUGEDriver does, tick by tick, to reproduce what the editor's events can not express on their own:
// - Pitch effects change the playing note's pitch on some or all ticks of their row: arpeggios (0xy), portamentos (1xx, 2xx),
//   tone portamentos (3xx), which slide the playing note towards their note instead of playing it, and vibratos (4xy).
//   Instruments' tables (subpatterns) do so on every tick, with notes relative to the played one and effects. All of them
//   become pitch offset events wherever the pitch changes.
// - Note delays (7xx) start their note on tick xx of their row.
// - Instruments with longer lengths than the VSU's interval allows end their notes after that long.
// - Set volume effects (Cxy) of tables change the volume tick by tick.
// Patterns used more than once keep the events of their first occurence.
const applyTickEffects = (
    song: Song,
    segments: PlaybackSegment[],
    segmentPatterns: ConvertedPattern[][],
    tracks: TrackConfig[],
    instruments: InstrumentMap,
): void => {
    const tickDuration = getTickDuration(song);
    const gbInstruments: (DutyInstrument | WaveInstrument | NoiseInstrument)[][] = [
        song.duty_instruments,
        song.duty_instruments,
        song.wave_instruments,
        song.noise_instruments,
    ];
    const tables = gbInstruments.map(channelInstruments => channelInstruments.map(i => getTable(i, song.ticks_per_row)));
    const emulatedLengths = gbInstruments.map(channelInstruments => channelInstruments.map(i => getEmulatedLength(i.length)));
    const gbInstrumentVolumes = getGbInstrumentVolumes(song);

    const states: ChannelState[] = tracks.map(() => ({
        note: 0,
        period: 0,
        noiseNote: 0,
        target: 0,
        tableRow: 0,
        instrument: -1,
        gbVolume: GB_VOLUME_MAX,
        volumeEffectActive: false,
    }));
    const soundingNotes: (SoundingNote | undefined)[] = tracks.map(() => undefined);
    const visitedPatternIds = tracks.map(() => new Set<string>());
    // hUGEDriver's global tick counter, which arpeggios and vibratos use
    let counter = 0;
    let ticksPerRow = song.ticks_per_row;

    const setChannelNote = (state: ChannelState, trackIndex: number, note: number): void => {
        if (trackIndex === NOISE_TRACK_INDEX) {
            state.noiseNote = note;
        } else {
            state.period = getNotePeriod(note);
        }
    };

    const getChannelPitch = (state: ChannelState, trackIndex: number): number => trackIndex === NOISE_TRACK_INDEX
        ? state.noiseNote
        : getPeriodPitch(state.period);

    // the pitch effects, on the given tick of their row, or on every tick, when run by a table
    const applyPitchEffect = (state: ChannelState, trackIndex: number, code: number, param: number, tick: number, fromTable: boolean): void => {
        const isNoise = trackIndex === NOISE_TRACK_INDEX;
        switch (code) {
            case EffectCommandType.Arpeggio: {
                if (param === 0) {
                    return;
                }
                const phase = ((counter - 1) & 0xFF) % 3;
                setChannelNote(state, trackIndex, state.note + (phase === 0 ? param & 0x0F : phase === 1 ? param >> 4 : 0));
                return;
            }
            case EffectCommandType.PortamentoUp:
            case EffectCommandType.PortamentoDown:
                if (!isNoise && (tick > 0 || fromTable)) {
                    state.period += code === EffectCommandType.PortamentoUp ? param : -param;
                }
                return;
            case EffectCommandType.TonePortamento:
                if (isNoise || fromTable) {
                    return;
                }
                if (tick === 0) {
                    state.target = getNotePeriod(state.note);
                } else if (state.period < state.target) {
                    state.period = Math.min(state.period + param, state.target);
                } else if (state.period > state.target) {
                    state.period = Math.max(state.period - param, state.target);
                }
                return;
            case EffectCommandType.Vibrato:
                if (!isNoise && (tick > 0 || fromTable)) {
                    const basePeriod = getNotePeriod(state.note);
                    state.period = (counter & (param >> 4)) === 0 ? basePeriod + (param & 0x0F) : basePeriod;
                }
                return;
        }
    };

    segments.forEach((segment, segmentIndex) => {
        const isFirstVisit = tracks.map((track, trackIndex) => {
            const id = segmentPatterns[segmentIndex][trackIndex].id;
            const result = !visitedPatternIds[trackIndex].has(id);
            visitedPatternIds[trackIndex].add(id);
            return result;
        });

        // the events of the segment's pattern to write to, which has to be in the sequence for that
        const getWritableEvents = (trackIndex: number): EventsMap | undefined => {
            const convertedPattern = segmentPatterns[segmentIndex][trackIndex];
            const sequence = tracks[trackIndex].sequence;
            if (!isFirstVisit[trackIndex] || tracks[trackIndex].instrument === '') {
                return undefined;
            }
            if (sequence[segment.startColumn] === undefined) {
                sequence[segment.startColumn] = convertedPattern.id;
            }
            return sequence[segment.startColumn] === convertedPattern.id ? convertedPattern.patternConfig.events : undefined;
        };

        forEachSegmentRow(song, segment, (row, rowStep, column) => {
            ticksPerRow = getTicksPerRow(row, ticksPerRow);
            const rowGlobalStep = column * SUB_NOTE_RESOLUTION;

            for (let tick = 0; tick < ticksPerRow; tick++) {
                const tickOffset = Math.round(tick * SUB_NOTE_RESOLUTION / ticksPerRow);
                const step = rowStep + tickOffset;
                const globalStep = rowGlobalStep + tickOffset;

                row.forEach((cell, trackIndex) => {
                    if (trackIndex >= tracks.length) {
                        return;
                    }
                    const state = states[trackIndex];
                    const events = segmentPatterns[segmentIndex][trackIndex].patternConfig.events;
                    const code = cell.effectcode ?? 0;
                    const param = cell.effectparam ?? 0;
                    const hasEffect = cell.effectcode !== null && !(code === 0 && param === 0);
                    let sounding = soundingNotes[trackIndex];
                    let trigger = false;
                    let syncVolume = false;

                    if (tick === 0) {
                        if (cell.note !== null) {
                            state.note = cell.note;
                            // the period of a delayed note gets written once it starts, the playing note keeps its pitch until then
                            if (code !== EffectCommandType.TonePortamento && code !== EffectCommandType.NoteDelay) {
                                setChannelNote(state, trackIndex, cell.note);
                            }
                        }
                        if (cell.instrument !== null) {
                            state.instrument = cell.instrument;
                            state.table = tables[trackIndex][cell.instrument];
                            state.tableRow = 0;
                            state.gbVolume = gbInstrumentVolumes[trackIndex][cell.instrument] ?? state.gbVolume;
                            state.volumeEffectActive = false;
                        }
                        const hasVolumeEffect = cell.effectparam !== null && (
                            code === EffectCommandType.SetVolume ||
                            code === EffectCommandType.VolumeSlide && trackIndex !== WAVE_TRACK_INDEX
                        );
                        if (hasVolumeEffect) {
                            state.gbVolume = code === EffectCommandType.SetVolume
                                ? param & 0x0F
                                : clamp(Math.max(state.gbVolume - (param & 0x0F), 0) + (param >> 4), 0, GB_VOLUME_MAX);
                            state.volumeEffectActive = true;
                        }
                        trigger = isNoteRow(cell, ticksPerRow) && code !== EffectCommandType.NoteDelay;
                        syncVolume = state.tableVolume !== undefined && (trigger || (hasVolumeEffect && cell.note === null));
                        if (hasEffect) {
                            applyPitchEffect(state, trackIndex, code, param, tick, false);
                        }
                    } else if (param !== 0) {
                        if (code === EffectCommandType.NoteDelay) {
                            trigger = tick === param && isNoteRow(cell, ticksPerRow);
                            syncVolume = trigger && state.tableVolume !== undefined;
                        } else {
                            applyPitchEffect(state, trackIndex, code, param, tick, false);
                        }
                    }

                    if (trigger) {
                        if (tick > 0) {
                            setChannelNote(state, trackIndex, state.note);
                        }
                        if (tick > 0 && isFirstVisit[trackIndex] && events[rowStep]?.[SoundEvent.Note] !== undefined) {
                            moveNote(events, rowStep, step);
                            // the playing note goes on until the delayed one starts, as far as its pattern lasts
                            if (sounding && getNoteEnd(sounding) === rowGlobalStep) {
                                setNoteEnd(sounding, globalStep);
                            }
                        }
                        sounding = events[step]?.[SoundEvent.Note] !== undefined
                            ? {
                                events,
                                step,
                                globalStep,
                                basePitch: trackIndex === NOISE_TRACK_INDEX ? state.note : getPeriodPitch(getNotePeriod(state.note)),
                                pitchOffset: 0,
                                writable: isFirstVisit[trackIndex],
                                patternEnd: (segment.startColumn + segment.endRow - segment.startRow + 1) * SUB_NOTE_RESOLUTION,
                                lengthLeft: emulatedLengths[trackIndex][state.instrument],
                            }
                            : undefined;
                        soundingNotes[trackIndex] = sounding;
                    }

                    // the editor's volume matches the game boy's one again once a note or a volume effect sets it explicitly
                    if (syncVolume) {
                        const writableEvents = getWritableEvents(trackIndex);
                        const instrumentId = events[step]?.[SoundEvent.Instrument] ?? tracks[trackIndex].instrument;
                        const volume = state.volumeEffectActive
                            ? getVolumeFromGbVolume(state.gbVolume, trackIndex)
                            : instruments[instrumentId]?.volume;
                        if (writableEvents && volume !== undefined && sounding && globalStep < getNoteEnd(sounding)) {
                            writableEvents[step] = { ...writableEvents[step], [SoundEvent.Volume]: volume };
                        }
                        state.tableVolume = undefined;
                    }

                    // the table goes on on every tick, even after the note ended
                    if (state.table) {
                        const tableRow = state.table[state.tableRow] ?? EMPTY_TABLE_ROW;
                        state.tableRow = (state.tableRow + 1) & 0xFF;
                        if (tableRow.jump !== 0) {
                            state.tableRow = tableRow.jump - 1;
                        }
                        if (tableRow.note !== null) {
                            setChannelNote(state, trackIndex, state.note + tableRow.note - GB_TABLE_NOTE_OFFSET_ZERO);
                        }
                        if (tableRow.effectcode !== null && tableRow.effectparam !== null) {
                            if (tableRow.effectcode === EffectCommandType.SetVolume) {
                                state.gbVolume = tableRow.effectparam & 0x0F;
                                state.volumeEffectActive = true;
                                const volume = getVolumeFromGbVolume(state.gbVolume, trackIndex);
                                const writableEvents = getWritableEvents(trackIndex);
                                if (volume !== state.tableVolume && writableEvents && sounding && globalStep < getNoteEnd(sounding)) {
                                    writableEvents[step] = { ...writableEvents[step], [SoundEvent.Volume]: volume };
                                    state.tableVolume = volume;
                                }
                            } else {
                                applyPitchEffect(state, trackIndex, tableRow.effectcode, tableRow.effectparam, tick, true);
                            }
                        }
                    }

                    if (!sounding) {
                        return;
                    }

                    // instruments' lengths, which the VSU's interval can not reproduce
                    if (sounding.lengthLeft !== undefined) {
                        if (sounding.lengthLeft < tickDuration) {
                            const end = globalStep + Math.round(sounding.lengthLeft / tickDuration * SUB_NOTE_RESOLUTION / ticksPerRow);
                            if (end < getNoteEnd(sounding)) {
                                setNoteEnd(sounding, end);
                            }
                            sounding.lengthLeft = undefined;
                        } else {
                            sounding.lengthLeft -= tickDuration;
                        }
                    }

                    if (globalStep >= getNoteEnd(sounding)) {
                        return;
                    }
                    const pitchOffset = Math.round((getChannelPitch(state, trackIndex) - sounding.basePitch) * 1000) / 1000;
                    if (pitchOffset !== sounding.pitchOffset) {
                        const writableEvents = getWritableEvents(trackIndex);
                        if (writableEvents) {
                            writableEvents[step] = { ...writableEvents[step], [SoundEvent.PitchOffset]: pitchOffset };
                        }
                        sounding.pitchOffset = pitchOffset;
                    }
                });

                counter = (counter + 1) & 0xFF;
            }
        });
    });
};

import { describe, expect, it } from 'vitest';
import { Midi } from '@tonejs/midi';
import { midiToProject } from '../../src/music/midiImport';
import { parseMidi, repairMidiChannelOverflow } from '../../src/music/midiRepair';
import { parseProjectJson } from '../../src/music/validation';

function writeVarInt(value: number): number[] {
  const bytes = [value & 0x7f];
  let rest = value >>> 7;
  while (rest > 0) {
    bytes.unshift((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  return bytes;
}

function uint32BE(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function uint16BE(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

interface RawNote {
  midi: number;
  startTicks: number;
  durationTicks: number;
  velocity?: number;
}

/**
 * Builds an `MTrk` chunk the way exporters with an unmasked channel OR (`(base | ch) & 0xff`)
 * write it, allowing `ch >= 16` to overflow into the status byte's high nibble.
 */
function buildRawTrack(options: {
  name?: string;
  channel: number;
  program?: number;
  notes: RawNote[];
  tempoBpm?: number;
  maskChannel?: boolean;
}): number[] {
  const { name, channel, program, notes, tempoBpm, maskChannel = false } = options;
  const ch = maskChannel ? channel & 0x0f : channel;
  const body: number[] = [];

  if (tempoBpm !== undefined) {
    const us = Math.round(60_000_000 / tempoBpm);
    body.push(0x00, 0xff, 0x51, 0x03, (us >>> 16) & 0xff, (us >>> 8) & 0xff, us & 0xff);
  }
  if (name !== undefined) {
    const chars = [...name].map((c) => c.charCodeAt(0) & 0x7f);
    body.push(0x00, 0xff, 0x03, ...writeVarInt(chars.length), ...chars);
  }
  if (program !== undefined) {
    body.push(0x00, (0xc0 | ch) & 0xff, program & 0x7f);
  }

  const events: { ticks: number; status: number; pitch: number; vel: number }[] = [];
  for (const note of notes) {
    events.push({ ticks: note.startTicks, status: (0x90 | ch) & 0xff, pitch: note.midi, vel: note.velocity ?? 80 });
    events.push({ ticks: note.startTicks + note.durationTicks, status: (0x80 | ch) & 0xff, pitch: note.midi, vel: 0 });
  }
  events.sort((a, b) => a.ticks - b.ticks);

  let lastTicks = 0;
  for (const evt of events) {
    body.push(...writeVarInt(evt.ticks - lastTicks), evt.status, evt.pitch & 0x7f, evt.vel & 0xff);
    lastTicks = evt.ticks;
  }
  body.push(0x00, 0xff, 0x2f, 0x00);

  return [0x4d, 0x54, 0x72, 0x6b, ...uint32BE(body.length), ...body];
}

function buildMidiFile(tracks: number[][], ppq = 384): Uint8Array {
  const header = [
    0x4d, 0x54, 0x68, 0x64,
    ...uint32BE(6),
    ...uint16BE(1),
    ...uint16BE(tracks.length),
    ...uint16BE(ppq),
  ];
  return new Uint8Array([...header, ...tracks.flat()]);
}

describe('MIDI channel-overflow repair', () => {
  it('recovers tracks across all overflow channel bands, including 0xff collision, lo=9 flute, and velocity > 127', () => {
    const sampleNotes: RawNote[] = [
      { midi: 60, startTicks: 0, durationTicks: 384, velocity: 90 },
      { midi: 64, startTicks: 384, durationTicks: 384, velocity: 140 }, // > 127 velocity overflow
      { midi: 67, startTicks: 768, durationTicks: 384, velocity: 85 },
    ];
    // Test every high-nibble overflow band (0x10..0x70) plus tricky channels:
    // ch=63 -> 0xc0|63 = 0xff (meta prefix collision), ch=73 -> lo=9 (must not become GM drums),
    // ch=80 -> 0xc0|80 = 0x90|80 = 0x80|80 = 0xd0 (all three collide).
    const specs = [
      { name: 'Piano 0', channel: 0, program: 0, tempoBpm: 120 },
      { name: 'Violin 16', channel: 16, program: 40 },
      { name: 'Cello 32', channel: 32, program: 42 },
      { name: 'Harp 48', channel: 48, program: 46 },
      { name: 'Guitar 49', channel: 49, program: 24 },
      { name: 'Piano 63', channel: 63, program: 5 },
      { name: 'Flute 73', channel: 73, program: 73 },
      { name: 'MusicBox 80', channel: 80, program: 10 },
      { name: 'Brass 96', channel: 96, program: 61 },
      { name: 'Choir 112', channel: 112, program: 52 },
    ];

    const bytes = buildMidiFile(
      specs.map((spec, index) =>
        buildRawTrack({
          ...spec,
          notes: sampleNotes.map((note) => ({
            ...note,
            startTicks: note.startTicks + index * 96,
          })),
        }),
      ),
    );

    // Raw bytes crash @tonejs/midi because ch=48 -> 0xf0 / ch=96 -> 0xf0.
    expect(() => new Midi(bytes)).toThrow();

    const parsed = parseMidi(bytes);
    expect(parsed.tracks).toHaveLength(specs.length);
    specs.forEach((spec, index) => {
      const track = parsed.tracks[index];
      expect(track.name).toBe(spec.name);
      expect(track.instrument.number).toBe(spec.program);
      expect(track.instrument.percussion).toBe(false);
      expect(track.notes.map((n) => n.midi)).toEqual([60, 64, 67]);
    });

    const project = midiToProject(bytes, 'Overflow multi-track');
    expect(project.tracks.some((t) => t.instrumentId === 'flute')).toBe(true);
    expect(project.tracks.some((t) => t.instrumentId === 'drum')).toBe(false);
    expect(() => parseProjectJson(JSON.stringify(project))).not.toThrow();
  });

  it('repairs silently corrupted >15-track files that do not throw during parsing', () => {
    const notes: RawNote[] = [
      { midi: 60, startTicks: 0, durationTicks: 384 },
      { midi: 62, startTicks: 384, durationTicks: 384 },
    ];
    // 34 tracks (ch 0..8, 10..34): reaches hi=0x10 and hi=0x20 without ever hitting 0xf0..0xfe.
    const tracks: number[][] = [];
    for (let i = 0; i < 34; i++) {
      const ch = i < 9 ? i : i + 1;
      const program = i === 33 ? 73 : i === 15 ? 40 : 0;
      tracks.push(buildRawTrack({ name: `Track ${i}`, channel: ch, program, notes, tempoBpm: i === 0 ? 110 : undefined }));
    }
    const bytes = buildMidiFile(tracks);

    // Track 15 (ch 16) lost its violin program and Track 33 (ch 34) lost all its notes in raw @tonejs/midi.
    const raw = new Midi(bytes);
    expect(raw.tracks[15].instrument.number).toBe(0);
    expect(raw.tracks[33].notes).toHaveLength(0);

    const parsed = parseMidi(bytes);
    expect(parsed.tracks[15].instrument.number).toBe(40);
    expect(parsed.tracks[33].instrument.number).toBe(73);
    expect(parsed.tracks[33].notes.map((n) => n.midi)).toEqual([60, 62]);
  });

  it('leaves valid multi-track MIDI files (including >16 tracks and GM channel 9 drums) untouched', () => {
    const notes: RawNote[] = [
      { midi: 60, startTicks: 0, durationTicks: 384 },
      { midi: 64, startTicks: 384, durationTicks: 384 },
    ];
    const tracks: number[][] = [];
    for (let i = 0; i < 24; i++) {
      const isDrum = i === 9;
      tracks.push(
        buildRawTrack({
          name: isDrum ? 'Drums' : `Part ${i}`,
          channel: i,
          program: isDrum ? undefined : (i * 5) % 80,
          notes: isDrum ? [{ midi: 36, startTicks: 0, durationTicks: 192 }] : notes,
          tempoBpm: i === 0 ? 120 : undefined,
          maskChannel: true,
        }),
      );
    }
    const bytes = buildMidiFile(tracks);

    expect(repairMidiChannelOverflow(bytes)).toBeNull();
    const parsed = parseMidi(bytes);
    expect(parsed.tracks[9].instrument.percussion).toBe(true);
    expect(parsed.tracks[23].notes).toHaveLength(2);
  });

  it('still throws on non-MIDI garbage bytes', () => {
    const junk = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
    expect(() => parseMidi(junk)).toThrow();
  });
});

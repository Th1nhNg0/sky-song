import { Midi } from '@tonejs/midi';

/**
 * Some MIDI exporters (notably Online Sequencer) assign a new channel number to each track
 * past the 16-channel MIDI limit and bitwise-OR it directly into the status byte
 * (`(type | ch) & 0xff`) without masking to 4 bits. That turns Program Change / Note On /
 * Note Off on tracks 16+ into Channel Aftertouch, Pitch Bend, Control Change, or invalid
 * `0xf0..0xff` status bytes that make `@tonejs/midi` (`midi-file`) crash or drop notes.
 *
 * This module detects that exact corruption per `MTrk` chunk and restores valid status bytes
 * (also clamping velocities > 127 and keeping overflowed pitched tracks off GM drum channel 9),
 * while leaving valid Standard MIDI Files completely untouched.
 */

interface TrackChunk {
  /** Byte offset where track event data begins (immediately after the 8-byte `MTrk` header). */
  start: number;
  length: number;
}

interface ByteEdit {
  offset: number;
  value: number;
}

interface OverflowMatch {
  hi: number;
  lo: number;
  progSeen: boolean;
  notesSeen: number;
  onCount: number;
  paired: number;
  unclosed: number;
  highBitVels: number;
  edits: ByteEdit[];
}

interface StandardInspection {
  ok: boolean;
  hasNotes: boolean;
  /** First channel voice event is Channel Aftertouch (`0xdn`) with no Program Change (`hi = 0x10`). */
  channelAftertouchLead: boolean;
  /** Track has channel voice events (e.g. CC/PolyAT/Aftertouch) and zero notes (`hi = 0x20`/`0x40`/`0x50`). */
  voiceWithoutNotes: boolean;
  /** Desynchronised `0xcn`/`0xdn` storm (`hi = 0x40`/`0x50`) with almost no paired notes. */
  statusStorm: boolean;
}

const COMMON_META_TYPES = new Set([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x06, 0x07, 0x20, 0x21, 0x51, 0x54, 0x58, 0x59, 0x7f,
]);

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readVarInt(bytes: Uint8Array, pos: number): { value: number; next: number } | null {
  let value = 0;
  for (let count = 0; count < 4 && pos < bytes.length; count++) {
    const byte = bytes[pos++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: pos };
  }
  return null;
}

function readTrackChunks(bytes: Uint8Array): TrackChunk[] | null {
  if (bytes.length < 14) return null;
  // Must start with "MThd".
  if (bytes[0] !== 0x4d || bytes[1] !== 0x54 || bytes[2] !== 0x68 || bytes[3] !== 0x64) return null;
  const headerLen = readUint32BE(bytes, 4);
  let pos = 8 + headerLen;
  if (pos > bytes.length) return null;
  const chunks: TrackChunk[] = [];
  while (pos + 8 <= bytes.length) {
    const isMTrk =
      bytes[pos] === 0x4d &&
      bytes[pos + 1] === 0x54 &&
      bytes[pos + 2] === 0x72 &&
      bytes[pos + 3] === 0x6b;
    const length = readUint32BE(bytes, pos + 4);
    const start = pos + 8;
    if (start + length > bytes.length) break;
    if (isMTrk) chunks.push({ start, length });
    pos = start + length;
  }
  return chunks;
}

/**
 * Inspects a single `MTrk` chunk under strict standard MIDI rules to spot tracks that either
 * fail standard parsing or show the unmistakable signature of unmasked channel overflow.
 */
function inspectStandardTrack(trk: Uint8Array): StandardInspection {
  let q = 0;
  let lastStatus: number | null = null;
  let eot = false;
  let firstVoiceType: number | null = null;
  let progChanges = 0;
  let chAftertouches = 0;
  let ccOrPoly = 0;
  let noteEvents = 0;
  let onCount = 0;
  let paired = 0;
  const open = new Int32Array(128);

  const fail = (): StandardInspection => ({
    ok: false,
    hasNotes: false,
    channelAftertouchLead: false,
    voiceWithoutNotes: false,
    statusStorm: false,
  });

  while (q < trk.length) {
    const delta = readVarInt(trk, q);
    if (!delta || delta.next >= trk.length) return fail();
    q = delta.next;

    let status = trk[q];
    if ((status & 0xf0) === 0xf0) {
      q++;
      if (status === 0xff) {
        if (q >= trk.length) return fail();
        const metaType = trk[q++];
        const len = readVarInt(trk, q);
        if (!len || len.next + len.value > trk.length) return fail();
        if (metaType === 0x2f) eot = true;
        q = len.next + len.value;
      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVarInt(trk, q);
        if (!len || len.next + len.value > trk.length) return fail();
        q = len.next + len.value;
      } else {
        return fail();
      }
      continue;
    }

    let data1: number;
    if ((status & 0x80) === 0) {
      if (lastStatus === null) return fail();
      data1 = status;
      status = lastStatus;
      q++;
    } else {
      lastStatus = status;
      q++;
      if (q >= trk.length) return fail();
      data1 = trk[q++];
      if ((data1 & 0x80) !== 0) return fail();
    }

    const type = status & 0xf0;
    if (firstVoiceType === null) firstVoiceType = type;

    if (type === 0xc0) {
      progChanges++;
    } else if (type === 0xd0) {
      chAftertouches++;
    } else {
      if (q >= trk.length) return fail();
      const data2 = trk[q++];
      // Velocities > 127 occasionally occur in note events, but non-note data2 must be < 0x80.
      if (type !== 0x80 && type !== 0x90 && (data2 & 0x80) !== 0) return fail();
      if (type === 0x80 || type === 0x90) {
        noteEvents++;
        if (type === 0x90 && data2 > 0) {
          onCount++;
          open[data1]++;
        } else if (open[data1] > 0) {
          open[data1]--;
          paired++;
        }
      } else if (type === 0xa0 || type === 0xb0) {
        ccOrPoly++;
      }
    }
  }

  const statusStorm = progChanges + chAftertouches >= 16 && paired * 4 < progChanges + chAftertouches;
  return {
    ok: eot,
    hasNotes: noteEvents > 0,
    channelAftertouchLead: firstVoiceType === 0xd0 && progChanges === 0 && noteEvents > 0,
    voiceWithoutNotes: noteEvents === 0 && (ccOrPoly > 0 || chAftertouches > 0),
    statusStorm: statusStorm && onCount <= progChanges + chAftertouches,
  };
}

/**
 * Attempts to decode `trk` assuming every channel voice status byte was written as
 * `(base | hi | lo) & 0xff` with `hi ∈ {0x10..0x70}` and `lo ∈ {0..15}`.
 */
function matchOverflowTrack(
  trk: Uint8Array,
  hi: number,
  lo: number,
  allowProgramChange: boolean,
): OverflowMatch | null {
  const sProg = 0xc0 | hi | lo;
  const sOn = 0x90 | hi | lo;
  const sOff = 0x80 | hi | lo;
  const sCC = 0xb0 | hi | lo;
  const sPB = 0xe0 | hi | lo;
  // Never map an overflowed pitched channel (`ch >= 16`, e.g. ch 25, 41, 73) onto GM drum channel 9.
  const targetCh = lo === 9 ? 0 : lo;

  const edits: ByteEdit[] = [];
  const open = new Int32Array(128);
  let q = 0;
  let progSeen = false;
  let notesSeen = 0;
  let onCount = 0;
  let paired = 0;
  let highBitVels = 0;
  let eot = false;

  while (q < trk.length) {
    const delta = readVarInt(trk, q);
    if (!delta || delta.next >= trk.length) return null;
    q = delta.next;

    const statusPos = q;
    const b0 = trk[q];

    if (b0 === 0xff) {
      if (q + 1 >= trk.length) return null;
      const metaType = trk[q + 1];
      if (metaType === 0x2f && q + 2 < trk.length && trk[q + 2] === 0x00 && q + 3 === trk.length) {
        eot = true;
        q += 3;
        continue;
      }
      const len = readVarInt(trk, q + 2);
      // When `ch = 0x3f` (63) or `0x7f` (127), `0xc0 | ch` collides with `0xff` (meta prefix).
      if (sProg === 0xff && allowProgramChange && !progSeen && notesSeen === 0) {
        if (len && len.next + len.value <= trk.length - 3 && COMMON_META_TYPES.has(metaType)) {
          q = len.next + len.value;
          continue;
        }
        if ((metaType & 0x80) !== 0) return null;
        edits.push({ offset: statusPos, value: 0xc0 | targetCh });
        progSeen = true;
        q += 2;
        continue;
      }
      if (!len || len.next + len.value > trk.length) return null;
      q = len.next + len.value;
      continue;
    }

    if (allowProgramChange && !progSeen && notesSeen === 0 && b0 === sProg) {
      if (q + 1 >= trk.length || (trk[q + 1] & 0x80) !== 0) return null;
      edits.push({ offset: statusPos, value: 0xc0 | targetCh });
      progSeen = true;
      q += 2;
      continue;
    }

    if (b0 === sOn || b0 === sOff) {
      if (q + 2 >= trk.length || (trk[q + 1] & 0x80) !== 0) return null;
      const pitch = trk[q + 1];
      const vel = trk[q + 2];
      if (vel > 127) {
        highBitVels++;
        edits.push({ offset: q + 2, value: 127 });
      }
      const isOn = sOn !== sOff ? b0 === sOn && vel > 0 : vel > 0;
      edits.push({ offset: statusPos, value: (isOn ? 0x90 : 0x80) | targetCh });
      if (isOn) {
        open[pitch]++;
        onCount++;
      } else if (open[pitch] > 0) {
        open[pitch]--;
        paired++;
      }
      notesSeen++;
      q += 3;
      continue;
    }

    if (b0 === sCC || b0 === sPB) {
      if (q + 2 >= trk.length || (trk[q + 1] & 0x80) !== 0 || (trk[q + 2] & 0x80) !== 0) return null;
      edits.push({ offset: statusPos, value: (b0 === sCC ? 0xb0 : 0xe0) | targetCh });
      q += 3;
      continue;
    }

    return null;
  }

  if (!eot || notesSeen === 0) return null;
  let unclosed = 0;
  for (let i = 0; i < 128; i++) unclosed += open[i];
  return { hi, lo, progSeen, notesSeen, onCount, paired, unclosed, highBitVels, edits };
}

function bestOverflowMatch(trk: Uint8Array): OverflowMatch | null {
  let best: OverflowMatch | null = null;
  const better = (candidate: OverflowMatch, current: OverflowMatch): boolean => {
    if (candidate.unclosed !== current.unclosed) return candidate.unclosed < current.unclosed;
    if (candidate.highBitVels !== current.highBitVels) return candidate.highBitVels < current.highBitVels;
    if (candidate.progSeen !== current.progSeen) return candidate.progSeen;
    return candidate.paired > current.paired;
  };
  for (let hi = 0x10; hi <= 0x70; hi += 0x10) {
    for (let lo = 0; lo < 16; lo++) {
      for (const allowProg of [true, false]) {
        const match = matchOverflowTrack(trk, hi, lo, allowProg);
        if (match && (!best || better(match, best))) best = match;
      }
    }
  }
  return best;
}

/**
 * Repairs a Standard MIDI File whose track channel numbers overflowed past 15 into the
 * status-byte high nibble. Returns a repaired copy of the bytes, or `null` if the file
 * does not exhibit channel-overflow corruption.
 */
export function repairMidiChannelOverflow(
  bytes: Uint8Array,
  options: { parseFailed?: boolean } = {},
): Uint8Array | null {
  const chunks = readTrackChunks(bytes);
  if (!chunks || chunks.length === 0) return null;

  const { parseFailed = false } = options;
  // Fast path: a valid file with <= 15 tracks cannot have sequential >16-channel overflow.
  if (!parseFailed && chunks.length <= 15) return null;

  const candidates: { chunk: TrackChunk; standard: StandardInspection; match: OverflowMatch }[] = [];
  let hardCorrupt = 0;
  let aftertouchLeadMatches = 0;

  for (const chunk of chunks) {
    const trk = bytes.subarray(chunk.start, chunk.start + chunk.length);
    const standard = inspectStandardTrack(trk);
    const suspicious = !standard.ok || standard.channelAftertouchLead || standard.voiceWithoutNotes || standard.statusStorm;
    if (!suspicious) continue;
    const match = bestOverflowMatch(trk);
    if (!match) continue;
    if (!standard.ok || standard.voiceWithoutNotes || standard.statusStorm) hardCorrupt++;
    else if (standard.channelAftertouchLead && match.hi === 0x10) aftertouchLeadMatches++;
    candidates.push({ chunk, standard, match });
  }

  if (candidates.length === 0) return null;

  // Require strong whole-file confirmation before modifying bytes that parsed without throwing.
  const confirmed =
    parseFailed ||
    hardCorrupt >= 2 ||
    (chunks.length > 15 && hardCorrupt >= 1 && aftertouchLeadMatches >= 1) ||
    (chunks.length > 15 && aftertouchLeadMatches >= 2);
  if (!confirmed) return null;

  const repaired = new Uint8Array(bytes);
  for (const { chunk, match } of candidates) {
    for (const edit of match.edits) {
      repaired[chunk.start + edit.offset] = edit.value;
    }
  }
  return repaired;
}

/**
 * Parses a Standard MIDI File with `@tonejs/midi`, repairing channel-overflow status bytes
 * first when the file either fails to parse or contains silently corrupted tracks past channel 15.
 */
export function parseMidi(input: ArrayBuffer | Uint8Array): Midi {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  try {
    const parsed = new Midi(bytes);
    const repaired = repairMidiChannelOverflow(bytes, { parseFailed: false });
    return repaired ? new Midi(repaired) : parsed;
  } catch (error) {
    const repaired = repairMidiChannelOverflow(bytes, { parseFailed: true });
    if (repaired) return new Midi(repaired);
    throw error;
  }
}

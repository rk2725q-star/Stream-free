export interface MkvAudioTrackInfo {
  trackNumber: number;
  language: string;
  label: string;
  codec: string;
  isDefault: boolean;
}

interface EbmlElementHeader {
  id: number;
  size: number;
  dataStart: number;
  end: number;
  headerStart: number;
  sizeVintBytes: number;
}

interface ParsedTrackEntry {
  start: number;
  end: number;
  trackNumber: number;
  trackType: number;
  language: string;
  codecId: string;
  name: string;
  flagDefault: boolean;
  hasFlagDefaultElement: boolean;
}

const LANGUAGE_LABELS: Record<string, string> = {
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  hin: 'Hindi',
  hi: 'Hindi',
  mal: 'Malayalam',
  ml: 'Malayalam',
  kan: 'Kannada',
  kn: 'Kannada',
  eng: 'English',
  en: 'English',
  kor: 'Korean',
  ko: 'Korean',
  jpn: 'Japanese',
  ja: 'Japanese',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pt: 'Portuguese',
  rus: 'Russian',
  ru: 'Russian',
  ara: 'Arabic',
  ar: 'Arabic',
  mar: 'Marathi',
  mr: 'Marathi',
  ben: 'Bengali',
  bn: 'Bengali',
  pan: 'Punjabi',
  pa: 'Punjabi',
  guj: 'Gujarati',
  gu: 'Gujarati',
  und: 'Audio',
};

const CODEC_LABELS: Record<string, string> = {
  A_EAC3: 'DD+ 5.1',
  A_AC3: 'DD 5.1',
  A_AAC: 'AAC',
  'A_AAC/MPEG4/LC': 'AAC',
  'A_AAC/MPEG4/MAIN': 'AAC',
  'A_AAC/MPEG4/SSR': 'AAC',
  'A_AAC/MPEG4/LTP': 'AAC',
  A_DTS: 'DTS',
  'A_DTS/EXPRESS': 'DTS',
  A_TRUEHD: 'TrueHD',
  A_OPUS: 'Opus',
  A_VORBIS: 'Vorbis',
  A_FLAC: 'FLAC',
  A_MPEG: 'MP3',
  'A_MPEG/L3': 'MP3',
};

function readEbmlVint(
  buf: Uint8Array,
  offset: number,
  isElementId: boolean,
): { value: number; length: number } | null {
  if (offset < 0 || offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > buf.length) return null;

  let value = isElementId ? first : first & (mask - 1);
  let allOnes = !isElementId && value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = buf[offset + i];
    value = value * 256 + byte;
    if (!isElementId && byte !== 0xff) {
      allOnes = false;
    }
  }

  if (!isElementId && allOnes) {
    return { value: -1, length };
  }
  return { value, length };
}

function readElementHeader(buf: Uint8Array, offset: number): EbmlElementHeader | null {
  const idVint = readEbmlVint(buf, offset, true);
  if (!idVint) return null;
  const sizeOffset = offset + idVint.length;
  const sizeVint = readEbmlVint(buf, sizeOffset, false);
  if (!sizeVint) return null;
  const dataStart = sizeOffset + sizeVint.length;
  const end = sizeVint.value < 0 ? buf.length : dataStart + sizeVint.value;
  return {
    id: idVint.value,
    size: sizeVint.value,
    dataStart,
    end,
    headerStart: offset,
    sizeVintBytes: sizeVint.length,
  };
}

function encodeEbmlSizeVint(size: number, minWidth = 1): Buffer {
  let width = Math.max(1, minWidth);
  while (width < 8) {
    const maxVal = Math.pow(2, 7 * width) - 2;
    if (size <= maxVal) break;
    width += 1;
  }
  const out = Buffer.alloc(width);
  let remaining = size;
  for (let i = width - 1; i >= 0; i -= 1) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  out[0] |= 1 << (8 - width);
  return out;
}

function readUint(buf: Uint8Array, start: number, end: number): number {
  let val = 0;
  for (let i = start; i < end && i < buf.length; i += 1) {
    val = val * 256 + buf[i];
  }
  return val;
}

function readUtf8(buf: Uint8Array, start: number, end: number): string {
  const slice = buf.subarray(start, Math.min(end, buf.length));
  return Buffer.from(slice).toString('utf8').replace(/\0+$/g, '').trim();
}

function formatLanguageLabel(langCode: string, trackName: string, codecLabel: string, idx: number): string {
  const cleanCode = langCode.toLowerCase().trim();
  const baseLang =
    LANGUAGE_LABELS[cleanCode] ||
    (cleanCode && cleanCode !== 'und'
      ? cleanCode.toUpperCase()
      : `Audio ${idx + 1}`);

  const cleanName = trackName.trim();
  const isSiteWatermark = /^(www\.|https?:\/\/|t\.me\/|@)/i.test(cleanName);
  if (cleanName && !isSiteWatermark && cleanName.length <= 32) {
    return cleanName.toLowerCase().includes(baseLang.toLowerCase())
      ? cleanName
      : `${baseLang} · ${cleanName}`;
  }

  return codecLabel ? `${baseLang} (${codecLabel})` : baseLang;
}

function parseTrackEntry(buf: Uint8Array, start: number, end: number): ParsedTrackEntry | null {
  let pos = start;
  const bound = Math.min(end, buf.length);
  let trackNumber = -1;
  let trackType = 0;
  let language = '';
  let languageIetf = '';
  let codecId = '';
  let name = '';
  let flagDefault = true; // Matroska spec default is 1 if FlagDefault is omitted
  let hasFlagDefaultElement = false;

  while (pos < bound) {
    const child = readElementHeader(buf, pos);
    if (!child || child.end > bound || child.end <= pos) break;

    switch (child.id) {
      case 0xd7:
        trackNumber = readUint(buf, child.dataStart, child.end);
        break;
      case 0x83:
        trackType = readUint(buf, child.dataStart, child.end);
        break;
      case 0x88:
        hasFlagDefaultElement = true;
        flagDefault = readUint(buf, child.dataStart, child.end) !== 0;
        break;
      case 0x22b59c:
        language = readUtf8(buf, child.dataStart, child.end);
        break;
      case 0x22b59d:
        languageIetf = readUtf8(buf, child.dataStart, child.end);
        break;
      case 0x86:
        codecId = readUtf8(buf, child.dataStart, child.end);
        break;
      case 0x536e:
        name = readUtf8(buf, child.dataStart, child.end);
        break;
      default:
        break;
    }

    pos = child.end;
  }

  if (trackNumber < 0) return null;
  return {
    start,
    end: bound,
    trackNumber,
    trackType,
    language: language || languageIetf || 'und',
    codecId,
    name,
    flagDefault,
    hasFlagDefaultElement,
  };
}

interface LocatedTracksSection {
  tracksHeader: EbmlElementHeader;
  voidAfterTracks: EbmlElementHeader | null;
  entries: ParsedTrackEntry[];
  entrySpans: Array<{ entry: ParsedTrackEntry; rawEntry: Buffer }>;
}

function locateTracksSection(buf: Uint8Array): LocatedTracksSection | null {
  if (buf.length < 32) return null;
  // EBML Header magic 0x1A45DFA3
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return null;
  }

  const ebmlHeader = readElementHeader(buf, 0);
  if (!ebmlHeader || ebmlHeader.end >= buf.length) return null;

  const segment = readElementHeader(buf, ebmlHeader.end);
  if (!segment || segment.id !== 0x18538067) return null;

  let pos = segment.dataStart;
  const scanLimit = Math.min(segment.end, buf.length);

  while (pos < scanLimit) {
    const elem = readElementHeader(buf, pos);
    if (!elem || elem.end <= pos) break;
    // Stop before video Clusters
    if (elem.id === 0x1f43b675) break;

    if (elem.id === 0x1654ae6b) {
      if (elem.end > buf.length) return null;
      const voidCandidate = elem.end < scanLimit ? readElementHeader(buf, elem.end) : null;
      const voidAfterTracks =
        voidCandidate && voidCandidate.id === 0xec && voidCandidate.end <= buf.length
          ? voidCandidate
          : null;

      const entries: ParsedTrackEntry[] = [];
      const entrySpans: Array<{ entry: ParsedTrackEntry; rawEntry: Buffer }> = [];
      let tp = elem.dataStart;
      while (tp < elem.end) {
        const entryElem = readElementHeader(buf, tp);
        if (!entryElem || entryElem.end > elem.end || entryElem.end <= tp) break;
        if (entryElem.id === 0xae) {
          const parsed = parseTrackEntry(buf, entryElem.dataStart, entryElem.end);
          if (parsed) {
            entries.push(parsed);
            entrySpans.push({
              entry: parsed,
              rawEntry: Buffer.from(buf.subarray(entryElem.headerStart, entryElem.end)),
            });
          }
        }
        tp = entryElem.end;
      }

      return {
        tracksHeader: elem,
        voidAfterTracks,
        entries,
        entrySpans,
      };
    }

    if (elem.end > buf.length) break;
    pos = elem.end;
  }

  return null;
}

export function isEbmlStream(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
}

export function getMkvPatchWindowEnd(buf: Uint8Array): number | null {
  const located = locateTracksSection(buf);
  if (!located) return null;
  return located.voidAfterTracks ? located.voidAfterTracks.end : located.tracksHeader.end;
}

export function parseMkvAudioTracks(buf: Uint8Array): MkvAudioTrackInfo[] {
  const located = locateTracksSection(buf);
  if (!located) return [];

  const audioEntries = located.entries.filter((e) => e.trackType === 2);
  let sawDefault = false;

  return audioEntries.map((entry, idx) => {
    const codecLabel =
      CODEC_LABELS[entry.codecId.toUpperCase()] ||
      entry.codecId.replace(/^A_/, '').split('/')[0] ||
      'Audio';
    const isDefault = !sawDefault && entry.flagDefault;
    if (isDefault) sawDefault = true;

    return {
      trackNumber: entry.trackNumber,
      language: entry.language || 'und',
      label: formatLanguageLabel(entry.language, entry.name, codecLabel, idx),
      codec: codecLabel,
      isDefault,
    };
  });
}

function rebuildTrackEntryWithFlagDefault(rawEntry: Buffer, isDefault: boolean): Buffer {
  const outer = readElementHeader(rawEntry, 0);
  if (!outer || outer.id !== 0xae) return rawEntry;

  const chunks: Buffer[] = [];
  let pos = outer.dataStart;
  let replaced = false;

  while (pos < outer.end) {
    const child = readElementHeader(rawEntry, pos);
    if (!child || child.end > outer.end || child.end <= pos) {
      chunks.push(Buffer.from(rawEntry.subarray(pos, outer.end)));
      break;
    }
    if (child.id === 0x88) {
      chunks.push(Buffer.from([0x88, 0x81, isDefault ? 0x01 : 0x00]));
      replaced = true;
    } else {
      chunks.push(Buffer.from(rawEntry.subarray(child.headerStart, child.end)));
    }
    pos = child.end;
  }

  if (!replaced) {
    chunks.push(Buffer.from([0x88, 0x81, isDefault ? 0x01 : 0x00]));
  }

  const payload = Buffer.concat(chunks);
  const sizeVint = encodeEbmlSizeVint(payload.length, outer.sizeVintBytes);
  return Buffer.concat([Buffer.from([0xae]), sizeVint, payload]);
}

/**
 * Patches the Matroska Tracks section in-place inside a Segment header buffer so
 * `targetTrackNumber` becomes the primary default audio track (both first audio
 * entry AND FlagDefault=1) while keeping every downstream Cluster/Cues byte offset
 * 100% identical by absorbing header size delta in the adjacent EbmlVoid element.
 */
export function patchMkvDefaultAudioTrack(
  buf: Uint8Array,
  targetTrackNumber: number,
): { patched: Buffer; patchWindowEnd: number } | null {
  const located = locateTracksSection(buf);
  if (!located) return null;

  const { tracksHeader, voidAfterTracks, entrySpans } = located;
  const audioIndices: number[] = [];
  let targetFound = false;

  entrySpans.forEach((span, idx) => {
    if (span.entry.trackType === 2) {
      audioIndices.push(idx);
      if (span.entry.trackNumber === targetTrackNumber) {
        targetFound = true;
      }
    }
  });

  if (!targetFound || audioIndices.length <= 1) {
    return null;
  }

  // Reorder audio entries in their slots so the selected track appears first among audio tracks
  const audioSpans = audioIndices.map((idx) => entrySpans[idx]);
  const selectedSpan = audioSpans.find((s) => s.entry.trackNumber === targetTrackNumber)!;
  const orderedAudioSpans = [
    selectedSpan,
    ...audioSpans.filter((s) => s.entry.trackNumber !== targetTrackNumber),
  ];

  // Attempt FlagDefault=1/0 rewrite using adjacent EbmlVoid padding first
  if (voidAfterTracks) {
    const newSpansWithFlags = [...entrySpans];
    audioIndices.forEach((slotIdx, orderIdx) => {
      const span = orderedAudioSpans[orderIdx];
      const rebuilt = rebuildTrackEntryWithFlagDefault(
        span.rawEntry,
        span.entry.trackNumber === targetTrackNumber,
      );
      newSpansWithFlags[slotIdx] = { ...span, rawEntry: rebuilt };
    });

    const newTracksPayload = Buffer.concat(newSpansWithFlags.map((s) => s.rawEntry));
    const newTracksSizeVint = encodeEbmlSizeVint(
      newTracksPayload.length,
      tracksHeader.sizeVintBytes,
    );
    const tracksIdBuf = Buffer.from(
      buf.subarray(tracksHeader.headerStart, tracksHeader.headerStart + 4),
    );
    const newTracksTotal = tracksIdBuf.length + newTracksSizeVint.length + newTracksPayload.length;

    const totalBudget = voidAfterTracks.end - tracksHeader.headerStart;
    const remainingForVoid = totalBudget - newTracksTotal;

    // Need at least 2 bytes for a minimal EbmlVoid (0xEC + 1-byte VINT size) or exact 0 bytes
    if (remainingForVoid === 0 || remainingForVoid >= 2) {
      let voidChunk = Buffer.alloc(0);
      if (remainingForVoid > 0) {
        // Compute void size VINT width so (1 + width + voidPayloadLen) === remainingForVoid
        let voidVintWidth = 1;
        let voidPayloadLen = remainingForVoid - 1 - voidVintWidth;
        while (voidVintWidth < 8) {
          const candidateVint = encodeEbmlSizeVint(Math.max(0, voidPayloadLen));
          if (candidateVint.length === voidVintWidth) break;
          voidVintWidth = candidateVint.length;
          voidPayloadLen = remainingForVoid - 1 - voidVintWidth;
        }
        if (voidPayloadLen >= 0) {
          const voidVint = encodeEbmlSizeVint(voidPayloadLen, voidVintWidth);
          voidChunk = Buffer.concat([
            Buffer.from([0xec]),
            voidVint,
            Buffer.alloc(voidPayloadLen, 0),
          ]);
        }
      }

      const replacement = Buffer.concat([
        tracksIdBuf,
        newTracksSizeVint,
        newTracksPayload,
        voidChunk,
      ]);
      if (replacement.length === totalBudget) {
        const out = Buffer.from(buf);
        replacement.copy(out, tracksHeader.headerStart);
        return { patched: out, patchWindowEnd: voidAfterTracks.end };
      }
    }
  }

  // Fallback without EbmlVoid: reorder audio TrackEntries cleanly with zero byte delta
  const reorderedSpans = [...entrySpans];
  audioIndices.forEach((slotIdx, orderIdx) => {
    reorderedSpans[slotIdx] = orderedAudioSpans[orderIdx];
  });
  const payload = Buffer.concat(reorderedSpans.map((s) => s.rawEntry));
  if (payload.length === tracksHeader.size) {
    const out = Buffer.from(buf);
    payload.copy(out, tracksHeader.dataStart);
    return { patched: out, patchWindowEnd: tracksHeader.end };
  }

  return null;
}

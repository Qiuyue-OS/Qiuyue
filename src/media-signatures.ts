export const APP_MEDIA_AUDIO_EXTS = new Set(['mp3', 'ogg', 'wav', 'flac']);

export function localImageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

export function detectVerifiedAudioMime(data: Buffer, ext: string): string | undefined {
  if (!data.byteLength || !APP_MEDIA_AUDIO_EXTS.has(ext)) return;
  const header = data.toString('latin1', 0, Math.min(12, data.byteLength));
  if (ext === 'wav' && data.byteLength >= 12 && header.startsWith('RIFF') && header.endsWith('WAVE')) return 'audio/wav';
  if (ext === 'ogg' && header.startsWith('OggS')) return 'audio/ogg';
  if (ext === 'flac' && header.startsWith('fLaC')) return 'audio/flac';
  if (ext === 'mp3' && (header.startsWith('ID3') || (data.byteLength >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0))) {
    return 'audio/mpeg';
  }
  return undefined;
}

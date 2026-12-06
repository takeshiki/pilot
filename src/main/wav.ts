import { SAMPLE_RATE } from './phrase-segmenter.js';

const BYTES_PER_SAMPLE = 2;
export const WAV_HEADER_BYTES = 44;

// 16-bit PCM mono header for a data chunk of the given size
export function encodeWavHeader(dataByteLength: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataByteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataByteLength, 40);
  return header;
}

export function encodePcm16(samples: Float32Array): Buffer {
  const pcm = Buffer.alloc(samples.length * BYTES_PER_SAMPLE);
  for (let index = 0; index < samples.length; index += 1) {
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[index])) * 0x7fff), index * BYTES_PER_SAMPLE);
  }
  return pcm;
}

export function encodeWav(samples: Float32Array): Buffer {
  const pcm = encodePcm16(samples);
  return Buffer.concat([encodeWavHeader(pcm.length), pcm]);
}

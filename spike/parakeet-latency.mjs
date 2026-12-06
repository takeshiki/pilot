import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
const modelDir = join(homedir(), '.local/share/parakeet-v3-int8');
const wavPaths = process.argv.slice(2);
const provider = process.env.PROVIDER ?? 'cpu';

let startedAt = performance.now();
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: join(modelDir, 'encoder.int8.onnx'),
      decoder: join(modelDir, 'decoder.int8.onnx'),
      joiner: join(modelDir, 'joiner.int8.onnx'),
    },
    tokens: join(modelDir, 'tokens.txt'),
    modelType: 'nemo_transducer',
    numThreads: 4,
    provider,
  },
});
console.log(`provider ${provider}, model load ${Math.round(performance.now() - startedAt)} ms`);

for (const wavPath of wavPaths) {
  const wave = sherpa.readWave(wavPath);
  for (const run of [1, 2]) {
    startedAt = performance.now();
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: wave.sampleRate, samples: wave.samples });
    recognizer.decode(stream);
    const { text } = recognizer.getResult(stream);
    console.log(`${wavPath} run ${run}: ${Math.round(performance.now() - startedAt)} ms`);
    if (run === 1) console.log(`  ${text}`);
  }
}

import type { ChronicleJob, ChronicleReply } from './chronicle-process.js';
import { LifeReader, type ChronicleConfig } from './reader.js';

let config: ChronicleConfig = {};
const reader = new LifeReader(process.argv[2]!, () => config);
process.on('message', (job: ChronicleJob) => {
  config = job.config;
  const { read } = job;
  let reply: ChronicleReply;
  try {
    reply = { data: 'limit' in read ? reader.chronicleDays(read.limit)
      : read.preview ? reader.chroniclePreview(read.options) : reader.chronicle(read.options) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : 'Chronicle read failed.' };
  }
  process.send?.(reply);
});

import { loadConfig } from './config.mjs';
import { NO_TEXT_CODE, syncResumes } from './resume-sync.mjs';

const configIndex = process.argv.indexOf('--config');
const configPath = configIndex >= 0 && process.argv[configIndex + 1] ? process.argv[configIndex + 1] : 'config.json';
try {
  const result = await syncResumes(await loadConfig(configPath));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // A scanned resume is the owner's to fix: one sentence, no stack.
  if (error?.code !== NO_TEXT_CODE) throw error;
  console.error(error.message);
  process.exitCode = 1;
}

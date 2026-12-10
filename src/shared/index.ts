// What other folders import from shared/.
export { type Args, clamp, optionalString, str } from './args.js';
export { writeFileAtomic } from './atomicWrite.js';
export { ORCHESTRATOR_LABEL, slugify } from './ids.js';
export { withProjectLock } from './lock.js';
export { defaultHome, expandHome, readTextFile } from './paths.js';
export { sleep } from './sleep.js';
export { countSpawns, recordSpawn, type SpawnCounts } from './spawns.js';

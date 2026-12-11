// What other folders import from agents/.
export { default as AgentLauncher } from './AgentLauncher.js';
export { cancelScheduledSwitch, default as ModelSwitcher, scheduledSwitches } from './ModelSwitcher.js';
export { type FanoutEntry, type FanoutResult, launchFanout, type TaskSendOutcome } from './fanout.js';
export { postOpencodeSynthetic } from './opencodeApi.js';
export { orchestratorAgent } from './agentKind.js';
export { checkClaimedPane, checkOpencodeTab, opencodeSessionIdOf, resolveOpencodeCaller, type TabCheck } from './opencodeCaller.js';
export { nameOrchestrator } from './orchestratorName.js';

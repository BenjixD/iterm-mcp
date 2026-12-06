import type { CreateRemoteGateway } from './contracts.js';

/** Remote A2A agents as assignees. Stub until a2a-client implements it (docs/a2a-phase2.md, section 4). */
export const createRemoteGateway: CreateRemoteGateway = () => {
  const unsupported = async () => { throw new Error('UnsupportedOperationError: remote members are not implemented yet'); };
  return {
    send: unsupported,
    reply: unsupported,
    cancel: unsupported,
    refreshCard: unsupported,
    resume: async () => {},
    following: () => 0,
    stop: async () => {},
  };
};

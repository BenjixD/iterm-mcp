import { A2A_PROTOCOL_VERSION, AgentCard, JSONRPC_BINDING } from '../A2ATypes.js';
import { memberHttpUrl } from './contracts.js';

/**
 * The Agent Card the daemon serves for a member (docs/a2a-phase2.md, sections
 * 1 and 2): the stored card with the JSON-RPC interface as its only
 * interface, at the daemon's current address, streaming on, and the bearer
 * scheme every request needs.
 */
export function servedCard(stored: AgentCard, port: number, projectId: string, label: string): AgentCard {
  return {
    ...stored,
    supportedInterfaces: [
      { url: memberHttpUrl(port, projectId, label), protocolBinding: JSONRPC_BINDING, protocolVersion: A2A_PROTOCOL_VERSION },
    ],
    capabilities: { ...stored.capabilities, streaming: true, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
}

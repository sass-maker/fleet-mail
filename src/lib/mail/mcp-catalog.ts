import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, Tool } from '@modelcontextprotocol/sdk/types.js';

// Group only tools with the same effect. Reading a thread can mark it read.
// New messages and replies have distinct recipient and confirmation rules.
const groups = [
	{
		name: 'browse_mail',
		description: 'Check mailbox identity, find conversations, or list labels or attachments.',
		operations: ['whoami', 'list_accounts', 'list_addresses', 'list_threads', 'search_mail', 'list_labels', 'list_attachments'],
		annotations: { readOnlyHint: true, destructiveHint: false }
	},
	{
		name: 'organize_thread',
		description: 'Change conversation flags or replace labels only when explicitly requested.',
		operations: ['update_thread', 'set_thread_labels'],
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	}
];

function catalog(tools: Tool[]): Tool[] {
	const remaining = new Map(tools.map((tool) => [tool.name, tool]));
	const published: Tool[] = [];
	for (const group of groups) {
		const properties: Record<string, object> = {};
		for (const name of group.operations) {
			const tool = remaining.get(name);
			if (!tool) continue;
			remaining.delete(name);
			properties[name] = { ...tool.inputSchema, description: tool.description };
		}
		if (Object.keys(properties).length === 0) continue;
		published.push({
			name: group.name,
			description: group.description + ' Supply exactly one named option containing its arguments.',
			annotations: group.annotations,
			inputSchema: { type: 'object', properties, minProperties: 1, maxProperties: 1, additionalProperties: false }
		});
	}
	return [...published, ...remaining.values()];
}

function resolveCall(message: JSONRPCMessage): JSONRPCMessage {
	if (!('method' in message) || message.method !== 'tools/call') return message;
	const params = message.params;
	const group = groups.find(({ name }) => name === params?.name);
	const args = params?.arguments;
	// Invalid choices stay unregistered and are rejected by the SDK.
	if (!group || !args || typeof args !== 'object' || Array.isArray(args)) return message;
	const keys = Object.keys(args);
	const operation = keys[0];
	if (keys.length !== 1 || !group.operations.includes(operation)) return message;
	const input = (args as Record<string, unknown>)[operation];
	if (!input || typeof input !== 'object' || Array.isArray(input)) return message;
	return { ...message, params: { ...params, name: operation, arguments: input } };
}

// Group the SDK's already scope-filtered listing, preserving the original
// registrations for schema validation, cached callers and authorization.
export class MailServer extends McpServer {
	override connect(transport: Transport) {
		const bridge: Transport = {
			start() {
				transport.onclose = bridge.onclose;
				transport.onerror = bridge.onerror;
				transport.onmessage = (message, extra) => bridge.onmessage?.(resolveCall(message), extra);
				return transport.start();
			},
			send(message, options) {
				if ('result' in message && Array.isArray(message.result.tools)) {
					const tools = catalog(message.result.tools);
					return transport.send({ ...message, result: { ...message.result, tools } }, options);
				}
				return transport.send(message, options);
			},
			close: () => transport.close(),
			get sessionId() { return transport.sessionId; }
		};
		return super.connect(bridge);
	}
}

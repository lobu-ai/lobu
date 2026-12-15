import {
	type ActionResult,
	type ConnectorDefinition,
	IntegrationConnector,
} from "@lobu/connector-sdk";

/**
 * One outbound destination: a fixed HTTPS URL that receives signed Standard
 * Webhooks requests. The URL and the signing secret are env credentials, so
 * they are stored as `secret://` refs and only the gateway's sender resolves
 * them. `deliver` is declared here for policy, approval and audit; the gateway
 * delivers it, so this connector never runs it.
 */
export default class OutboundWebhookConnector extends IntegrationConnector {
	readonly definition: ConnectorDefinition = {
		key: "outbound-webhook",
		kind: "integration",
		name: "Outbound webhook",
		description:
			"Send signed Standard Webhooks requests to one HTTPS URL when an Automation calls deliver.",
		version: "1.0.0",
		authSchema: {
			methods: [
				{
					type: "env_keys",
					scope: "connection",
					description:
						"The destination URL and the whsec_ secret its requests are signed with.",
					fields: [
						{
							key: "url",
							label: "Destination URL",
							description:
								"HTTPS URL every delivery is posted to. It cannot be changed per call.",
							example: "https://hooks.example.com/lobu",
							secret: true,
							required: true,
						},
						{
							key: "signing_secret",
							label: "Signing secret",
							description:
								"whsec_ followed by 24 to 64 base64-encoded bytes. The receiver verifies webhook-signature with it.",
							example: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
							secret: true,
							required: true,
						},
					],
				},
			],
		},
		actions: {
			deliver: {
				key: "deliver",
				name: "Deliver event",
				description:
					"Post a signed pointer to a workspace event to this connection's URL. The receiver reads the event back through Lobu with its own access.",
				kind: "write",
				delivery: "standard_webhook",
				annotations: { openWorldHint: true },
				inputSchema: {
					type: "object",
					required: ["event_id", "name"],
					additionalProperties: false,
					properties: {
						event_id: {
							type: "integer",
							minimum: 1,
							title: "Event",
							description: "Id of the workspace event the delivery points to.",
						},
						name: {
							type: "string",
							minLength: 1,
							maxLength: 128,
							title: "Name",
							description:
								"What happened, for the receiver to route on, e.g. relationship.linked.",
						},
					},
				},
				outputSchema: {
					type: "object",
					required: ["webhook_id", "attempts", "last_status", "outcome"],
					properties: {
						webhook_id: {
							type: "string",
							description: "The webhook-id header, the same on every attempt.",
						},
						attempts: { type: "integer", minimum: 0 },
						last_status: {
							type: ["integer", "null"],
							description: "HTTP status of the last attempt; null when none answered.",
						},
						outcome: {
							type: "string",
							enum: ["received", "rejected", "exhausted", "revoked"],
						},
						code: {
							type: "string",
							description: "Typed reason, present only when the delivery failed.",
							enum: [
								"destination_rejected",
								"delivery_exhausted",
								"destination_revoked",
								"payload_too_large",
								"egress_blocked",
							],
						},
					},
				},
			},
		},
	};

	async execute(): Promise<ActionResult> {
		throw new Error(
			"outbound-webhook deliver is sent by the gateway's Standard Webhooks sender, never by connector code.",
		);
	}
}

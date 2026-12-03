// IncidentRuntime — four stateless ticks driven by an injected Clock
// ingestEvent: normalize + write event, trigger incident rules
// tickIncidents: review due incidents through the decider (lease + CAS commit)
// tickTasks: run specialist tasks; drifted or lease-lost results are audit-only
// tickOutbox: flush pending action_receipts via ExecutionGateway
// The ANC-52 pipeline wiring (OperatorDecider, specialist registry, incident trigger) is the separate
// "@pactline/incident-runtime/pipeline" entry, so the kernel does not load LangChain.

export * from "./incident-runtime.js";
export * from "./event-propagation.js";
export * from "./ports.js";
export * from "./memory-stores.js";

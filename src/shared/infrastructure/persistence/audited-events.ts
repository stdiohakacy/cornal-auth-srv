/**
 * Domain event types that also get an audit copy (`audit.<type>`, routed to NATS). Modules
 * register their sensitive events in `onModuleInit`, in every role, like OutboxTopics.
 */
export class AuditedEvents {
  readonly #types = new Set<string>();

  register(...types: readonly string[]): void {
    for (const type of types) this.#types.add(type);
  }

  isAudited(type: string): boolean {
    return this.#types.has(type);
  }
}

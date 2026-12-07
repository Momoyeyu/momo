// Only statically imported, reviewed factories execute inside the harness.
// Source IDs in the host's permission snapshot select declarations, never code.
import { createQQExtension } from "./qq.ts";
import { sessionResults } from "./session-results.ts";
import { createDomainExtension } from "../extensions.ts";

const domain = new Map([["momo.qq", createQQExtension]]);
const readers = [sessionResults];

export function offerSessionReads(context) {
  const offers = new Map();
  for (const plugin of readers) {
    const schemas = plugin.offer(context);
    for (const schema of schemas) {
      if (offers.has(schema.function.name)) throw new Error("Duplicate session extension declaration");
      offers.set(schema.function.name, { id: plugin.id, create: plugin.create, schema });
    }
  }
  return offers;
}

export function factoryFor(id, readOffers) {
  for (const offer of readOffers.values()) if (offer.id === id) return offer.create;
  return domain.get(id) ?? createDomainExtension;
}

export function modelProjection(id) {
  return domain.has(id) || id.startsWith("momo.mod-settings.");
}

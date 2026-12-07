import { MAX_ROUTE_ENTRIES, UPSTREAM_ROUTES } from './pi-ai-catalog-source.js';

const routes = new Set(UPSTREAM_ROUTES);
const unavailable = () => Object.assign(new Error('cache-unavailable'), { code: 'cache-unavailable' });

// Bound the durable format independently of the runtime witness. The service
// projects every entry onto the exact installed wire before using or writing it.
function parse(value) {
  if (!routes.has(value?.route) || !Array.isArray(value.entries) || value.entries.length > MAX_ROUTE_ENTRIES) throw unavailable();
  const entries = [];
  for (const entry of value.entries) {
    if (entry?.provider !== value.route || typeof entry.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(entry.id)) throw unavailable();
    const json = JSON.stringify(entry);
    if (Buffer.byteLength(json) > 4096) throw unavailable();
    entries.push(JSON.parse(json));
  }
  return { route: value.route, entries };
}

export const UPSTREAM_CATALOG_DOMAIN_SPEC = Object.freeze({
  name: 'provider_quota_upstream_catalog',
  version: 1,
  tables: Object.freeze({ cache: Object.freeze({ valueSchema: Object.freeze({ parse }) }) }),
});

/** Optional, lazy DSH-owned storage. Never access profile files directly. */
export function createUpstreamCatalogCache(context) {
  let opening;
  let handle;
  let closed = false;
  let failed = false;
  let closing;
  const release = async () => {
    const domain = handle;
    handle = undefined;
    try { await domain?.close(); } catch { /* An uncertain handle is never reused. */ }
  };
  const open = async () => {
    if (closed || failed) return undefined;
    return opening ??= (async () => {
      try {
        const facility = context?.get('storageDomain');
        if (typeof facility?.open !== 'function') return undefined;
        handle = await facility.open(UPSTREAM_CATALOG_DOMAIN_SPEC);
        if (closed) { await release(); return undefined; }
        const table = handle.table('cache');
        if (typeof table?.get !== 'function' || typeof table.put !== 'function' || typeof handle.close !== 'function') throw unavailable();
        return table;
      } catch {
        failed = true;
        await release();
        return undefined;
      }
    })();
  };
  async function safely(operation) {
    const table = await open();
    if (!table || closed || failed) return undefined;
    try { return await operation(table); }
    catch {
      failed = true;
      await release();
      throw unavailable();
    }
  }
  return {
    read(route) {
      if (!routes.has(route)) return undefined;
      return safely(async table => {
        const value = await table.get(route);
        if (value === undefined) return undefined;
        const record = parse(value);
        if (record.route !== route) throw unavailable();
        return record.entries;
      });
    },
    write(route, entries) {
      const record = parse({ route, entries });
      return safely(table => table.put(route, record));
    },
    close() {
      closed = true;
      return closing ??= Promise.resolve(opening).then(release);
    },
  };
}

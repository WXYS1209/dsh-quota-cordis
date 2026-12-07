import { validateGatewaySyncConfig } from './gateway-sync.js';

const fault = () => Object.assign(new Error('config-unavailable'), { code: 'config-unavailable' });
const domainSpec = Object.freeze({
  name: 'provider_quota_opencode_go_catalog', version: 1,
  tables: Object.freeze({ state: Object.freeze({ valueSchema: Object.freeze({ parse: validateGatewaySyncConfig }) }) }),
});

// Use the Host's storage service for public models and their ownership ledger.
// A configEditor write to our own row could remount the plugin midway through sync.
export function createGatewaySyncStorage(ctx) {
  let opening;
  let handle;
  let closed = false;
  let closing;
  const table = () => {
    if (closed) throw fault();
    if (!opening) {
      const attempt = (async () => {
        const service = ctx.get('storageDomain');
        if (typeof service?.open !== 'function') throw fault();
        const opened = await service.open(domainSpec);
        try {
          if (closed) throw fault();
          const found = opened.table('state');
          if (typeof found?.get !== 'function' || typeof found.put !== 'function') throw fault();
          handle = opened;
          return found;
        } catch (cause) {
          try { await opened?.close?.(); } catch { /* Do not reuse a partial handle. */ }
          throw cause;
        }
      })();
      opening = attempt;
      // A first read can race storage activation or the previous fiber's
      // close. Retain a successful open, but let a later call retry a failure.
      void attempt.catch(() => { if (opening === attempt) opening = undefined; });
    }
    return opening;
  };
  return {
    async read() {
      try {
        const data = await (await table()).get('current');
        return data === undefined ? undefined : validateGatewaySyncConfig(data);
      } catch { return undefined; }
    },
    async write(value) {
      try { await (await table()).put('current', validateGatewaySyncConfig(value)); }
      catch { throw fault(); }
    },
    close() {
      closed = true;
      return closing ??= Promise.resolve(opening).catch(() => {}).then(() => handle?.close()).catch(() => {});
    },
  };
}

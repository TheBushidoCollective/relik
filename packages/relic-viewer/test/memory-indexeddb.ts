// This fake serializes transactions and clones records like IndexedDB. The
// existing browser proof exercises the same operations against native IndexedDB.
class MemoryRequest {
  result: unknown;
  onsuccess: (() => void) | null = null;
}

class MemoryTransaction {
  readonly pending: (() => void)[] = [];
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor(private readonly db: MemoryIndexedDB) {}

  objectStore(): {
    get: (key: string) => MemoryRequest;
    getAll: () => MemoryRequest;
    put: (value: { relicId: string }) => MemoryRequest;
    delete: (key: string) => MemoryRequest;
  } {
    const request = (operation: () => unknown): MemoryRequest => {
      const result = new MemoryRequest();
      this.pending.push(() => {
        result.result = operation();
        result.onsuccess?.();
      });
      return result;
    };
    return {
      get: (key) => request(() => structuredClone(this.db.rows.get(key))),
      getAll: () => request(() => structuredClone([...this.db.rows.values()])),
      put: (value) =>
        request(() => {
          this.db.rows.set(value.relicId, structuredClone(value));
          return value.relicId;
        }),
      delete: (key) =>
        request(() => {
          this.db.rows.delete(key);
          return undefined;
        }),
    };
  }

  run(): void {
    try {
      while (this.pending.length > 0) this.pending.shift()?.();
      this.oncomplete?.();
      const after = this.db.afterTransaction;
      this.db.afterTransaction = undefined;
      after?.();
    } catch {
      this.onabort?.();
    }
  }
}

export class MemoryIndexedDB {
  readonly rows = new Map<string, unknown>();
  afterTransaction: (() => void) | undefined;
  private tail = Promise.resolve();

  open(): unknown {
    const request = {
      result: {
        createObjectStore() {},
        transaction: () => {
          const tx = new MemoryTransaction(this);
          this.tail = this.tail.then(() => tx.run());
          return tx;
        },
        close() {},
      },
      onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onblocked: null as (() => void) | null,
    };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
}

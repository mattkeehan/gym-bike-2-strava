/**
 * Minimal key-value store abstraction over Redis.
 * Fails closed: if Redis is not configured or unreachable, operations throw.
 * There is intentionally no file-based or in-process fallback.
 */
export interface KVStore {
  get(key: string): Promise<string | null>;
  /** Set a value with a mandatory TTL. With nx, returns false if the key already exists. */
  set(key: string, value: string, ttlSeconds: number, nx?: boolean): Promise<boolean>;
  /** Atomically read and delete a key. */
  getdel(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  /** Delete the key only if it currently holds the given value. */
  delIfEquals(key: string, value: string): Promise<boolean>;
  /** Increment a counter, setting the TTL when the counter is created. */
  incrWithTtl(key: string, ttlSeconds: number): Promise<number>;
}

let store: KVStore | null = null;

/** Replace the store (used by automated tests with an isolated in-memory adapter). */
export function setKVStore(s: KVStore | null): void {
  store = s;
}

class RedisKVStore implements KVStore {
  constructor(private redis: any) {}

  async get(key: string) {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number, nx = false) {
    const res = nx
      ? await this.redis.set(key, value, 'EX', ttlSeconds, 'NX')
      : await this.redis.set(key, value, 'EX', ttlSeconds);
    return res === 'OK';
  }

  async getdel(key: string) {
    return this.redis.getdel(key);
  }

  async del(key: string) {
    await this.redis.del(key);
  }

  async delIfEquals(key: string, value: string) {
    const script =
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
    return (await this.redis.eval(script, 1, key, value)) === 1;
  }

  async incrWithTtl(key: string, ttlSeconds: number) {
    const script =
      'local n = redis.call("incr", KEYS[1]) if n == 1 then redis.call("expire", KEYS[1], ARGV[1]) end return n';
    return Number(await this.redis.eval(script, 1, key, String(ttlSeconds)));
  }
}

export async function getKV(): Promise<KVStore> {
  if (store) return store;
  const url = process.env.REDIS_URL;
  if (!url) {
    throw new Error('REDIS_URL is not configured');
  }
  const Redis = (await import('ioredis')).default;
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    retryStrategy(times: number) {
      if (times > 3) return null;
      return Math.min(times * 50, 1000);
    },
  });
  client.on('error', () => {
    // Errors surface through command rejections; never log connection URLs.
  });
  store = new RedisKVStore(client);
  return store;
}

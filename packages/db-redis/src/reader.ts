/**
 * The only code that talks to Redis. It sends a fixed set of read-only commands and nothing else:
 * the AI model never sends a Redis command, and no command text comes from a question.
 */
import { createClient } from "redis";
import { DataSourceError } from "@asksafe/core";

/** Every command the adapter may send. Anything else is refused before it reaches the server. */
export const READ_ONLY_COMMANDS = new Set(["PING", "SCAN", "TYPE", "HGETALL", "GET", "JSON.GET"]);

type Reply = string | number | null | Reply[];

/** The two client methods the reader uses. */
interface Client {
  sendCommand(args: string[]): Promise<unknown>;
  close(): Promise<unknown>;
}

export class RedisReader {
  private constructor(
    private readonly client: Client,
    readonly where: string,
  ) {}

  static async connect(url: string): Promise<RedisReader> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new DataSourceError("DB_ERROR", "DATABASE_URL is not a valid redis:// URL.");
    }
    if (!/^rediss?:$/.test(parsed.protocol))
      throw new DataSourceError("DB_ERROR", "DATABASE_URL must start with redis:// or rediss:// (TLS).");
    // RESP2 keeps replies as plain strings and arrays; no reconnect storms for a reporting tool.
    const client = createClient({
      url,
      RESP: 2,
      socket: { connectTimeout: 10_000, reconnectStrategy: false },
    });
    client.on("error", () => undefined); // reported by the failing command instead
    try {
      await client.connect();
      const reader = new RedisReader(client, parsed.host || "localhost");
      await reader.send("PING");
      return reader;
    } catch (err) {
      await client.close().catch(() => undefined);
      if (err instanceof DataSourceError) throw err;
      throw new DataSourceError("DB_ERROR", `Could not connect to Redis: ${(err as Error).message}`);
    }
  }

  /** Send one allow-listed command. */
  async send(...args: string[]): Promise<Reply> {
    const name = args[0]?.toUpperCase() ?? "";
    if (!READ_ONLY_COMMANDS.has(name))
      throw new DataSourceError("DB_ERROR", `Redis command ${name} is not allowed (read-only adapter).`);
    try {
      return (await this.client.sendCommand(args)) as Reply;
    } catch (err) {
      const msg = (err as Error).message;
      if (/NOPERM/i.test(msg))
        throw new DataSourceError("DB_ERROR", `The Redis account may not run ${name}: ${msg}`);
      throw new DataSourceError("DB_ERROR", `Redis ${name} failed: ${msg}`);
    }
  }

  /** All keys matching a pattern, stopping (and reporting) once more than `limit` are found. */
  async scan(pattern: string, limit: number): Promise<{ keys: string[]; overLimit: boolean }> {
    const keys = new Set<string>();
    let cursor = "0";
    do {
      const reply = (await this.send("SCAN", cursor, "MATCH", pattern, "COUNT", "1000")) as [
        string,
        string[],
      ];
      cursor = reply[0];
      for (const k of reply[1]) {
        keys.add(k);
        if (keys.size > limit) return { keys: [...keys], overLimit: true };
      }
    } while (cursor !== "0");
    return { keys: [...keys].sort(), overLimit: false };
  }

  /** Walk the keys matching a pattern, calling `onKey` for each; stops when it returns false. Returns keys seen. */
  async scanEach(pattern: string, onKey: (key: string) => boolean | void, limit = Infinity): Promise<number> {
    let cursor = "0";
    let seen = 0;
    do {
      const reply = (await this.send("SCAN", cursor, "MATCH", pattern, "COUNT", "1000")) as [
        string,
        string[],
      ];
      cursor = reply[0];
      for (const k of reply[1]) {
        seen++;
        if (onKey(k) === false || seen >= limit) return seen;
      }
    } while (cursor !== "0");
    return seen;
  }

  /** Run one read per key, a batch at a time (node-redis pipelines commands sent together). */
  async readMany<T>(keys: string[], read: (key: string) => Promise<T>, batch = 500): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < keys.length; i += batch)
      out.push(...(await Promise.all(keys.slice(i, i + batch).map(read))));
    return out;
  }

  async type(key: string): Promise<string> {
    return String(await this.send("TYPE", key));
  }

  async hash(key: string): Promise<Record<string, string>> {
    const flat = (await this.send("HGETALL", key)) as string[] | null;
    const out: Record<string, string> = {};
    for (let i = 0; flat && i + 1 < flat.length; i += 2) out[flat[i]!] = flat[i + 1]!;
    return out;
  }

  async string(key: string): Promise<string | null> {
    return (await this.send("GET", key)) as string | null;
  }

  /** A RedisJSON document as parsed JSON (needs the JSON module, built into Redis 8 and Redis Stack). */
  async json(key: string): Promise<unknown> {
    const text = (await this.send("JSON.GET", key, "$")) as string | null;
    if (text === null) return null;
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed[0] : parsed; // the "$" path wraps the root in an array
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}

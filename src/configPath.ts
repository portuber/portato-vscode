import { join } from "node:path";
import type { DaemonClient } from "./daemonClient";
import { configHome } from "./discovery";
import type { Info } from "./types";

// Which config.yaml do "Open Portato Config", the ssh import and `doctor`
// act on? The daemon knows: GET /info (since v1.12.0) reports the file it
// loaded, a custom --config included. The path computed from ConfigHome is
// only the fallback -- it names the wrong file for such a daemon, and for
// one started with an XDG_CONFIG_HOME the extension host does not see (a
// GUI-launched VS Code on macOS does not inherit shell rc exports).

/** The IPC protocol version this extension was written against (Info in types.ts). */
const KNOWN_IPC_PROTOCOL = 1;

/** The default config location, derived the way discovery derives its marker. */
export function computedConfigPath(): string {
  return join(configHome(), "portato", "config.yaml");
}

/**
 * config_path out of a GET /info body, or null when the body is not one this
 * extension understands. protocol versions the WHOLE IPC contract: a value
 * other than the one this code was written against may come with a different
 * shape, so none of its fields is trusted. The daemon documents config_path
 * as absolute; anything else is not a path to hand to the CLI.
 */
export function configPathOf(info: unknown): string | null {
  if (typeof info !== "object" || info === null) return null;
  const body = info as Partial<Info>;
  if (body.protocol !== KNOWN_IPC_PROTOCOL) return null;
  const p = body.config_path;
  return typeof p === "string" && p.startsWith("/") ? p : null;
}

/**
 * The config the RUNNING daemon loaded, or null when that is unknown: no
 * client (daemon down), a daemon older than v1.12.0 (404), a transport
 * failure, or a protocol this extension does not speak. Every caller falls
 * back to what it did before /info existed, so no setup gets worse. A 404
 * is never read as "daemon down": that must not start a second daemon.
 */
export async function daemonConfigPath(client: DaemonClient | undefined): Promise<string | null> {
  if (!client) return null;
  try {
    return configPathOf(await client.info());
  } catch {
    return null;
  }
}

/**
 * `--config <path>` for the CLI (a persistent flag of the portato root
 * command). Empty when the path is unknown: the CLI then resolves its own
 * default, exactly as before.
 */
export function configArgs(configPath: string | null | undefined): string[] {
  return configPath ? ["--config", configPath] : [];
}

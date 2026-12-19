/**
 * Resolve a fileOpener `{ path, source }` to a stable host path + fileKey,
 * and read files back from a fileKey. All file I/O goes through bb.sdk.files
 * (the SDK's rootPath confinement + host routing) — never node:fs.
 */
import path from "node:path";
import type { AnnotateSource } from "./types.js";

export interface ResolvedFile {
  hostId: string;
  absPath: string;
  rootPath: string | undefined;
  fileKey: string;
  displayPath: string;
  projectId: string | null;
}

// The plugin server and the file host can run different operating systems.
function pathFor(absolutePath: string) {
  const isWindows =
    /^[a-z]:[\\/]/i.test(absolutePath) ||
    absolutePath.startsWith("\\\\") ||
    absolutePath.startsWith("//");
  return isWindows ? path.win32 : path.posix;
}

export function makeFileKey(hostId: string, absPath: string): string {
  return `${hostId}:${absPath}`;
}

export function fileKeyParts(fileKey: string): { hostId: string; absPath: string } {
  const i = fileKey.indexOf(":");
  return { hostId: fileKey.slice(0, i), absPath: fileKey.slice(i + 1) };
}

interface SdkLike {
  environments: {
    get(args: { environmentId: string }): Promise<{ hostId: string; path: string | null }>;
  };
  threads: {
    storageLocation(args: { threadId: string }): Promise<{ hostId: string; storageRootPath: string }>;
    get(args: { threadId: string }): Promise<{ environmentId: string | null }>;
  };
  files: {
    read(args: {
      hostId?: string;
      path: string;
      rootPath?: string;
    }): Promise<{ content: string; contentEncoding?: string }>;
  };
}

const storagePrefix = "thread-storage:";

export function isStorageKey(key: string): boolean {
  return key.startsWith(storagePrefix);
}

async function resolveStorage(
  sdk: SdkLike, threadId: string | null, filePath: string, projectId: string | null,
): Promise<ResolvedFile> {
  if (!threadId?.trim()) throw new Error("Missing thread storage owner.");
  const parts = filePath.split(/[\\/]/);
  if (parts.some(part => !part || part === "." || part === ".." || /[:\0]/.test(part))) {
    throw new Error("Invalid relative thread storage path.");
  }
  const { hostId, storageRootPath: rootPath } = await sdk.threads.storageLocation({ threadId });
  const paths = pathFor(rootPath);
  if (!hostId || !paths.isAbsolute(rootPath)) throw new Error("Thread storage is unavailable.");
  const displayPath = parts.join("/");
  return {
    hostId, rootPath, displayPath, projectId,
    absPath: paths.join(rootPath, displayPath),
    fileKey: storagePrefix + JSON.stringify([threadId, displayPath]),
  };
}

export async function resolveSource(
  sdk: SdkLike,
  source: AnnotateSource,
  filePath: string,
): Promise<ResolvedFile> {
  if (source.kind === "thread-storage") {
    return resolveStorage(sdk, source.threadId, filePath, source.projectId);
  }
  if (source.kind === "workspace") {
    if (!source.environmentId) {
      throw new Error("Cannot resolve this workspace file: no environment is attached.");
    }
    const env = await sdk.environments.get({ environmentId: source.environmentId });
    if (!env.path) throw new Error("Cannot resolve this workspace file: environment has no path.");
    const absPath = pathFor(env.path).resolve(env.path, filePath);
    return {
      hostId: env.hostId,
      absPath,
      rootPath: env.path,
      fileKey: makeFileKey(env.hostId, absPath),
      displayPath: filePath,
      projectId: source.projectId,
    };
  }
  // host kind — path is absolute on the thread's host.
  let hostId: string | undefined;
  if (source.threadId) {
    try {
      const thread = await sdk.threads.get({ threadId: source.threadId });
      if (thread.environmentId) {
        const env = await sdk.environments.get({ environmentId: thread.environmentId });
        hostId = env.hostId;
      }
    } catch {
      // fall through to the caller-provided hostId / error below
    }
  }
  if (!hostId) throw new Error("Cannot resolve the host for this file.");
  const absPath = pathFor(filePath).resolve(filePath);
  return {
    hostId,
    absPath,
    rootPath: undefined,
    fileKey: makeFileKey(hostId, absPath),
    displayPath: filePath,
    projectId: source.projectId,
  };
}

/** Read a resolved file's current content, including original line endings. */
export async function readResolved(sdk: SdkLike, r: ResolvedFile): Promise<string> {
  const res = await sdk.files.read({ hostId: r.hostId, path: r.absPath, rootPath: r.rootPath });
  return res.content;
}

/** Re-derive a resolved file from a stored fileKey (for queue operations). */
export async function resolveFileKey(sdk: SdkLike, fileKey: string): Promise<ResolvedFile> {
  if (isStorageKey(fileKey)) {
    const parts: unknown = JSON.parse(fileKey.slice(storagePrefix.length));
    if (!Array.isArray(parts) || parts.length !== 2 || !parts.every(part => typeof part === "string")) {
      throw new Error("Invalid thread storage document key.");
    }
    return resolveStorage(sdk, parts[0], parts[1], null);
  }
  const { hostId, absPath } = fileKeyParts(fileKey);
  return { hostId, absPath, rootPath: undefined, fileKey, displayPath: absPath, projectId: null };
}

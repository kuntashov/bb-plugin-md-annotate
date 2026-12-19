import { describe, expect, it, vi } from "vitest";
import { readResolved, resolveFileKey, resolveSource } from "../src/resolve.js";

const source = {
  kind: "workspace",
  environmentId: "env_1",
  threadId: "thr_1",
  projectId: "proj_1",
} as const;

function makeSdk(root: string) {
  return {
    environments: { get: async () => ({ hostId: "host_1", path: root }) },
    threads: { storageLocation: vi.fn(async () => ({ hostId: "storage", storageRootPath: root })), get: async () => ({ environmentId: source.environmentId }) },
    files: { read: vi.fn(async () => ({ content: "# Title" })) },
  };
}

describe("resolveSource", () => {
  it.each([
    ["C:\\My Docs\\Проект", "C:\\My Docs\\Проект\\notes\\План.md"],
    ["D:/work", "D:\\work\\notes\\План.md"],
    ["\\\\server\\share\\repo", "\\\\server\\share\\repo\\notes\\План.md"],
    ["/work/repo", "/work/repo/notes/План.md"],
  ])("reads workspace files using the path syntax of %s", async (root, expected) => {
    const sdk = makeSdk(root);
    const file = await resolveSource(sdk, source, "notes/План.md");
    await readResolved(sdk, file);
    expect(sdk.files.read).toHaveBeenCalledWith({
      hostId: "host_1",
      path: expected,
      rootPath: root,
    });
    expect(file.fileKey).toBe("host_1:" + expected);
    expect((await resolveFileKey(sdk, file.fileKey)).absPath).toBe(expected);
  });

  it.each([
    ["C:\\repo", "C:/repo/docs/file.md", "C:\\repo\\docs\\file.md"],
    ["\\\\server\\share", "//server/share/docs/file.md", "\\\\server\\share\\docs\\file.md"],
    ["/repo", "/repo/docs/file.md", "/repo/docs/file.md"],
  ])("shares annotation keys between workspace and host links for %s", async (root, link, expected) => {
    const sdk = makeSdk(root);
    const workspace = await resolveSource(sdk, source, "docs/file.md");
    const host = await resolveSource(sdk, { ...source, kind: "host" }, link);
    expect(host.absPath).toBe(expected);
    expect(host.fileKey).toBe(workspace.fileKey);
    expect(host.rootPath).toBeUndefined();
  });
});

it("opens a Windows .scratch document from a POSIX server", async () => {
  const sdk = makeSdk("C:\\Users\\demo\\repos\\project");
  await readResolved(sdk, await resolveSource(sdk, source, ".scratch/first-pass/inputs.md"));
  expect(sdk.files.read).toHaveBeenCalledWith(expect.objectContaining({
    path: "C:\\Users\\demo\\repos\\project\\.scratch\\first-pass\\inputs.md",
  }));
});

describe("thread storage", () => {
  const owner = { ...source, kind: "thread-storage" } as const;
  const name = "Под каталог/watch-prompt.md";
  it("isolates owners and reopens under the current host root", async () => {
    const sdk = makeSdk("/storage/a");
    const a = await resolveSource(sdk, owner, name);
    expect(sdk.threads.storageLocation).toHaveBeenCalledWith({ threadId: "thr_1" });
    const b = await resolveSource(sdk, { ...owner, threadId: "thr_2" }, name);
    expect(b.fileKey).not.toBe(a.fileKey);
    sdk.threads.storageLocation.mockResolvedValue({ hostId: "new", storageRootPath: "D:\\store" });
    const reopened = await resolveFileKey(sdk, a.fileKey);
    expect(reopened.fileKey).toBe(a.fileKey);
    expect(sdk.threads.storageLocation).toHaveBeenLastCalledWith({ threadId: "thr_1" });
    sdk.files.read.mockResolvedValue({ content: "# A\r\n" });
    expect(await readResolved(sdk, reopened)).toBe("# A\r\n");
    expect(sdk.files.read).toHaveBeenCalledWith({
      hostId: "new", rootPath: "D:\\store", path: "D:\\store\\Под каталог\\watch-prompt.md",
    });
  });
  it.each(["", ".", "/a", "../a", "a/../b", "C:/a", "C:a", "\\\\host\\share", "a\\..\\b", "a\0b"])("rejects %j", async name => {
    await expect(resolveSource(makeSdk("/root"), owner, name)).rejects.toThrow(/path/i);
  });
  it("never substitutes a missing owner or retries a forbidden read", async () => {
    const sdk = makeSdk("/root");
    await expect(resolveSource(sdk, { ...owner, threadId: null }, name)).rejects.toThrow(/owner/i);
    expect(sdk.threads.storageLocation).not.toHaveBeenCalled();
    sdk.files.read.mockRejectedValue(new Error("outside root"));
    await expect(readResolved(sdk, await resolveSource(sdk, owner, name))).rejects.toThrow("outside root");
    expect(sdk.files.read).toHaveBeenCalledTimes(1);
  });
});

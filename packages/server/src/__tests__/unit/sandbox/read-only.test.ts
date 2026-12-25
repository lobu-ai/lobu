import { describe, expect, it } from "bun:test";
import type { ToolAccessLevel } from "../../../auth/tool-access";
import {
  buildClientSDK,
  enumerateSDKManifest,
} from "../../../sandbox/client-sdk";
import { METHOD_METADATA } from "../../../sandbox/method-metadata";
import { sdkMethodVisible } from "../../../sandbox/sdk-method-access";
import { baseCtx } from "./_helpers";

describe("enumerateSDKManifest", () => {
  it("read mode mirrors METHOD_METADATA access classification", () => {
    const callerMax: ToolAccessLevel = "admin";
    const read = enumerateSDKManifest("read", { maxAccessLevel: callerMax });
    const full = enumerateSDKManifest("full", { maxAccessLevel: callerMax });
    for (const [path, meta] of Object.entries(METHOD_METADATA)) {
      const dot = path.indexOf(".");
      if (dot === -1) continue;
      const ns = path.slice(0, dot);
      const method = path.slice(dot + 1);
      const inFull = full.byNamespace[ns]?.includes(method) ?? false;
      expect(inFull).toBe(sdkMethodVisible(meta.access, callerMax, "full"));
      const inRead = read.byNamespace[ns]?.includes(method) ?? false;
      expect(inRead).toBe(sdkMethodVisible(meta.access, callerMax, "read"));
    }
  });

  it("includes `org` in topLevel iff allowCrossOrg !== false", () => {
    expect(enumerateSDKManifest("read").topLevel).toContain("org");
    expect(
      enumerateSDKManifest("read", { allowCrossOrg: false }).topLevel,
    ).not.toContain("org");
  });
});

describe("buildClientSDK filter", () => {
  it("read mode strips mutators; full mode keeps them", () => {
    const env = {} as never;
    const read = buildClientSDK(baseCtx, env, { mode: "read" });
    const full = buildClientSDK(baseCtx, env, { mode: "full" });
    const r = read.entities as Record<string, unknown>;
    const f = full.entities as Record<string, unknown>;
    expect(typeof r.list).toBe("function");
    expect(r.delete).toBeUndefined();
    expect(r.create).toBeUndefined();
    expect(typeof f.delete).toBe("function");
    expect(typeof f.create).toBe("function");
    expect((read.knowledge as Record<string, unknown>).save).toBeUndefined();
  });
});

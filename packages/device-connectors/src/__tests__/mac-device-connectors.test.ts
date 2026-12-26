import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { deviceManifestHash } from "@lobu/connector-sdk/device-manifest-hash";
import { validateOperationInput } from "../../../server/src/operations/input-validation";
import type { OperationDescriptor } from "../../../server/src/operations/types";
import { validateDeviceConnectorManifests } from "../../../server/src/worker-api/device-manifests";
import { headlessDeviceConnectorManifests } from "../headless.js";
import {
  macDeviceConnectorDefinitions,
  macDeviceConnectorManifests,
  macDeviceConnectorRegistry,
} from "../mac.js";

// Every shipped manifest identity, keyed by `key@version`. The gateway stores
// one artifact per key@version and the last device to advertise it wins, so
// two builds shipping different bytes under one version lock each other out
// (lobu-ai/owletto#1139 changed apple.computer_use and os.shell in place and
// the released Mac app's pinned connections stopped dispatching). Changing a
// manifest therefore means a new version and a NEW entry here; never edit an
// existing entry's hash. Released versions stay listed so content can never
// drift back under an old version either.
const pinnedManifestHashes: Record<string, string> = {
  "apple.calendar@0.2.0":
    "934f8866eae6b13db330ec784e9f731ac57684726fa9c8d1f57f4de07aa09adc",
  "apple.computer_use@0.1.0":
    "965fe77a4c08c06d6903a2f62540e19fb9f25c2b90c0db7b0de3c7cc973f0de5",
  "apple.computer_use@0.1.1":
    "a1c1b8eb1bb0fe249f9e66e485833750b75beb1c6b4df9839796cb74e2e6e8a4",
  "apple.computer_use@0.2.2":
    "3e9bd95c39e1f3c85d6fd19db5e8a2e5be5896a582716bdd05748d3c4d46ab2d",
  "apple.computer_use@0.3.0":
    "ab30e0d2f19254fc2cb41f04dd1c7d1ec0ac4097fcd7998c60879210d3c371c3",
  "apple.health@0.2.0":
    "95d01cbd942d6af5f201656e2b6ed320e3e6559723ad3f9de619b524451f70e4",
  "apple.photos@0.1.1":
    "0e140bd9a6d8f88fd1a750033a54b3157961c2046d0d18de08e16a9a566718e5",
  "apple.reminders@0.2.0":
    "ccaf18f1c403ce2ae125388a7d5a720f33a0ef656c69a2a4bde45d7b364c5de1",
  "apple.reminders@0.3.0":
    "6be1b863073a0417d2c3fa5d5a14f5b1103b95543e3c53aa2619f34347e9efc3",
  "apple.reminders@0.4.0":
    "bef078dae0368023976eff0a7ad1ba07295d29a6741fa7d29a8bf8339056122f",
  "apple.screen_time@0.2.0":
    "882dc20d30bfa79387b6fc88dfa0a97719823bf29ea9dacb6e53fd881198e084",
  "apple.system_audio@0.2.0":
    "f6c7024f9a9c82b124ece768b8a30b255de0a6d3d0e57fbf20c6044daf035766",
  "local.directory@0.2.0":
    "6846173d4a56d58677375f654cb10f04844b275280ec1cfb18d4d24b0fca89ee",
  "os.shell@0.3.0":
    "6b099c370806197f55f1c69776b3e2fff84f6522e4172aa1cd0445911e46e2df",
  "os.shell@0.3.1":
    "d29e78b873f4b1b1b512b38dd4ead5a9eb0c2a69d06cb6de154884409da8c195",
  "sqlite.file@1.0.0":
    "4680f7e2ee387f20e98cc63fe007c1602fa1f6ef0fbb6b5b83558be88fe23b40",
};

function expectPinnedIdentity(
  manifest: { key: string; version: string },
  hash: string
) {
  const identity = `${manifest.key}@${manifest.version}`;
  const pinned = pinnedManifestHashes[identity];
  if (pinned !== hash) {
    throw new Error(
      pinned
        ? `${identity} content changed without a version bump: bump ${manifest.key}'s version and pin the new key@version (${hash}); leave ${identity} as it is.`
        : `${identity} is not pinned: add "${identity}": "${hash}".`
    );
  }
}

describe("Mac device connector registry", () => {
  test("is sorted, unique, and excludes retired Mac connectors", () => {
    const keys = macDeviceConnectorDefinitions.map(({ key }) => key);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(keys.length);
    expect(macDeviceConnectorRegistry["whatsapp.local"]).toBeUndefined();
    expect(macDeviceConnectorRegistry["apple.system_audio"]).toBeUndefined();
    // Active inventory is independent of historical manifest hash pins.
    expect(keys).toEqual([
      "apple.calendar",
      "apple.computer_use",
      "apple.health",
      "apple.photos",
      "apple.reminders",
      "apple.screen_time",
      "os.shell",
      "sqlite.file",
    ]);
  });

  test("pins the manifest identities and preserves semantic metadata", () => {
    for (const manifest of macDeviceConnectorManifests) {
      expectPinnedIdentity(manifest, deviceManifestHash(manifest));
      expect(manifest.runtime.platforms).toContain("macos");
      // Nothing about HOW an endpoint implements the contract may enter the
      // manifest: it is hashed, so it would fork the identity per platform.
      expect(manifest.runtime).not.toHaveProperty("execution");
      expect(manifest.auth_schema).toEqual({ methods: [{ type: "none" }] });
      for (const action of Object.values(manifest.actions_schema ?? {})) {
        expect(action).not.toHaveProperty("requiresApproval");
      }
    }
    expect(
      macDeviceConnectorManifests.find((m) => m.key === "apple.computer_use")
        ?.actions_schema
    ).toMatchObject({
      screenshot: {
        annotations: {
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
    });
  });

  // os.shell is implemented by two endpoints — the Mac app's native bridge and
  // the headless daemon's built-in — and an organization elects exactly ONE
  // manifest per key. Byte-identical serialization is what lets both endpoints
  // be authorized against that single definition; the moment the two artifacts
  // differ, whichever device advertises the losing hash is denied claim
  // authorization and goes silently unreachable while still polling healthy.
  test("os.shell serializes identically for the Mac and headless endpoints", () => {
    const mac = macDeviceConnectorManifests.find((m) => m.key === "os.shell");
    const headless = headlessDeviceConnectorManifests.find(
      (m) => m.key === "os.shell"
    );
    expect(mac).toBeDefined();
    expect(JSON.stringify(headless)).toBe(JSON.stringify(mac));
    expect(deviceManifestHash(headless!)).toBe(deviceManifestHash(mac!));
    expect(mac?.runtime.platforms).toEqual(["headless", "macos"]);
  });

  test("the checked-in headless artifact is generated from the registry", () => {
    const artifact = JSON.parse(
      readFileSync(
        new URL(
          "../../../connector-worker/src/daemon/generated/headless-device-connector-manifests.json",
          import.meta.url
        ),
        "utf8"
      )
    );
    expect(artifact).toEqual(headlessDeviceConnectorManifests);
  });

  test("apple.photos advertises only what the PhotoKit bridge populates", () => {
    const photos = macDeviceConnectorManifests.find(
      (manifest) => manifest.key === "apple.photos"
    );
    expect(photos).toBeDefined();

    const library = photos?.feeds_schema.library;
    const photoKind = library?.eventKinds?.photo;
    expect(library).toBeDefined();
    expect(photoKind).toBeDefined();

    // The Mac bridge reads PhotoKit's public API only; people, captions,
    // keywords and OCR text live in the Photos.sqlite bundle and are not
    // read today. The feed is metadata-only (`operations: ["sync"]`, no
    // action schema), so image bytes are not fetchable either. No catalog
    // string may promise any of it. The one advertised key the bridge does
    // not fill is place_name, which geo enrichment fills server-side.
    const unsupported = /people|caption|keyword|ocr|image bytes/i;
    expect(photos?.description).toContain("PhotoKit");
    expect(photos?.description).not.toMatch(unsupported);
    expect(library?.description).not.toMatch(unsupported);
    expect(photoKind?.description).not.toMatch(unsupported);

    const metadataKeys = Object.keys(
      photoKind?.metadataSchema?.properties ?? {}
    );
    expect(metadataKeys).toContain("asset_local_id");
    for (const key of metadataKeys) {
      expect(key).not.toMatch(unsupported);
    }

    expect(photos?.runtime.scopes).toEqual(["date", "location", "albums"]);
  });

  test("apple.reminders@0.4.0 exposes write actions for agent-created reminders", () => {
    const reminders = macDeviceConnectorManifests.find(
      (manifest) =>
        manifest.key === "apple.reminders" && manifest.version === "0.4.0"
    );
    expect(reminders).toBeDefined();
    // Sync feed is unchanged — the write lane is additive.
    expect(reminders?.feeds_schema.reminders.operations).toEqual([
      "sync",
      "read",
    ]);
    const actions = reminders?.actions_schema ?? {};
    for (const key of [
      "create_reminder",
      "update_reminder",
      "complete_reminder",
      "delete_reminder",
    ]) {
      expect(actions[key]?.kind).toBe("write");
      expect(actions[key]?.inputSchema).toBeDefined();
    }
    expect(actions.create_reminder?.inputSchema?.required).toEqual(["title"]);
    expect(actions.delete_reminder?.inputSchema?.required).toEqual([
      "origin_id",
    ]);
    // Updates and completions can name the state they were decided from.
    for (const key of ["update_reminder", "complete_reminder"]) {
      expect(
        actions[key]?.inputSchema?.properties?.expected?.properties
      ).toHaveProperty("completed");
    }
  });

  test("apple.computer_use@0.3.0 accepts window selectors and window changes at the server", () => {
    const computerUse = macDeviceConnectorManifests.find(
      (manifest) =>
        manifest.key === "apple.computer_use" && manifest.version === "0.3.0"
    );
    const actions = computerUse?.actions_schema ?? {};
    const check = (action: string, input: Record<string, unknown>) =>
      validateOperationInput(
        { input_schema: actions[action]?.inputSchema } as OperationDescriptor,
        input
      );
    const app = "com.example.editor";
    for (const action of [
      "click",
      "type_text",
      "paste_text",
      "hotkey",
      "scroll",
    ]) {
      expect(actions[action]?.inputSchema?.properties).toHaveProperty(
        "window_id"
      );
      expect(actions[action]?.inputSchema?.properties).toHaveProperty(
        "window_title"
      );
      expect(actions[action]?.inputSchema?.properties).toHaveProperty(
        "window_index"
      );
    }
    for (const [action, input] of [
      [
        "click",
        { app, window_title: "Draft", snapshot_id: "s", element_id: "e" },
      ],
      ["hotkey", { app, window_index: 1, snapshot_id: "s", keys: "cmd,s" }],
      ["paste_text", { app, window_id: 42, snapshot_id: "s", text: "hi" }],
      [
        "type_text",
        { app, window_title: "Draft", snapshot_id: "s", text: "hi" },
      ],
      [
        "scroll",
        {
          app,
          window_title: "Draft",
          snapshot_id: "s",
          target: "e",
          direction: "down",
        },
      ],
      ["set_window_frame", { app, window_title: "Draft", width: 800 }],
      ["set_window_frame", { window_id: 42, x: 0, y: 30 }],
      ["window_action", { app, action: "minimize" }],
      ["window_action", { window_id: 42, action: "close" }],
    ] as const) {
      expect(check(action, input)).toBeNull();
    }
    for (const [action, input] of [
      ["set_window_frame", { window_title: "Draft", width: 800 }],
      ["set_window_frame", { app }],
      ["set_window_frame", { app, width: 0 }],
      ["window_action", { window_title: "Draft", action: "close" }],
      ["window_action", { app, action: "fullscreen" }],
    ] as const) {
      expect(check(action, input)).not.toBeNull();
    }
  });

  test("every generated manifest is accepted by the server validator", () => {
    const result = validateDeviceConnectorManifests({
      platform: "macos",
      capabilities: macDeviceConnectorManifests.map(
        (manifest) => manifest.required_capability
      ),
      manifests: macDeviceConnectorManifests,
    });
    expect(result.accepted).toBe(true);
    expect(result.manifests).toHaveLength(macDeviceConnectorManifests.length);
  });

  test("the checked-in artifact is generated from the registry", () => {
    const artifact = JSON.parse(
      readFileSync(
        new URL(
          "../../generated/macos-device-connector-manifests.json",
          import.meta.url
        ),
        "utf8"
      )
    );
    expect(artifact).toEqual(macDeviceConnectorManifests);
  });

  // The Mac app does not import this package: it ships its own copy of the
  // generated artifact inside the owletto submodule and advertises THAT to the
  // server. When the copies diverge, the app advertises a manifest the
  // server's active definition no longer matches, and its runs are never
  // claimable. os.shell shipped at 0.1.0 for days after the spec here moved to
  // 0.2.0 because nothing compared the two files. Byte parity is the contract:
  // the generator emits deterministic, sorted JSON, so a re-sync is a copy.
  // Skipped only when the submodule is a stub (fork CI without the deploy key).
  test("the Mac app bundles this exact generated artifact", () => {
    const canonical = new URL(
      "../../generated/macos-device-connector-manifests.json",
      import.meta.url
    );
    const bundled = new URL(
      "../../../owletto/apps/mac/Owletto/ConnectorManifests/macos-device-connector-manifests.json",
      import.meta.url
    );
    if (!existsSync(bundled)) {
      console.warn(
        "owletto submodule not checked out; Mac manifest parity not verified"
      );
      return;
    }
    expect(readFileSync(bundled, "utf8")).toBe(readFileSync(canonical, "utf8"));
  });
});

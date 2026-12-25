import { afterEach, expect, spyOn, test } from "bun:test";
import CapterraConnector from "../capterra.connector";
import GooglePlayConnector from "../google_play.connector";
import IosAppStoreConnector from "../ios_appstore.connector";
import { runSync } from "./sync-harness";

const fetchSpy = spyOn(globalThis, "fetch");
afterEach(() => {
  fetchSpy.mockReset();
});

const seconds = (iso: string) => Date.parse(iso) / 1000;
const review = (id: string, iso: string) => [
  id,
  ["Reviewer"],
  4,
  null,
  `Review ${id}`,
  [seconds(iso), 0],
  0,
];

test("a Google Play sync stores every review newer than the last one", async () => {
  const newest = [
    review("new", "2026-12-03T00:00:00Z"),
    review("newer-than-last", "2026-12-02T00:00:00Z"),
    review("known", "2026-12-01T00:00:00Z"),
  ];
  // The Play Store's own order for "most helpful": age plays no part.
  const helpful = [newest[2], newest[0], newest[1]];
  fetchSpy.mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = decodeURIComponent(String(init?.body));
    const [, sort, token] = body.match(/\[2,(\d),\[150,null,([^\]]+)\]/) ?? [];
    const listed = token !== "null" ? [] : sort === "2" ? newest : helpful;
    const inner = JSON.stringify([listed, [null, null]]);
    return new Response(`)]}'\n${JSON.stringify([["wrb.fr", "x", inner]])}`);
  }) as typeof fetch);

  const run = await runSync(new GooglePlayConnector(), {
    feedKey: "reviews",
    config: { app_id: "app.example" },
    // Written by the version that also resumed from a saved page.
    checkpoint: {
      last_timestamp: "2026-12-01T00:00:00.000Z",
      pagination_token: "saved-page",
    },
  });
  expect(run.events.map((event) => event.origin_id)).toEqual([
    "new",
    "newer-than-last",
  ]);
  expect(run.checkpoint).toEqual({
    last_timestamp: "2026-12-03T00:00:00.000Z",
  });
});

test("an App Store page that is not JSON is quoted in the error", async () => {
  fetchSpy.mockImplementation(
    (async () =>
      new Response("<html>Service page</html>")) as unknown as typeof fetch
  );
  await expect(
    runSync(new IosAppStoreConnector(), {
      feedKey: "reviews",
      config: { app_id: "1", country: "us" },
      checkpoint: null,
    })
  ).rejects.toThrow(/invalid JSON: <html>Service page/);
});

test("a Capterra review without its own id keeps one identity and date across syncs", async () => {
  const clock = spyOn(Date, "now");
  try {
    const card = { author: "Ada", title: "Solid", dateText: "2 weeks ago" };
    const sync = async (now: string, rows: unknown[]) => {
      clock.mockReturnValue(Date.parse(now));
      const run = await runSync(new CapterraConnector(), {
        feedKey: "reviews",
        config: { product_id: "1" },
        checkpoint: null,
        browser: { dispatch: async () => ({ result: { rows } }) },
      });
      return run.events.map(({ origin_id, occurred_at }) => ({
        origin_id,
        occurred_at,
      }));
    };
    const first = { ...card, text: "Works well for our team." };
    const second = { ...card, text: "Support answers quickly." };
    const before = await sync("2026-12-02T10:00:00Z", [first, second]);
    // A new review on top moves every other card down one place.
    const after = await sync("2026-12-02T10:01:00Z", [
      { ...card, text: "Brand new." },
      first,
      second,
    ]);
    expect(after.slice(1)).toEqual(before);
    expect(new Set(after.map((event) => event.origin_id)).size).toBe(3);
  } finally {
    clock.mockRestore();
  }
});

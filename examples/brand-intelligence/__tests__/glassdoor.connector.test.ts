import { beforeAll, expect, mock, test } from "bun:test";
import { connectorSdkMock } from "./connector-sdk.mock";
import { runSync } from "./sync-harness";

mock.module("@lobu/connector-sdk", connectorSdkMock);

let GlassdoorConnector: any;
beforeAll(async () => {
  GlassdoorConnector = (await import("../glassdoor.connector")).default;
});

const reviewsUrl = "https://www.glassdoor.com/Reviews/Acme-Reviews-E1234.htm";
const row = {
  link: "/Reviews/Employee-Review-Acme-E1234-RVW5678.htm?ref=list",
  rating: "4.0",
  title: "Good place",
  pros: "Kind team",
  cons: "Slow planning",
  date: "Dec 5, 2026",
  author: "Engineer",
};

async function sync(rows: unknown[], url = reviewsUrl) {
  const opened: string[] = [];
  const run = await runSync(new GlassdoorConnector(), {
    feedKey: "reviews",
    config: { reviews_url: url },
    checkpoint: null,
    browser: {
      dispatch: async (_action: string, input: { url: string }) => {
        opened.push(input.url);
        return { result: { rows, loggedIn: true } };
      },
    },
  });
  return { ...run, opened };
}

test("reads the configured reviews page and keeps each review's own id and link", async () => {
  const { opened, events } = await sync([row]);
  expect(opened).toEqual([reviewsUrl]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    origin_id: "5678",
    source_url:
      "https://www.glassdoor.com/Reviews/Employee-Review-Acme-E1234-RVW5678.htm?ref=list",
    author_name: "Engineer",
    occurred_at: new Date("Dec 5, 2026"),
    metadata: { rating: 4, pros: "Kind team", cons: "Slow planning" },
  });
});

test("fails instead of reporting an empty company when the page has no reviews", async () => {
  await expect(sync([])).rejects.toThrow();
});

test("refuses a page outside Glassdoor", async () => {
  await expect(sync([row], "https://reviews.example/acme")).rejects.toThrow();
});

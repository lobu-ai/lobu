import { expect, test } from "bun:test";
import WebsiteConnector from "../website.connector";
import { runSync } from "./sync-harness";

const url = "https://site.example/product";
const business =
  "Connect marketing data sources and automate reporting for your team.";
const banner = (
  label = "Accept all"
) => `<div role="region" aria-label="Cookie consent">
  <p>We use necessary cookies with your consent for marketing measurement.</p>
  <button>${label}</button><button>Reject all</button></div>`;

const document = (body: string) =>
  `<!doctype html><html><head><title>Analytics platform</title></head><body>${body}</body></html>`;

async function sync(html: string, parseSections = false, checkpoint: any = {}) {
  const connector: any = new WebsiteConnector();
  connector.fetchPage = async () => ({ html, finalUrl: url });
  return runSync(connector, {
    feedKey: "pages",
    config: { urls: [url], parse_sections: parseSections },
    checkpoint,
  });
}

for (const parseSections of [false, true]) {
  test(`recognizes consent containers beyond div and section (sections=${parseSections})`, async () => {
    for (const [tag, attributes] of [
      ["article", 'role="dialog" aria-label="Cookie preferences"'],
      ["article", 'role="region" aria-label="Cookie consent"'],
      ["fieldset", 'id="cookie-banner"'],
    ]) {
      const consent = `<${tag} ${attributes}><p>We use necessary cookies with your consent.</p><button>Accept all</button></${tag}>`;
      const onlyBanner = await sync(document(consent), parseSections);
      expect(onlyBanner.events).toEqual([]);
      expect(onlyBanner.checkpoint.hashes).toEqual({});
      const withBusiness = await sync(
        document(`<main><h1>Reporting</h1><p>${business}</p></main>${consent}`),
        parseSections
      );
      expect(withBusiness.events).toHaveLength(1);
      expect(withBusiness.events[0].payload_text).toContain(business);
      expect(withBusiness.events[0].payload_text).not.toContain(
        "necessary cookies"
      );
    }
  });

  test(`resolves consent labels before removing surrounding chrome (sections=${parseSections})`, async () => {
    for (const tag of ["header", "footer", "nav", "aside"]) {
      for (const role of ["dialog", "alertdialog", "region"]) {
        const consent = `<div role="${role}" aria-labelledby="consent-heading">
          <${tag}><h2 id="consent-heading">Cookie preferences</h2><button>Accept all</button></${tag}>
          <p>We use necessary cookies with your consent.</p></div>`;
        const onlyBanner = await sync(document(consent), parseSections);
        expect(onlyBanner.events).toEqual([]);
        expect(onlyBanner.checkpoint.hashes).toEqual({});
        const withBusiness = await sync(
          document(
            `<main><h1>Reporting</h1><p>${business}</p></main>${consent}`
          ),
          parseSections
        );
        expect(withBusiness.events).toHaveLength(1);
        expect(withBusiness.events[0].payload_text).toContain(business);
        expect(withBusiness.events[0].payload_text).not.toContain(
          "necessary cookies"
        );
      }
    }
  });

  test(`retains business content beside a consent banner (sections=${parseSections})`, async () => {
    const result = await sync(
      `<main><h1>Analytics platform</h1><p>${business}</p></main>${banner()}`,
      parseSections
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].payload_text).toContain(business);
    expect(result.events[0].payload_text).not.toContain("necessary cookies");
    expect(result.events[0].payload_text).not.toContain("Accept all");
    expect(result.checkpoint.hashes[url]).toBeString();
  });

  test(`retains a consent product's description (sections=${parseSections})`, async () => {
    const description =
      "Manage cookie consent and marketing preferences using our privacy platform.";
    const result = await sync(
      `<main><h1>Privacy platform</h1><p>${description}</p></main>`,
      parseSections
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].payload_text).toContain(description);
  });

  test(`recognizes consent choices across control types (sections=${parseSections})`, async () => {
    for (const control of [
      '<input type="button" value="Accept all">',
      '<input type="submit" value="Reject all">',
      '<button value="accept">Accept all</button>',
      '<button value="1">Accept all</button>',
      '<a role="button" aria-label="Reject all">No thanks</a>',
      '<footer><span id="choice-label">Accept all</span></footer><button aria-labelledby="choice-label" aria-label="Continue">Continue</button>',
      '<footer><span id="choice-label">Reject all</span></footer><input type="button" aria-labelledby="choice-label" value="Continue">',
    ]) {
      const consent = `<div role="region" aria-label="Cookie consent"><p>We use necessary cookies with your consent.</p>${control}</div>`;
      const onlyBanner = await sync(document(consent), parseSections);
      expect(onlyBanner.events).toEqual([]);
      expect(onlyBanner.checkpoint.hashes).toEqual({});

      const withBusiness = await sync(
        document(`<main><h1>Reporting</h1><p>${business}</p></main>${consent}`),
        parseSections
      );
      expect(withBusiness.events).toHaveLength(1);
      expect(withBusiness.events[0].payload_text).toContain(business);
      expect(withBusiness.events[0].payload_text).not.toContain(
        "necessary cookies"
      );
    }
  });

  test(`retains a product region titled Cookie consent (sections=${parseSections})`, async () => {
    for (const controls of [
      "",
      "<button>Explore features</button>",
      '<input type="button" value="Explore features">',
      '<button value="accept">Explore features</button>',
      '<footer><span id="choice-label">Explore features</span></footer><button aria-labelledby="choice-label" aria-label="Accept all">Accept all</button>',
    ]) {
      const description = "Our platform helps teams manage privacy choices.";
      const result = await sync(
        `<section role="region" aria-labelledby="product-heading">
          <h1 id="product-heading">Cookie consent</h1><p>${description}</p>${controls}
        </section>`,
        parseSections
      );
      expect(result.events).toHaveLength(1);
      expect(result.events[0].payload_text).toContain(description);
    }
  });

  test(`removes conventional banner class tokens (sections=${parseSections})`, async () => {
    for (const className of [
      "cookie-banner",
      "visible cookie_banner overlay",
    ]) {
      const consent = `<div class="${className}"><p>We use necessary cookies with your consent.</p><button>Accept all</button></div>`;
      const onlyBanner = await sync(document(consent), parseSections);
      expect(onlyBanner.events).toEqual([]);
      expect(onlyBanner.checkpoint.hashes).toEqual({});

      const withBusiness = await sync(
        document(`<main><h1>Reporting</h1><p>${business}</p></main>${consent}`),
        parseSections
      );
      expect(withBusiness.events).toHaveLength(1);
      expect(withBusiness.events[0].payload_text).toContain(business);
      expect(withBusiness.events[0].payload_text).not.toContain(
        "necessary cookies"
      );
    }
  });

  test(`a full document containing only consent UI supplies no evidence (sections=${parseSections})`, async () => {
    const result = await sync(document(banner()), parseSections);
    expect(result.events).toEqual([]);
    expect(result.checkpoint.hashes).toEqual({});
  });

  test(`document titles stay in metadata instead of page evidence (sections=${parseSections})`, async () => {
    const result = await sync(
      document(`<main><h1>Reporting</h1><p>${business}</p></main>${banner()}`),
      parseSections
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].payload_text).not.toContain("Analytics platform");
    expect(result.events[0].payload_text).toContain(business);
    if (!parseSections) {
      expect(result.events[0].title).toBe("Analytics platform");
      expect(result.events[0].metadata?.meta_title).toBe("Analytics platform");
    }
  });

  test(`recognizes consent dialogs labelled by heading references (sections=${parseSections})`, async () => {
    const result = await sync(
      `<main><h1>Analytics platform</h1><p>${business}</p></main>
      <div role="dialog" aria-labelledby="cookie-label preference-label">
        <h2><span id="cookie-label">Cookie</span> <span id="preference-label">preferences</span></h2>
        <p>We use necessary cookies with your consent for marketing measurement.</p>
        <button>Accept all</button>
      </div>`,
      parseSections
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].payload_text).toContain(business);
    expect(result.events[0].payload_text).not.toContain("necessary cookies");
  });

  test(`retains non-consent labelled content (sections=${parseSections})`, async () => {
    for (const heading of [
      '<h1 id="product-label">Privacy platform</h1>',
      '<header><h1 id="product-label">Privacy platform</h1></header>',
    ]) {
      const result = await sync(
        `<div role="region" aria-label="Cookie consent" aria-labelledby="product-label">
          ${heading}<p>${business}</p><button>Accept all</button>
        </div>`,
        parseSections
      );
      expect(result.events).toHaveLength(1);
      expect(result.events[0].payload_text).toContain(business);
    }
  });
}

test("omits nested page chrome and non-content nodes while preserving business content", async () => {
  const result = await sync(
    document(`<header><nav><div>Navigation</div></nav></header>
    <main><p>${business}</p><script>window.tracking = true</script>
    <style>.tracking {display:block}</style><input value="Hidden value"></main>
    <footer><aside>Footer links</aside></footer>`)
  );
  expect(result.events).toHaveLength(1);
  expect(result.events[0].payload_text).toBe(business);
});

test("a consent banner alone supplies no company evidence or successful content hash", async () => {
  const result = await sync(banner());
  expect(result.events).toEqual([]);
  expect(result.checkpoint.hashes).toEqual({});
});

test("recognizes consent dialogs and conventional banner containers without inspecting business vocabulary", async () => {
  const containers = [
    '<div role="dialog" aria-label="Cookie preferences">',
    '<div role="dialog" aria-label="Cookie preferences" aria-labelledby="missing-label">',
    '<section role="alertdialog" aria-label="Cookie settings">',
    '<div id="onetrust-consent-sdk">',
    '<div id="onetrust-banner-sdk">',
    '<div id="CybotCookiebotDialog">',
    '<div id="cookie-banner">',
    '<div id="cookie_banner">',
  ];
  for (const opening of containers) {
    const closing = opening.startsWith("<section") ? "</section>" : "</div>";
    const result = await sync(
      `<main><p>${business}</p></main>${opening}<p>Necessary cookies and consent settings.</p>${closing}`
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].payload_text).toBe(business);
  }
});

test("consent-banner changes do not change source identity or re-emit unchanged business content", async () => {
  const content = `<main><h1>Analytics platform</h1><p>${business}</p></main>`;
  const first = await sync(content + banner());
  expect(first.events).toHaveLength(1);
  expect(first.events[0].origin_id).toStartWith("web_page_");
  const second = await sync(
    content + banner("Allow all"),
    false,
    first.checkpoint
  );
  expect(second.events).toEqual([]);
  expect(second.checkpoint.hashes).toEqual(first.checkpoint.hashes);
});

function stripTime({ occurred_at: _occurredAt, ...event }: any) {
  return event;
}

test("an edit emits only the changed section after quiet, empty and failed syncs", async () => {
  const other = "https://site.example/other";
  const page = (a: string) =>
    `<main><h1>Alpha</h1><p>${a}</p><h2>Beta</h2><p>Second section.</p></main>`;
  let html: () => string = () => page("First text.");
  const connector: any = new WebsiteConnector();
  connector.PAGE_DELAY_MS = 0;
  connector.fetchPage = async (requested: string) => ({
    html: requested === url ? html() : page("Other page."),
    finalUrl: requested,
  });
  const run = (checkpoint: any, urls = [url, other]) =>
    runSync(connector, { feedKey: "pages", config: { urls }, checkpoint });

  let last = await run(null);
  expect(last.events).toHaveLength(4);
  const down = () => {
    throw new Error("HTTP 503");
  };
  for (const [body, failed] of [
    [html, 0],
    [() => "", 0],
    [down, 1],
  ] as const) {
    html = body;
    last = await run(last.checkpoint);
    expect(last.events).toEqual([]);
    expect(last.metadata).toMatchObject({
      pages_scraped: 2 - failed,
      pages_failed: failed,
    });
  }
  // With no page read at all the sync fails and leaves the checkpoint alone.
  await expect(run(last.checkpoint, [url])).rejects.toThrow("HTTP 503");

  html = () => page("Edited text.");
  last = await run(last.checkpoint);
  expect(last.events.map((event) => event.title)).toEqual(["Alpha"]);
});

async function read(
  html: string,
  config: any,
  query: unknown = url,
  page: any = {}
) {
  const connector: any = new WebsiteConnector();
  const fetched: string[] = [];
  connector.fetchPage = async (requested: string) => {
    fetched.push(requested);
    return { html, finalUrl: url };
  };
  const result = await connector.read({
    feedKey: "pages",
    query,
    config,
    ...page,
  });
  return { result, fetched };
}

for (const parseSections of [false, true]) {
  test(`a source read of one URL returns the rows its sync emits (sections=${parseSections})`, async () => {
    const html = document(
      `<main><h1>Reporting</h1><p>${business}</p><h2>Pricing</h2><p>Plans start free for small teams of analysts.</p></main>${banner()}`
    );
    const synced = await sync(html, parseSections);
    const { result, fetched } = await read(html, {
      parse_sections: parseSections,
    });
    expect(fetched).toEqual([url]);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.map(stripTime)).toEqual(synced.events.map(stripTime));
    expect(result.hasMore).toBe(false);
  });
}

test("a source read pages one page's section rows by limit and offset", async () => {
  const html = document(
    `<main><h1>Reporting</h1><p>${business}</p><h2>Pricing</h2><p>Plans start free for small teams of analysts.</p></main>`
  );
  const all = (await read(html, {})).result.rows;
  expect(all).toHaveLength(2);
  const first = (await read(html, {}, url, { limit: 1 })).result;
  expect(first.rows.map(stripTime)).toEqual([stripTime(all[0])]);
  expect(first.hasMore).toBe(true);
  const second = (await read(html, {}, url, { limit: 1, offset: 1 })).result;
  expect(second.rows.map(stripTime)).toEqual([stripTime(all[1])]);
  expect(second.hasMore).toBe(false);
});

test("a source read of a consent-only page returns no rows", async () => {
  const { result } = await read(document(banner()), { parse_sections: false });
  expect(result.rows).toEqual([]);
  expect(result.hasMore).toBe(false);
});

test("a source read rejects anything but one http(s) URL before fetching", async () => {
  for (const query of [
    undefined,
    "",
    "posthog.com",
    " https://site.example/",
    `${url} https://other.example/`,
    "ftp://site.example/file",
    "javascript:alert(1)",
  ]) {
    const connector: any = new WebsiteConnector();
    let fetched = false;
    connector.fetchPage = async () => {
      fetched = true;
      return { html: "", finalUrl: url };
    };
    const error = await connector
      .read({ feedKey: "pages", query, config: {} })
      .then(
        () => null,
        (e: any) => e
      );
    expect(error?.status).toBe(400);
    expect(fetched).toBe(false);
  }
});

test("page fetch failures carry the upstream status for typed read errors", async () => {
  const realFetch = globalThis.fetch;
  try {
    for (const [response, status] of [
      [new Response("gone", { status: 404 }), 404],
      [new Response("busy", { status: 503 }), 503],
      [
        new Response("%PDF", {
          headers: { "content-type": "application/pdf" },
        }),
        415,
      ],
    ] as const) {
      globalThis.fetch = (async () => response) as unknown as typeof fetch;
      const error = await (new WebsiteConnector() as any)
        .read({ feedKey: "pages", query: url, config: {} })
        .then(
          () => null,
          (e: any) => e
        );
      expect(error?.status).toBe(status);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

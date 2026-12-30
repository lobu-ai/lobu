// biome-ignore-all lint/a11y/useSemanticElements: fieldset and search bring their own layout; the roles say the same
import React, { useState, useEffect, useRef } from "react";
import {
  defineView,
  sql,
  useParams,
  tool,
  useHost,
  useQuery,
  useScope,
  useAction,
} from "@lobu/views";
import {
  Button,
  DataTable,
  SearchField,
  SelectField,
  LoadingState,
  EmptyState,
  ErrorState,
  Link,
} from "@lobu/views/components";

export const view = defineView({
  key: "action-list",
  name: "High-value tasks",
  description:
    "Review priorities, follow subtasks and dependencies, assign ready work and check agent activity.",
  attach: [{ workspace: true }, { collection: "task" }],
  params: {
    section: { type: "string", default: "picks" },
    show: { type: "string", default: "active" },
    task: { type: "number", default: 0 },
  },
  actions: {
    reparent: { reparents: { entityType: "task", parentEntityType: "task" } },
    block: {
      changesLink: {
        operation: "link",
        relationshipType: "blocks",
        fromEntityType: "task",
        toEntityType: "task",
        acyclic: true,
      },
    },
    unblock: {
      changesLink: {
        operation: "unlink",
        relationshipType: "blocks",
        fromEntityType: "task",
        toEntityType: "task",
      },
    },
    relate: {
      changesLink: {
        operation: "link",
        relationshipType: "related-to",
        fromEntityType: "task",
        toEntityType: "task",
      },
    },
    unrelate: {
      changesLink: {
        operation: "unlink",
        relationshipType: "related-to",
        fromEntityType: "task",
        toEntityType: "task",
      },
    },
    decideWork: { updates: { entityType: "task", fields: ["home_choice"] } },
    feedback: {
      updates: { entityType: "task", fields: ["home_feedback", "home_note"] },
    },
    close: { updates: { entityType: "task", fields: ["status"] } },
    keep: { updates: { entityType: "task", fields: ["observed_at"] } },
    offer: {
      emits: "task.offered",
      updates: {
        entityType: "task",
        fields: ["home_target", "home_revision", "home_brief"],
      },
    },
    withdraw: {
      updates: {
        entityType: "task",
        fields: [
          "home_target",
          "home_revision",
          "home_brief",
          "home_claimed_by",
          "home_result",
        ],
      },
    },
  },
});

// Each registration is an activity source. The server's app key is the offer target.
function AppReader({ prefix, version, done }) {
  const [scan, next] = useState({ after: null, visited: [], items: [] });
  const page = useQuery(
    tool("list_connected_apps", {
      ...(prefix ? { skill_prefix: prefix } : {}),
      ...(scan.after ? { cursor: scan.after } : {}),
    }),
    { live: false }
  );
  useEffect(() => {
    if (page.loading) return;
    const fail = (error) => done({ version, error, items: null });
    const data = page.data;
    if (page.error) return fail(page.error);
    if (
      page.truncated ||
      !Array.isArray(data?.items) ||
      data.items.some(
        (t) => !t?.client_id || !t?.app_key || typeof t.title !== "string"
      )
    )
      return fail("Connected Apps returned an incomplete list.");
    const items = scan.items.concat(data.items);
    if (data.next_cursor === null) {
      done({ version, items });
      return;
    }
    if (!data.next_cursor || scan.visited.includes(data.next_cursor))
      return fail("Couldn’t finish loading Connected Apps.");
    next({
      after: data.next_cursor,
      visited: scan.visited.concat(data.next_cursor),
      items,
    });
  }, [page.data, page.loading, page.error, page.truncated]);
  return null;
}
function appGroups(items) {
  const groups = new Map();
  for (const t of items || []) {
    if (!groups.has(t.app_key))
      groups.set(t.app_key, {
        key: t.app_key,
        name: t.title || t.app_key,
        brand: appBrand(t.title || t.app_key),
        clients: [],
      });
    const g = groups.get(t.app_key);
    if (!g.clients.includes(t.client_id)) g.clients.push(t.client_id);
  }
  const list = [...groups.values()],
    names = new Map();
  for (const g of list) names.set(g.name, (names.get(g.name) || 0) + 1);
  for (const g of list) if (names.get(g.name) > 1) g.name += " (" + g.key + ")";
  return list.sort(
    (a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
  );
}
const openRoute = { name: "Any of my agents", key: "open", brand: "open" };
const appByKey = (apps, k) =>
  k === "open" ? openRoute : apps.find((a) => a.key === k);
const provider = (apps, k) => appByKey(apps, k)?.name || k;
// Artwork only. Labels, available destinations, grouping and authorization come from Connected Apps.
// Owletto's agent icon assets and Simple Icons. Codex, Claude Code and Grok vector paths from
// https://github.com/lobehub/lobe-icons/tree/master/packages/static-svg/icons
/*!
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
const marks = {
  openai: {
    path: "M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z",
  },
  claude: {
    path: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
    color: "#D97757",
  },
  claudecode: {
    color: "#D97757",
    path: "M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z",
  },
  grok: {
    path: "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815",
  },
  codex: {
    path: "M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z",
  },
  muse: {
    path: "M24.6257 16.1214C28.2365 16.1214 30.8187 18.9408 30.8187 23.3643C30.8185 27.7868 30.1055 31.7765 28.9225 40.2466C28.0743 46.1813 26.62 55.2418 26.0132 59.0088C27.1782 56.7815 29.9074 51.5757 30.3914 50.5982C36.1081 39.061 42.0657 28.7544 43.7826 26.0254C46.0594 22.382 48.062 20.9229 51.1597 20.9229C52.7685 20.923 54.6826 21.7357 55.6315 22.819C56.9178 24.2895 57.1859 26.6602 57.1411 29.244C57.0738 33.2073 56.5599 39.5264 55.8553 46.5698C55.5416 49.7057 54.9365 56.1066 54.5288 60.4004C58.1883 53.8532 64.9609 41.8109 67.6921 37.6058C70.0727 33.9402 72.466 31.5797 75.6836 31.5796C78.4595 31.5796 81.8809 33.5416 81.6772 38.7573C81.3774 46.4556 80.2673 63.2232 79.7607 70.7479C83.1662 65.7913 87.6377 58.4543 89.3148 55.6966C91.0104 52.908 92.75 50.6542 95.3898 50.5778C98.0987 50.4995 99.913 52.341 99.9959 55.1839C100.078 58.0277 98.3835 61.2256 96.1344 64.856C93.6937 68.7957 90.9621 73.0123 87.6383 76.9491C84.3148 80.8856 81.2604 83.8782 76.5991 83.8786C72.4243 83.8786 69.4869 81.1043 69.283 76.0254C69.1768 73.364 69.6804 67.6405 70.0602 63.1673C70.5 57.9875 71.0315 52.9861 71.403 49.6786C67.7337 56.3979 60.0101 70.4676 56.5348 75.9603C53.1343 81.3339 51.4774 83.2269 47.8882 83.2275C44.2977 83.2275 42.7226 80.6416 42.6717 76.7497C42.6142 72.5285 45.7852 47.1821 46.8587 38.737C45.1183 42.4616 40.839 51.6056 38.1551 57.0435C35.5587 62.3055 31.204 71.3978 28.0436 76.6357C25.7668 80.4094 23.2092 83.2273 19.4173 83.2275C15.6252 83.2275 13.4847 80.6784 13.4847 76.5788C13.4847 72.4794 14.6716 65.6492 15.9465 57.1777C16.5839 53.0781 17.3108 48.6133 18.1315 43.8761C18.7324 40.448 19.7764 34.4169 20.4183 30.7129C17.502 35.2539 12.2536 43.4278 10.6567 45.8903C8.88113 48.6291 7.28747 50.626 4.64681 50.6266C1.7329 50.6266 0.000532901 48.3522 0 45.7113C0 43.0703 1.34323 41.0344 3.52376 37.4512C6.32403 32.8465 11.3578 26.57 14.1154 23.2747C17.3656 19.3912 20.6139 16.1219 24.6257 16.1214Z",
  },
  anthropic: {
    path: "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z",
  },
  cursor: {
    path: "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
  },
  gemini: {
    path: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
  },
  opencode: {
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABzUlEQVR4AeycQQrCQBAEF1+g6J/0o5LPCXmCnnNx0E2nNqGEPciw024VffV0PZ/fHo7BqflBCSgAxd+aAhQAE4DjbYACYAJwvA1QAEwAjrcBCgAIDBRpA2AZClAATACOtwEKgAnA8TZAATABOD7egNc8tz2ftJ+4gPQD9r5fAbDBDQXALx00XgGwGAUoACYAx9sABcAE4HgboACYABxvAxSwJHC7XFryLNP4bzYg7KBar4CKUHiugDDgar0CKkLhuQLCgKv1CqgIhecKCAOu1iugIhSeKyAMuFqvgIpQeK6AMOBq/XAC7o9H6z5fdlRAtp4PJ2BrAHSeAmADClAATACOtwEKgAnA8TZAATABON4GKAAmAMev2AD4JTuNVwAsTgEKgAnA8TZAATABON4GKAAmAMfbAAXABOB4G9ApoPe6AnoJdt5XQCfA3uvDCXhOU0ueXmBr3x9OwNoPHH2fAmBDClAATACOtwEKgAnA8TZAAX8QONAVGwDLVIACYAJwfLwByf/+2WJ32k9cQPoBe9+vANigAhQAE4DjbYACYAJw/A8NgH/pQeMVAItVgAJgAnC8DVAATACOtwEKgAnA8TZAATABON4GFALS4w8AAAD//x7wkLQAAAAGSURBVAMAKj5LkLSa6SQAAAAASUVORK5CYII=",
  },
  instinct: {
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAACWFBMVEX07+zz7uvx7OkWFhXu6efw6+nz7etnZWQcHBsaGhnV0M6no6Hy7eppZ2Zta2nm4d++urgiIiEjIyIiISDl4N20sK3n4t88Ojnk393OysdDQkG/u7l0cnAbGxogIB/p5OHh3Nmrp6W7uLbt6Obs5+Tv6ufd2daFg4HBvbuSj47z7+uyrqzr5+SXlJPl392wrKpeXFrl4N7Z1NLv6edycG5gXl3o4+BJR0fr5uOgnZvg29nq5eJLSkl5dnWMiYjEwL1FREOVkpBQTk3QzMnd2NUmJiUsKyuBf32ZlpQ0MzI+PTwfHh7W0c8eHR0uLi2PjYtNS0oaGRkXFxZZV1YtLCwVFRQZGBgUFBPj3duIhYPa1dNTUlC5trOUkY/v6+jKxsTb1tPc19VwbWzCvruhnpzh3dqJh4RcW1mtqaeempm5tbPAvLp7eHdSUE9KSEg1NDNfXVw9Ozvn4d9EQ0JtbGopKShAPj6Oi4m0sa/Rzcrx6+mopaPNycevq6mloqGIhIN5d3W6trTKx8Rta2rs5+VVU1J8eXhgX13j3tt9e3nFwb5APz4lJSRGREOFgoCsqKaem5k2NDQpKCc6OjhlY2KBfn2Rjo3JxMJmZGPX09Cjn52DgH+qpqTOycfu6uefnJl2dHN/fXual5Xb1tSNioizr62Afnzd2NZXVVVraWfAu7nIxMFraGdzcW8/Pj7Z1dNBQD9qaGdiYF5samnY09GppqPf2tcyMTGKiIbJxcIxMC+xratOTUyAfHtYVlU6OTnUz81WVVSWk5G9ubejoJ3Lx8WKh4ZHRUSMrYZ9AAAATmVYSWZNTQAqAAAACAAEARoABQAAAAEAAAA+ARsABQAAAAEAAABGASgAAwAAAAEAAgAAAhMAAwAAAAEAAQAAAAAAAAAAAEgAAAABAAAASAAAAAFvySO6AAAC00lEQVRYw2NgGAU0BlWGCmp6LOTr9zkkwzvDpPwAmdpZDzsJM4eHMnMc7yLPAGmpsCCh/ELBIGa/flYy9MvbTgoMnhDv7NHpGT7FhZwAmMjZfZSJgYHJoi98ciMZBlQKc1oyghhax0IF69hIN0DBi+MIhHEwzK+WkYww4OPcJ8nEwLil3pXTQYAMLzAlB7uuM03a7CXM7NtgRlY8FlnmCckyhzLLNaeSmxS5Uvraczc5SpCfmBnNamqMKMgM1rWteRlsFORGAQdBOYPl5Ou32tvjzSGuz0iuflb3/ZN8ZYU6dcjUz5M1mbPHT1yqezWZBji3c/j5yblXBOSQF4yq/kKyJQFh6tYeGxLIMkCnTfi4ZCuzI2OL5hKyUoIIH3t2hyknMBuJ8SqSYQKr/Vp7ppY2IQ0gm5s9nvSoXMy3lIeBR7esCeSYyEUqpOYBEe5lIGdz20iDuKkLM0h0goJdHjdIi75UJtg8yQVcpJmgUegqCqKVch0hLppvS1pcsgeVVoLo+BV8EJuzdJVIStHszNGGIFpiTbEYWEBCcY4GSbWSTY4FyOWrzP0qwE7gMXLmIikV+FiBKP6kQFkTY0goMJKTq+23+3pvFKOgRBIt9fZMk6fAAO1dcunVLuTrZ/R32tPfYGdGtgFMvAE75CdMtCPbgPXBvbt5dgasJNuARi8ZLgZ+d6k4cquVkl57YHGo7TmXTAP4ZWz5gZQYXzmZBljwCoCLMiVeVvLiIIZdGVI+m3CRZQCrR+Q8CEt9lhY5BqjEikJrFO00sloIHdXroazpBtlkREGGpj8/lK2Wrq5CsgFGNiHs26Bs49mmhqS3lN04DBLh2Zp9JskGZAoHFljBOBJJmiTHw1ZBDhl42POkREeQakBdSLEAohRMLrRUJrEs4e6uR9Kill+oSFozI07XVBKZHyvoFEWaE1yyVJG5EdOmJpLoBxYmFD6LCCvDKMAOANGWiqqbEbEMAAAAAElFTkSuQmCC",
  },
};
function appBrand(title) {
  const s = title
    .toLowerCase()
    .trim()
    .replace(/[._-]+/g, " ");
  if (/^(?:anthropic +)?claude +code\b/.test(s)) return "claudecode";
  if (/^(?:anthropic +)?claude\b/.test(s)) return "claude";
  if (/^(?:openai +)?codex\b/.test(s)) return "codex";
  if (/^(?:chatgpt|openai)\b/.test(s)) return "openai";
  if (/^(?:google +)?gemini\b/.test(s)) return "gemini";
  if (/^(?:xai +)?grok(?:bot)?\b/.test(s)) return "grok";
  if (/^(?:meta +)?muse\b/.test(s)) return "muse";
  if (/^open *code\b/.test(s)) return "opencode";
  return s.match(/^(cursor|anthropic|instinct|lobu)\b/)?.[1] || "app";
}
function AppMark({ app }) {
  const grad = React.useId(),
    [broken, fail] = useState(null);
  if (!app) return null;
  const key = app.brand,
    art = marks[key],
    muse = key === "muse",
    codex = key === "codex";
  return (
    <span className="hm-mark" aria-hidden="true" data-brand={key}>
      {key === "open" ? (
        <Glyph name="agents" size={18} />
      ) : key === "lobu" ? (
        <svg viewBox="-8 -7.3 116 116" fill="currentColor" aria-hidden="true">
          <rect x="0" y="0.5" width="45" height="100" />
          <circle cx="77" cy="23" r="23" />
          <path d="M55 55.96h45v22.5a22.5 22.5 0 0 1-45 0Z" />
        </svg>
      ) : art?.path ? (
        <svg
          aria-hidden="true"
          viewBox={muse ? "0 0 100 100" : codex ? "2 2 20 20" : "0 0 24 24"}
          fill={art.color || "currentColor"}
        >
          {muse && (
            <defs>
              <linearGradient
                id={grad}
                x1="133.245"
                y1="109.046"
                x2="24.9203"
                y2="-12.5565"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset=".254808" stopColor="#0082FB" />
                <stop offset=".697115" stopColor="#0064E0" />
                <stop offset="1" stopColor="#0040DC" />
              </linearGradient>
            </defs>
          )}
          {codex && (
            <defs>
              <linearGradient
                id={grad}
                x1="12"
                x2="12"
                y1="3"
                y2="21"
                gradientUnits="userSpaceOnUse"
              >
                <stop stopColor="color-mix(in srgb,#8B80FF 82%,currentColor)" />
                <stop
                  offset="1"
                  stopColor="color-mix(in srgb,#3941FF 82%,currentColor)"
                />
              </linearGradient>
            </defs>
          )}
          <path
            d={art.path}
            fillRule={
              key === "claudecode" || key === "grok" ? "evenodd" : undefined
            }
            fill={muse || codex ? "url(#" + grad + ")" : undefined}
          />
        </svg>
      ) : art?.src && broken !== key ? (
        <img src={art.src} alt="" onError={() => fail(key)} />
      ) : (
        <Glyph name="app" size={18} />
      )}
    </span>
  );
}
function ContactSource({ row }) {
  const { app, seen } = row;
  const client = row.client_id || app.clients[0];
  return (
    <div className="hm-app">
      <Link href={"agents/connected/" + encodeURIComponent(client)}>
        <AppMark app={app} />
        <strong
          title={
            "Open " +
            app.name +
            " in Connected Apps" +
            (app.clients.length > 1 && seen
              ? " · most recent sign-in activity"
              : "")
          }
        >
          {app.name}
        </strong>
      </Link>
      {app.clients.length > 1 && (
        <span
          className="hm-signins hm-quiet"
          title="Activity includes all active sign-ins for this app"
        >
          {app.clients.length} sign-ins
        </span>
      )}
      {seen && (
        <div className="hm-quiet hm-contact-short">
          <When at={seen} />
        </div>
      )}
    </div>
  );
}
function appRows(data, apps) {
  const byClient = new Map();
  for (const row of data) {
    if (!byClient.has(row.client_id)) byClient.set(row.client_id, []);
    byClient.get(row.client_id).push(row);
  }
  return apps
    .map((app) => {
      const entries = app.clients.flatMap((id) => byClient.get(id) || []);
      const calls = entries
        .filter((e) => e.call_id)
        .sort(
          (a, b) =>
            ms(b.seen) - ms(a.seen) || Number(b.call_id) - Number(a.call_id)
        );
      const returned = entries.reduce(
        (at, r) => (ms(r.returned) > ms(at) ? r.returned : at),
        null
      );
      return { app, ...calls[0], earlier: calls.slice(1, 4), returned };
    })
    .sort(
      (a, b) => ms(b.seen) - ms(a.seen) || a.app.name.localeCompare(b.app.name)
    );
}
function AppTrouble({ error, retry }) {
  return (
    <div className="hm-quiet" role="status">
      {error || "Reading Connected Apps…"}{" "}
      {error && (
        <button type="button" className="hm-link" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  );
}
function CallReader({ ids, signature, done }) {
  const [past, append] = useState({ offset: 0, data: [] });
  const batch = ids.slice(past.offset, past.offset + 100);
  const q = useQuery(activityRead(batch), { live: false });
  useEffect(() => {
    if (q.loading) return;
    const error =
      q.error ||
      (!Array.isArray(q.data) ||
      q.truncated ||
      q.truncatedColumns?.length ||
      batch.some((id) => !q.data.some((r) => r.client_id === id))
        ? "Activity is incomplete."
        : null);
    if (error) {
      done({ signature, error });
      return;
    }
    const offset = past.offset + batch.length,
      data = past.data.concat(q.data);
    if (offset >= ids.length) done({ signature, data });
    else append({ offset, data });
  }, [q.loading, q.data, q.error, q.truncated]);
  return null;
}
function RecipientContact({ data, apps }) {
  const row = appRows(data, apps)[0];
  return (
    <div role="status" className="hm-last-contact hm-quiet">
      {row?.seen ? (
        <>
          Last activity here · {activityName(row)} · <When at={row.seen} />
        </>
      ) : (
        "No visible calls here in the past 7 days."
      )}
    </div>
  );
}
function ActivityBatch({
  apps,
  refresh,
  version,
  extra = false,
  recipient = false,
}) {
  const ids = apps.flatMap((a) => a.clients);
  const [read, receive] = useState(null);
  const signature = JSON.stringify(ids);
  if (!ids.length)
    return (
      <p className="hm-quiet">
        {extra
          ? "No other connected apps."
          : "No connected app has an enabled task pickup instruction."}
      </p>
    );
  return (
    <>
      <CallReader
        key={version + signature}
        ids={ids}
        signature={signature}
        done={receive}
      />
      {read?.signature !== signature ? (
        <LoadingState lines={recipient ? 1 : 3} />
      ) : read.error ? (
        <AppTrouble error={read.error} retry={refresh} />
      ) : recipient ? (
        <RecipientContact data={read.data} apps={apps} />
      ) : (
        <Activity data={read.data} apps={apps} extra={extra} />
      )}
    </>
  );
}
// Keep the type's Activity pane when the host intercepts a full-page events link.
const taskHistoryHref = "events?type=task&view=activity&semantic_type=change";
function AgentPanel({ roster, inventory, providers, apps, refresh, version }) {
  const [showOther, toggle] = useState(false);
  const others = apps.filter((a) => !providers.some((e) => e.key === a.key));
  const props = { refresh, version };
  return (
    <section aria-label="Connected agents">
      <div className="hm-bar hm-acthead">
        <h2>
          Agent activity <span className="hm-quiet">· Past 7 days</span>
        </h2>
        <Link href={taskHistoryHref}>
          <span>
            Task <span className="hm-history-detail">history in </span>Activity
          </span>
          <Glyph name="next" size={13} />
        </Link>
      </div>
      {roster?.items && <ActivityBatch apps={providers} {...props} />}
      {!roster?.items || !inventory?.items ? (
        <AppTrouble error={roster?.error || inventory?.error} retry={refresh} />
      ) : (
        others.length > 0 && (
          <details
            className="hm-older"
            onToggle={(e) => toggle(e.currentTarget.open)}
          >
            <summary>Other connected apps · {others.length}</summary>
            <p className="hm-quiet">
              These apps have no enabled instruction for picking up tasks.
            </p>
            {showOther && <ActivityBatch apps={others} extra {...props} />}
          </details>
        )
      )}
    </section>
  );
}
// The Automation that wrote the latest ranking, and the last edit of each task.
const scheduleRead = sql`SELECT a.status, a.last_run_completed_at AS checked, a.next_run_at AS due,
       a.consecutive_scheduled_failures AS failures, a.schedule_auto_paused_at AS paused,
       (SELECT updated_at FROM entities WHERE entity_type='task' AND deleted_at IS NULL AND NOT (metadata ? 'home_cycle') ORDER BY updated_at DESC, id DESC LIMIT 1) AS changed,
       recent.id AS task_id, recent.updated_at AS edited_at
FROM (SELECT 1) one
LEFT JOIN automations a ON a.id=(
  SELECT (e.metadata->>'review_automation')::int FROM events e
  WHERE e.semantic_type='task.priority_review' AND e.metadata->>'origin'='scheduled'
  ORDER BY e.created_at DESC LIMIT 1
)
LEFT JOIN (
  SELECT id, updated_at FROM entities WHERE entity_type='task' AND deleted_at IS NULL
  ORDER BY updated_at DESC, id DESC LIMIT 500
) recent ON true
ORDER BY recent.updated_at DESC, recent.id DESC LIMIT 500`;
const activityRead = (ids) => sql`WITH apps AS (
  SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS client_id
)
SELECT apps.client_id, ping.call_id, ping.seen, ping.tool, ping.ok, ping.methods, submitted.returned
FROM apps
LEFT JOIN LATERAL (
   SELECT e.created_at AS returned FROM events e
   WHERE e.client_id=apps.client_id AND e.semantic_type='audit' AND e.origin_type='tool_invocation'
     AND e.created_at >= CURRENT_TIMESTAMP - interval '7 days'
     AND e.payload_data->'sdk_methods' @> '["automations.completeWindow"]'::jsonb
     AND e.payload_data->>'success'='true'
   ORDER BY e.created_at DESC LIMIT 1
) submitted ON true
LEFT JOIN LATERAL (
   SELECT e.id AS call_id, e.created_at AS seen, e.metadata->>'tool_name' AS tool,
      e.payload_data->>'success' AS ok, e.payload_data->'sdk_methods' AS methods
   FROM events e WHERE e.client_id = apps.client_id AND e.origin_type='tool_invocation' 
     AND e.semantic_type='audit' AND e.created_at >= CURRENT_TIMESTAMP - interval '7 days'
   ORDER BY e.created_at DESC, e.id DESC LIMIT 4
) ping ON true
LIMIT 400`;
const active = (m) => ["open", "review"].includes(m.status);
const closed = (m) => ["done", "deferred", "dismissed"].includes(m.status);
const delay = (m) =>
  m.home_feedback === "later" &&
  (!m.home_feedback_at ||
    Date.parse(m.home_feedback_at) > Date.now() - 86400000);
const hidden = (m) => m.home_feedback === "not_relevant" || delay(m);
const fmt = (t) =>
  Number.isFinite(Date.parse(t))
    ? new Date(t).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "time unknown";
const uid = () =>
  globalThis.crypto?.randomUUID?.() ||
  "offer-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);
const guardKeys = [
  "status",
  "home_feedback",
  "home_note",
  "home_target",
  "home_revision",
  "home_brief",
  "home_claimed_by",
  "home_claimed_at",
  "home_result",
];
const guard = (m) =>
  Object.fromEntries(
    [
      ...guardKeys,
      ...(m.home_cycle
        ? ["home_cycle_at", "home_response_at", "home_choice"]
        : []),
    ].map((k) => [k, m[k] ?? null])
  );
function waiting(apps, m, eligible) {
  const open = m.home_target === "open";
  if (
    eligible &&
    !(open ? eligible.length : eligible.some((a) => a.key === m.home_target))
  )
    return open
      ? "No eligible agent connected"
      : provider(apps, m.home_target) + " is unavailable for pickup";
  return open
    ? "Open for pickup"
    : "Waiting for " + provider(apps, m.home_target);
}
const ms = (t) => (Number.isFinite(Date.parse(t)) ? Date.parse(t) : 0);
const quietEdit = (at) => ms(at) > 0 && Date.now() - ms(at) >= 7 * 86400000;
function When({ at, absolute = false }) {
  if (!ms(at)) return <span className="hm-quiet">Not recorded</span>;
  const min = Math.floor((Date.now() - ms(at)) / 60000);
  const caption =
    absolute || min < -1 || min >= 1440
      ? fmt(at)
      : min <= 0
        ? "just now"
        : min < 60
          ? min + "m ago"
          : Math.floor(min / 60) +
            "h" +
            (min % 60 ? " " + (min % 60) + "m" : "") +
            " ago";
  return (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {caption}
    </time>
  );
}
function Freshness({ query, meta, updatedHigh, showHigh }) {
  const row = query.data?.[0];
  if (query.error || query.truncated || (query.data && !row))
    return (
      <span className="hm-quiet">
        Schedule unavailable.{" "}
        <button type="button" className="hm-link" onClick={query.refetch}>
          Retry
        </button>
      </span>
    );
  if (!row) return <span className="hm-quiet">Checking schedule…</span>;
  if (!row.status) return null;
  const newer =
    ms(meta?.reviewed_at) > 0 && ms(row.changed) > ms(meta.reviewed_at);
  const due = ms(row.due),
    now = Date.now();
  const warning = row.paused
    ? "Automation paused"
    : row.status !== "active"
      ? "Automation inactive"
      : Number(row.failures) > 0
        ? "Recent run failed"
        : null;
  return (
    <div className="hm-fresh hm-quiet">
      {row.checked && (
        <span>
          Last run <When at={row.checked} />
        </span>
      )}
      {warning ? (
        <strong className="hm-warn">{warning}</strong>
      ) : due > 0 && due <= now ? (
        <span className={now - due >= 900000 ? "hm-warn" : ""}>
          Check due <When at={row.due} />
        </span>
      ) : null}
      {newer &&
        (updatedHigh ? (
          <button
            type="button"
            className="hm-link hm-changes"
            onClick={showHigh}
          >
            {updatedHigh} high-priority {updatedHigh === 1 ? "task" : "tasks"}{" "}
            changed since review <Glyph name="next" size={13} />
          </button>
        ) : (
          <strong className="hm-warn">Tasks changed since review</strong>
        ))}
    </div>
  );
}
function activityName(entry) {
  const methods = Array.isArray(entry?.methods) ? entry.methods : [];
  const has = (k) => methods.includes(k);
  if (entry.ok === "false") return "Call failed";
  if (entry.ok !== "true") return "Called Lobu";
  // A single SDK call can read context and then act. Describe the action first.
  if (has("automations.completeWindow")) return "Submitted a result";
  if (has("automations.claimNextWindow")) return "Requested work";
  if (has("entities.update") || has("entities.create"))
    return "Submitted a record change";
  if (has("views.set")) return "Submitted a view";
  if (has("operations.execute")) return "Requested an operation";
  if (has("notifications.send")) return "Requested a notification";
  if (has("automations.listDue"))
    return has("notifications.list")
      ? "Checked work and inbox"
      : "Checked for work";
  if (has("notifications.list")) return "Checked inbox";
  if (has("operations.listActivity")) return "Read activity";
  if (has("views.get") || has("views.list")) return "Checked workspace views";
  if (has("operations.listRuns") || has("operations.getRun"))
    return "Checked runs";
  if (has("operations.listAvailable")) return "Checked available tools";
  if (has("knowledge.read")) return "Read workspace events";
  if (has("entities.list") || has("entities.get")) return "Read records";
  if (has("automations.list") || has("automations.get"))
    return "Checked Automations";
  if (has("skills.list")) return "Checked skills";
  if (has("search") || entry.tool === "search_memory") return "Searched memory";
  if (has("query") || entry.tool === "query_sql" || entry.tool === "query_sdk")
    return "Read workspace data";
  return "Called Lobu";
}
function Contact({ row }) {
  if (!row.seen) return <span className="hm-quiet">No visible calls</span>;
  const info = (
    <>
      <span className={row.ok === "false" ? "hm-warn" : ""}>
        {activityName(row)}
      </span>{" "}
      <span className="hm-quiet hm-contact-time">
        · <When at={row.seen} />
      </span>
    </>
  );
  return (
    <>
      {row.earlier.length ? (
        <details>
          <summary title={"More activity from " + row.app.name}>{info}</summary>
          <ul>
            {row.earlier.map((ev) => (
              <li key={ev.call_id}>
                <span className={ev.ok === "false" ? "hm-warn" : ""}>
                  {activityName(ev)}
                </span>{" "}
                <span className="hm-quiet">
                  · <When at={ev.seen} absolute />
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        info
      )}
      {row.returned && (
        <div className="hm-quiet hm-return">
          <span>Automation result</span> <When at={row.returned} />
        </div>
      )}
    </>
  );
}
function QuietTasks({ query, index, open, small }) {
  if (!query.data || query.error || query.truncated) return null;
  const rows = query.data.flatMap((item) => {
    const task = index.get(Number(item.task_id));
    return task &&
      quietEdit(item.edited_at) &&
      ["blocked", "in_progress"].includes(task.metadata.status)
      ? [{ task, at: item.edited_at }]
      : [];
  });
  const running = rows.filter(
    (r) => r.task.metadata.status === "in_progress"
  ).length;
  const counts = [
    running ? running + " in progress" : "",
    rows.length > running ? rows.length - running + " blocked" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {rows.length > 0 && (
        <details className="hm-older">
          <summary>
            <strong>
              {small ? "No edits for 7d" : "No task edit in 7 days"}
            </strong>{" "}
            <span className="hm-quiet hm-counts">{counts}</span>
          </summary>
          <p className="hm-quiet">
            Dates show the last change to each task in Lobu. Work may have
            continued elsewhere.
          </p>
          {rows.map(({ task, at }) => (
            <div className="hm-edit" key={task.id}>
              <span>
                {task.metadata.status === "blocked" ? "Blocked" : "In progress"}
              </span>
              <Headline task={task} open={open} />
              <span className="hm-quiet">
                <When at={at} />
              </span>
            </div>
          ))}
        </details>
      )}
      {query.data.length === 500 && (
        <p className="hm-quiet">
          Edit dates cover the 500 most recently edited tasks.
        </p>
      )}
    </>
  );
}
// Nothing closes a task by itself. This lists the ones that look finished or forgotten and asks.
const stillRead = sql`SELECT t.id AS task_id, t.updated_at, i.last_seen,
  CASE WHEN t.metadata->>'home_feedback'='not_relevant' THEN 'not_relevant' WHEN i.last_seen IS NOT NULL THEN 'fixed' ELSE 'quiet' END AS reason
FROM entities t
LEFT JOIN LATERAL (
  SELECT max((x.metadata->>'last_seen')::timestamptz) AS last_seen
  FROM entity_relationships r
  JOIN entity_relationship_types rt ON rt.id=r.relationship_type_id AND rt.slug='tracked-by' AND rt.deleted_at IS NULL
  JOIN entities x ON x.id=r.from_entity_id AND x.entity_type='issue' AND x.deleted_at IS NULL
  WHERE r.to_entity_id=t.id AND r.deleted_at IS NULL AND coalesce(t.metadata->>'kind','') NOT IN ('seo','content')
  HAVING count(*)>0 AND bool_and(x.metadata->>'status' IN ('resolved','ignored')) AND max((x.metadata->>'last_seen')::timestamptz) < now() - interval '7 days'
) i ON true
WHERE t.entity_type='task' AND t.deleted_at IS NULL AND NOT (t.metadata ? 'home_cycle')
  AND t.metadata->>'status' IN ('open','in_progress','review','blocked')
  AND ((t.metadata->>'home_feedback'='not_relevant' AND coalesce((t.metadata->>'observed_at')::timestamptz <= (t.metadata->>'home_feedback_at')::timestamptz, true))
    OR (i.last_seen IS NOT NULL AND coalesce((t.metadata->>'observed_at')::timestamptz <= i.last_seen + interval '7 days', true))
    OR (t.updated_at < now() - interval '30 days' AND coalesce((t.metadata->>'due_at')::timestamptz <= now(), true)))
ORDER BY t.updated_at LIMIT 51`;
function StillNeeded({ query, index, open, busy, settle }) {
  if (query.error || query.truncated)
    return (
      <p className="hm-quiet" role="status">
        Could not check for tasks you may no longer need.{" "}
        <button type="button" className="hm-link" onClick={query.refetch}>
          Retry
        </button>
      </p>
    );
  const rows = (query.data || []).slice(0, 50).flatMap((r) => {
    const task = index.get(Number(r.task_id));
    return task && !closed(task.metadata) ? [{ ...r, task }] : [];
  });
  if (!rows.length) return null;
  const day = (at) =>
    new Date(at).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
    });
  const why = (r) =>
    r.reason === "not_relevant"
      ? "You marked this not relevant, but it is still open."
      : r.reason === "fixed"
        ? "The linked error is resolved. Last seen " + day(r.last_seen) + "."
        : "No change since " + day(r.updated_at) + ".";
  return (
    <section className="hm-still" aria-label="Still needed?">
      <h2 className="hm-assign-title">
        Still needed?{" "}
        <span className="hm-quiet">
          {query.data.length > 50 ? "50+" : rows.length}
        </span>
      </h2>
      {rows.map((r) => (
        <div className="hm-still-row" key={r.task.id}>
          <div>
            <Headline task={r.task} open={open} />
            <p className="hm-quiet">{why(r)}</p>
          </div>
          <div className="hm-actions">
            <ShellButton
              disabled={busy}
              aria-label={"Keep " + r.task.name}
              onClick={() => settle(r.task, true)}
            >
              Keep
            </ShellButton>
            <ShellButton
              disabled={busy}
              aria-label={"Close " + r.task.name}
              onClick={() => settle(r.task, false)}
            >
              Close
            </ShellButton>
          </div>
        </div>
      ))}
    </section>
  );
}
function DueDate({ value }) {
  const t = ms(value);
  if (!t) return null;
  return (
    <time
      className={"hm-quiet hm-due" + (t < Date.now() ? " hm-warn" : "")}
      dateTime={value}
      title={"Task due date · " + fmt(value)}
    >
      Due{" "}
      {new Date(t).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year:
          new Date().getFullYear() === new Date(t).getFullYear()
            ? undefined
            : "numeric",
      })}
    </time>
  );
}
function Activity({ data, apps, extra }) {
  const rows = appRows(data, apps);
  return (
    <section
      className="hm-activity"
      aria-label={extra ? "Other app activity" : "Recent agent activity"}
    >
      <DataTable
        columns={[
          {
            key: "agent",
            header: extra ? "App" : "Agent",
            render: (r) => <ContactSource row={r} />,
          },
          {
            key: "contact",
            header: "Last activity",
            render: (r) => <Contact row={r} />,
          },
          {
            key: "returned",
            header: "Automation result",
            render: (r) =>
              r.returned ? (
                <When at={r.returned} />
              ) : (
                <span
                  className="hm-quiet"
                  role="img"
                  aria-label="No result visible"
                >
                  —
                </span>
              ),
          },
        ]}
        rows={rows}
        keyOf={(r) => r.app.key}
      />
    </section>
  );
}
function Claim({ task, directory }) {
  const m = task.metadata;
  return (
    <ClaimDetail
      key={JSON.stringify([task.id, m.home_claimed_by, m.home_claimed_at])}
      task={task}
      directory={directory}
    />
  );
}
function ClaimDetail({ task, directory }) {
  const m = task.metadata,
    { apps, registrations } = directory;
  const [cursor, setCursor] = useState(null);
  const history = useQuery(
    tool("read_knowledge", {
      entity_id: Number(task.id),
      semantic_type: "change",
      sort_by: "date",
      sort_order: "desc",
      limit: 16,
      ...cursor,
    })
  );
  const event = history.data?.content?.find(
    (e) =>
      e.metadata?._lobu_event_type === "entity.updated" &&
      m.home_claimed_at &&
      e.metadata?.changes?.some(
        (c) => c.field === "home_claimed_at" && c.new === m.home_claimed_at
      ) &&
      e.metadata?.changes?.some(
        (c) => c.field === "home_claimed_by" && c.new === m.home_claimed_by
      )
  );
  const actor =
    event?.client_id &&
    registrations.find((p) => p.clients.includes(event.client_id));
  // The claim may predate recent edits. Follow at most one older page automatically.
  const last = history.data?.content?.at(-1);
  const more =
    !!m.home_claimed_at &&
    !event &&
    history.data?.page?.has_more &&
    ms(last?.occurred_at) &&
    Number.isSafeInteger(Number(last?.id)) &&
    Number(last.id) > 0 &&
    Number(last.id) !== cursor?.before_id;
  const next = () =>
    setCursor({
      before_occurred_at: last.occurred_at,
      before_id: Number(last.id),
    });
  const checkingOlder = more && !cursor;
  useEffect(() => {
    if (checkingOlder && !history.loading) next();
  }, [checkingOlder, history.loading, last?.id]);
  const retry = () => {
    history.refetch();
    directory.refresh();
  };
  const checking = history.loading || checkingOlder;
  const status = checking
    ? "Checking task history…"
    : history.error || !Array.isArray(history.data?.content)
      ? "Couldn’t read task history."
      : !event
        ? more
          ? "Claim not in these changes."
          : "Claim not found in visible history."
        : !event.client_id
          ? "No app identity visible for this claim."
          : directory.loading
            ? "Checking Connected Apps…"
            : directory.error
              ? "Couldn’t check Connected Apps."
              : "This sign-in is no longer listed in Connected Apps.";
  const recorded = event?.client_id && event?.client_name;
  const name = provider(apps, m.home_claimed_by);
  const mismatch =
    (m.home_target !== "open" && m.home_target !== m.home_claimed_by) ||
    (actor && actor.key !== m.home_claimed_by);
  return (
    <div className="hm-claim">
      <strong>
        {actor && <AppMark app={actor} />}
        {actor
          ? "Claimed by " + actor.name
          : recorded
            ? "Claimed via " + recorded
            : "Claim recorded"}
      </strong>{" "}
      · {fmt(m.home_claimed_at)}
      <div className="hm-quiet">
        {m.home_target === "open"
          ? "Open offer"
          : "Offered to " + provider(apps, m.home_target)}
        {!actor && (
          <>
            {" "}
            · Reported by <AppMark app={appByKey(apps, m.home_claimed_by)} />
            {name}
          </>
        )}
      </div>
      {mismatch && (
        <div role="alert">
          Check this claim. The offer, claimant or app differs.
        </div>
      )}
      {!actor && (
        <div className="hm-quiet" role="status">
          {status}{" "}
          {!checking &&
            (more ? (
              <button type="button" className="hm-link" onClick={next}>
                Check older changes
              </button>
            ) : (
              !(event?.client_id && directory.loading) && (
                <button type="button" className="hm-link" onClick={retry}>
                  Recheck
                </button>
              )
            ))}
        </div>
      )}
    </div>
  );
}
function Glyph({ name, size = 15 }) {
  const path = {
    close: "M5 5l10 10M15 5 5 15",
    prev: "M12 4l-6 6 6 6",
    next: "M8 4l6 6-6 6",
    down: "m5 8 5 5 5-5",
    back: "M16 10H4m5-5-5 5 5 5",
    expand: "M11 3h6v6m0-6-6 6M9 17H3v-6m0 6 6-6",
    refresh: "M17 4v5h-5m4.5-.5a7 7 0 1 0 0 4",
    picks: "m10 2 2.4 5.1L18 8l-4 4 .9 5.6L10 15l-4.9 2.6L6 12 2 8l5.6-.9Z",
    tasks:
      "m2 5 1.5 1.5L6 3.5M9 5h8M2 11l1.5 1.5L6 9.5M9 11h8M9 16h8M3.5 16h.1",
    app: "M4 3h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM2 8h16M5 5.5h.1m2.9 0h.1",
    agents:
      "M2 17v-1a4 4 0 0 1 4-4h3a4 4 0 0 1 4 4v1m-2.5-11a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM14 3a3 3 0 0 1 0 6m1 3a4 4 0 0 1 3 4v1",
    aside: "M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10 5v5l3 2",
    jump: "M3 4v7a2 2 0 0 0 2 2h11m-4-4 4 4-4 4",
  }[name];
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}
function IconButton({ name, label, ...props }) {
  return (
    <button
      type="button"
      className="hm-icon"
      aria-label={label}
      title={label}
      {...props}
    >
      <Glyph name={name} />
    </button>
  );
}
function AssignButton({ disabled, onClick }) {
  return (
    <ShellButton
      primary
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={onClick}
    >
      Assign
      <Glyph name="down" size={13} />
    </ShellButton>
  );
}
function moveFocus(e, keys) {
  if (e.ctrlKey || e.metaKey || e.altKey || !keys.includes(e.key)) return;
  const options = [
    ...e.currentTarget.querySelectorAll("button:not(:disabled)"),
  ];
  if (!options.length) return;
  const i = options.indexOf(e.target);
  const next =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? options.length - 1
        : (i + (e.key === keys[0] ? -1 : 1) + options.length) % options.length;
  e.preventDefault();
  options[next].focus();
}
// The host supplies Buttons and fields. The top layer keeps a task editor
// above the scrolling Home card without creating a second page.
function ActionPopover({ anchor, mode, title, busy, cancel, children }) {
  const ref = useRef(null),
    id = React.useId(),
    latest = useRef({});
  latest.current = { busy, cancel };
  React.useLayoutEffect(() => {
    const el = ref.current;
    let clip = null;
    const place = () => {
      const rect = anchor.getBoundingClientRect(),
        vv = window.visualViewport;
      const x = vv?.offsetLeft || 0,
        w = vv?.width || window.innerWidth;
      const topEdge = vv?.offsetTop || 0,
        viewportHeight = vv?.height || window.innerHeight;
      const visible =
        clip &&
        clip.height >= 96 &&
        rect.bottom > clip.top &&
        rect.top < clip.bottom;
      const y = visible ? Math.max(topEdge, clip.top) : topEdge;
      const h = visible
        ? Math.max(96, Math.min(topEdge + viewportHeight, clip.bottom) - y)
        : viewportHeight;
      const pad = 6,
        gap = 6;
      el.style.maxHeight = Math.max(80, Math.min(h - pad * 2, 580)) + "px";
      el.style.maxWidth = Math.max(0, w - pad * 2) + "px";
      const { width, height } = el.getBoundingClientRect();
      const below = rect.bottom + gap,
        above = rect.top - gap - height;
      const right = rect.right + gap;
      let top = below,
        left = rect.left;
      if (below + height > y + h - pad) {
        if (above >= y + pad) top = above;
        else if (right + width <= x + w - pad) {
          left = right;
          top = rect.top - 10;
        } else if (rect.left - width - gap >= x + pad) {
          left = rect.left - width - gap;
          top = rect.top - 10;
        } else top = y + (h - height) / 2;
      }
      el.style.left =
        Math.round(Math.max(x + pad, Math.min(left, x + w - pad - width))) +
        "px";
      el.style.top =
        Math.round(Math.max(y + pad, Math.min(top, y + h - pad - height))) +
        "px";
    };
    anchor.setAttribute("aria-expanded", "true");
    anchor.setAttribute("aria-controls", id);
    el.showPopover?.();
    place();
    const initial =
      el.querySelector("[data-first]") ||
      el.querySelector(".hm-find input,.hm-options button:enabled") ||
      el;
    initial.focus({ preventScroll: true });
    const outside = (e) => {
      if (
        !el.contains(e.target) &&
        !anchor.contains(e.target) &&
        !latest.current.busy
      )
        latest.current.cancel(false);
    };
    const onScroll = (e) => {
      if (!el.contains(e.target)) place();
    };
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(el);
    observer?.observe(anchor);
    // A collection can grow the frame to its full content height. Only part
    // of it is on screen, even when the frame's own viewport is very tall.
    const frame =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(
            ([entry]) => {
              clip =
                entry.isIntersecting && entry.intersectionRatio < 1
                  ? entry.intersectionRect
                  : null;
              place();
            },
            { threshold: [0, 1] }
          )
        : null;
    frame?.observe(document.documentElement);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      frame?.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      anchor.setAttribute("aria-expanded", "false");
      anchor.removeAttribute("aria-controls");
      el.hidePopover?.();
    };
  }, [anchor, id]);
  return (
    <div
      className={"hm-pop hm-pop-" + mode}
      ref={ref}
      id={id}
      popover="manual"
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) cancel();
        }
        if (e.key === "Tab") {
          const items = [
            ...e.currentTarget.querySelectorAll(
              "button:enabled,input:enabled,textarea:enabled,select:enabled,a[href]"
            ),
          ];
          if (
            (e.shiftKey &&
              (e.target === items[0] || e.target === e.currentTarget)) ||
            (!e.shiftKey && e.target === items.at(-1))
          ) {
            if (busy) e.preventDefault();
            else {
              cancel(false);
              anchor.focus({ preventScroll: true });
            }
          }
        }
      }}
    >
      {children}
    </div>
  );
}
function AgentChoices({
  routes,
  providers,
  version,
  select,
  disabled,
  selected,
}) {
  const [term, search] = useState(""),
    [read, receive] = useState(null),
    group = useRef(null),
    hintId = React.useId();
  const ids = providers.flatMap((a) => a.clients),
    signature = JSON.stringify(ids);
  const data = read?.signature === signature ? read : null;
  const seen = new Map(
    data?.data
      ? appRows(data.data, providers).map((row) => [row.app.key, row.seen])
      : []
  );
  const query = term.trim().toLowerCase(),
    choices = routes.filter((a) => a.name.toLowerCase().includes(query));
  React.useLayoutEffect(() => {
    if (disabled) return;
    const list = group.current,
      dialog = list?.closest(".hm-pop");
    if (
      !dialog ||
      (dialog.contains(document.activeElement) &&
        dialog !== document.activeElement)
    )
      return;
    const active =
      list.querySelector("button[data-last]:enabled") ||
      dialog.querySelector(".hm-find input") ||
      list.querySelector("button:enabled");
    active?.focus({ preventScroll: true });
    if (selected) active?.scrollIntoView?.({ block: "nearest" });
  }, [disabled]);
  return (
    <>
      <CallReader
        key={version + signature}
        ids={ids}
        signature={signature}
        done={receive}
      />
      {routes.length > 8 && (
        <div
          className="hm-find"
          role="search"
          onKeyDown={(e) => {
            if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
            const options = group.current.querySelectorAll("button:enabled");
            if (options.length) {
              e.preventDefault();
              options[e.key === "ArrowUp" ? options.length - 1 : 0].focus();
            }
          }}
        >
          <SearchField
            label="Find an agent"
            value={term}
            placeholder="Agent name"
            onChange={search}
          />
        </div>
      )}
      <div
        className="hm-options"
        role="group"
        aria-label="Choose an agent"
        ref={group}
        onKeyDown={(e) => moveFocus(e, ["ArrowUp", "ArrowDown", "Home", "End"])}
      >
        {choices.some((a) => a.key !== "open") && (
          <div className="hm-option-head hm-quiet" aria-hidden="true">
            <span>Agent</span>
            <span id={hintId + "-activity"}>Last activity</span>
          </div>
        )}
        {choices.map((a, i) => (
          <button
            type="button"
            key={a.key}
            data-last={selected === a.key || undefined}
            data-open={a.key === "open" || undefined}
            aria-label={a.name}
            aria-describedby={
              (a.key === "open" ? "" : hintId + "-activity ") + hintId + "-" + i
            }
            disabled={disabled}
            onClick={() => select(a)}
          >
            <span className="hm-option-label">
              <AppMark app={a} />
              <span>{a.name}</span>
            </span>
            <span id={hintId + "-" + i} className="hm-quiet">
              {a.key === "open" ? (
                "First to claim"
              ) : !data ? (
                "Checking…"
              ) : data.error ? (
                "Unavailable"
              ) : seen.get(a.key) ? (
                <When at={seen.get(a.key)} />
              ) : (
                "No calls in 7d"
              )}
            </span>
            <Glyph name="next" size={13} />
          </button>
        ))}
        {!choices.length && (
          <p className="hm-quiet" role="status">
            No matching agents. Try a different name.
          </p>
        )}
      </div>
      {data?.error && (
        <div className="hm-quiet">
          Activity unavailable. You can still choose an agent.
        </div>
      )}
    </>
  );
}
function Arrow() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 5l5 5-5 5" />
    </svg>
  );
}
function ShellButton({ primary, quiet, selected, children, ...props }) {
  if (!globalThis.__lobuViewNative?.Button)
    return (
      <button
        className={primary ? "hm-primary" : "hm-fallback"}
        type="button"
        {...props}
      >
        {children}
      </button>
    );
  return (
    <Button
      variant={
        selected
          ? "secondary"
          : primary
            ? "default"
            : quiet
              ? "ghost"
              : "outline"
      }
      size="sm"
      type="button"
      {...props}
    >
      {children}
    </Button>
  );
}
function Headline({ task, open }) {
  return (
    <button
      className="hm-title"
      onClick={() => open(task)}
      type="button"
      title={"Open task · " + task.name}
    >
      {task.name}
    </button>
  );
}

const taskLinksRead = sql`SELECT r.id, r.from_entity_id AS src, r.to_entity_id AS dest, rt.slug, rt.name AS kind, rt.is_symmetric AS mutual, a.name AS source_name, b.name AS target_name, a.metadata->>'status' AS source_status, b.metadata->>'status' AS target_status
FROM entity_relationships r
JOIN entity_relationship_types rt ON rt.id = r.relationship_type_id
JOIN entities a ON a.id = r.from_entity_id AND a.entity_type='task' AND a.deleted_at IS NULL
JOIN entities b ON b.id = r.to_entity_id AND b.entity_type='task' AND b.deleted_at IS NULL
WHERE rt.deleted_at IS NULL AND r.deleted_at IS NULL
ORDER BY r.id DESC LIMIT 500`;
function taskNetwork(records, links) {
  const index = new Map(records.map((t) => [Number(t.id), t])),
    parents = new Map(),
    children = new Map(),
    edges = new Map();
  for (const task of records) {
    const id = Number(task.id),
      parent = Number(task.parent_id);
    if (
      index.has(parent) &&
      id !== parent &&
      (!task.parent_entity_type || task.parent_entity_type === "task")
    )
      parents.set(id, parent);
  }
  // A broken imported chain must not hide the whole group or recurse forever.
  const checked = new Set();
  for (const id of index.keys()) {
    if (checked.has(id)) continue;
    const path = new Set();
    let at = id;
    while (parents.has(at) && !checked.has(at)) {
      if (path.has(at)) {
        parents.delete(at);
        break;
      }
      path.add(at);
      at = parents.get(at);
    }
    for (const n of path) checked.add(n);
  }
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(index.get(id));
  }
  function add(id, e) {
    if (!edges.has(id)) edges.set(id, []);
    edges.get(id).push(e);
  }
  for (const l of links || []) {
    const src = Number(l.src),
      dest = Number(l.dest),
      blocks = l.slug === "blocks";
    if (!src || !dest || src === dest) continue;
    const relation = l.slug === "related-to" ? "Related" : l.kind || l.slug;
    add(src, {
      id: dest,
      edge: l,
      out: true,
      label: blocks ? "Blocks" : relation,
      name: l.target_name,
      status: l.target_status,
    });
    add(dest, {
      id: src,
      edge: l,
      out: false,
      label: blocks
        ? "Blocked by"
        : l.mutual
          ? relation
          : "Incoming · " + relation,
      name: l.source_name,
      status: l.source_status,
      waiting: blocks && l.source_status !== "done",
    });
  }
  const kids = (t) => children.get(Number(t.id)) || [],
    relations = (t) => edges.get(Number(t.id)) || [];
  const blocked = (t) =>
    t.metadata.status === "blocked" || relations(t).some((r) => r.waiting);
  const ready = (t) =>
    !flow(t) &&
    !kids(t).some(hasWork) &&
    active(t.metadata) &&
    !hidden(t.metadata) &&
    !t.metadata.home_target &&
    !t.metadata.home_claimed_by &&
    !blocked(t);
  const progress = (t) => {
    const parts = kids(t);
    return parts.length
      ? parts.filter((v) => v.metadata.status === "done").length +
          "/" +
          parts.length +
          (parts.length === 1 ? " subtask done" : " subtasks done")
      : "";
  };
  const matches = (t, mode) => {
    const m = t.metadata;
    if (mode === "done") return m.status === "done";
    if (mode === "groups")
      return parents.has(Number(t.id)) || kids(t).length > 0;
    if (!mode) return true;
    if (closed(m)) return false;
    if (mode === "progress")
      return (
        !blocked(t) &&
        ((m.status === "in_progress" && !m.home_result) ||
          (!!m.home_claimed_by && !m.home_result))
      );
    if (mode === "review")
      return (
        !blocked(t) &&
        ((m.status === "review" && !m.home_claimed_by) ||
          flow(t)?.phase === "review")
      );
    if (mode === "priority")
      return !hidden(m) && ["critical", "high"].includes(m.priority);
    if (mode === "blocked") return blocked(t);
    if (mode === "assigned")
      return !!(m.home_claimed_by || m.home_target) || underway(t);
    if (mode === "ready") return ready(t);
    return true;
  };
  return { index, parents, kids, relations, ready, blocked, progress, matches };
}
function TaskLinks({
  task,
  net,
  open,
  showTask,
  compact = false,
  showChildren = true,
  showParent = true,
}) {
  const child = net.kids(task),
    relations = net.relations(task),
    parent = net.index.get(Number(task.parent_id));
  const parentName = parent?.name || task.parent_name;
  const context = showParent && parentName;
  if (!context && (!showChildren || !child.length) && !relations.length)
    return null;
  const fold = (r) => compact && r.edge.slug === "related-to";
  const related = relations.filter(fold),
    remaining = related.filter((r) => !closed({ status: r.status })).length;
  const row = (r) => (
    <div className="hm-child" key={r.edge.id}>
      {!fold(r) && (
        <span className={r.waiting ? "hm-warn" : "hm-quiet"}>
          {r.label === "Blocked by" && !r.waiting ? "Cleared" : r.label}
        </span>
      )}
      <button
        type="button"
        className="hm-link"
        onClick={() => open({ id: r.id })}
      >
        {r.name}
      </button>
      <span className="hm-quiet">{r.status?.replaceAll("_", " ")}</span>
    </div>
  );
  return (
    <div className="hm-links">
      {context && (
        <div>
          <span className="hm-quiet">
            {task.parent_entity_type === "task"
              ? "Under"
              : task.parent_entity_type || "Parent"}
          </span>
          <button
            type="button"
            className="hm-link"
            onClick={() =>
              open(
                parent || {
                  id: task.parent_id,
                  entity_type: task.parent_entity_type,
                }
              )
            }
          >
            {parentName}
          </button>
        </div>
      )}
      {showChildren && child.length > 0 && (
        <details>
          <summary>{net.progress(task)}</summary>
          {child.map((c) => (
            <div className="hm-child" key={c.id}>
              <State task={c} net={net} />
              <button
                type="button"
                className="hm-link"
                onClick={() => (showTask && flow(c) ? showTask(c) : open(c))}
              >
                {c.name}
              </button>
            </div>
          ))}
        </details>
      )}
      {relations.filter((r) => !fold(r)).map(row)}
      {related.length > 0 && (
        <details>
          <summary>
            {related.length} related {related.length === 1 ? "task" : "tasks"}{" "}
            <span className="hm-quiet">· {remaining} active</span>
          </summary>
          {related.map(row)}
        </details>
      )}
    </div>
  );
}
function State({ task, net }) {
  const m = task.metadata;
  const label = flow(task)
    ? net.relations(task).some((r) => r.waiting) && underway(task)
      ? "Blocked"
      : jobLabel(task)
    : closed(m)
      ? m.status
      : net.blocked(task)
        ? "blocked"
        : m.home_result
          ? "Update received"
          : m.home_claimed_by
            ? "claimed"
            : m.home_target
              ? "offered"
              : hidden(m)
                ? "set aside"
                : m.status || "unknown";
  return (
    <span className="hm-state" data-state={flow(task)?.phase || label}>
      {label.replaceAll("_", " ")}
    </span>
  );
}
function filterTree(records, net, search, mode) {
  const term = search.toLowerCase().trim();
  const matched = new Set(),
    keep = new Set();
  for (const t of records) {
    const m = t.metadata,
      id = Number(t.id);
    if (
      term &&
      ![t.name, m.summary, m.next_action, String(id)].some((v) =>
        String(v || "")
          .toLowerCase()
          .includes(term)
      )
    )
      continue;
    if (!net.matches(t, mode)) continue;
    matched.add(id);
    let at = id;
    while (at && !keep.has(at)) {
      keep.add(at);
      at = net.parents.get(at);
    }
  }
  return {
    matched,
    keep,
    roots: records.filter(
      (t) => keep.has(Number(t.id)) && !net.parents.has(Number(t.id))
    ),
  };
}
const modes = [
  ["active", "Active"],
  ["progress", "In progress"],
  ["blocked", "Blocked"],
  ["review", "In review"],
  ["priority", "High priority"],
  ["ready", "Ready to assign"],
  ["assigned", "Assigned"],
  ["groups", "With subtasks"],
  ["done", "Done"],
];
const taskModes = modes.map(([value, label]) => ({ value, label }));
function WorkNav({ records, net, section, mode, onShow, busy, partial }) {
  const tabs = modes.slice(1, 5).map(([id, label]) => ({
    id,
    label,
    count: records.filter((t) => net.matches(t, id)).length,
  }));
  const showReview =
    tabs.some((t) => t.id === "review" && t.count) ||
    (section === "tasks" && mode === "review");
  return (
    <div
      role="group"
      aria-label={partial ? "Status of loaded tasks" : "Task status"}
      className="hm-work"
      onKeyDown={(e) =>
        moveFocus(e, ["ArrowLeft", "ArrowRight", "Home", "End"])
      }
    >
      {tabs
        .filter((t) => t.id !== "review" || showReview)
        .map(({ id, label, count }) => (
          <button
            key={id}
            type="button"
            className="hm-link"
            data-show={id}
            aria-pressed={section === "tasks" && id === mode}
            disabled={busy}
            aria-label={label + " · " + count + (partial ? " or more" : "")}
            onClick={() => onShow(id)}
          >
            <span className="hm-wide-filter">{label}</span>
            <span className="hm-short-filter">
              {id === "priority" ? "High" : id === "review" ? "Review" : label}
            </span>
            <strong>
              {count}
              {partial ? "+" : ""}
            </strong>
          </button>
        ))}
    </div>
  );
}
function TaskPriority({ value }) {
  if (!["low", "medium", "high", "critical"].includes(value)) return null;
  return (
    <span className="hm-priority" data-level={value}>
      {value[0].toUpperCase() + value.slice(1)} priority
    </span>
  );
}
function TaskTree({
  records,
  net,
  open,
  busy,
  edit,
  move,
  canOffer,
  filter,
  setFilter,
  collapsed,
  setCollapsed,
  expanded,
  setExpanded,
  edits,
  directory,
}) {
  const { apps } = directory;
  const { search, mode } = filter,
    { roots, matched, keep } = filterTree(records, net, search, mode);
  const working = mode === "progress";
  const hits = working ? records.filter((t) => matched.has(Number(t.id))) : [];
  const claimed = hits.filter((t) => t.metadata.home_claimed_by).length;
  const shared = hits.filter(underway).length;
  const quiet = hits.filter((t) => quietEdit(edits.get(Number(t.id)))).length;
  const priorityMode = mode === "priority";
  // Sort groups by their first matching task so a claim on a child brings its parent along.
  const rank = new Map();
  if (working || priorityMode) {
    const top = (t) =>
      working
        ? !!(t.metadata.home_claimed_by || underway(t))
        : t.metadata.priority === "critical";
    const edited = (t) => ms(edits.get(Number(t.id)));
    const ordered = records
      .filter((t) => matched.has(Number(t.id)))
      .sort((a, b) => Number(top(b)) - Number(top(a)) || edited(b) - edited(a));
    ordered.forEach((task, i) => {
      let id = Number(task.id);
      while (id && !rank.has(id)) {
        rank.set(id, i);
        id = net.parents.get(id);
      }
    });
    roots.sort(byWork);
  }
  function byWork(a, b) {
    return rank.get(Number(a.id)) - rank.get(Number(b.id));
  }
  const grouped = records.filter((t) => net.kids(t).length > 0).length;
  const selected = useRef(null),
    paging = useRef(false),
    firstSelection = useRef(!!expanded),
    beforeGroups = useRef("active");
  const visible = [];
  function visit(t) {
    const id = Number(t.id);
    if (matched.has(id)) visible.push(id);
    if (!collapsed[id]) for (const child of childrenOf(t)) visit(child);
  }
  if (expanded) roots.forEach(visit);
  const position = visible.indexOf(expanded);
  const shown = !!(expanded && keep.has(expanded));
  useEffect(() => {
    if (!shown || !selected.current) return;
    const item = selected.current,
      frame = requestAnimationFrame(() => {
        const align = paging.current || firstSelection.current;
        firstSelection.current = false;
        if (paging.current) {
          item.querySelector(".hm-title")?.focus({ preventScroll: true });
          paging.current = false;
        }
        item.scrollIntoView?.({ block: align ? "start" : "nearest" });
      });
    return () => cancelAnimationFrame(frame);
  }, [expanded, shown]);
  function advance(delta) {
    if (busy || position < 0 || !visible[position + delta]) return;
    paging.current = true;
    setExpanded(visible[position + delta]);
  }
  function choose(name, value) {
    if (name === "mode" && value === "groups" && mode !== "groups")
      beforeGroups.current = mode;
    setFilter({ ...filter, [name]: value });
    setCollapsed({});
  }
  function childrenOf(t) {
    const subset = net.kids(t).filter((c) => keep.has(Number(c.id)));
    return rank.size ? subset.sort(byWork) : subset;
  }
  function draw(t, level = 0) {
    const id = Number(t.id),
      m = t.metadata,
      child = childrenOf(t),
      folded = !!collapsed[id],
      show = expanded === id;
    const assigned = !!(m.home_target || m.home_claimed_by),
      number = net.progress(t),
      parentInTree = net.parents.has(id);
    const summary = m.next_action || m.summary;
    const waiting = net.relations(t).find((l) => l.waiting);
    const running = net.matches(t, "progress"),
      edited = edits.get(id);
    const preview =
      !flow(t) && (working || priorityMode) && matched.has(id) && !show;
    const stale = quietEdit(edited);
    return (
      <li key={id} className={"hm-node" + (show ? " hm-selected" : "")}>
        <div className="hm-line" ref={show ? selected : null}>
          {child.length ? (
            <button
              className="hm-caret"
              type="button"
              aria-expanded={!folded}
              aria-label={(folded ? "Show" : "Hide") + " subtasks of " + t.name}
              onClick={() => setCollapsed({ ...collapsed, [id]: !folded })}
            >
              <Arrow />
            </button>
          ) : (
            <span className="hm-leaf" aria-hidden="true" />
          )}
          <div className="hm-branch">
            <div className="hm-task-head">
              <button
                className="hm-title"
                type="button"
                aria-expanded={show}
                aria-keyshortcuts={
                  show && position >= 0 ? "ArrowLeft ArrowRight" : undefined
                }
                onKeyDown={(e) => {
                  if (
                    !show ||
                    e.altKey ||
                    e.ctrlKey ||
                    e.metaKey ||
                    e.shiftKey ||
                    !["ArrowLeft", "ArrowRight"].includes(e.key)
                  )
                    return;
                  e.preventDefault();
                  advance(e.key === "ArrowLeft" ? -1 : 1);
                }}
                onClick={() => setExpanded(show ? null : id)}
              >
                {t.name}
              </button>
              {(!flow(t) || !show) && <State task={t} net={net} />}
              {show && position >= 0 && visible.length > 1 && (
                <div
                  className="hm-paging"
                  role="group"
                  aria-label="Navigate matching tasks"
                >
                  <IconButton
                    name="prev"
                    label="Previous task"
                    disabled={!position || busy}
                    onClick={() => advance(-1)}
                  />
                  <span className="hm-quiet" aria-live="polite">
                    {position + 1} / {visible.length}
                  </span>
                  <IconButton
                    name="next"
                    label="Next task"
                    disabled={position === visible.length - 1 || busy}
                    onClick={() => advance(1)}
                  />
                </div>
              )}
            </div>
            {((!(flow(t) && show) && (flow(t) || running)) ||
              m.priority ||
              number ||
              assigned ||
              waiting ||
              m.due_at ||
              (!parentInTree && t.parent_name) ||
              net.relations(t).length > 0) && (
              <div className="hm-digest hm-quiet">
                <TaskPriority value={m.priority} />
                {number && <span>{number}</span>}
                {assigned && (
                  <span>
                    {m.home_claimed_by ? "Reported claimant · " : "Offered to "}
                    <AppMark
                      app={appByKey(apps, m.home_claimed_by || m.home_target)}
                    />
                    {provider(apps, m.home_claimed_by || m.home_target)}
                    {m.home_claimed_by && ms(m.home_claimed_at) > 0 && (
                      <>
                        {" "}
                        · <When at={m.home_claimed_at} />
                      </>
                    )}
                  </span>
                )}
                {flow(t)
                  ? !show && <Journey task={t} directory={directory} />
                  : running &&
                    !m.home_claimed_by &&
                    (!working || claimed + shared > 0) && (
                      <span>No agent claim</span>
                    )}
                {!(flow(t) && show) &&
                  (running ||
                    priorityMode ||
                    show ||
                    mode === "blocked" ||
                    mode === "review") &&
                  (edited ? (
                    <span className={running && stale ? "hm-warn" : ""}>
                      Edited <When at={edited} />
                    </span>
                  ) : running ? (
                    <span>Last edit unavailable</span>
                  ) : null)}
                {!parentInTree && t.parent_name && <span>{t.parent_name}</span>}
                {waiting ? (
                  <span>Blocked by {waiting.name}</span>
                ) : (
                  net.relations(t).length > 0 && (
                    <span>
                      {net.relations(t).length}{" "}
                      {net.relations(t).length === 1 ? "link" : "links"}
                    </span>
                  )
                )}
                <DueDate value={m.due_at} />
              </div>
            )}
            {preview && (m.home_result || summary) && (
              <p className="hm-preview-step">
                <strong>
                  {m.home_result
                    ? "Agent update"
                    : !m.next_action
                      ? "Details"
                      : working && stale
                        ? "Last recorded step"
                        : "Next step"}
                </strong>{" "}
                · {m.home_result || summary}
              </p>
            )}
            {show && (
              <div className="hm-inspect">
                {m.home_claimed_by && <Claim task={t} directory={directory} />}
                {flow(t) ? (
                  <WorkItem
                    key={t.id + "-" + m.home_cycle_at}
                    task={t}
                    directory={directory}
                    inside
                  />
                ) : (
                  summary && <p>{summary}</p>
                )}
                {m.home_result && <p>Agent update · {m.home_result}</p>}
                <TaskLinks
                  task={t}
                  net={net}
                  open={open}
                  showChildren={false}
                  showParent={!parentInTree}
                />
                {!flow(t) && (
                  <div className="hm-actions">
                    {net.ready(t) && (
                      <AssignButton
                        disabled={busy || !canOffer}
                        onClick={(e) => edit("offer", { task: t }, e)}
                      />
                    )}
                    {assigned && (
                      <ShellButton
                        disabled={busy}
                        onClick={() => move("agents")}
                      >
                        Assignments
                      </ShellButton>
                    )}
                    {hidden(m) && !assigned && !closed(m) && (
                      <ShellButton
                        disabled={busy}
                        onClick={() => move("aside")}
                      >
                        Set aside
                      </ShellButton>
                    )}
                    {!closed(m) && !assigned && !hidden(m) && (
                      <ShellButton
                        disabled={busy}
                        onClick={(e) => edit("feedback", { task: t }, e)}
                      >
                        Feedback
                      </ShellButton>
                    )}
                    <ShellButton
                      disabled={busy || !canOffer}
                      onClick={(e) => edit("organize", { task: t }, e)}
                    >
                      Organize
                    </ShellButton>
                    <ShellButton quiet onClick={() => open(t)}>
                      Open task
                    </ShellButton>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        {child.length > 0 && !folded && (
          <ul className={level < 4 ? "hm-children" : "hm-flat"}>
            {child.map((c) => draw(c, level + 1))}
          </ul>
        )}
      </li>
    );
  }
  return (
    <div className="hm-list">
      <div className="hm-tools">
        <SearchField
          label="Search tasks"
          value={search}
          placeholder="Title or next step"
          onChange={(s) => choose("search", s)}
        />
        <SelectField
          label="Show"
          value={mode}
          onChange={(s) => choose("mode", s)}
          options={taskModes}
        />
        {grouped > 0 && (
          <button
            type="button"
            className="hm-link hm-toggle"
            aria-pressed={mode === "groups"}
            onClick={() =>
              choose(
                "mode",
                mode === "groups" ? beforeGroups.current : "groups"
              )
            }
          >
            {mode === "groups"
              ? "Previous filter"
              : "With subtasks (" + grouped + ")"}
          </button>
        )}
        <span className="hm-quiet" role="status">
          {matched.size} {matched.size === 1 ? "task" : "tasks"}
        </span>
      </div>
      {working && hits.length > 0 && (
        <div className="hm-progress-summary hm-quiet" role="status">
          {shared > 0 && (
            <strong>
              {shared} agent {shared === 1 ? "subtask" : "subtasks"}
            </strong>
          )}
          {claimed > 0 && <strong>{claimed} claimed</strong>}
          {hits.length > claimed + shared && (
            <span>{hits.length - claimed - shared} without a claim</span>
          )}
          {quiet > 0 && (
            <span className="hm-warn">{quiet} unchanged for 7+ days</span>
          )}
          <button
            type="button"
            className="hm-link hm-agent-link"
            disabled={busy}
            onClick={() => move("agents")}
          >
            Agent activity
            <Glyph name="next" size={13} />
          </button>
        </div>
      )}
      {roots.length ? (
        <ul className="hm-root">{roots.map((t) => draw(t))}</ul>
      ) : (
        <div className="hm-empty">
          {working && !search.trim() ? (
            <EmptyState
              title="No tasks marked in progress or claimed"
              hint="Check Agents for pending offers or Blocked for tasks on hold."
            />
          ) : (
            <EmptyState
              title="No matching tasks"
              hint="Try another filter or clear the search."
            />
          )}
          {working && !search.trim() && (
            <ShellButton
              onClick={() => {
                setFilter({ search: "", mode: "ready" });
                setCollapsed({});
              }}
            >
              Ready to assign
            </ShellButton>
          )}
          <ShellButton
            quiet
            onClick={() => {
              setFilter({ search: "", mode: "" });
              setCollapsed({});
            }}
          >
            See all tasks
          </ShellButton>
        </div>
      )}
    </div>
  );
}
const linkKinds = [
  ["parent", "Make this a subtask of"],
  ["child", "Add an existing subtask"],
  ["after", "Blocked by"],
  ["before", "Blocks"],
  ["related", "Related to"],
];
const taskId = (t) => Number(t.id);
const parentId = (t) => Number(t.parent_id) || null;
function canMove(t, net) {
  return !flow(t) && (!t.parent_id || net.parents.has(taskId(t)));
}
// The server checks cycles again after locking the current graph.
function selectable(kind, task, other, net) {
  const id = taskId(task),
    peer = taskId(other);
  if (id === peer || (kind === "parent" && flow(other))) return false;
  if (kind === "parent" || kind === "child") {
    const child = kind === "parent" ? task : other;
    let up = child === task ? peer : id;
    if (!canMove(child, net) || parentId(child) === up) return false;
    while (up) {
      if (up === taskId(child)) return false;
      up = net.parents.get(up);
    }
    return true;
  }
  if (kind === "related")
    return !net
      .relations(task)
      .some((r) => r.edge.slug === "related-to" && r.id === peer);
  const start = kind === "before" ? id : peer,
    end = kind === "before" ? peer : id;
  const seen = new Set(),
    stack = [end];
  if (
    net
      .relations(net.index.get(start))
      .some((r) => r.edge.slug === "blocks" && r.out && r.id === end)
  )
    return false;
  while (stack.length) {
    const at = stack.pop();
    if (at === start) return false;
    if (seen.has(at)) continue;
    seen.add(at);
    const item = net.index.get(at);
    if (item)
      for (const r of net.relations(item))
        if (r.out && r.edge.slug === "blocks") stack.push(r.id);
  }
  return true;
}
function Organize({
  snapshot,
  net,
  busy,
  cancel,
  submit,
  ready,
  retry,
  partial,
}) {
  const id = taskId(snapshot),
    task = net.index.get(id);
  const [kind, pick] = useState(
    task && canMove(task, net) ? "parent" : "child"
  );
  const [term, search] = useState(""),
    [selection, choose] = useState(null),
    [removal, remove] = useState(null);
  const heading = useRef(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    const panel = heading.current?.closest(".hm-pop");
    if (panel) panel.scrollTop = 0;
  }, [!!selection, !!removal]);
  function clear() {
    choose(null);
    remove(null);
    search("");
  }
  const head = (
    <div className="hm-bar hm-pophead">
      <strong data-first tabIndex={-1} ref={heading}>
        Organize task
      </strong>
      <IconButton
        name="close"
        label="Close organizer"
        disabled={busy}
        onClick={cancel}
      />
    </div>
  );
  if (!task || !ready)
    return (
      <div className="hm-form">
        {head}
        <p role="alert">
          Refresh to load this task and its links before editing.
        </p>
        <ShellButton onClick={retry}>Refresh</ShellButton>
      </div>
    );
  const parent = net.index.get(parentId(task)),
    children = net.kids(task);
  const relations = net
    .relations(task)
    .filter((r) => ["blocks", "related-to"].includes(r.edge.slug));
  const editable = canMove(task, net),
    query = term.trim().toLowerCase();
  const choices = [...net.index.values()]
    .filter(
      (t) =>
        (!query ||
          [t.name, t.id, t.parent_name].some((x) =>
            String(x || "")
              .toLowerCase()
              .includes(query)
          )) &&
        selectable(kind, task, t, net)
    )
    .sort(
      (a, b) =>
        Number(closed(a.metadata)) - Number(closed(b.metadata)) ||
        a.name.localeCompare(b.name)
    );
  const selected = selection && net.index.get(taskId(selection));
  const target = selection
    ? selected
    : removal?.child
      ? net.index.get(taskId(removal.child))
      : null;
  const stale =
    parentId(task) !== parentId(snapshot) ||
    !!(
      selection &&
      (!selected ||
        !selectable(kind, task, selected, net) ||
        (kind === "child" && parentId(selected) !== parentId(selection)))
    ) ||
    !!(
      removal?.child &&
      (!target || parentId(target) !== parentId(removal.child))
    ) ||
    !!(removal?.edge && !relations.some((r) => r.edge.id === removal.edge.id));
  const removing = !!removal;
  const child = removing
    ? removal.child
    : kind === "child"
      ? selection
      : kind === "parent"
        ? snapshot
        : null;
  const newParent = removing ? null : kind === "parent" ? selection : task;
  const oldParent = child && net.index.get(parentId(child));
  const first = kind === "after" ? selected : task,
    second = kind === "after" ? task : selected;
  const stopWork =
    kind !== "related" &&
    !child &&
    !removing &&
    first &&
    second &&
    first.metadata.status !== "done" &&
    (second.metadata.home_target ||
      second.metadata.home_claimed_by ||
      hasWork(second) ||
      workFor(net, second).length > 0);
  const label = removing
    ? child
      ? "Move to top level"
      : "Remove link"
    : child
      ? oldParent
        ? "Move subtask"
        : "Save subtask"
      : kind === "related"
        ? "Link tasks"
        : "Save dependency";
  const confirm = () => {
    if (busy || stale) return;
    if (child) {
      return submit(
        "reparent",
        {
          entity_id: taskId(child),
          parent_id: newParent ? taskId(newParent) : null,
        },
        { parent_id: parentId(child) },
        newParent ? "Subtask saved." : "Task moved to the top level."
      );
    }
    if (removing)
      return submit(
        removal.edge.slug === "blocks" ? "unblock" : "unrelate",
        { relationship_id: Number(removal.edge.id) },
        undefined,
        "Link removed."
      );
    if (first && second)
      return submit(
        kind === "related" ? "relate" : "block",
        { from_entity_id: taskId(first), to_entity_id: taskId(second) },
        undefined,
        kind === "related" ? "Tasks linked." : "Dependency saved."
      );
  };
  function current(title, name, request, key) {
    return (
      <div key={key} className="hm-existing">
        <div>
          <span className="hm-quiet">{title}</span> {name}
        </div>
        {request && (
          <ShellButton
            quiet
            disabled={busy || stale}
            aria-label={"Remove " + title.toLowerCase() + " " + name}
            onClick={() => {
              clear();
              remove(request);
            }}
          >
            Remove
          </ShellButton>
        )}
      </div>
    );
  }
  return (
    <div
      className="hm-form hm-organize"
      role="group"
      aria-label="Organize task"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.preventDefault();
          e.stopPropagation();
          if (removing || selection) clear();
          else cancel();
        }
      }}
    >
      {head}
      <div className="hm-subject">
        {task.name} <span className="hm-quiet">#{task.id}</span>
      </div>
      {stale ? (
        <div role="alert">
          These tasks changed. Close this panel and choose again.
        </div>
      ) : (
        <>
          {!removing && !selection && (
            <>
              {task.parent_id || children.length > 0 || relations.length > 0 ? (
                <div className="hm-existing-list">
                  {task.parent_id
                    ? current(
                        parent ? "Under" : task.parent_entity_type || "Parent",
                        parent?.name || task.parent_name || "Outside this list",
                        editable ? { child: task } : null,
                        "p"
                      )
                    : null}
                  {children.map((t) =>
                    current(
                      flow(t) ? "Agent subtask" : "Subtask",
                      t.name,
                      flow(t) ? null : { child: t },
                      "c" + t.id
                    )
                  )}
                  {relations.map((r) =>
                    current(
                      r.label,
                      r.name,
                      { edge: r.edge, name: r.name, label: r.label },
                      "r" + r.edge.id
                    )
                  )}
                </div>
              ) : null}
              {!editable && (
                <p className="hm-quiet">
                  This task belongs to another collection or a parent outside
                  this list. Its parent stays in place.
                </p>
              )}
              <div className="hm-relation-menu">
                <label className="hm-quiet">
                  Relationship
                  <select
                    disabled={busy}
                    value={kind}
                    onChange={(e) => {
                      clear();
                      pick(e.target.value);
                    }}
                  >
                    {linkKinds
                      .filter(([k]) => k !== "parent" || editable)
                      .map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                  </select>
                </label>
                <SearchField
                  label="Find a task"
                  placeholder="Name or task ID"
                  value={term}
                  onChange={search}
                />
              </div>
              {partial && (
                <span className="hm-quiet">
                  Only tasks in this selection are listed.
                </span>
              )}
              <div
                className="hm-choices"
                role="group"
                aria-label="Choose an existing task"
              >
                {choices.map((t) => (
                  <button
                    type="button"
                    key={t.id}
                    className="hm-choice"
                    disabled={busy}
                    onClick={() => choose(t)}
                  >
                    <span>
                      {t.name}
                      <small className="hm-quiet">
                        #{t.id}
                        {t.parent_name ? " · " + t.parent_name : ""}
                      </small>
                    </span>
                    <State task={t} net={net} />
                  </button>
                ))}
                {!choices.length && (
                  <p className="hm-quiet">
                    No matching tasks. Already linked tasks and circular
                    dependencies are excluded.
                  </p>
                )}
              </div>
            </>
          )}
          {(selection || removing) && (
            <>
              {child ? (
                <div className="hm-preview">
                  <strong>{child.name}</strong>
                  {oldParent && (
                    <div className="hm-quiet">
                      Currently under {oldParent.name}
                    </div>
                  )}
                  {newParent ? (
                    <div>
                      Move under <strong>{newParent.name}</strong>
                    </div>
                  ) : (
                    <div>
                      This task and its subtasks will move to the top level.
                    </div>
                  )}
                </div>
              ) : removing ? (
                <div className="hm-preview">
                  Remove the “{removal.label}” link with{" "}
                  <strong>{removal.name}</strong>? Both tasks will stay in the
                  list.
                </div>
              ) : (
                <div className="hm-preview">
                  <strong>{first.name}</strong>{" "}
                  {kind === "related" ? "is related to" : "blocks"}{" "}
                  <strong>{second.name}</strong>
                  {kind !== "related" && (
                    <p className="hm-quiet">
                      {first.metadata.status === "done"
                        ? "This blocker is already complete."
                        : "The second task can be assigned when all its blockers are done."}
                    </p>
                  )}
                </div>
              )}
              {stopWork && (
                <p className="hm-warn">
                  An assignment already exists. Adding a blocker keeps the
                  assignment and cannot stop an agent already working on it.
                </p>
              )}
              <div className="hm-actions">
                <ShellButton primary disabled={busy} onClick={confirm}>
                  {busy ? "Saving…" : label}
                </ShellButton>
                <ShellButton quiet disabled={busy} onClick={clear}>
                  Back
                </ShellButton>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
// Pages stay subscribed to the same live reads so a parent, a pick or an
// assignment can be older than the first page. Don't join shifted pages.
function TaskPage({ request, offset, batch, receive }) {
  const read = useQuery(tool("manage_entity", { ...request, offset }));
  useEffect(() => {
    if (!read.data && !read.error) return;
    receive((last) => ({
      batch,
      pages: { ...(last?.batch === batch ? last.pages : {}), [offset]: read },
    }));
  }, [read.data, read.error, offset, batch, receive]);
  return null;
}
function useTaskList(collection) {
  const request = {
    action: "list",
    entity_type: "task",
    ...(collection || {}),
    limit: 200,
    sort_by: "created_at",
    sort_order: "desc",
  };
  const first = useQuery(tool("manage_entity", request));
  const [tail, receive] = useState(null),
    [version, reload] = useState(0),
    [budget, more] = useState(5);
  const readers = [];
  const refetch = () => {
    reload((n) => n + 1);
    first.refetch();
  };
  const loadMore = () => more((n) => n + 5);
  const result = (data, error = null, errorCode = null) => ({
    data,
    error,
    errorCode,
    refetch,
    readers,
    loadMore,
  });
  if (!first.data || first.error)
    return result(null, first.error, first.errorCode);
  if (!first.data.metadata?.has_more) return result(first.data);
  const total = first.data.metadata.total_count;
  const batch = JSON.stringify([
    request,
    version,
    total,
    first.data.entities.map((t) => t.id),
  ]);
  const changed = () =>
    result(
      null,
      "The task list changed while loading. Refresh to get a consistent list."
    );
  const all = first.data.entities.slice(),
    ids = new Set(all.map((t) => Number(t.id)));
  let page = first.data,
    offset = 0;
  while (page.metadata?.has_more && readers.length < budget - 1) {
    const width = Number(page.metadata.limit || page.entities.length);
    if (!Number.isSafeInteger(width) || width < 1) return changed();
    offset += width;
    readers.push(
      <TaskPage
        key={batch + ":" + offset}
        batch={batch}
        request={request}
        offset={offset}
        receive={receive}
      />
    );
    const part = tail?.batch === batch && tail.pages[offset];
    if (!part) return result(null);
    if (part.error) return result(null, part.error, part.errorCode);
    page = part.data;
    if (
      !Array.isArray(page?.entities) ||
      Number(page.metadata?.offset) !== offset ||
      page.metadata.total_count !== total
    )
      return changed();
    for (const t of page.entities) {
      if (ids.has(Number(t.id))) return changed();
      ids.add(Number(t.id));
      all.push(t);
    }
  }
  return result({
    entities: all,
    metadata: { ...first.data.metadata, has_more: !!page.metadata?.has_more },
  });
}

const currentHandoffs = sql`SELECT j.id AS job, a.id AS recipient, a.name AS name, r.created_at AS at
FROM entity_relationships r JOIN entity_relationship_types k ON k.id=r.relationship_type_id
JOIN entities a ON a.id=r.to_entity_id AND a.deleted_at IS NULL
JOIN entities j ON j.id=r.from_entity_id AND j.entity_type='task' AND j.deleted_at IS NULL
WHERE r.deleted_at IS NULL AND k.deleted_at IS NULL AND k.slug IN ('assigned-to-agent','returned-to-agent')
AND j.metadata ? 'home_cycle' ORDER BY r.created_at DESC LIMIT 24`;
const flow = (t) => {
  const m = t?.metadata,
    c = m?.home_cycle;
  if (c?.v !== 1) return null;
  const status =
    c.phase === "done"
      ? ["done"]
      : c.phase === "stopped"
        ? ["dismissed", "deferred"]
        : ["paused", "decision"].includes(c.phase)
          ? ["blocked"]
          : ["in_progress"];
  return status.includes(m.status) ? c : { ...c, phase: "check" };
};
const underway = (t) =>
  flow(t) &&
  t.metadata.status === "in_progress" &&
  ["write", "review", "revise"].includes(flow(t).phase);
const hasWork = (t) =>
  !!flow(t) &&
  !closed(t.metadata) &&
  !["stopped", "done"].includes(flow(t).phase);
const workFor = (net, t) => net.kids(t).filter(hasWork);
const heldBy = (m) => {
  const r = m.home_response;
  if (!r || r.checkpoint !== m.home_cycle_at || !m.home_response_at)
    return null;
  return r.action === "claim" &&
    !(Date.now() - ms(m.home_response_at) < 1800000)
    ? null
    : r;
};
function jobLabel(t) {
  const c = flow(t),
    m = t.metadata,
    r = heldBy(m);
  if (c.phase === "check") return "Check status";
  if (m.home_choice && c.acted !== m.home_choice) return "Decision queued";
  if (
    !underway(t) &&
    !["done", "paused", "decision", "stopped"].includes(c.phase)
  )
    return "Task changed";
  if (underway(t) && r && r.action !== "claim") return "Response received";
  if (
    underway(t) &&
    r?.action === "claim" &&
    Date.now() - ms(m.home_response_at) < 1800000
  )
    return "Claim reported";
  return (
    {
      write: "Assigned to write",
      review: "Waiting for review",
      revise: "Changes requested",
      paused: "Paused",
      decision: "Needs you",
      done: c.reason === "Accepted on Home" ? "Accepted" : "Peer reviewed",
      stopped: "Stopped",
    }[c.phase] || "Check task"
  );
}
function JobPerson({ who, label, apps }) {
  const app = who?.startsWith("app:")
    ? apps.find((t) => t.clients.includes(who.slice(4)))
    : null;
  const person = app || {
    name: label || "Agent",
    brand: appBrand(label || ""),
  };
  return (
    <span className="hm-party">
      <AppMark app={person} />
      {person.name}
    </span>
  );
}
function Journey({ task, directory }) {
  const c = flow(task),
    m = task.metadata,
    reply = heldBy(m),
    handoff = directory.links.get(Number(task.id));
  const worker =
    reply &&
    (reply.action !== "claim" || Date.now() - ms(m.home_response_at) < 1800000)
      ? directory.apps.find((x) => x.key === reply.app)
      : null;
  const leads = c.phase === "revise";
  const reviewer = c.phase === "review";
  const arrow = c.writer && (underway(task) || c.reviewer);
  return (
    <span className="hm-journey">
      {c.writer && (
        <JobPerson who={c.writer} label={c.writer_name} apps={directory.apps} />
      )}
      {arrow && <Glyph name="next" size={12} />}
      {underway(task) && handoff ? (
        <JobPerson
          who={"node:" + handoff.recipient}
          label={handoff.name}
          apps={directory.apps}
        />
      ) : underway(task) && worker ? (
        <JobPerson label={worker.name} apps={directory.apps} />
      ) : c.reviewer && !reviewer && !leads ? (
        <JobPerson
          who={c.reviewer}
          label={c.reviewer_name}
          apps={directory.apps}
        />
      ) : (
        underway(task) && (
          <span>
            {reviewer
              ? "Open to another agent"
              : leads
                ? "Revision"
                : "Waiting for writer"}
          </span>
        )
      )}
      {c.retries > 0 && underway(task) && <span>Retry {c.retries} of 2</span>}
    </span>
  );
}
function WorkItem({ task, directory, expanded = false, inside = false }) {
  const c = flow(task),
    m = task.metadata;
  const [choice, choose] = useState(null);
  const [show, setShow] = useState(expanded || inside);
  // A helper's parent can be older than every task in the schedule's recent page.
  const parentEdit = useQuery(
    Number.isSafeInteger(c?.origin) && c.origin > 0
      ? sql`SELECT id, updated_at FROM entities
WHERE id=${c.origin} AND entity_type='task' AND deleted_at IS NULL LIMIT 1`
      : null
  );
  const { net, openTask, apps, busy, decide } = directory;
  if (!c) return null;
  const p = net.index.get(c.origin);
  const parentRow = parentEdit.data?.[0];
  const parentAt =
    !parentEdit.error &&
    !parentEdit.truncated &&
    !parentEdit.truncatedColumns?.length &&
    Number(parentRow?.id) === c.origin
      ? parentRow.updated_at
      : null;
  const pending = m.home_choice && m.home_choice !== c.acted;
  const outdated = p && ms(parentAt) > ms(c.snapshot) && c.phase !== "stopped";
  const uncertain =
    !p ||
    !directory.ready ||
    parentEdit.loading ||
    !Number.isFinite(Date.parse(parentAt));
  const blocked =
    (!!p && net.blocked(p)) || net.relations(task).some((r) => r.waiting);
  const stage = pending
    ? jobLabel(task)
    : outdated
      ? "Parent changed"
      : blocked && underway(task)
        ? "Blocked"
        : jobLabel(task);
  const showButtons =
    underway(task) || (!pending && ["decision", "paused"].includes(c.phase));
  const labels = { retry: "Retry", stop: "Stop work", accept: "Accept result" };
  const reply = heldBy(m);
  const metaLine = (
    <span className="hm-jobline">
      <span
        className="hm-phase"
        data-phase={outdated || blocked ? "paused" : c.phase}
      >
        {stage}
      </span>
      <Journey task={task} directory={directory} />
      <span className="hm-age">
        <When at={reply ? m.home_response_at : m.home_cycle_at} />
      </span>
    </span>
  );
  return (
    <article className="hm-job" data-in-task={inside || undefined}>
      {inside ? (
        metaLine
      ) : (
        <button
          className="hm-worktoggle"
          type="button"
          aria-expanded={show}
          onClick={() => setShow((v) => !v)}
        >
          <span className="hm-jobtitle">
            <span>{task.name}</span>
            <Glyph name="next" size={15} />
          </span>
          {metaLine}
        </button>
      )}
      {show && (
        <div className="hm-jobbody">
          {p && (
            <button
              type="button"
              disabled={busy}
              className="hm-link hm-jobparent"
              onClick={() => openTask(p)}
            >
              Parent · {p.name}
            </button>
          )}
          {uncertain && showButtons && (
            <p className="hm-quiet">
              Open the full task list or refresh to check the parent and
              dependencies.
            </p>
          )}
          {outdated && (
            <p className="hm-warn">
              The parent changed. Check it before using this work.
            </p>
          )}
          {blocked && underway(task) && (
            <p>Work will pause until the blocker clears.</p>
          )}
          {!c.draft && underway(task) && !reply && !pending && (
            <p className="hm-quiet">
              Waiting for the first response. No result has been verified yet.
            </p>
          )}
          {c.draft && (
            <div className="hm-piece">
              <div>
                <strong>
                  {c.kind === "draft"
                    ? "Unsent draft"
                    : c.kind === "research"
                      ? "Research"
                      : "Analysis"}
                  {c.round > 1 ? " · Revision " + (c.round - 1) : ""}
                </strong>
                <JobPerson who={c.writer} label={c.writer_name} apps={apps} />
                <When at={c.written} />
              </div>
              <p dir="auto">{c.draft}</p>
            </div>
          )}
          {c.note && (
            <div className="hm-piece">
              <div>
                <strong>
                  {c.previous && ms(c.checked) < ms(c.written)
                    ? "Earlier review"
                    : "Review"}
                </strong>
                <JobPerson
                  who={c.reviewer}
                  label={c.reviewer_name}
                  apps={apps}
                />
                <When at={c.checked} />
              </div>
              <p dir="auto">{c.note}</p>
            </div>
          )}
          {c.previous && (
            <details className="hm-older">
              <summary>Previous version</summary>
              <p dir="auto">{c.previous}</p>
            </details>
          )}
          {c.phase === "check" ? (
            <p className="hm-warn">
              The review and task statuses differ. Check Activity for a pending
              approval or a recent edit.
            </p>
          ) : pending ? (
            <p role="status">Waiting for the next workspace check.</p>
          ) : underway(task) && reply?.action && reply.action !== "claim" ? (
            <p className="hm-quiet">
              The next check will verify who sent this response before showing
              it here.
            </p>
          ) : underway(task) &&
            reply?.action === "claim" &&
            Date.now() - ms(m.home_response_at) < 1800000 ? (
            <p className="hm-quiet">
              An app reported a claim. Lobu will check the sender when the
              response arrives.
            </p>
          ) : c.phase === "decision" ||
            c.phase === "paused" ||
            c.phase === "stopped" ||
            (c.retries > 0 && underway(task)) ? (
            <p>{c.reason}</p>
          ) : c.phase === "review" ? (
            <p className="hm-quiet">
              Another agent can claim the review when it checks Lobu.
            </p>
          ) : c.phase === "done" ? (
            <p className="hm-quiet">This result covers the subtask only.</p>
          ) : null}
          {choice && showButtons ? (
            <div className="hm-confirmjob">
              <p>
                {choice === "accept"
                  ? "Accept this text only? The parent task stays open."
                  : choice === "retry"
                    ? "Return this subtask to the queue for another attempt?"
                    : "Stop this subtask? Its history will stay on the task."}
              </p>
              <div className="hm-actions">
                <ShellButton quiet disabled={busy} onClick={() => choose(null)}>
                  Cancel
                </ShellButton>
                <ShellButton
                  primary
                  disabled={
                    busy ||
                    (choice !== "stop" && (uncertain || outdated)) ||
                    (choice === "retry" && blocked)
                  }
                  onClick={() => {
                    decide(task, choice);
                    choose(null);
                  }}
                >
                  {labels[choice]}
                </ShellButton>
              </div>
            </div>
          ) : (
            <div className="hm-actions">
              {showButtons &&
                !uncertain &&
                !outdated &&
                c.phase === "decision" &&
                c.draft && (
                  <ShellButton
                    primary
                    disabled={busy}
                    onClick={() => choose("accept")}
                  >
                    Accept result
                  </ShellButton>
                )}
              {showButtons &&
                !uncertain &&
                !outdated &&
                !blocked &&
                !underway(task) && (
                  <ShellButton disabled={busy} onClick={() => choose("retry")}>
                    Retry
                  </ShellButton>
                )}
              {showButtons && (
                <ShellButton
                  quiet
                  disabled={busy}
                  onClick={() => choose("stop")}
                >
                  Stop work
                </ShellButton>
              )}
              {inside ? (
                <button
                  className="hm-link"
                  type="button"
                  disabled={busy}
                  onClick={() => directory.open(task)}
                >
                  Open task
                </button>
              ) : (
                <button
                  className="hm-link"
                  type="button"
                  disabled={busy}
                  onClick={() => openTask(task)}
                >
                  Show in Tasks
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
function AgentWork({ items, directory, used, partial }) {
  const sections = [
    ["Needs you", ["decision", "check"]],
    ["In progress", ["write", "review", "revise"]],
    ["Paused", ["paused"]],
    ["Recent results", ["done"]],
  ];
  return (
    <section className="hm-jobs" aria-label="Agent collaboration">
      <div className="hm-bar">
        <h2 className="hm-assign-title">Agent work</h2>
        <span className="hm-capacity">
          <span aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <i key={i} data-used={i < used} />
            ))}
          </span>
          {partial
            ? "Partial list"
            : used > 3
              ? used + " active · Auto pickup paused"
              : used + " of 3 slots in use"}
        </span>
      </div>
      {items.length === 0 && (
        <p className="hm-quiet">
          No collaborative subtasks yet. Offers and app activity appear below.
        </p>
      )}
      {sections.map(([title, phases]) => {
        const list = items.filter((t) => phases.includes(flow(t).phase));
        if (!list.length) return null;
        return (
          <section key={title} className="hm-phasegroup">
            <h3>
              {title} <span>{list.length}</span>
            </h3>
            {list.slice(0, 6).map((t, i) => (
              <WorkItem
                task={t}
                key={t.id + "-" + t.metadata.home_cycle_at}
                directory={directory}
                expanded={flow(t).phase === "decision" && i === 0}
              />
            ))}
            {list.length > 6 && (
              <details className="hm-older">
                <summary>Show {list.length - 6} more</summary>
                {list.slice(6).map((t) => (
                  <WorkItem key={t.id} task={t} directory={directory} />
                ))}
              </details>
            )}
          </section>
        );
      })}
    </section>
  );
}

export default function Home() {
  const host = useHost(),
    scope = useScope();
  const small = host.displayMode === "inline";
  const list = useTaskList(scope.collection);
  const review = useQuery(
    tool("read_knowledge", { semantic_type: "task.priority_review", limit: 1 })
  );
  const handoffs = useQuery(currentHandoffs);
  const still = useQuery(stillRead);
  const chooseWork = useAction("decideWork"),
    closeTask = useAction("close"),
    keepTask = useAction("keep");
  const respond = useAction("feedback"),
    offer = useAction("offer"),
    withdraw = useAction("withdraw");
  const organizeActions = {
    reparent: useAction("reparent"),
    block: useAction("block"),
    unblock: useAction("unblock"),
    relate: useAction("relate"),
    unrelate: useAction("unrelate"),
  };
  const [params, setParams] = useParams();
  const section = ["agents", "aside", "tasks"].includes(params.section)
    ? params.section
    : "picks";
  const setSection = (s) => setParams({ section: s });
  const [search, setSearch] = useState("");
  const mode =
    params.show === "all"
      ? ""
      : taskModes.some((t) => t.value === params.show)
        ? params.show
        : "active";
  const expanded =
    Number.isSafeInteger(params.task) && params.task > 0 ? params.task : null;
  const filter = { mode, search };
  function setFilter(next) {
    setSearch(next.search);
    if (next.mode !== mode) setParams({ show: next.mode || "all", task: 0 });
  }
  const setExpanded = (id) => setParams({ task: id || 0 });
  const [collapsed, setCollapsed] = useState({});
  const links = useQuery(taskLinksRead);
  const incompleteLinks =
    links.error ||
    links.truncated ||
    links.truncatedColumns?.length ||
    links.data?.length >= 500;
  const canOffer = Array.isArray(links.data) && !incompleteLinks;
  const schedule = useQuery(scheduleRead, { live: false });
  const edits = new Map(
    (!schedule.error && Array.isArray(schedule.data) ? schedule.data : []).map(
      (r) => [Number(r.task_id), r.edited_at]
    )
  );
  const [version, refreshApps] = useState(0);
  const [roster, setRoster] = useState(null),
    [inventory, setInventory] = useState(null);
  // Full inventory labels include duplicate names. Only the skill-filtered read authorizes offers.
  const apps = appGroups(inventory?.items ?? roster?.items);
  const providers = appGroups(roster?.items).map((a) => {
    const known = apps.find((x) => x.key === a.key);
    return known ? { ...a, name: known.name, brand: known.brand } : a;
  });
  const routes = providers.length ? [...providers, openRoute] : [];
  const rosterReady = roster?.version === version && !!roster.items;
  const eligible = rosterReady ? providers : null;
  function checkApps() {
    refreshApps((n) => n + 1);
  }
  const directory = {
    apps,
    refresh: checkApps,
    loading: inventory?.version !== version,
    error: inventory?.version === version ? inventory.error : null,
    // Cached labels are useful during refresh. Only a current read can confirm a registration.
    registrations:
      inventory?.version === version && inventory.items ? apps : eligible || [],
  };
  const panelRef = useRef(null);
  const [form, setForm] = useState(null),
    [message, say] = useState(""),
    [failure, fail] = useState("");
  const [busy, setBusy] = useState(false),
    [, clock] = useState(0);
  const lock = useRef(false),
    returnFocus = useRef(null),
    nav = useRef(null);
  const event = review.data?.content?.[0],
    meta = event?.metadata;
  const all = (list.data?.entities || []).filter((t) => t.metadata);
  const net = taskNetwork(all, Array.isArray(links.data) ? links.data : []),
    index = net.index;
  const jobs = all
    .filter(
      (t) =>
        hasWork(t) ||
        (flow(t)?.phase === "done" &&
          ms(t.metadata.home_cycle_at) > Date.now() - 7 * 86400000)
    )
    .sort(
      (a, b) => ms(b.metadata.home_cycle_at) - ms(a.metadata.home_cycle_at)
    );
  const used = all.filter((t) => {
    const m = t.metadata;
    return (
      underway(t) ||
      ((m.home_target || m.home_claimed_by) &&
        !m.home_result &&
        ["open", "review", "in_progress"].includes(m.status))
    );
  }).length;
  const urgent = jobs.filter((t) =>
    ["decision", "check"].includes(flow(t).phase)
  ).length;
  const live = jobs.filter(underway).length,
    recent = jobs.filter((t) => flow(t).phase === "done").length;
  const pausedJobs = jobs.filter((t) => flow(t).phase === "paused").length;
  const reviewing = jobs.filter(
    (t) => underway(t) && flow(t).phase === "review" && !heldBy(t.metadata)
  ).length;
  const submitted = jobs.filter(
    (t) =>
      underway(t) && heldBy(t.metadata) && heldBy(t.metadata).action !== "claim"
  ).length;
  const hands =
    Array.isArray(handoffs.data) && !handoffs.error ? handoffs.data : [];
  const workDirectory = {
    ...directory,
    edits,
    net,
    busy,
    open,
    ready: canOffer && !schedule.error,
    openTask: showInTasks,
    links: new Map(
      hands
        .slice()
        .reverse()
        .map((r) => [Number(r.job), r])
    ),
    decide: (task, action) =>
      save(
        { task },
        chooseWork,
        { home_choice: action + "/" + uid() },
        "Decision saved. The next check will apply it."
      ),
  };
  const updatedHigh = all.filter(
    (t) =>
      net.matches(t, "priority") &&
      ms(edits.get(Number(t.id))) > ms(meta?.reviewed_at)
  ).length;
  const ranked = Array.isArray(meta?.picks) ? meta.picks : [];
  const picks = ranked.flatMap((p, i) => {
    const task = index.get(Number(p.task_id)),
      m = task?.metadata;
    return m &&
      active(m) &&
      !m.home_target &&
      !m.home_claimed_by &&
      !hidden(m) &&
      ranked.findIndex((x) => x.task_id === p.task_id) === i
      ? [
          {
            task,
            why: p.why,
            step:
              ms(edits.get(Number(task.id))) > ms(meta.reviewed_at) &&
              m.next_action
                ? m.next_action
                : p.step,
          },
        ]
      : [];
  });
  const assignmentTime = (m) =>
    ms(m.home_claimed_by && m.home_claimed_at) || ms(m.home_offered_at);
  const sent = all
    .filter((t) => t.metadata.home_target || t.metadata.home_claimed_by)
    .sort(
      (a, b) =>
        Number(closed(a.metadata)) - Number(closed(b.metadata)) ||
        assignmentTime(b.metadata) - assignmentTime(a.metadata)
    )
    .map((task) => ({ task }));
  const aside = all
    .filter(
      ({ metadata: m }) =>
        !m.home_target && !m.home_claimed_by && active(m) && hidden(m)
    )
    .sort((a, b) =>
      String(b.metadata.home_feedback_at).localeCompare(
        String(a.metadata.home_feedback_at)
      )
    )
    .map((task) => ({ task }));
  const paused = sent.filter(
    (x) => !closed(x.task.metadata) && net.blocked(x.task)
  ).length;
  const waitingCount = sent.filter(
    (x) =>
      !closed(x.task.metadata) &&
      !net.blocked(x.task) &&
      !x.task.metadata.home_claimed_by
  ).length;
  const taken = sent.filter(
    (x) => net.matches(x.task, "progress") && x.task.metadata.home_claimed_by
  ).length;
  const returned = sent.filter(
    (x) =>
      !closed(x.task.metadata) &&
      !net.blocked(x.task) &&
      x.task.metadata.home_result &&
      x.task.metadata.home_claimed_by
  ).length;
  const inactive = sent.length - waitingCount - taken - paused - returned;
  const agentText = [
    returned ? returned + " updates" : "",
    waitingCount ? waitingCount + " waiting" : "",
    taken ? taken + " claimed" : "",
    paused ? paused + " blocked" : "",
    inactive ? inactive + " inactive" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const jobText = [
    urgent
      ? urgent + (urgent === 1 ? " needs attention" : " need attention")
      : "",
    reviewing ? reviewing + " awaiting peer review" : "",
    submitted
      ? submitted + (submitted === 1 ? " reply received" : " replies received")
      : "",
    live > reviewing + submitted
      ? live - reviewing - submitted + " active"
      : "",
    pausedJobs ? pausedJobs + " paused" : "",
    recent ? recent + " complete" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const groups = [
    ["picks", "Picks", picks],
    ["tasks", "Tasks", all],
    ["agents", "Agents", sent],
    ["aside", "Set aside", aside],
  ];
  const rows = groups.find((g) => g[0] === section)[2];
  const ready = section !== "picks" || !!review.data;
  const trouble = list.error
    ? list
    : section === "picks" && review.error
      ? review
      : null;
  const stale =
    !Number.isFinite(Date.parse(meta?.reviewed_at)) ||
    Date.now() - Date.parse(meta.reviewed_at) > 30 * 3600000;
  const label = meta
    ? (stale
        ? "Last review"
        : meta.origin === "scheduled"
          ? "Scheduled review"
          : "Direct review") +
      " · " +
      fmt(meta.reviewed_at)
    : "Awaiting review";
  useEffect(() => {
    const update = () => {
      if (document.hidden) return;
      clock((v) => v + 1);
      if (section !== "aside") {
        schedule.refetch();
        handoffs.refetch();
      }
      if (section === "agents" || section === "tasks" || form?.mode === "offer")
        checkApps();
    };
    const t = setInterval(update, 60000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", update);
    };
  }, [section, schedule.refetch, handoffs.refetch, form?.mode]);
  const [trail, setTrail] = useState(null);
  const returnLabel = trail
    ? "Back to " + groups.find((g) => g[0] === trail.section)?.[1]
    : "";
  const positions = useRef({});
  function scroller() {
    return small
      ? panelRef.current
      : document.scrollingElement || document.documentElement;
  }
  const remember = () => {
    positions.current[section] = scroller()?.scrollTop || 0;
  };
  React.useLayoutEffect(() => {
    const p = scroller();
    if (p) p.scrollTop = positions.current[section] || 0;
  }, [section, small]);
  function showStatus(id) {
    if (lock.current) return;
    reset();
    const current = section === "tasks";
    if (!current) {
      remember();
      setTrail({ section, search, show: mode, expanded, collapsed });
      positions.current.tasks = 0;
    }
    if (scroller()) scroller().scrollTop = 0;
    setCollapsed({});
    setSearch("");
    setParams({
      section: "tasks",
      show: current && id === mode && !search ? "active" : id,
      task: 0,
    });
  }
  function showInTasks(task) {
    if (lock.current) return;
    remember();
    reset();
    setTrail({ section, search, show: mode, expanded, collapsed });
    setCollapsed({});
    setSearch("");
    setParams({ section: "tasks", show: "all", task: Number(task.id) });
    requestAnimationFrame(() =>
      panelRef.current
        ?.querySelector(".hm-selected>.hm-line .hm-title")
        ?.focus({ preventScroll: true })
    );
  }
  function backToList() {
    const old = trail;
    if (!old || busy) return;
    reset();
    setTrail(null);
    setSearch(old.search);
    setCollapsed(old.collapsed);
    setParams({
      section: old.section,
      show: old.show || "all",
      task: old.expanded || 0,
    });
    requestAnimationFrame(() => nav.current?.focus({ preventScroll: true }));
  }
  async function fullView() {
    const path =
      section === "picks"
        ? "action-list"
        : "action-list?section=" +
          section +
          (section === "tasks"
            ? "&show=" + (mode || "all") + (expanded ? "&task=" + expanded : "")
            : "");
    try {
      if (section !== "picks") {
        await host.openLink(path);
        return;
      }
      if ((await host.requestDisplayMode("fullscreen")) === "fullscreen")
        return;
      await host.openLink(path);
    } catch {
      fail("Open the card title for the full task list.");
    }
  }
  function reset() {
    fail("");
    say("");
  }
  function move(s) {
    if (lock.current) return;
    if (trail && s === trail.section) {
      backToList();
      return;
    }
    if (section !== s) {
      remember();
      setTrail(null);
    } else if (scroller()) scroller().scrollTop = 0;
    reset();
    setSection(s);
    setForm(null);
  }
  function stop(restore = true) {
    if (lock.current) return;
    const trigger = returnFocus.current;
    setForm(null);
    reset();
    if (restore !== false)
      requestAnimationFrame(() => {
        if (trigger === returnFocus.current)
          (trigger?.isConnected ? trigger : nav.current)?.focus({
            preventScroll: true,
          });
      });
  }
  function edit(mode, row, e) {
    if (lock.current) return;
    if (form && returnFocus.current === e.currentTarget) {
      stop();
      return;
    }
    reset();
    if (mode === "offer") checkApps();
    returnFocus.current = e.currentTarget;
    setForm({
      mode,
      row,
      target: "",
      text:
        mode === "offer"
          ? (row.step || row.task.metadata.next_action || "").slice(0, 800)
          : row.task.metadata.home_note || "",
    });
  }
  function refresh() {
    still.refetch();
    links.refetch();
    list.refetch();
    review.refetch();
    schedule.refetch();
    handoffs.refetch();
    checkApps();
  }
  async function open(task) {
    try {
      await host.openRecord(
        { entity_id: Number(task.id), entity_type: task.entity_type || "task" },
        { mode: "peek" }
      );
    } catch (err) {
      fail(err.message || "Could not open the task. Try again.");
    }
  }
  async function save(row, send, set, msg, go) {
    if (lock.current) return;
    const id = Number(row.task.id),
      m = row.task.metadata;
    lock.current = true;
    setBusy(true);
    reset();
    try {
      const res = await send({ entity_id: id, set }, { expected: guard(m) });
      if (!res.ok) {
        fail(
          res.error ||
            "Could not confirm the change. Refresh to check the current task."
        );
        refresh();
        return;
      }
      const r = res.result;
      if (r?.pending_approval) {
        say("Awaiting approval. Check the task before continuing.");
        setForm(null);
        return;
      }
      const applied = r?.applied;
      if (
        Number(applied?.entity_id) !== id ||
        !Object.entries(set).every(
          ([k, v]) =>
            Object.hasOwn(applied.fields || {}, k) && applied.fields[k] === v
        )
      ) {
        fail("No matching receipt. Refresh before trying again.");
        refresh();
        return;
      }
      setForm(null);
      if (go && go !== section) {
        remember();
        positions.current[go] = 0;
        setTrail(null);
        setSection(go);
      }
      say(msg);
      if (set.home_choice) list.refetch();
      requestAnimationFrame(() => {
        const trigger = returnFocus.current;
        (go || !trigger?.isConnected ? nav.current : trigger)?.focus({
          preventScroll: true,
        });
      });
    } catch (err) {
      fail(err.message || "Save failed. Check the task before trying again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function changeStructure(name, value, expected, message) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    reset();
    try {
      const result = await organizeActions[name](value, { expected });
      if (!result.ok) {
        fail(
          result.error || "Could not save these links. Refresh before retrying."
        );
        refresh();
        return;
      }
      const { applied, pending_approval } = result.result || {};
      if (pending_approval) {
        say("Move awaiting approval. The task remains in place.");
        setForm(null);
        return;
      }
      const matches =
        name === "reparent"
          ? applied?.entity_id === value.entity_id &&
            applied?.fields?.parent_id === value.parent_id
          : value.relationship_id
            ? applied?.relationship_id === value.relationship_id &&
              typeof applied?.fields?.exists === "boolean"
            : Number(applied?.relationship_id) > 0 &&
              applied?.fields?.exists === true;
      if (!matches) {
        refresh();
        fail("No matching receipt. Refresh to check both tasks.");
        return;
      }
      if (value.relationship_id && applied.fields.exists)
        message =
          "Your link was removed. A connected source still links these tasks.";
      if (section === "tasks") {
        setCollapsed({});
        if (name === "reparent") setSearch("");
        setParams({
          task: Number(form.row.task.id),
          ...(name === "reparent" ? { show: "all" } : {}),
        });
      }
      setForm(null);
      say(message);
      requestAnimationFrame(() => {
        const trigger = returnFocus.current;
        (trigger?.isConnected ? trigger : nav.current)?.focus({
          preventScroll: true,
        });
      });
    } catch (err) {
      fail(
        err.message ||
          "Could not confirm the change. Refresh to check the tasks."
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function feedback(row, value, text) {
    const note = (text ?? row.task.metadata.home_note ?? "").trim();
    const names = {
      not_relevant: "Hidden from picks. Restore it in Set aside.",
      later: "Set aside for 24 hours.",
      useful: "Marked useful.",
      note: "Feedback saved for the next review.",
    };
    return save(
      row,
      respond,
      { home_feedback: value, home_note: note || null },
      names[value] || "Back in consideration for the next review."
    );
  }

  async function settle(task, keep) {
    await (keep
      ? save(
          { task },
          keepTask,
          { observed_at: new Date().toISOString() },
          "Kept. You will be asked again if it goes quiet."
        )
      : save(
          { task },
          closeTask,
          { status: "done" },
          "Closed “" +
            task.name +
            "”. To reopen it, open the task and change its status."
        ));
    still.refetch();
    list.refetch();
  }
  function editor() {
    const { row, mode, text, target } = form,
      m = row.task.metadata;
    if (mode === "organize")
      return (
        <Organize
          snapshot={row.task}
          net={net}
          busy={busy}
          cancel={stop}
          submit={changeStructure}
          ready={!!list.data && !list.error && canOffer}
          retry={refresh}
          partial={!!scope.collection || !!list.data?.metadata?.has_more}
        />
      );
    const now = index.get(Number(row.task.id));
    const staleForm =
      !!list.data &&
      (!now ||
        guardKeys.some((k) => (now.metadata[k] ?? null) !== (m[k] ?? null)));
    const assignment = mode === "offer",
      note = mode === "feedback";
    const blocked = assignment && (!canOffer || !now || !net.ready(now));
    const chosen = routes.find((a) => a.key === target);
    const off = busy || !list.data || blocked || staleForm || !!trouble;
    // Keep the draft and its selected label mounted across retries and actual revocation.
    const recipient = assignment && target && (chosen || form.recipient);
    const checking = roster?.version !== version;
    const retryApps = (e) => {
      e.currentTarget
        .closest(".hm-pop")
        ?.querySelector("textarea")
        ?.focus({ preventScroll: true });
      checkApps();
    };
    const label = assignment
      ? recipient
        ? recipient.name
        : "Assign task"
      : note
        ? "Feedback"
        : m.home_claimed_by
          ? "End assignment?"
          : "Withdraw offer?";
    const back = () => {
      if (!busy)
        setForm({ ...form, previous: target, target: "", recipient: null });
    };
    return (
      <div
        className="hm-form"
        role="group"
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !busy && recipient) {
            e.preventDefault();
            e.stopPropagation();
            back();
          }
        }}
      >
        <div className="hm-bar hm-pophead">
          {recipient && (
            <IconButton
              name="back"
              label="Change agent"
              disabled={busy}
              onClick={back}
            />
          )}
          <strong>
            {recipient && <AppMark app={recipient} />}
            {label}
          </strong>
          <IconButton
            name="close"
            label={
              assignment
                ? "Close assignment"
                : note
                  ? "Close feedback"
                  : "Cancel"
            }
            disabled={busy}
            onClick={stop}
          />
        </div>
        <div className="hm-subject" title={row.task.name}>
          {row.task.name}
        </div>
        {blocked && !staleForm && (
          <div role="alert">
            Check this task’s links and status before assigning it.
          </div>
        )}
        {staleForm && (
          <div role="alert">
            This task changed. Close and reopen it before saving.
          </div>
        )}
        {assignment &&
          (checking ? (
            !routes.length && !recipient && <AppTrouble />
          ) : roster.error ? (
            <AppTrouble error={roster.error} retry={retryApps} />
          ) : target && !chosen ? (
            <div role="alert">
              This destination is no longer available. Choose another agent or{" "}
              <button type="button" className="hm-link" onClick={retryApps}>
                recheck
              </button>
              .
            </div>
          ) : !routes.length ? (
            <div role="status">
              No connected agents are set up for task pickup.{" "}
              <button className="hm-link" type="button" onClick={retryApps}>
                Refresh
              </button>
            </div>
          ) : null)}
        {assignment && !recipient && routes.length > 0 && (
          <AgentChoices
            routes={routes}
            providers={providers}
            version={version}
            selected={form.previous}
            disabled={off}
            select={(app) =>
              setForm({ ...form, target: app.key, recipient: app })
            }
          />
        )}
        {recipient && target !== "open" && chosen && (
          <ActivityBatch
            recipient
            apps={[chosen]}
            refresh={retryApps}
            version={version}
          />
        )}
        {(note || recipient) && (
          <label className="hm-draft">
            {note ? "Note for future reviews" : "Instructions"}
            <textarea
              data-first
              // biome-ignore lint/a11y/noAutofocus: the person just picked an agent, and this is the next field to fill
              autoFocus={!!recipient}
              disabled={busy || !!staleForm}
              maxLength={note ? 600 : 800}
              aria-label={
                note ? "Custom feedback" : "Instructions for the agent"
              }
              rows={small ? 3 : 4}
              value={text}
              onChange={(e) => setForm({ ...form, text: e.target.value })}
              placeholder={
                note
                  ? "What should future reviews consider?"
                  : "What should the agent return?"
              }
            />
          </label>
        )}
        {assignment ? (
          recipient && (
            <>
              <div className="hm-quiet">
                {target === "open"
                  ? "The first eligible agent to claim this offer takes it."
                  : "The agent can claim this offer when it checks Lobu."}{" "}
                No chat message is sent. A second agent can check the result.
                {used >= 3 && (
                  <div>
                    Automatic pickup is full. Your offer takes priority over new
                    automatic work.
                  </div>
                )}
                {net.kids(row.task).length > 0 && (
                  <div>Assign subtasks separately for parallel work.</div>
                )}
              </div>
              <div className="hm-actions hm-confirm">
                <ShellButton quiet disabled={busy} onClick={stop}>
                  Cancel
                </ShellButton>
                <ShellButton
                  primary
                  disabled={
                    off ||
                    !text.trim() ||
                    (!checking && (!rosterReady || !chosen))
                  }
                  aria-disabled={checking || undefined}
                  onClick={() => {
                    if (!rosterReady || !chosen || off || !text.trim()) return;
                    save(
                      row,
                      offer,
                      {
                        home_target: target,
                        home_revision: uid(),
                        home_brief: text.trim(),
                      },
                      "Offer saved. Waiting for pickup.",
                      "agents"
                    );
                  }}
                >
                  {busy
                    ? "Saving…"
                    : checking
                      ? "Checking availability…"
                      : target === "open"
                        ? "Open for pickup"
                        : "Offer to " + recipient.name}
                </ShellButton>
              </div>
            </>
          )
        ) : note ? (
          <>
            <div className="hm-quiet">
              Visible in this workspace. The first 160 characters guide future
              picks.
            </div>
            <div className="hm-actions">
              <ShellButton
                primary
                disabled={off || !text.trim()}
                onClick={() => feedback(row, "note", text)}
              >
                Save note
              </ShellButton>
              <ShellButton
                disabled={off}
                onClick={() => feedback(row, "useful", text)}
              >
                Useful
              </ShellButton>
              <ShellButton
                disabled={off}
                onClick={() => feedback(row, "later", text)}
              >
                Later · 24h
              </ShellButton>
              <ShellButton
                quiet
                disabled={off}
                onClick={() => feedback(row, "not_relevant", text)}
              >
                Not relevant
              </ShellButton>
            </div>
          </>
        ) : (
          <>
            <p>
              {m.home_claimed_by
                ? "This clears the assignment and keeps its history. Work already in progress may continue."
                : "The offer will leave the pickup queue. The task itself stays unchanged."}
            </p>
            <div className="hm-actions hm-confirm">
              <ShellButton quiet data-first disabled={busy} onClick={stop}>
                Keep assignment
              </ShellButton>
              <ShellButton
                primary
                disabled={off}
                onClick={() =>
                  save(
                    row,
                    withdraw,
                    {
                      home_target: null,
                      home_revision: null,
                      home_brief: null,
                      home_claimed_by: null,
                      home_result: null,
                    },
                    m.home_claimed_by ? "Assignment ended." : "Offer withdrawn."
                  )
                }
              >
                {m.home_claimed_by ? "End assignment" : "Withdraw offer"}
              </ShellButton>
            </div>
          </>
        )}
      </div>
    );
  }
  function entry(row, i) {
    const { task, why, step } = row,
      m = task.metadata;
    const aside = section === "aside",
      sent = section === "agents";
    return (
      <article key={task.id} className="hm-row">
        {!small && !aside && !sent && <span className="hm-rank">{i + 1}</span>}
        <div className="hm-body">
          <div className="hm-task-head">
            <Headline task={task} open={open} />
            {!aside && <DueDate value={m.due_at} />}
            <button
              type="button"
              className="hm-jump"
              aria-label={"Show in Tasks: " + task.name}
              title="Show in Tasks"
              onClick={() => showInTasks(task)}
              disabled={busy}
            >
              <Glyph name="jump" />
              <span>Show in Tasks</span>
            </button>
          </div>
          {!aside && (
            <TaskLinks
              compact
              task={task}
              net={net}
              open={open}
              showTask={showInTasks}
            />
          )}
          {!aside && !sent && (
            <>
              {small ? (
                <details className="hm-overview">
                  <summary>Why this task and what’s next</summary>
                  <p className="hm-why">{why}</p>
                  <p className="hm-step">{step}</p>
                </details>
              ) : (
                <>
                  <p className="hm-why">{why}</p>
                  <p className="hm-step">
                    <strong>Next step</strong> · {step}
                  </p>
                </>
              )}
              {m.home_note && (
                <p className="hm-quiet hm-note">Your note · {m.home_note}</p>
              )}
              <div className="hm-actions">
                {net.blocked(task) ? (
                  <State task={task} net={net} />
                ) : workFor(net, task).length ? (
                  <ShellButton
                    disabled={busy}
                    onClick={() => showInTasks(workFor(net, task)[0])}
                  >
                    {jobLabel(workFor(net, task)[0])} ›
                  </ShellButton>
                ) : (
                  <AssignButton
                    disabled={busy || !canOffer}
                    onClick={(e) => edit("offer", row, e)}
                  />
                )}
                <ShellButton
                  disabled={busy}
                  onClick={(e) => edit("feedback", row, e)}
                >
                  Feedback
                </ShellButton>
                <ShellButton
                  disabled={busy || !canOffer}
                  onClick={(e) => edit("organize", row, e)}
                >
                  Organize
                </ShellButton>
                <ShellButton
                  quiet
                  disabled={busy}
                  onClick={() => feedback(row, "not_relevant")}
                >
                  Not relevant
                </ShellButton>
                {m.home_feedback === "useful" && (
                  <span className="hm-quiet">Useful</span>
                )}
              </div>
            </>
          )}
          {sent && (
            <>
              {m.home_claimed_by ? (
                <Claim task={task} directory={directory} />
              ) : (
                <p className="hm-offer">
                  <strong>
                    {!closed(m) && (
                      <AppMark app={appByKey(apps, m.home_target)} />
                    )}
                    {closed(m)
                      ? "Task " + m.status + " · Offer inactive"
                      : net.blocked(task)
                        ? "On hold · " + waiting(apps, m, eligible)
                        : waiting(apps, m, eligible)}
                  </strong>{" "}
                  · {fmt(m.home_offered_at)}
                </p>
              )}
              {!!m.home_result && (
                <p className="hm-note">
                  <strong>Agent update</strong> {m.home_result}
                </p>
              )}
              {(!small || !m.home_result) && (
                <p className="hm-note">
                  <strong>Brief</strong> {m.home_brief}
                </p>
              )}
              <div className="hm-actions">
                <ShellButton
                  disabled={busy}
                  onClick={(e) => edit("end", row, e)}
                >
                  {m.home_claimed_by ? "End assignment" : "Withdraw offer"}
                </ShellButton>
                <ShellButton
                  disabled={busy || !canOffer}
                  onClick={(e) => edit("organize", row, e)}
                >
                  Organize
                </ShellButton>
                {m.home_claimed_by && (
                  <span className="hm-quiet">
                    Task {m.status?.replaceAll("_", " ")}
                  </span>
                )}
              </div>
            </>
          )}
          {aside && (
            <>
              <p>
                {delay(m)
                  ? "Set aside until " +
                    (m.home_feedback_at
                      ? fmt(new Date(Date.parse(m.home_feedback_at) + 86400000))
                      : "restored")
                  : "Not relevant · " + fmt(m.home_feedback_at)}
              </p>
              {m.home_note && <p className="hm-note">{m.home_note}</p>}
              <div className="hm-actions">
                <ShellButton
                  disabled={busy}
                  onClick={() => feedback(row, null, "")}
                >
                  Restore
                </ShellButton>
              </div>
            </>
          )}
        </div>
      </article>
    );
  }

  const retry = () => {
    reset();
    refresh();
  };
  const empty =
    section === "aside"
      ? ["Nothing set aside", "Hidden and postponed picks appear here."]
      : !meta
        ? [
            "No review yet",
            "The first review appears here after the Automation publishes.",
          ]
        : scope.collection
          ? [
              "No picks match this selection",
              "Change your task filters to see other picks.",
            ]
          : !ranked.length
            ? [
                "No priorities this time",
                "The last review found no next steps.",
              ]
            : [
                "You’re caught up",
                "Check Agents or Set aside for earlier picks.",
              ];
  return (
    <section
      ref={panelRef}
      className={"hm " + (small ? "hm-small" : "hm-full")}
      aria-label="Task priorities"
      aria-busy={busy}
      style={
        small
          ? {
              maxHeight: Math.max(120, (host.container?.maxHeight || 320) - 10),
            }
          : {}
      }
    >
      <style>{style}</style>
      {list.readers}
      {(section === "agents" || form?.mode === "offer") && (
        <AppReader
          key={"eligible" + version}
          prefix="home-pickup-"
          version={version}
          done={setRoster}
        />
      )}
      {(section === "agents" ||
        section === "tasks" ||
        form?.mode === "offer") && (
        <AppReader
          key={"connected" + version}
          version={version}
          done={setInventory}
        />
      )}
      {!small && !scope.type && (
        <h1 className="hm-heading">High-value tasks</h1>
      )}
      <div className="hm-bar hm-tabs">
        <nav
          className="hm-group"
          aria-label="Task views"
          onKeyDown={(e) =>
            moveFocus(e, ["ArrowLeft", "ArrowRight", "Home", "End"])
          }
        >
          {groups.map(([s, n, items]) => (
            <ShellButton
              key={s}
              selected={section === s}
              quiet
              ref={section === s ? nav : null}
              aria-pressed={section === s}
              disabled={busy}
              onClick={() => move(s)}
            >
              <Glyph name={s} />
              {n}
              {s === "agents" && urgent > 0 && (
                <span
                  role="img"
                  aria-label={
                    urgent +
                    (urgent === 1
                      ? " item needs attention"
                      : " items need attention")
                  }
                >
                  {urgent}
                </span>
              )}
              {s !== "agents" &&
                s !== "tasks" &&
                list.data &&
                (s !== "picks" || review.data) &&
                items.length > 0 && <span>{items.length}</span>}
            </ShellButton>
          ))}
        </nav>
        <div className="hm-extra">
          {trail && section === "tasks" && (
            <button
              type="button"
              className="hm-link hm-back"
              disabled={busy}
              onClick={backToList}
              aria-label={returnLabel}
              title={returnLabel}
            >
              <Glyph name="back" />
              <span>{returnLabel}</span>
            </button>
          )}
          {small ? (
            <IconButton
              name="expand"
              label="Open full task dashboard"
              disabled={busy}
              onClick={fullView}
            />
          ) : (
            <>
              {(!trail || section !== "tasks") && (
                <Link href="task">Task records</Link>
              )}
              <IconButton
                name="refresh"
                label="Refresh"
                disabled={busy}
                onClick={retry}
              />
            </>
          )}
        </div>
      </div>
      {section !== "aside" && !!list.data && !list.error && (
        <WorkNav
          records={all}
          net={net}
          section={section}
          mode={mode}
          onShow={showStatus}
          busy={busy}
          partial={!!list.data.metadata?.has_more}
        />
      )}
      {section === "picks" && (agentText || jobText) && (
        <button
          type="button"
          disabled={busy}
          className="hm-link hm-queue"
          onClick={() => move("agents")}
        >
          {[jobText, agentText].filter(Boolean).join(" · ")}{" "}
          <Glyph name="next" size={13} />
        </button>
      )}
      {section === "picks" && !small && (
        <div className="hm-freshrow hm-quiet">
          {meta && <span>{label}</span>}
          <Freshness
            query={schedule}
            meta={meta}
            updatedHigh={updatedHigh}
            showHigh={() => showStatus("priority")}
          />
          <button
            type="button"
            className="hm-link hm-agent-link"
            onClick={() => move("agents")}
          >
            Agent activity
            <Glyph name="next" size={13} />
          </button>
        </div>
      )}
      {!small && section === "picks" && meta?.coverage && (
        <details className="hm-coverage hm-quiet">
          <summary>
            {Number.isInteger(meta.candidate_count)
              ? meta.candidate_count + " tasks considered"
              : "Review details"}
          </summary>
          <p>{meta.coverage}</p>
        </details>
      )}
      {form && (
        <ActionPopover
          anchor={returnFocus.current}
          mode={form.mode}
          title={
            form.mode === "offer"
              ? "Assign task"
              : form.mode === "feedback"
                ? "Feedback"
                : form.mode === "organize"
                  ? "Organize task"
                  : "Assignment"
          }
          busy={busy}
          cancel={stop}
        >
          {editor()}
          {(failure || trouble) && (
            <div className="hm-error" role="alert">
              {failure || trouble.error}{" "}
              <button className="hm-link" type="button" onClick={retry}>
                Refresh
              </button>
            </div>
          )}
        </ActionPopover>
      )}
      {!form && failure && (
        <div className="hm-error" role="alert">
          {failure}{" "}
          <button type="button" className="hm-link" onClick={retry}>
            Refresh
          </button>
        </div>
      )}
      {message && (
        <div className="hm-quiet hm-status" role="status">
          {message}
        </div>
      )}
      {trouble ? (
        <ErrorState
          message={trouble.error}
          errorCode={trouble.errorCode}
          onRetry={retry}
        />
      ) : !list.data || !ready ? (
        <LoadingState lines={3} />
      ) : (
        <>
          {!!incompleteLinks && (
            <div className="hm-quiet" role="status">
              Task links are incomplete. Assignment is paused.{" "}
              <button type="button" className="hm-link" onClick={links.refetch}>
                Retry
              </button>
            </div>
          )}
          {list.data.metadata?.has_more && (
            <div className="hm-bar">
              <span className="hm-quiet">
                Showing {all.length} of {list.data.metadata.total_count} tasks
              </span>
              <ShellButton onClick={list.loadMore}>
                Load older tasks
              </ShellButton>
            </div>
          )}
          {section === "picks" && !small && !scope.collection && (
            <StillNeeded
              query={still}
              index={index}
              open={open}
              busy={busy}
              settle={settle}
            />
          )}
          {section === "agents" && (
            <AgentWork
              items={jobs}
              directory={workDirectory}
              used={used}
              partial={!!scope.collection || !!list.data.metadata?.has_more}
            />
          )}
          {section === "agents" && !!handoffs.error && (
            <div className="hm-quiet" role="status">
              Assignment details are unavailable.{" "}
              <button
                type="button"
                className="hm-link"
                onClick={handoffs.refetch}
              >
                Retry
              </button>
            </div>
          )}
          {section === "agents" && rows.length > 0 && (
            <div className="hm-bar hm-assignment">
              <h2 className="hm-assign-title">Assignments</h2>
              <span className="hm-quiet">{agentText}</span>
            </div>
          )}
          {section === "tasks" ? (
            <TaskTree
              records={all}
              net={net}
              open={open}
              busy={busy}
              edit={edit}
              move={move}
              canOffer={canOffer}
              filter={filter}
              setFilter={setFilter}
              collapsed={collapsed}
              setCollapsed={setCollapsed}
              expanded={expanded}
              setExpanded={setExpanded}
              edits={edits}
              directory={workDirectory}
            />
          ) : rows.length === 0 ? (
            section === "agents" ? (
              jobs.length ? null : (
                <div className="hm-none hm-bar">
                  <span>
                    {scope.collection
                      ? "No assignments in this selection"
                      : "No current assignments"}
                  </span>
                  <button
                    type="button"
                    className="hm-link"
                    onClick={() => move("picks")}
                  >
                    View picks
                  </button>
                </div>
              )
            ) : (
              <div className="hm-empty">
                <EmptyState title={empty[0]} hint={empty[1]} />
              </div>
            )
          ) : (
            rows.map(entry)
          )}
          {section === "agents" && (
            <>
              <AgentPanel
                apps={apps}
                providers={providers}
                roster={roster}
                inventory={inventory}
                refresh={checkApps}
                version={version}
              />
              <QuietTasks
                query={schedule}
                index={index}
                open={open}
                small={small}
              />
            </>
          )}
        </>
      )}
      <footer className="hm-bar">
        {small ? (
          <>
            <div className="hm-quiet">
              {section === "picks" ? (
                label
              ) : (
                <button className="hm-link" type="button" onClick={retry}>
                  Refresh
                </button>
              )}
            </div>
            <button type="button" className="hm-link" onClick={fullView}>
              View all
            </button>
          </>
        ) : (
          <>
            <span className="hm-quiet">
              {section === "picks"
                ? "Agents can work on up to three subtasks at a time. You decide what happens next."
                : section === "agents"
                  ? "Recent results stay here for seven days. All subtasks stay in Tasks."
                  : section === "tasks"
                    ? "Expand a task for details and actions."
                    : "Feedback guides the next review."}
            </span>
            {section === "tasks" ? (
              <Link href={taskHistoryHref}>Task history in Activity</Link>
            ) : section === "agents" || !meta?.review_automation ? null : (
              <Link href={"automations/" + meta.review_automation}>
                Open Automation
              </Link>
            )}
          </>
        )}
      </footer>
    </section>
  );
}
const style = `
.hm{font:13px/1.48 var(--font-sans,system-ui,sans-serif);color:var(--foreground);font-variant-numeric:tabular-nums;max-width:980px;margin:auto;overflow-wrap:anywhere;container:priorities / inline-size;scrollbar-width:thin;scrollbar-color:var(--border) transparent;--soft:var(--muted-foreground);--ui:var(--radius,6px)}
.hm *{box-sizing:border-box}
.hm .hm-heading{font-size:22px;line-height:1.24;letter-spacing:-.02em;font-weight:600;margin:0 0 14px}
.hm :is(.hm-primary,.hm-fallback){border-radius:var(--ui);border:1px solid var(--border);background:var(--background);color:var(--foreground);padding:3px 9px;min-height:28px}
.hm .hm-primary{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}
.hm .hm-queue{display:inline-flex;font-size:12px;gap:4px;align-items:center}
.hm footer a,.hm .hm-actions a{color:var(--foreground)!important;text-decoration:underline;text-underline-offset:3px}
.hm :is(button,select,textarea){cursor:pointer;font:inherit}
.hm :is(button,select,textarea,a):focus-visible{outline:2px solid var(--ring,var(--primary));outline-offset:2px}
.hm :is(:disabled,[aria-disabled="true"]){opacity:.55;cursor:default}
.hm .hm-title,.hm .hm-link{appearance:none;border:0;background:none;color:inherit;padding:0;text-align:left}
.hm .hm-title{font-size:16px;font-weight:600;line-height:1.35;letter-spacing:-.01em;display:block;max-width:100%;text-wrap:pretty}
.hm .hm-title:hover,.hm .hm-link:hover,.hm a:hover{text-decoration:underline;text-underline-offset:3px}
.hm .hm-link{font-weight:550;color:var(--foreground);min-height:28px}
.hm p{margin:5px 0 0;white-space:pre-wrap}
.hm strong{font-weight:600}
.hm ::selection{background:color-mix(in srgb,var(--primary) 22%,transparent)}
.hm-full{padding:4px 10px 12px;font-size:14px}
.hm-bar,.hm-group,.hm-actions,.hm-info{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hm-bar{justify-content:space-between}
.hm .hm-tabs{position:sticky;top:0;z-index:3;gap:2px 6px;background:var(--background);border-bottom:1px solid var(--border);padding:5px 0 7px}
.hm .hm-group,.hm .hm-extra,.hm .hm-paging{display:flex;align-items:center;gap:3px}
.hm .hm-group button,.hm .hm-icon,.hm .hm-jump{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;background:none;min-height:31px;height:auto;color:var(--soft);padding:5px 10px;font-size:13px;line-height:1.25;font-weight:500;white-space:nowrap;border-radius:var(--ui)}
.hm .hm-group button:hover,.hm .hm-icon:hover:enabled,.hm .hm-jump:hover:enabled{color:var(--foreground);background:var(--accent,var(--muted))}
.hm .hm-group button[aria-pressed=true]{color:var(--secondary-foreground,var(--foreground));background:var(--secondary,var(--muted));font-weight:600}
.hm .hm-group button span{font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--soft)}
.hm .hm-extra{margin-left:auto;gap:8px;font-size:12px}
.hm .hm-extra a{color:var(--soft)!important}
.hm .hm-icon{padding:0;width:30px;min-height:30px;flex:none}
.hm .hm-icon:disabled{opacity:.35}
.hm .hm-jump{font-size:12px;gap:4px;padding:4px 6px;min-height:26px}
.hm .hm-task-head{align-items:flex-start}
.hm .hm-paging{align-self:center;gap:0;white-space:nowrap}
.hm .hm-paging .hm-icon{width:27px;min-height:27px}
.hm .hm-back,.hm .hm-agent-link{display:inline-flex;align-items:center;gap:4px}
.hm .hm-extra .hm-back{display:inline-flex;align-items:center;justify-content:center;gap:5px;font-size:12px;padding:0 4px;color:var(--soft);min-width:28px;min-height:30px}
.hm .hm-extra .hm-back:hover{background:var(--accent,var(--muted));color:var(--foreground)}
.hm .hm-line,.hm .hm-row,.hm .hm-title,.hm .hm-inspect{scroll-margin-block:56px 10px}
.hm-small .hm-line{scroll-margin-block:40px 6px}
.hm .hm-line:has(.hm-title[aria-expanded=true]){background:color-mix(in srgb,var(--muted) 38%,transparent)}
.hm .hm-actions button[aria-haspopup]{display:inline-flex;align-items:center;justify-content:center;gap:6px}
.hm .hm-actions button[aria-expanded=true]{outline:2px solid var(--ring,var(--primary));outline-offset:2px}
.hm .hm-actions button[aria-haspopup] svg{width:13px;height:13px}
.hm .hm-actions button[aria-expanded=true] svg{transform:rotate(180deg)}
.hm-actions{gap:8px;margin-top:12px}
.hm-bar .hm-actions{margin-top:0}
.hm-actions button,.hm-bar button{font-size:13px;line-height:1.25}
.hm-row{padding:18px 0;display:flex;align-items:flex-start;gap:14px}
.hm-row+.hm-row{border-top:1px solid var(--border)}
.hm-body{min-width:0;flex:1}
.hm-full .hm-body{max-width:100%}
.hm .hm-body>p{max-width:75ch}
.hm-rank{font-size:15px;min-width:15px;text-align:right;color:var(--soft)}
.hm-quiet,.hm-info,.hm-rank,.hm-why{color:var(--soft)}
.hm-info,.hm-quiet,.hm footer{font-size:12px}
.hm-info{align-items:baseline;justify-content:space-between;gap:3px 16px;padding:12px 0 0}
.hm-claim,.hm-status,.hm-error{margin:6px 0}
.hm-error,.hm [role=alert]{color:var(--destructive,var(--foreground))}
.hm-empty{padding:14px 0}
.hm-full footer{padding:10px 0;border-top:1px solid var(--border)}
.hm-form{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;max-width:660px;margin:0 auto;padding:14px 0}
.hm-form>.hm-actions{margin:0}
.hm-form :is(select,textarea){width:100%;max-width:100%;color:var(--foreground);background:var(--background);border:1px solid var(--border);border-radius:var(--ui);padding:7px 9px;caret-color:var(--foreground)}
.hm-form textarea{resize:vertical;cursor:text;line-height:1.4}
.hm-form textarea::placeholder{color:var(--soft)}
.hm-subject{font-weight:550}
.hm-small{overflow-y:auto;padding:2px 5px 4px;line-height:1.38}
.hm-small .hm-row{padding:10px 0 4px}
.hm-small .hm-title{font-size:14px}
.hm-small .hm-form{gap:6px;padding:0}
.hm-small .hm-actions{gap:5px;margin-top:8px}
.hm-small .hm-actions button{padding:0 10px;min-height:30px}
.hm-small .hm-form .hm-actions{margin-top:0}
.hm-small footer{margin-top:3px;gap:3px}
.hm-small :is(.hm-title,.hm-why,.hm-step,.hm-subject,.hm-note){display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;-webkit-line-clamp:2}
.hm-small :is(.hm-step,.hm-why){-webkit-line-clamp:3}
.hm-small .hm-note{-webkit-line-clamp:2}
@container priorities (max-width:410px){
.hm .hm-actions{gap:4px}
.hm .hm-actions button{padding:0 8px}
.hm .hm-rank{display:none}
.hm .hm-bar{gap:2px}
.hm .hm-actions button{font-size:12px}
}
@container priorities (max-width:310px){
.hm .hm-actions button{padding:0 5px}
.hm-small footer .hm-quiet{font-size:11px}
.hm-small footer .hm-link{font-size:12px}
}
.hm-fresh{display:flex;align-items:baseline;gap:2px 14px;flex-wrap:wrap}
.hm-fresh span,.hm-activity time{white-space:nowrap}
.hm-warn{color:var(--foreground);font-weight:600}
.hm-warn::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#d6942e;margin:0 6px 2px 0}
.hm-freshrow{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 14px;padding-top:10px}
.hm-freshrow button,.hm-none button{font-size:12px;min-height:20px}
.hm .hm-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:19px;height:19px;vertical-align:middle;line-height:1;color:var(--foreground)}
.hm .hm-mark :is(svg,img){display:block;width:100%;height:100%;object-fit:contain}
.hm .hm-mark img{border-radius:4px;outline:1px solid color-mix(in srgb,var(--foreground) 18%,transparent);outline-offset:-1px}
.hm .hm-mark[data-brand=muse] svg{width:114%;height:114%;flex:none}
.hm .hm-mark:is([data-brand=app],[data-brand=open]){color:var(--soft)}
.hm .hm-option-label{display:flex;align-items:center;gap:10px;min-width:0}
.hm .hm-option-label>span:last-child{min-width:0}
.hm :is(.hm-pophead,.hm-claim,.hm-offer,.hm-digest) .hm-mark{margin-right:7px;vertical-align:-.24em}
.hm :is(.hm-claim,.hm-offer) .hm-mark{width:16px;height:16px}
.hm :is(.hm-claim .hm-quiet,.hm-digest) .hm-mark{width:14px;height:14px;margin-right:4px}
.hm .hm-app{min-width:0;line-height:1.4}
.hm .hm-app a{display:inline-flex;max-width:100%;align-items:center;vertical-align:middle;gap:9px;color:var(--foreground)!important}
.hm .hm-app a strong{min-width:0;overflow-wrap:anywhere;font-weight:550}
.hm .hm-app a:is(:hover,:focus-visible) strong,.hm .hm-acthead a:is(:hover,:focus-visible){text-decoration:underline!important;text-underline-offset:3px}
.hm .hm-app a:focus-visible{outline-offset:1px}
.hm .hm-app .hm-signins{display:block;margin-left:28px;white-space:normal}
.hm-activity{margin:0 0 12px}
.hm-acthead h2,.hm-assign-title{font-size:15px;line-height:1.35;font-weight:600;letter-spacing:-.01em;margin:0}
.hm-acthead h2 span{font-weight:400;letter-spacing:normal}
.hm .hm-acthead{margin:15px 0 5px;gap:2px 12px}
.hm .hm-acthead a{display:inline-flex;align-items:center;gap:4px;min-height:28px;font-size:12px;color:var(--foreground)!important;font-weight:500}
.hm-activity table{font-size:13px;table-layout:fixed}
.hm-activity :is(th,td){padding:10px 6px!important;vertical-align:middle!important}
.hm-activity th{font-size:12px!important;font-weight:500!important;color:var(--soft)!important}
.hm-activity :is(th,td):first-child{width:32%;padding-left:2px!important}
.hm-activity :is(th,td):last-child{width:22%;padding-right:0!important}
.hm-activity :is(th,td):nth-child(2){padding-left:10px!important}
.hm-activity :is(th,td) time{white-space:nowrap}
.hm-activity details summary{cursor:pointer}
.hm-activity summary:hover{text-decoration:underline;text-underline-offset:3px}
.hm-activity summary:focus-visible{outline:2px solid var(--ring,var(--foreground));outline-offset:2px}
.hm-activity summary::marker{color:var(--soft);font-size:10px}
.hm-activity ul{list-style:none;margin:7px 0 0;padding:0 0 0 12px;border-left:1px solid var(--border)}
.hm-activity li+li{margin-top:5px}
.hm-return{display:none}
.hm-still{padding:12px 0;border-bottom:1px solid var(--border)}
.hm-still-row{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:8px 0}
.hm-still-row>div:first-child{min-width:0}
.hm-still-row p{margin:2px 0 0;font-size:13px}
.hm-still-row .hm-actions{flex:none;margin:0}
.hm-edit{display:grid;grid-template-columns:minmax(110px,1fr) 3fr auto;gap:12px;align-items:baseline;padding:7px 0;font-size:13px}
.hm-edit+.hm-edit{border-top:1px solid var(--border)}
.hm-edit button.hm-title{font:inherit;text-decoration:underline;text-underline-offset:3px;font-weight:500}
.hm-none{padding:12px 0;border-bottom:1px solid var(--border);font-size:13px}
.hm-assignment{margin-top:12px}
.hm-small .hm-activity{margin:2px 0 8px}
.hm-small .hm-acthead{margin:6px 0 3px}
.hm-small .hm-acthead h2{font-size:13px}
.hm-small .hm-acthead a{min-height:24px}
.hm-counts{display:inline-block}
.hm-contact-short{display:none}
@container priorities (max-width:530px){
.hm-activity :is(td,th):last-child{display:none}
.hm-activity :is(td,th):first-child{width:39%}
.hm .hm-app a{gap:7px}
.hm .hm-app .hm-signins{display:none}
.hm .hm-app .hm-mark{width:17px;height:17px}
.hm .hm-activity .hm-contact-short{padding-left:24px}
.hm .hm-activity .hm-return time{flex:none;max-width:100%;white-space:normal;font-weight:500}
.hm-activity :is(td,th):nth-child(2){padding-right:0!important}
.hm-contact-short{display:block;margin-top:2px}
.hm-return{display:flex;align-items:baseline;flex-wrap:wrap;column-gap:6px;margin-top:2px}
.hm-contact-time{display:none}
.hm-activity .hm-contact-short time{white-space:normal}
.hm-activity .hm-contact-short{font-size:11px}
.hm-edit{grid-template-columns:minmax(0,1fr) auto;gap:2px 8px}
.hm-edit button.hm-title{grid-row:2;grid-column:1/-1}
.hm-freshrow,.hm-fresh{column-gap:10px}
.hm-activity table{font-size:12px}
.hm-activity :is(td,th){padding:6px 4px!important}
}
@container priorities (max-width:390px){
 .hm .hm-acthead h2{font-size:13px}
 .hm .hm-acthead h2 span{font-size:11px}
 .hm .hm-acthead{gap:4px;margin-top:9px}
 .hm .hm-acthead a{gap:2px;font-size:12px}
 .hm .hm-acthead .hm-history-detail{display:none}
 .hm .hm-activity .hm-contact-short{font-size:11px}
 .hm .hm-app a{align-items:flex-start}
 .hm .hm-app .hm-mark{margin-top:1px}
 .hm .hm-option-label{gap:7px}
 .hm .hm-option-label .hm-mark{width:17px;height:17px}
}
.hm-older{padding:10px 0;border-bottom:1px solid var(--border);font-size:13px}
.hm-older summary{cursor:pointer;list-style-position:inside}
.hm-older summary strong{margin-right:10px}
.hm-older summary::marker{font-size:10px}
.hm-older>p{margin-bottom:6px}
.hm-older summary:hover strong{text-decoration:underline;text-underline-offset:3px}
.hm-older summary:focus-visible{outline:2px solid var(--ring,var(--foreground));outline-offset:2px}
.hm-task-head{display:flex;align-items:baseline;gap:2px 12px;flex-wrap:wrap}
.hm-task-head>.hm-title{flex:1 1 250px}
.hm-due{white-space:nowrap;font-size:12px;font-weight:500}
.hm-small .hm-task-head>.hm-title{flex-basis:175px}
.hm-small .hm-older{font-size:12px;padding:6px 0}
.hm-small .hm-older summary strong{margin-right:5px}
.hm-fresh{font-size:12px}
.hm :is(button,input,select,textarea,summary){font:inherit}
.hm .hm-links{display:grid;gap:4px;font-size:12px;margin-top:7px}
.hm .hm-links>div,.hm .hm-child,.hm .hm-digest{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 9px}
.hm .hm-links .hm-link{font-size:12px;min-height:20px;line-height:1.45;max-width:100%}
.hm .hm-links summary{cursor:pointer;width:fit-content;font-weight:550}
.hm .hm-links details[open] .hm-child{padding:3px 0 1px 12px}
.hm .hm-links details[open] .hm-child button{flex:1 1 145px}
.hm .hm-links summary{min-height:22px;line-height:22px}
.hm .hm-links summary:hover{text-decoration:underline;text-underline-offset:3px}
.hm .hm-child{margin:4px 0 0 6px;padding-left:9px;border-left:1px solid var(--border)}
.hm .hm-signins{font-size:11px;font-weight:400}
.hm .hm-tools{display:flex;align-items:end;flex-wrap:wrap;gap:9px;padding:13px 0}
.hm .hm-organize .hm-subject{white-space:normal;line-height:1.42}
.hm .hm-existing-list{border-top:1px solid var(--border);max-height:190px;overflow-y:auto}
.hm .hm-existing{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:13px;padding:4px 0;border-bottom:1px solid var(--border);overflow-wrap:anywhere}
.hm .hm-existing .hm-quiet{margin-right:6px;text-transform:capitalize}
.hm .hm-existing button{min-height:28px;padding:2px 5px;flex:none}
.hm .hm-relation-menu{display:flex;align-items:end;gap:9px;flex-wrap:wrap}
.hm .hm-relation-menu label{display:grid;flex:1 1 170px;min-width:0}
.hm .hm-relation-menu :is(select,input){display:block;background:var(--background);width:100%;max-width:100%;min-width:0!important;margin-top:4px;font:inherit;font-size:13px;min-height:35px;box-sizing:border-box;border:1px solid var(--border);border-radius:var(--ui);padding:5px 8px;color:var(--foreground)}
.hm .hm-choices{max-height:min(43vh,340px);overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.hm-small .hm-choices{max-height:200px}
.hm .hm-choice{display:flex;width:100%;align-items:center;justify-content:space-between;text-align:left;gap:8px;border:0;border-top:1px solid var(--border);padding:9px 4px;background:none;color:inherit;font-size:13px;font-weight:500;line-height:1.45;overflow-wrap:anywhere}
.hm .hm-choice:hover,.hm .hm-choice:focus-visible{background:color-mix(in srgb,var(--foreground) 5%,var(--background));outline-offset:-2px}
.hm .hm-choice small{display:block;font-weight:400;margin-top:3px;font-size:11px}
.hm .hm-preview{display:block;border-block:1px solid var(--border);padding:14px 0;letter-spacing:0;line-height:1.55;overflow-wrap:anywhere}
.hm .hm-preview>div{margin-top:3px}
.hm .hm-relation-menu label:first-child{font-size:12px}
.hm .hm-tools .hm-toggle{font-size:12px;min-height:32px;color:var(--soft)}
.hm .hm-tools .hm-toggle:hover{color:var(--foreground)}
.hm .hm-tools label:first-child{flex:1 1 115px;max-width:370px}
.hm .hm-tools :is(input,select){min-width:0!important;max-width:100%;width:100%;font:inherit;background:var(--background);color:var(--foreground);border:1px solid var(--border);border-radius:var(--ui);height:32px}
.hm .hm-tools label{min-width:0}
.hm .hm-tools .hm-quiet{padding-bottom:6px;margin-left:auto}
.hm .hm-list ul{list-style:none;margin:0;padding:0}
.hm .hm-list .hm-children{margin-left:12px;padding-left:11px;border-left:1px solid var(--border)}
.hm .hm-line{display:flex;align-items:flex-start;gap:5px;border-top:1px solid var(--border);padding:11px 0}
.hm .hm-branch{flex:1;min-width:0}
.hm .hm-leaf,.hm .hm-caret{width:24px;height:23px;flex:none;display:grid;place-items:center}
.hm .hm-leaf:before{display:block;content:"";border-radius:50%;background:var(--soft);width:4px;height:4px;opacity:.65}
.hm .hm-caret{border:none;background:none;color:var(--soft);border-radius:4px}
.hm .hm-caret:hover{background:var(--muted);color:var(--foreground)}
.hm .hm-caret[aria-expanded=true] svg{transform:rotate(90deg)}
.hm .hm-state{display:inline-flex;align-items:center;gap:5px;text-transform:capitalize;font-size:12px;line-height:1.5;white-space:nowrap;color:var(--soft);font-weight:500}
.hm .hm-state:before{display:inline-block;content:"";width:7px;height:7px;border-radius:50%;border:1.2px solid currentColor;opacity:.8;box-sizing:border-box}
.hm .hm-state:is([data-state="claimed"],[data-state="in_progress"],[data-state="review"],[data-state="offered"]):before{background:#5786c7;border-color:#5786c7}
.hm .hm-state[data-state="done"]:before{background:#25986a;border-color:#25986a}
.hm .hm-state[data-state="blocked"]:before{background:#d6942e;border-color:#d6942e}
.hm .hm-list .hm-title{font-size:14px;font-weight:500;line-height:1.5;letter-spacing:0;flex:1 1 185px}
.hm .hm-list .hm-title[aria-expanded=true]{font-weight:600;display:block}
.hm .hm-list .hm-task-head{justify-content:space-between;gap:2px 14px}
.hm .hm-digest{margin-top:3px;line-height:1.45}
.hm .hm-work{display:flex;align-items:center;flex-wrap:wrap;gap:0 22px;padding:5px 0;border-bottom:1px solid var(--border)}
.hm .hm-work button{position:relative;display:inline-flex;align-items:center;gap:6px;font-size:13px;min-height:30px;font-weight:500;white-space:nowrap;color:var(--soft)}
.hm .hm-work strong,.hm .hm-work button:is(:hover,[aria-pressed=true]){color:var(--foreground);text-decoration:none}
.hm .hm-work button[aria-pressed=true]:after{content:"";position:absolute;inset:auto 0 -6px;height:2px;background:currentColor}
.hm .hm-work button:is([data-show=progress],[data-show=blocked],[data-show=review]):before{content:"";height:7px;width:7px;border-radius:50%;background:#5786c7}
.hm .hm-work button[data-show=blocked]:before{background:#d6942e}
.hm .hm-work button[data-show=review]:before{background:currentColor}
.hm .hm-progress-summary{display:flex;gap:2px 14px;align-items:baseline;flex-wrap:wrap;padding:2px 0 9px}
.hm .hm-work .hm-short-filter{display:none}
.hm .hm-progress-summary .hm-agent-link,.hm .hm-changes{display:inline-flex;font-size:12px;gap:4px;min-height:22px;align-items:center}
.hm .hm-progress-summary .hm-agent-link{margin-left:auto}
.hm .hm-changes{color:var(--foreground)}
.hm .hm-progress-summary strong,.hm .hm-priority:is([data-level=critical],[data-level=high]){color:var(--foreground);font-weight:550}
.hm .hm-preview-step{font-size:13px;line-height:1.5;max-width:84ch;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.hm .hm-preview-step strong{color:var(--soft);font-weight:500}
@container priorities (max-width:510px){
  .hm .hm-work{gap:0 12px;padding:2px 0}
  .hm .hm-work button{gap:4px;font-size:12px;min-height:30px}
  .hm .hm-work button[aria-pressed=true]:after{bottom:-3px}
  .hm .hm-work .hm-wide-filter{display:none}
  .hm .hm-work .hm-short-filter{display:inline}
  .hm .hm-progress-summary .hm-agent-link{margin-left:0}
  .hm .hm-preview-step{font-size:12px}
  .hm .hm-progress-summary{column-gap:9px}
}
@container priorities (max-width:350px){
  .hm .hm-work{gap:0 8px;justify-content:space-between}
  .hm .hm-work button{font-size:11.5px}
  .hm .hm-work button[data-show]:before{display:none}
}
@media(pointer:coarse){.hm .hm-work button{min-height:40px}}
.hm .hm-inspect{padding:2px 0}
.hm .hm-inspect p{font-size:13px;max-width:75ch}
.hm .hm-inspect .hm-actions{margin-top:9px}
.hm .hm-bar .hm-link,.hm .hm-tools input,.hm .hm-tools select{font-size:13px}
.hm .hm-signins,.hm .hm-links button{color:var(--soft)}
.hm .hm-links button:hover{color:var(--foreground)}
.hm-small .hm-row{padding:10px 0}
.hm-small .hm-overview summary{cursor:pointer;font-size:12px;color:var(--soft);line-height:1.5;padding:3px 0}
.hm-small .hm-overview :is(.hm-why,.hm-step){display:block;overflow:visible}
.hm-small .hm-row .hm-actions{margin-top:6px}
.hm-small .hm-form .hm-subject{display:block;overflow:visible;overflow-wrap:anywhere}
.hm .hm-link,.hm .hm-title,.hm .hm-subject{overflow-wrap:anywhere}
.hm-small footer{padding:8px 0;border-top:1px solid var(--border)}
@container priorities (max-width:490px){
 .hm .hm-list .hm-title{font-size:13px;flex-basis:115px}
 .hm .hm-list .hm-children{padding-left:4px;margin-left:9px}
 .hm .hm-caret,.hm .hm-leaf{width:18px;height:20px}
 .hm .hm-tools{gap:6px;padding:9px 0}
 .hm .hm-tools .hm-quiet{display:none}
 .hm .hm-state{font-size:11px}
 .hm .hm-list .hm-task-head{gap:3px 8px}
}
@container priorities (max-width:345px){
 .hm .hm-tools label{flex:1 1 110px;min-width:0}
 .hm .hm-tools label:first-child{min-width:0}
 .hm .hm-line{gap:2px}
}
@container priorities (max-width:620px){
  .hm .hm-group button{padding:5px 8px;gap:4px}
  .hm .hm-group button>svg,.hm .hm-jump span{display:none}
  .hm .hm-tabs .hm-extra a{display:none}
  .hm .hm-extra{gap:4px}
  .hm .hm-jump{padding:4px}
}
@container priorities (max-width:435px){
  .hm .hm-group{column-gap:1px}
  .hm .hm-group button{font-size:12px;gap:3px;padding:6px}
  .hm .hm-tabs{gap:2px}
  .hm .hm-extra .hm-back span{display:none}
  .hm .hm-group button span{font-size:11px}
  .hm .hm-body>.hm-task-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 4px}
  .hm .hm-body>.hm-task-head .hm-jump{grid-column:2;grid-row:1}
  .hm .hm-body>.hm-task-head .hm-due{grid-column:1/-1}
  .hm .hm-selected>.hm-line>.hm-branch>.hm-task-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 4px}
  .hm .hm-selected>.hm-line>.hm-branch>.hm-task-head .hm-title{grid-column:1/-1}
  .hm .hm-selected>.hm-line>.hm-branch>.hm-task-head .hm-state{align-self:center}
  .hm .hm-task-head>.hm-title{flex-basis:130px}
  .hm .hm-task-head{column-gap:6px}
  .hm .hm-paging{margin-left:auto}
  .hm .hm-actions button[aria-haspopup]{gap:3px}
}
@container priorities (max-width:345px){
  .hm .hm-group button span{display:none}
  .hm .hm-group button{padding:6px 5px}
}
.hm-small .hm-tabs{top:-2px;padding:2px 0 5px}
.hm .hm-pop{
  position:fixed;inset:auto;margin:0;z-index:20;box-sizing:border-box;
  width:380px;max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);
  color:var(--popover-foreground,var(--foreground));background:var(--popover,var(--background));
  border:1px solid var(--border);border-radius:var(--ui);padding:0 14px 13px;
  box-shadow:0 8px 28px rgb(0 0 0 / .18),0 2px 6px rgb(0 0 0 / .09);
  overflow:auto;overscroll-behavior:contain;font-size:13px;line-height:1.45;
  scrollbar-width:thin;scroll-padding-block:46px 10px;overflow-wrap:anywhere;
}
.hm .hm-pop:focus{outline:none}
.hm .hm-pop-organize{width:540px}
.hm .hm-pop .hm-form{padding:0;margin:0;gap:9px}
.hm .hm-pop .hm-pophead{position:sticky;top:0;background:var(--popover,var(--background));z-index:1;padding:6px 0 2px;margin-inline:-5px;flex-wrap:nowrap;gap:4px}
.hm .hm-pop .hm-pophead strong{flex:1;min-width:0;padding-left:5px;line-height:1.4;font-size:14px}
.hm .hm-pop .hm-subject{margin-top:-6px;color:var(--soft);font-size:12px;line-height:1.4;font-weight:400}
.hm .hm-pop .hm-pophead strong:focus{outline:none}
.hm .hm-options{margin-inline:-7px}
.hm .hm-options button,.hm .hm-option-head{display:grid;grid-template-columns:minmax(0,1fr) auto 14px;align-items:center;gap:7px;padding:7px}
.hm .hm-option-head{font-size:12px;padding-block:0 5px;border-bottom:1px solid var(--border);margin-bottom:3px}
.hm .hm-options button{min-height:36px;width:100%;font-weight:500;text-align:left;line-height:1.38;color:inherit;background:none;border:none;border-radius:var(--ui);font-size:13px}
.hm .hm-options button>span:first-child{overflow-wrap:anywhere}
.hm .hm-options button>.hm-quiet{font-size:12px;font-weight:400}
.hm .hm-options button>svg{color:var(--soft)}
.hm .hm-options button:is(:hover,:focus-visible):enabled{background:var(--accent,var(--muted));color:var(--foreground);outline-offset:-2px}
.hm .hm-options button:active:enabled{background:var(--secondary,var(--muted))}
.hm .hm-options button+button[data-open]{border-top:1px solid var(--border);margin-top:3px}
.hm .hm-options button:focus-visible{outline-offset:-2px}
.hm .hm-find input{min-width:0!important;width:100%}
.hm .hm-pop .hm-draft{display:grid;gap:5px;font-size:12px;font-weight:550}
.hm .hm-pop textarea{font-weight:400;min-height:66px;font-size:13px;line-height:1.45;resize:vertical}
.hm .hm-pop .hm-actions{gap:5px;margin-top:0}
.hm .hm-pop .hm-actions button{white-space:normal;min-height:32px;height:auto;padding:6px 9px;line-height:1.35;max-width:100%}
.hm .hm-pop .hm-confirm{justify-content:flex-end;flex-wrap:nowrap}
.hm .hm-pop .hm-confirm button:first-child{flex:none}
.hm .hm-pop .hm-confirm button:last-child{min-width:0;overflow-wrap:anywhere}
.hm .hm-pop .hm-choices{max-height:min(42vh,300px);scroll-padding:2px}
.hm .hm-pop .hm-error{margin:10px 0 0}
.hm-small .hm-pop,.hm-small .hm-pop .hm-form{line-height:1.38}
.hm-small .hm-pop{padding:0 11px 7px}
.hm-small .hm-pop .hm-form{gap:5px}
.hm-small .hm-pop .hm-pophead{padding:2px 0 1px}
.hm-small .hm-pop .hm-subject{margin-top:-2px}
.hm-small .hm-pop .hm-option-head{font-size:11px;padding-block:0 3px;margin-bottom:1px}
.hm-small .hm-pop .hm-options button{min-height:28px;padding-block:4px}
.hm-small .hm-pop .hm-options button+button[data-open]{margin-top:1px}
.hm-small .hm-pop .hm-draft{gap:4px}
.hm-small .hm-pop:has(.hm-confirm) .hm-subject{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.hm-small .hm-pop .hm-preview{padding-block:9px}
.hm-small .hm-pop .hm-confirm{position:sticky;bottom:-7px;background:var(--popover,var(--background));padding-block:3px 6px;margin-bottom:-6px}
.hm-small .hm-pop:has(.hm-confirm){scroll-padding-bottom:46px}
.hm-small .hm-inspect .hm-actions{gap:3px}
.hm-small .hm-inspect .hm-actions button{padding-inline:5px;font-size:12px}
.hm-small .hm-pop .hm-choices{max-height:none}
@media (pointer:coarse){
  .hm .hm-group button,.hm .hm-icon,.hm .hm-actions button,.hm .hm-jump,.hm .hm-pop .hm-options button,.hm .hm-paging button,.hm .hm-pop .hm-actions button{min-height:44px}
  .hm .hm-icon,.hm .hm-paging button{width:44px}
  .hm .hm-extra .hm-back{min-width:44px;min-height:44px}
  .hm-small .hm-line{scroll-margin-top:56px}
  .hm .hm-pop textarea,.hm .hm-pop input,.hm .hm-pop select{font-size:16px}
}
.hm .hm-coverage{font-size:12px;margin:2px 0 4px}
.hm .hm-coverage summary{cursor:pointer;width:fit-content;min-height:22px}
.hm .hm-coverage p{margin:0 0 8px;max-width:78ch}
.hm .hm-coverage summary:hover{color:var(--foreground)}
.hm .hm-jobs{margin:16px 0 20px;max-width:100%}
.hm .hm-capacity,.hm .hm-capacity>span,.hm .hm-jobline,.hm .hm-jobtitle,.hm .hm-piece>div,.hm .hm-journey,.hm .hm-party,.hm .hm-phase{display:flex;align-items:center;gap:7px;min-width:0}
.hm .hm-capacity,.hm .hm-jobline,.hm .hm-journey,.hm .hm-piece>div{color:var(--soft);font-size:12px;line-height:1.45;flex-wrap:wrap}
.hm .hm-capacity>span{gap:3px}
.hm .hm-capacity i{height:5px;width:14px;border-radius:2px;background:var(--border)}
.hm .hm-capacity i[data-used=true]{background:color-mix(in srgb,var(--foreground) 75%,var(--soft))}
.hm .hm-phasegroup{margin:17px 0}
.hm .hm-phasegroup h3{font-size:12px;line-height:1.5;font-weight:600;margin:0 0 4px;color:var(--soft)}
.hm .hm-phasegroup h3 span{margin-left:3px;font-size:11px}
.hm .hm-phasegroup .hm-job{border-top:1px solid var(--border)}
.hm .hm-worktoggle{appearance:none;display:grid;gap:6px;width:100%;border:0;background:none;color:inherit;text-align:left;padding:12px 0;min-height:48px}
.hm .hm-jobtitle{font-size:14px;line-height:1.42;letter-spacing:-.01em;font-weight:550;justify-content:space-between;overflow-wrap:anywhere}
.hm .hm-jobtitle>svg{flex:none;color:var(--soft)}
.hm .hm-worktoggle[aria-expanded=true] .hm-jobtitle>svg{transform:rotate(90deg)}
.hm .hm-worktoggle:hover .hm-jobtitle>span{text-decoration:underline;text-underline-offset:3px}
.hm .hm-jobline{gap:5px 12px}
.hm .hm-age{margin-left:auto;white-space:nowrap}
.hm .hm-party{color:var(--foreground);gap:5px;max-width:100%;overflow-wrap:anywhere}
.hm .hm-party .hm-mark{width:15px;height:15px;margin:0}
.hm .hm-journey{gap:3px 6px}
.hm .hm-journey>svg{flex:none}
.hm .hm-phase{font-size:12px;font-weight:550;color:var(--foreground);gap:6px;--dot:#5486e6}
.hm .hm-phase:before{content:"";display:block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--dot)}
.hm .hm-phase[data-phase=done]{--dot:#269e72}
.hm .hm-phase:is([data-phase=paused],[data-phase=stopped]){--dot:var(--soft)}
.hm .hm-phase:is([data-phase=decision],[data-phase=revise]){--dot:#d38a29}
.hm .hm-jobbody{padding:0 0 16px;overflow-wrap:anywhere}
.hm .hm-job[data-in-task] .hm-jobbody{padding:5px 0 0}
.hm .hm-job .hm-jobparent{font-size:12px;line-height:1.4;color:var(--soft);min-height:22px;margin-bottom:4px}
.hm .hm-piece{margin:6px 0 10px;padding:11px 13px;background:color-mix(in srgb,var(--foreground) 4%,transparent);border-radius:var(--ui)}
.hm .hm-piece>div{gap:5px 10px}
.hm .hm-piece strong{color:var(--foreground)}
.hm .hm-piece p,.hm .hm-job .hm-older p{font-size:13px;line-height:1.58;white-space:pre-wrap;overflow-wrap:anywhere}
.hm .hm-job .hm-confirmjob{border-left:2px solid var(--border);padding-left:12px;margin-top:12px}
.hm .hm-job .hm-confirmjob .hm-actions{margin-top:7px}
.hm .hm-jobs .hm-older{margin:5px 0;padding:3px 0;font-size:12px}
.hm .hm-jobs .hm-older summary{color:var(--soft);cursor:pointer}
.hm .hm-jobs .hm-older[open] summary{margin-bottom:8px}
.hm .hm-job .hm-actions .hm-link{font-size:12px}
.hm .hm-state:is([data-state=review],[data-state=revise],[data-state=decision],[data-state=write]){color:var(--foreground);text-transform:none;white-space:normal}
.hm .hm-state:is([data-state=decision],[data-state=revise]):before{background:#d38a29;border-color:#d38a29}
.hm .hm-state[data-state=write]:before{background:#5486e6;border-color:#5486e6}
.hm .hm-job[data-in-task] .hm-jobline{margin:4px 0}
@container priorities (max-width:520px){
 .hm .hm-jobline{gap:6px 9px}
 .hm .hm-jobline .hm-journey{flex:1 0 100%;order:3}
 .hm .hm-jobline .hm-age{margin-left:auto}
 .hm .hm-piece{padding:10px}
 .hm .hm-phasegroup{margin-top:13px}
 .hm .hm-jobtitle{font-size:13px}
}
@container priorities (max-width:350px){
 .hm .hm-jobline .hm-age{white-space:normal;margin-left:0}
 .hm .hm-piece>div{gap:4px 8px}
 .hm .hm-capacity>span{display:none}
}

@media (prefers-reduced-motion:no-preference){
  .hm .hm-pop:popover-open{animation:hm-reveal 135ms cubic-bezier(.16,1,.3,1)}
  @keyframes hm-reveal{from{opacity:.72;transform:translateY(2px)}to{opacity:1;transform:translateY(0)}}
}
`;

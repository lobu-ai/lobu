import { describe, expect, test } from "bun:test";
import {
  type LinkedInMessageRow,
  type OutreachTarget,
  planOutreach,
  profileSlug,
} from "../outreach-reconciliation";

const CAMPAIGN = 10;
const ACCOUNT = "ACoSYNTHETICsender";
const MEMBER = "ACoSYNTHETICrobin";
const DRAFT =
  "Hey Robin, how does your team decide which agent runs need a second look before they merge?";
const at = (minute: number) =>
  new Date(Date.UTC(2030, 0, 5, 9, minute)).toISOString();
const thread = (key: string, owner = ACCOUNT) =>
  `urn:li:msg_conversation:(urn:li:fsd_profile:${owner},2-${key}==)`;

function target(
  metadata: Record<string, unknown> = {},
  row: Partial<OutreachTarget> = {}
): OutreachTarget {
  return {
    relationship_id: 1,
    campaign_id: CAMPAIGN,
    person_id: 100,
    linkedin_url: "https://www.linkedin.com/in/robin-example/",
    created_at: at(0),
    metadata: {
      outreach_status: "staged",
      review: "needs_review",
      draft: DRAFT,
      ...metadata,
    },
    ...row,
  };
}

let nextId = 1;
function message(
  minute: number,
  row: Partial<LinkedInMessageRow> = {}
): LinkedInMessageRow {
  return {
    id: nextId++,
    conversation_id: thread("main"),
    counterpart_member_id: MEMBER,
    sender_member_id: ACCOUNT,
    from_me: "true",
    content_kind: "text",
    sent_text: DRAFT,
    occurred_at: at(minute),
    ...row,
  };
}
const reply = (minute: number, row: Partial<LinkedInMessageRow> = {}) =>
  message(minute, {
    from_me: "false",
    sender_member_id: MEMBER,
    sent_text: null,
    ...row,
  });

const KNOWN = [{ slug: "robin-example", member_id: MEMBER }];
function plan(
  messages: LinkedInMessageRow[],
  targets: OutreachTarget[] = [target()],
  connections = KNOWN as Array<{
    slug: string | null;
    member_id: string | null;
  }>
) {
  const [row] = planOutreach({
    campaign_id: CAMPAIGN,
    account_member_id: ACCOUNT,
    targets,
    connections,
    messages,
  });
  return row!;
}

describe("moving a status", () => {
  test("a sent draft with a later reply is replied, citing both in order", () => {
    const sent = message(5);
    const answer = reply(8);
    const followUp = message(60, {
      sent_text: "Thanks Robin, that helps a lot.",
    });
    expect(plan([followUp, answer, sent])).toMatchObject({
      from: "staged",
      to: "replied",
      reason: "reply_confirmed",
      evidence_event_ids: [sent.id, answer.id],
    });
  });

  test.each([
    "draft",
    "reviewed",
    "staged",
  ])("%s moves to sent once delivered", (status) => {
    expect(
      plan([message(5)], [target({ outreach_status: status })])
    ).toMatchObject({
      to: "sent",
      reason: "delivery_confirmed",
    });
  });

  test("punctuation retouched while sending still matches", () => {
    const sent_text = `  ${DRAFT.replace("?", "!").replace(", ", " – ")}\n`;
    expect(plan([message(5, { sent_text })]).to).toBe("sent");
  });

  test("the same messages twice plan the same change", () => {
    const sent = message(5);
    const answer = reply(8);
    expect(plan([sent, answer, answer, sent])).toEqual(plan([answer, sent]));
  });
});

describe("leaving a status alone", () => {
  test.each([
    ["a reply already recorded", { outreach_status: "replied" }, "finished"],
    ["a decline", { outreach_status: "declined" }, "finished"],
    ["a skipped person", { review: "skipped" }, "on_hold"],
    ["a rejected person", { review: "rejected" }, "on_hold"],
    ["outreach not started", { outreach_status: "not_started" }, "not_started"],
    ["a status it does not know", { outreach_status: "paused" }, "not_started"],
    ["no draft", { draft: undefined }, "no_usable_draft"],
    [
      "a draft too short to identify",
      { draft: "Hey Robin!" },
      "no_usable_draft",
    ],
  ])("%s", (_name, metadata, reason) => {
    // A full exchange exists, so only the person's own state holds it back.
    expect(
      plan([message(5), reply(8), message(60)], [target(metadata)])
    ).toMatchObject({
      to: null,
      reason,
      check_before_contact: reason === "no_usable_draft",
    });
  });

  test("a staged person whose profile link cannot be read", () => {
    const unreadable = target({}, { linkedin_url: "linkedin.com/robin" });
    expect(plan([message(5), reply(8)], [unreadable])).toMatchObject({
      to: null,
      reason: "no_linkedin_profile",
      check_before_contact: true,
    });
  });

  test("sent with no reply stays sent, whatever follows from us", () => {
    const later = message(90, { sent_text: "Any thoughts on this, Robin?" });
    expect(
      plan([message(5), later], [target({ outreach_status: "sent" })])
    ).toMatchObject({
      to: null,
      reason: "up_to_date",
    });
  });

  test.each<[string, LinkedInMessageRow[], string]>([
    ["an accepted connection without a message", [], "no_message_found"],
    [
      "an old chat from before the person was added",
      [message(-30), reply(-20)],
      "no_message_found",
    ],
    ["a message from them only", [reply(5)], "no_message_found"],
    [
      "another person's conversation",
      [message(5, { counterpart_member_id: "ACoOTHER" })],
      "no_message_found",
    ],
    [
      "an outbound row another sender wrote",
      [message(5, { sender_member_id: "ACoOTHER" })],
      "no_message_found",
    ],
    [
      "an unknown direction",
      [message(5, { from_me: null })],
      "no_message_found",
    ],
    [
      "different words",
      [
        message(5, {
          sent_text: "Hey Robin, congrats on the launch last week!",
        }),
      ],
      "message_differs_from_draft",
    ],
    [
      "a recalled message",
      [message(5, { sent_text: "", content_kind: "revoked" })],
      "message_differs_from_draft",
    ],
    [
      "the draft in two conversations",
      [message(5), message(6, { conversation_id: thread("second") })],
      "several_matching_conversations",
    ],
  ])("%s", (_name, messages, reason) => {
    expect(plan(messages)).toMatchObject({
      to: null,
      reason,
      evidence_event_ids: [],
    });
  });

  test.each<[string, LinkedInMessageRow]>([
    ["before the draft was sent", reply(3)],
    ["in the same instant", reply(5)],
    [
      "in another conversation",
      reply(8, { conversation_id: thread("second") }),
    ],
    ["recalled", reply(8, { content_kind: "revoked" })],
    ["from someone else", reply(8, { sender_member_id: "ACoOTHER" })],
  ])("an inbound message %s is not a reply", (_name, inbound) => {
    expect(plan([message(5), inbound])).toMatchObject({ to: "sent" });
  });
});

describe("who the person is", () => {
  const exchange = () => [message(5), reply(8)];

  test("no stored connection for the profile", () => {
    expect(plan(exchange(), [target()], [])).toMatchObject({
      to: null,
      reason: "member_unknown",
      check_before_contact: true,
    });
  });

  test("a profile name two members have used", () => {
    const connections = [
      ...KNOWN,
      { slug: "robin-example", member_id: "ACoOTHER" },
    ];
    expect(plan(exchange(), [target()], connections).reason).toBe(
      "member_ambiguous"
    );
  });

  test("two people in the campaign with one profile", () => {
    const twin = target({}, { relationship_id: 2, person_id: 101 });
    expect(plan(exchange(), [target(), twin]).reason).toBe(
      "person_listed_twice"
    );
  });

  test("another campaign holding the same draft for the same person", () => {
    const rival = target({}, { relationship_id: 2, campaign_id: 11 });
    expect(plan(exchange(), [target(), rival]).reason).toBe(
      "draft_shared_with_other_campaign"
    );
    rival.metadata.draft =
      "An unrelated question about how your team reviews its weekly releases.";
    expect(plan(exchange(), [target(), rival]).to).toBe("replied");
  });

  test("messages from another account stop the whole run", () => {
    expect(() =>
      plan([message(5, { conversation_id: thread("main", "ACoOTHER") })])
    ).toThrow("another LinkedIn account");
    expect(() => plan([message(5, { conversation_id: null })])).toThrow();
  });

  test.each([
    ["https://www.linkedin.com/in/Robin-Example/?trk=x", "robin-example"],
    ["https://uk.linkedin.com/in/robin-example", "robin-example"],
    ["https://www.linkedin.com/in/zo%C3%AB-example", "zo%c3%ab-example"],
    ["https://www.linkedin.com/in/zoë-example", "zo%c3%ab-example"],
    ["https://www.linkedin.com/in/acosta-example", "acosta-example"],
    ["https://www.linkedin.com/in/robin%ZZ", null],
    ["https://www.linkedin.com/in/ACoAAExample", null],
    ["https://www.linkedin.com/company/robin-example", null],
    ["https://linkedin.com.example.test/in/robin-example", null],
    ["http://www.linkedin.com/in/robin-example", null],
    ["https://www.linkedin.com/in/robin'--", null],
    ["robin-example", null],
    [null, null],
  ])("profile URL %p reads as %p", (url, slug) => {
    expect(profileSlug(url)).toBe(slug);
  });
});

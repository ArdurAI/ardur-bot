import type { InboundEvent } from "@ardurbot/core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ messagingProviderLabel: () => "Slack" }));

import { eventLineDetail, eventLineLabel } from "./event-line";

const event = (over: Partial<InboundEvent> = {}): InboundEvent => ({
  source: "webhook",
  name: "webhook",
  routines: [],
  details: "{}",
  ...over,
});

describe("the line of an event", () => {
  afterEach(() => vi.restoreAllMocks());

  it("says where the event came from and what it started", () => {
    expect(eventLineLabel(event({ routines: ["Make tea"] }))).toBe(
      "Event from another program · Make tea",
    );
    expect(eventLineLabel(event({ name: "ci.failed" }))).toBe(
      "Event from another program: ci.failed",
    );
    expect(eventLineLabel(event({ source: "github", name: "push" }))).toBe("GitHub event: push");
    expect(eventLineLabel(event({ source: "messaging", name: "slack" }))).toBe(
      "Message from Slack",
    );
  });

  it("keeps the data of the event inside its code block", () => {
    const details = "```\n![x](https://example.test/x.png)\n````";
    expect(eventLineDetail(event({ details }))).toBe(`\`\`\`\`\`\n${details}\n\`\`\`\`\``);
  });
});

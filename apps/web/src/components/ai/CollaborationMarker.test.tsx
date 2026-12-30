import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActiveBotGlyph, CollaborationMarker } from "./CollaborationMarker";

describe("collaboration transcript markers", () => {
  it("shows a left-aligned peer event with its avatar and full label", () => {
    const html = renderToString(
      <CollaborationMarker
        ariaLabel="Message from Research"
        color="#14B8A6"
        identity="research"
        label="Message from Research"
        name="Research"
        onClick={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="peer-receipt-chip"');
    expect(html).toContain('aria-label="Message from Research"');
    expect(html).toContain('class="flex justify-start"');
    expect(html).toContain('class="inline-flex max-w-full');
    expect(html).toContain('class="truncate"');
    expect(html).toContain("ardur-bot-avatar");
    expect(html).toContain("Message from Research");
    expect(html).not.toContain("{peer}");
  });

  it("draws the peer's initial on the avatar, not the receipt's", () => {
    const html = renderToString(
      <CollaborationMarker
        ariaLabel="Sent to Research"
        color="#14B8A6"
        identity="research"
        label="Sent"
        name="Research"
        onClick={() => undefined}
      />,
    );

    expect(html.match(/class="ardur-bot-avatar[^"]*"[^>]*>([^<]*)</)?.[1]).toBe("R");
  });

  it("animates the active bot glyph from its run status", () => {
    const html = renderToString(
      <ActiveBotGlyph
        bots={[{ botId: "research", color: "#14B8A6", status: "running" }]}
        label="Research is working"
      />,
    );

    expect(html).toContain('role="status"');
    expect(html).toContain("circle");
    expect(html).toContain('data-status="running"');
    expect(html.match(/Research is working/g)).toHaveLength(1);
  });

  it("writes out what the bot waits for", () => {
    const html = renderToString(
      <ActiveBotGlyph
        bots={[{ botId: "research", color: "#14B8A6", status: "queued" }]}
        label="Waiting for the model"
        waiting="Waiting for the model"
      />,
    );

    expect(html).toMatch(/<span aria-hidden="true"[^>]*>Waiting for the model</);
  });
});

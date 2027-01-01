// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { changeInput, renderSettings } from "../test/settings-ui";
import { ExternalConversationSettings } from "./ExternalConversationSettings";
import { MessagingSettingsOverlay } from "./MessagingSettingsOverlay";

const rpc = vi.hoisted(() => ({
  bots: { list: async () => [{ id: "bot", name: "Chief" }] },
  messaging: {
    status: async () => ({ identities: [], providers: ["slack"] }),
    link: { start: vi.fn() },
    channels: { list: vi.fn(), respond: vi.fn(async () => ({})) },
    connections: { list: vi.fn() },
  },
  spaces: { list: async () => ({ current: { externalConversations: [] } }) },
}));
vi.mock("../lib/rpc", () => ({ rpc }));

beforeEach(() => {
  rpc.messaging.link.start.mockReset();
  rpc.messaging.channels.list.mockResolvedValue([]);
  rpc.messaging.connections.list.mockResolvedValue([]);
});

it("says why a chat app cannot be linked", async () => {
  const reason = "That bot is already linked to a chat app; unlink it first.";
  rpc.messaging.link.start.mockRejectedValue(new ORPCError("BAD_REQUEST", { message: reason }));
  const { container } = await renderSettings(<MessagingSettingsOverlay onClose={vi.fn()} />);
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "bot";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const link = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Link a chat app",
  )!;
  await act(async () => link.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(reason);
});

it("describes groups and connections in words", async () => {
  const group = { identityId: "i", provider: "slack", status: "invited" };
  rpc.messaging.channels.list.mockResolvedValue([
    { ...group, id: "one", name: "Tea", memberCount: 1 },
    { ...group, id: "two", name: "Cups", memberCount: 3, status: "left" },
    { ...group, id: "three", name: "Pots", memberCount: 0, status: "declined" },
  ]);
  const peer = { peerBotName: "Assistant", peerOwnerLabel: "Dana", status: "pending" };
  rpc.messaging.connections.list.mockResolvedValue([
    { ...peer, id: "in", incoming: true },
    { ...peer, id: "out", incoming: false },
  ]);
  const { container } = await renderSettings(<MessagingSettingsOverlay onClose={vi.fn()} />);
  const rows = [...container.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows).toEqual([
    "Tea Slack · Waiting for your answer · 1 personApproveDecline",
    "Cups Slack · Left · 3 people",
    "Pots Slack · Not joinedJoin",
    "Dana's Assistant Waiting for your answerApproveDecline",
    "Another person's agent Waiting for an answer",
  ]);
});

it("lets a bot that stayed out of a group join later", async () => {
  rpc.messaging.channels.list.mockResolvedValue([
    {
      id: "one",
      identityId: "i",
      provider: "slack",
      name: "Tea",
      memberCount: 2,
      status: "declined",
    },
  ]);
  const { container } = await renderSettings(<MessagingSettingsOverlay onClose={vi.fn()} />);
  const join = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Join",
  )!;
  await act(async () => join.click());
  expect(rpc.messaging.channels.respond).toHaveBeenCalledWith({
    membershipId: "one",
    accept: true,
  });
});

it("does not call an answer failed when only reading the settings back fails", async () => {
  rpc.messaging.channels.list.mockResolvedValue([
    {
      id: "one",
      identityId: "i",
      provider: "slack",
      name: "Tea",
      memberCount: 2,
      status: "declined",
    },
  ]);
  const { container } = await renderSettings(<MessagingSettingsOverlay onClose={vi.fn()} />);
  const join = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Join",
  )!;
  rpc.messaging.channels.list.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () => join.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn't load messaging settings",
  );
});

it("does not say that nothing is linked before the settings are loaded", async () => {
  let refuse!: (error: Error) => void;
  const answer = new Promise((_resolve, reject) => {
    refuse = reject;
  });
  rpc.messaging.channels.list.mockReturnValueOnce(answer);
  const { container } = await renderSettings(<MessagingSettingsOverlay onClose={vi.fn()} />);
  expect(container.textContent).toContain("Loading…");
  expect(container.textContent).not.toMatch(/No (chat|group|agent|team)/);
  await act(async () => refuse(new TypeError("Failed to fetch")));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn't load messaging settings",
  );
  expect(container.textContent).not.toMatch(/No (chat|group|agent|team)/);
  const retry = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Retry",
  )!;
  await act(async () => retry.click());
  expect(container.textContent).toContain("No chat apps linked yet.");
  expect(container.textContent).toContain("No group chats yet.");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("lets the hours of a group update be emptied and typed again", async () => {
  const onSave = vi.fn(async () => {});
  const { container } = await renderSettings(
    <ExternalConversationSettings
      bot={{ name: "Chief", teamChatAmbientEnabled: true, teamChatRules: "" } as never}
      conversation={
        {
          displayName: "tea",
          participantNames: [],
          teamChatAmbientEnabled: null,
          teamChatRules: null,
          automatedSenders: [],
          automatedSenderPolicies: { K: { name: "Kettle", mode: "rollup", rollupHours: 6 } },
        } as never
      }
      onSave={onSave}
    />,
  );
  const hours = container.querySelector<HTMLInputElement>('input[type="number"]')!;
  await changeInput(hours, "");
  expect(hours.value).toBe("");
  await changeInput(hours, "12");
  expect(hours.value).toBe("12");
  await act(async () => hours.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  const save = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Save",
  )!;
  await act(async () => save.click());
  expect(onSave).toHaveBeenCalledWith(
    expect.objectContaining({
      automatedSenderPolicies: { K: { name: "Kettle", mode: "rollup", rollupHours: 12 } },
    }),
  );
});

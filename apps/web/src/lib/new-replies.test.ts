import type { ThreadSnapshot } from "@ardurbot/contracts";
import { expect, it } from "vitest";
import { NewReplies } from "./new-replies";

const chat = (ids: string[], threadId = "thread") =>
  ({
    threadId,
    messages: ids.map((id) => ({ id, role: id.startsWith("me") ? "user" : "bot", blocks: [] })),
  }) as unknown as ThreadSnapshot;

function read(news: NewReplies, snapshot: ThreadSnapshot) {
  const ids: string[] = [];
  for (let next = news.next(snapshot); next; next = news.next(snapshot)) ids.push(next.id);
  return ids;
}

it("finds every new reply once, also one that stands above a card", () => {
  const news = new NewReplies();
  expect(read(news, chat(["old"]))).toEqual([]);
  expect(read(news, chat(["old", "me", "progress:run"]))).toEqual([]);
  expect(read(news, chat(["old", "me", "card"]))).toEqual(["card"]);
  expect(read(news, chat(["old", "me", "reply", "card", "second"]))).toEqual(["reply", "second"]);
  expect(read(news, chat(["old", "me", "reply", "card", "second"]))).toEqual([]);
});

it("finds the first reply of an empty chat", () => {
  const news = new NewReplies();
  expect(read(news, chat([]))).toEqual([]);
  expect(read(news, chat(["me", "first"]))).toEqual(["first"]);
});

it("takes older messages for old, however they come", () => {
  const news = new NewReplies();
  news.follow(chat(["b", "c"]));
  // An older page above.
  expect(read(news, chat(["a", "b", "c", "d"]))).toEqual(["d"]);
  // A jump to a place far above, and back.
  expect(read(news, chat(["x", "y"]))).toEqual([]);
  expect(read(news, chat(["b", "c", "d"]))).toEqual([]);
  // Another chat.
  expect(read(news, chat(["b", "e"], "other"))).toEqual([]);
  expect(read(news, chat(["b", "e", "f"], "other"))).toEqual(["f"]);
});

it("starts again after it was told to forget or to skip", () => {
  const news = new NewReplies();
  news.follow(chat(["a"]));
  news.forget();
  expect(read(news, chat(["a", "b"]))).toEqual([]);
  news.skip(chat(["a", "b", "c"]));
  expect(read(news, chat(["a", "b", "c", "d"]))).toEqual(["d"]);
});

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

it("stays silent about what is between an old page and the newest one", () => {
  const news = new NewReplies();
  news.follow(chat(["b", "c"]));
  // Opening an old message reads the newest page too, but shows only the old one.
  news.skip(chat(["b", "c", "d"]));
  expect(read(news, chat(["x", "y"]))).toEqual([]);
  // The next read puts the newest page below the old one.
  expect(read(news, chat(["x", "y", "b", "c", "d", "e"]))).toEqual(["e"]);
  expect(read(news, chat(["w", "x", "y", "b", "c", "d", "e"]))).toEqual([]);
});

it("stays silent about an old page that overlaps with another one", () => {
  const news = new NewReplies();
  news.follow(chat(["m", "n", "o"]));
  news.skip(chat(["n", "o", "p", "q"]));
  expect(read(news, chat(["n", "o", "p", "q"]))).toEqual([]);
});

it("reads the first reply after the chat was cleared", () => {
  const news = new NewReplies();
  news.follow(chat(["a", "b"]));
  expect(read(news, chat([]))).toEqual([]);
  expect(read(news, chat(["me", "c"]))).toEqual(["c"]);
});

it("takes the person's own message for a starting line", () => {
  const news = new NewReplies();
  news.follow(chat(["me"]));
  expect(read(news, chat(["a", "me", "b"]))).toEqual(["b"]);
});

it("starts again after it was told to forget or to skip", () => {
  const news = new NewReplies();
  news.follow(chat(["a"]));
  news.forget();
  expect(read(news, chat(["a", "b"]))).toEqual([]);
  news.skip(chat(["a", "b", "c"]));
  expect(read(news, chat(["a", "b", "c", "d"]))).toEqual(["d"]);
});

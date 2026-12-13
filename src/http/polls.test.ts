import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOutboundSend } from "../bridge/send.js";
import { insertMessage } from "../db/messages.js";
import { openDatabase } from "../db/open.js";
import { upsertPeer } from "../db/peers.js";
import { VkApiError, classifyApiError } from "../vk/errors.js";
import type { GetPollByIdInput, PollVoteInput } from "../vk/methods.js";
import { createServer } from "./server.js";
import { createApiRegistration } from "./routes.js";
import { registerPollRoutes, type PollMethods } from "./polls.js";

type Bridge = ReturnType<typeof openDatabase>;
type App = Awaited<ReturnType<typeof createServer>>;

const TOKEN = "test-bot-token";
const OWNER_ID = 42;
const NOW = 1_700_000_000;

const apps: App[] = [];
const dbs: Bridge[] = [];

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("network is disabled in poll route tests");
  });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const db of dbs.splice(0)) db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function userJson(id: number): string {
  return JSON.stringify({ id, first_name: "Ann" });
}

function signedInitData(fields: Record<string, string>, token = TOKEN): string {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token, "utf8").digest();
  const hash = createHmac("sha256", secret).update(dataCheckString, "utf8").digest("hex");
  const query = Object.keys(fields)
    .sort()
    .reverse()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(fields[key] ?? "")}`)
    .join("&");
  return `${query}&hash=${hash}`;
}

function ownerInitData(token = TOKEN, ownerId = OWNER_ID): string {
  return signedInitData({ auth_date: String(NOW), user: userJson(ownerId) }, token);
}

function authHeader(initData = ownerInitData()): { authorization: string } {
  return { authorization: `tma ${initData}` };
}

interface RecordedCall {
  method: "getPollById" | "addVote" | "deleteVote";
  input: GetPollByIdInput | PollVoteInput;
}

interface PollBehavior {
  getPollById?: (input: GetPollByIdInput) => Promise<unknown>;
  addVote?: (input: PollVoteInput) => Promise<number>;
  deleteVote?: (input: PollVoteInput) => Promise<number>;
}

interface Harness {
  db: Bridge;
  app: App;
  calls: RecordedCall[];
}

function vkPoll(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 15,
    owner_id: -3,
    question: "Куда идём?",
    votes: 10,
    answer_ids: [2],
    multiple: false,
    anonymous: true,
    can_vote: true,
    closed: false,
    disable_unvote: false,
    is_board: false,
    answers: [
      { id: 1, text: "Дом", votes: 8, rate: 80, users: [{ id: 4, first_name: "hidden-user" }] },
      { id: 2, text: "Парк", votes: 2, rate: 20.5 },
    ],
    embed_hash: "poll-embed",
    friends: [{ id: 1, name: "hidden-friend" }],
    users: [{ id: 4, first_name: "hidden-user" }],
    photo: { url: "https://sun1.userapi.com/secret-photo" },
    ...overrides,
  };
}

function storedPoll(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "poll",
    ownerId: -3,
    pollId: 15,
    question: "старый",
    anonymous: false,
    multiple: false,
    closed: false,
    canVote: true,
    disableUnvote: false,
    isBoard: false,
    votes: 1,
    answerIds: [1],
    answers: [{ id: 1, text: "старый", votes: 1, rate: 100 }],
    ...overrides,
  };
}

const photo = { kind: "photo", ownerId: 1, id: 9, width: 10, height: 20 };

const freshPoll = {
  kind: "poll",
  ownerId: -3,
  pollId: 15,
  question: "Куда идём?",
  anonymous: true,
  multiple: false,
  closed: false,
  canVote: true,
  disableUnvote: false,
  isBoard: false,
  votes: 10,
  answerIds: [2],
  answers: [
    { id: 1, text: "Дом", votes: 8, rate: 80 },
    { id: 2, text: "Парк", votes: 2, rate: 20.5 },
  ],
};

function recordingPolls(behavior: PollBehavior = {}): { polls: PollMethods; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    polls: {
      async getPollById(input) {
        calls.push({ method: "getPollById", input: { ...input } });
        if (behavior.getPollById) return behavior.getPollById(input);
        return vkPoll();
      },
      async addVote(input) {
        calls.push({
          method: "addVote",
          input: { ...input, answerIds: [...input.answerIds] },
        });
        if (behavior.addVote) return behavior.addVote(input);
        return 1;
      },
      async deleteVote(input) {
        calls.push({
          method: "deleteVote",
          input: { ...input, answerIds: [...input.answerIds] },
        });
        if (behavior.deleteVote) return behavior.deleteVote(input);
        return 1;
      },
    },
  };
}

async function harness(behavior?: PollBehavior): Promise<Harness> {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const recorded = recordingPolls(behavior);
  const app = await createServer({
    staticRoot: path.join(tmpdir(), "vk2tg-polls-no-static"),
    registerApi: (instance) =>
      registerPollRoutes(instance, {
        db,
        botToken: TOKEN,
        ownerId: OWNER_ID,
        nowSeconds: () => NOW,
        polls: recorded.polls,
      }),
  });
  apps.push(app);
  return { db, app, calls: recorded.calls };
}

function seed(db: Bridge, media: unknown, vkMessageId = 11): number {
  upsertPeer(db, { peerId: 7, title: "Ann", now: 1 });
  const inserted = insertMessage(db, {
    peerId: 7,
    vkMessageId,
    direction: "in",
    body: "опрос",
    createdAt: NOW,
    media: JSON.stringify(media),
  });
  return inserted.message.id;
}

function mediaText(db: Bridge, id: number): string | null {
  const row = db
    .prepare<[number], { media: string | null }>("SELECT media FROM messages WHERE id = ?")
    .get(id);
  if (!row) throw new Error("message is missing");
  return row.media;
}

function vkError(code: number, message: string): VkApiError {
  const classified = classifyApiError({ error: { error_code: code, error_msg: message } });
  if (!classified) throw new Error("fixture is not a VK API error");
  return new VkApiError(classified);
}

function expectNoSecrets(body: string): void {
  expect(body).not.toContain("poll-embed");
  expect(body).not.toContain("embed_hash");
  expect(body).not.toContain("hidden-friend");
  expect(body).not.toContain("hidden-user");
  expect(body).not.toContain("userapi.com");
  expect(body).not.toContain("friends");
  expect(body).not.toContain("\"users\"");
}

describe("authorization", () => {
  it("uses the same initData check and ignores the environment", async () => {
    const previousToken = process.env.TG_BOT_TOKEN;
    const previousOwner = process.env.TG_OWNER_ID;
    process.env.TG_BOT_TOKEN = TOKEN;
    process.env.TG_OWNER_ID = String(OWNER_ID);
    try {
      const { app, calls } = await harness();
      const broken = ownerInitData().replace(/hash=([0-9a-f])/, (_match, digit: string) => {
        return `hash=${digit === "0" ? "1" : "0"}`;
      });
      const cases = [
        undefined,
        "Bearer token",
        "tma",
        `tma ${broken}`,
        `tma ${ownerInitData("other-token")}`,
        `tma ${ownerInitData(TOKEN, 99)}`,
        `tma ${signedInitData({ auth_date: "100", user: userJson(OWNER_ID) })}`,
      ];
      for (const authorization of cases) {
        const response = await app.inject({
          method: "GET",
          url: "/api/polls/1/0",
          headers: authorization === undefined ? {} : { authorization },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "Нет доступа" });
        expect(response.body).not.toContain(TOKEN);
      }
      expect(calls).toEqual([]);
    } finally {
      if (previousToken === undefined) delete process.env.TG_BOT_TOKEN;
      else process.env.TG_BOT_TOKEN = previousToken;
      if (previousOwner === undefined) delete process.env.TG_OWNER_ID;
      else process.env.TG_OWNER_ID = previousOwner;
    }
  });
});

describe("GET /api/polls/:messageId/:index", () => {
  it("loads polls.getById from the row, stores the snapshot, and hides VK extras", async () => {
    const { db, app, calls } = await harness();
    const id = seed(db, [photo, storedPoll()]);

    const response = await app.inject({
      method: "GET",
      url: `/api/polls/${id}/1?ownerId=4242&pollId=9&isBoard=1`,
      headers: { authorization: `TMA ${ownerInitData()}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(freshPoll);
    expectNoSecrets(response.body);
    expect(calls).toEqual([
      { method: "getPollById", input: { ownerId: -3, pollId: 15, isBoard: false } },
    ]);
    const stored = JSON.parse(mediaText(db, id) ?? "null") as unknown[];
    expect(stored).toEqual([photo, freshPoll]);
    expectNoSecrets(mediaText(db, id) ?? "");
  });

  it("keeps the row coordinates when VK omits them and refuses a different poll", async () => {
    const omitted = vkPoll();
    delete omitted.owner_id;
    delete omitted.id;
    const { db, app, calls } = await harness({
      async getPollById() {
        return omitted;
      },
    });
    const id = seed(db, [storedPoll({ isBoard: true })]);

    const response = await app.inject({
      method: "GET",
      url: `/api/polls/${id}/0`,
      headers: authHeader(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ownerId: -3, pollId: 15, isBoard: false });
    expect(calls[0]?.input).toEqual({ ownerId: -3, pollId: 15, isBoard: true });

    calls.length = 0;
    const mismatch = await harness({
      async getPollById() {
        return vkPoll({ owner_id: 999, question: "чужой", embed_hash: "poll-embed" });
      },
    });
    const otherId = seed(mismatch.db, [storedPoll()]);
    const otherBefore = mediaText(mismatch.db, otherId);
    const refused = await mismatch.app.inject({
      method: "GET",
      url: `/api/polls/${otherId}/0`,
      headers: authHeader(),
    });
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toEqual({ error_text: "Не удалось загрузить опрос" });
    expectNoSecrets(refused.body);
    expect(mediaText(mismatch.db, otherId)).toBe(otherBefore);
  });

  it("reads the poll at the requested index and leaves the other attachment", async () => {
    const { db, app, calls } = await harness({
      async getPollById(input) {
        return vkPoll({
          id: input.pollId,
          owner_id: input.ownerId,
          is_board: input.isBoard ? 1 : 0,
          question: "доска",
        });
      },
    });
    const board = storedPoll({
      ownerId: -9,
      pollId: 77,
      isBoard: true,
      question: "доска-старая",
    });
    const id = seed(db, [storedPoll(), board]);

    const response = await app.inject({
      method: "GET",
      url: `/api/polls/${id}/1?ownerId=-3&pollId=15`,
      headers: authHeader(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ownerId: -9,
      pollId: 77,
      isBoard: true,
      question: "доска",
    });
    expect(calls).toEqual([
      { method: "getPollById", input: { ownerId: -9, pollId: 77, isBoard: true } },
    ]);
    const stored = JSON.parse(mediaText(db, id) ?? "null") as unknown[];
    expect(stored[0]).toEqual(storedPoll());
    expect(stored[1]).toMatchObject({ ownerId: -9, pollId: 77, question: "доска" });
  });

  it("returns 404 for a missing row, a photo, and a bad index without calling VK", async () => {
    const { db, app, calls } = await harness();
    const id = seed(db, [photo, storedPoll()]);
    const before = mediaText(db, id);

    const cases = [`/api/polls/${id}/0`, `/api/polls/${id}/2`, "/api/polls/99/0"];
    for (const url of cases) {
      const response = await app.inject({ method: "GET", url, headers: authHeader() });
      expect(response.statusCode, url).toBe(404);
      expect(response.json()).toEqual({ error: "Опрос не найден" });
    }
    expect(calls).toEqual([]);
    expect(mediaText(db, id)).toBe(before);
  });

  it("returns 400 for a bad path and 502 without rewriting the row", async () => {
    const { db, app, calls } = await harness({
      async getPollById() {
        throw new Error("secret-token");
      },
    });
    const id = seed(db, [storedPoll()]);
    const before = mediaText(db, id);
    const headers = authHeader();

    for (const url of [`/api/polls/0/0`, `/api/polls/-3/0`, `/api/polls/${id}/-1`, `/api/polls/01/0`]) {
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode, url).toBe(400);
    }

    const failed = await app.inject({
      method: "GET",
      url: `/api/polls/${id}/0`,
      headers,
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ error_text: "Не удалось загрузить опрос" });
    expect(failed.body).not.toContain("secret-token");
    expect(calls).toHaveLength(1);
    expect(mediaText(db, id)).toBe(before);

    const coded = await harness({
      async getPollById() {
        throw vkError(15, "Access denied");
      },
    });
    const codedId = seed(coded.db, [storedPoll()]);
    const codedResponse = await coded.app.inject({
      method: "GET",
      url: `/api/polls/${codedId}/0`,
      headers,
    });
    expect(codedResponse.json()).toEqual({ error_code: 15, error_text: "Access denied" });
  });
});

describe("POST /api/polls/vote", () => {
  it("adds a vote from the row coordinates and refreshes the snapshot", async () => {
    let added = false;
    const { db, app, calls } = await harness({
      async addVote() {
        await Promise.resolve();
        added = true;
        return 1;
      },
      async getPollById() {
        expect(added).toBe(true);
        return vkPoll({ answer_ids: [4] });
      },
    });
    const id = seed(db, [photo, storedPoll({ answerIds: [] })]);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: {
        messageId: id,
        index: 1,
        answerIds: [4],
        ownerId: 999,
        pollId: 888,
        isBoard: true,
        answer_ids: [1],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ownerId: -3, pollId: 15, answerIds: [4], isBoard: false });
    expectNoSecrets(response.body);
    expect(calls.map((call) => call.method)).toEqual(["addVote", "getPollById"]);
    expect(calls[0]?.input).toEqual({
      ownerId: -3,
      pollId: 15,
      isBoard: false,
      answerIds: [4],
    });
    expect(calls[1]?.input).toEqual({ ownerId: -3, pollId: 15, isBoard: false });
    const stored = JSON.parse(mediaText(db, id) ?? "null") as unknown[];
    expect(stored[0]).toEqual(photo);
    expect(stored[1]).toMatchObject({ answerIds: [4], ownerId: -3 });
    expectNoSecrets(mediaText(db, id) ?? "");
  });

  it("deletes the stored choice before adding a different one", async () => {
    let deleted = false;
    let added = false;
    const { db, app, calls } = await harness({
      async deleteVote() {
        await Promise.resolve();
        deleted = true;
        return 1;
      },
      async addVote() {
        expect(deleted).toBe(true);
        added = true;
        return 1;
      },
      async getPollById() {
        expect(added).toBe(true);
        return vkPoll({ answer_ids: [4] });
      },
    });
    const id = seed(db, [storedPoll({ answerIds: [2, 1] })]);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { messageId: id, index: 0, answerIds: [4], ownerId: 1, pollId: 2, isBoard: true },
    });

    expect(response.statusCode).toBe(200);
    expect(calls.map((call) => call.method)).toEqual(["deleteVote", "addVote", "getPollById"]);
    expect(calls[0]?.input).toEqual({
      ownerId: -3,
      pollId: 15,
      isBoard: false,
      answerIds: [2, 1],
    });
    expect(calls[1]?.input).toEqual({
      ownerId: -3,
      pollId: 15,
      isBoard: false,
      answerIds: [4],
    });
    expect(JSON.parse(mediaText(db, id) ?? "null")).toMatchObject([{ answerIds: [4] }]);
  });

  it("calls only deleteVote for an empty list when unvote is allowed", async () => {
    let deleted = false;
    const { db, app, calls } = await harness({
      async deleteVote() {
        await Promise.resolve();
        deleted = true;
        return 1;
      },
      async getPollById() {
        expect(deleted).toBe(true);
        return vkPoll({ answer_ids: [], votes: 9 });
      },
    });
    const id = seed(db, [storedPoll({ answerIds: [2, 1], disableUnvote: false })]);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { messageId: id, index: 0, answerIds: [] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ answerIds: [], votes: 9 });
    expect(calls.map((call) => call.method)).toEqual(["deleteVote", "getPollById"]);
    expect(calls[0]?.input).toMatchObject({ answerIds: [2, 1] });
  });

  it("refreshes the same choice without voting again", async () => {
    const { db, app, calls } = await harness();
    const id = seed(db, [storedPoll({ answerIds: [1, 2], votes: 1 })]);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { messageId: id, index: 0, answerIds: [2, 1] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ votes: 10, answerIds: [2] });
    expect(calls.map((call) => call.method)).toEqual(["getPollById"]);
  });

  it("returns 409 for a closed poll, canVote false, or a forbidden unvote and does not call", async () => {
    const { db, app, calls } = await harness();
    const headers = { ...authHeader(), "content-type": "application/json" };
    const rows = [
      storedPoll({ closed: true, canVote: true, answerIds: [] }),
      storedPoll({ closed: false, canVote: false, answerIds: [] }),
      storedPoll({ disableUnvote: true, answerIds: [1] }),
      storedPoll({ disableUnvote: true, answerIds: [1], canVote: true, closed: false }),
    ];
    const payloads = [
      { answerIds: [2] },
      { answerIds: [2] },
      { answerIds: [] },
      { answerIds: [4] },
    ];

    for (let index = 0; index < rows.length; index += 1) {
      const id = seed(db, [rows[index]], 30 + index);
      const before = mediaText(db, id);
      const response = await app.inject({
        method: "POST",
        url: "/api/polls/vote",
        headers,
        payload: { messageId: id, index: 0, ...payloads[index] },
      });
      expect(response.statusCode, String(index)).toBe(409);
      expect(response.json()).toEqual({ error: "Голос недоступен" });
      expect(mediaText(db, id)).toBe(before);
    }
    expect(calls).toEqual([]);
  });

  it("returns 400 for a bad body and 404 when the index is not a poll", async () => {
    const { db, app, calls } = await harness();
    const id = seed(db, [photo]);
    const headers = { ...authHeader(), "content-type": "application/json" };
    const tooMany = Array.from({ length: 101 }, (_, index) => index + 1);
    const bodies = [
      {},
      [],
      { messageId: id, index: 0 },
      { messageId: id, index: 0, answer_ids: [1] },
      { messageId: id, index: 0, answerIds: [0] },
      { messageId: id, index: 0, answerIds: [1, 1] },
      { messageId: id, index: 0, answerIds: ["1"] },
      { messageId: id, index: -1, answerIds: [1] },
      { messageId: "1", index: 0, answerIds: [1] },
      { messageId: id, index: 0, answerIds: tooMany },
    ];
    for (const payload of bodies) {
      const response = await app.inject({
        method: "POST",
        url: "/api/polls/vote",
        headers,
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const missing = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers,
      payload: { messageId: id, index: 0, answerIds: [1], ownerId: -3, pollId: 15 },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Опрос не найден" });
    expect(calls).toEqual([]);
  });

  it("does not update the row when delete succeeds and add fails", async () => {
    const { db, app, calls } = await harness({
      async addVote() {
        throw vkError(15, "Access denied");
      },
    });
    const id = seed(db, [storedPoll({ answerIds: [1] })]);
    const before = mediaText(db, id);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: { messageId: id, index: 0, answerIds: [2] },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error_code: 15, error_text: "Access denied" });
    expect(calls.map((call) => call.method)).toEqual(["deleteVote", "addVote"]);
    expect(mediaText(db, id)).toBe(before);
  });

  it("votes the poll selected by index when the body names the other poll", async () => {
    const { db, app, calls } = await harness({
      async getPollById(input) {
        return vkPoll({ id: input.pollId, owner_id: input.ownerId, is_board: 1, answer_ids: [8] });
      },
    });
    const first = storedPoll();
    const second = storedPoll({
      ownerId: -9,
      pollId: 77,
      isBoard: true,
      answerIds: [],
    });
    const id = seed(db, [first, second]);

    const response = await app.inject({
      method: "POST",
      url: "/api/polls/vote",
      headers: { ...authHeader(), "content-type": "application/json" },
      payload: {
        messageId: id,
        index: 1,
        answerIds: [8],
        ownerId: first.ownerId,
        pollId: first.pollId,
        isBoard: false,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(calls[0]?.input).toEqual({
      ownerId: -9,
      pollId: 77,
      isBoard: true,
      answerIds: [8],
    });
    const stored = JSON.parse(mediaText(db, id) ?? "null") as Record<string, unknown>[];
    expect(stored[0]).toEqual(first);
    expect(stored[1]).toMatchObject({ ownerId: -9, pollId: 77, answerIds: [8] });
  });
});

describe("registerPollRoutes", () => {
  it("sits beside the other /api routes", async () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    upsertPeer(db, { peerId: 7, title: "Ann", now: 1 });
    const id = seed(db, [storedPoll()]);
    const { polls } = recordingPolls();
    const app = await createServer({
      staticRoot: path.join(tmpdir(), "vk2tg-polls-no-static"),
      registerApi: async (instance) => {
        await createApiRegistration({
          db,
          botToken: TOKEN,
          ownerId: OWNER_ID,
          nowSeconds: () => NOW,
          outbound: createOutboundSend({
            db,
            vk: { async send() { return 1; } },
            now: () => NOW,
            randomId: () => 1,
          }),
          history: { async getHistory() { return { items: [] }; } },
        })(instance);
        await registerPollRoutes(instance, {
          db,
          botToken: TOKEN,
          ownerId: OWNER_ID,
          nowSeconds: () => NOW,
          polls,
        });
      },
    });
    apps.push(app);

    const peers = await app.inject({ method: "GET", url: "/api/peers", headers: authHeader() });
    expect(peers.statusCode).toBe(200);
    const poll = await app.inject({
      method: "GET",
      url: `/api/polls/${id}/0`,
      headers: authHeader(),
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json()).toEqual(freshPoll);
  });

  it("rejects empty options", async () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    const polls = recordingPolls().polls;
    await expect(
      registerPollRoutes({} as never, { db, botToken: "", ownerId: OWNER_ID, polls }),
    ).rejects.toThrow(/botToken/);
    await expect(
      registerPollRoutes({} as never, {
        db,
        botToken: TOKEN,
        ownerId: OWNER_ID,
        polls: {} as PollMethods,
      }),
    ).rejects.toThrow(/polls methods/);
  });
});

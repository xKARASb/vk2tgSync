import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VKME_APP_ID, VK_WEB_APP_ID, type VkAccessToken, type VkAuth } from "./auth.js";
import { DeadCookiesError, VkApiError, classifyApiError } from "./errors.js";
import type { VkHttp, VkMethodCall } from "./http.js";
import {
  VkMethodShapeError,
  createVkMethods,
  type VkMethodIncident,
  type VkMethods,
} from "./methods.js";

const WEB_TOKEN = "vk1.a.web-token-secret";
const FRESH_TOKEN = "vk1.a.fresh-token-secret";
const LOGIN_TOKEN = "vk1.a.login-token-secret";
const LP_KEY = "super-secret-lp-key";

describe("createVkMethods", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network is disabled in method tests");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks getLongPollServer for pts on the token app host", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push({ server: "im.vk.me/im1", key: LP_KEY, ts: "190", pts: 12 });

    const server = await rig.methods.getLongPollServer();

    expect(server).toEqual({ server: "im.vk.me/im1", key: LP_KEY, ts: "190", pts: "12" });
    expect(rig.httpCalls).toHaveLength(1);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getLongPollServer",
      accessToken: WEB_TOKEN,
      host: "https://api.vk.me",
      clientId: 8202606,
      params: { need_pts: 1, lp_version: 21, group_id: 0 },
    });
    expect(rig.tokenForces).toEqual([false]);
  });

  it("sends a login token to web.api.vk.ru even when apiHost disagrees", async () => {
    const rig = createRig();
    rig.tokens.push(loginToken("https://evil.example"));
    rig.responses.push({ server: "im.vk.ru/im9", key: LP_KEY, ts: 3, pts: "4" });

    await rig.methods.getLongPollServer({ lpVersion: 22 });

    expect(rig.httpCalls[0]).toMatchObject({
      accessToken: LOGIN_TOKEN,
      host: "https://web.api.vk.ru",
      clientId: 6287487,
      params: { need_pts: 1, lp_version: 22, group_id: 0 },
    });
    expect(rig.httpCalls[0]?.host).not.toBe("https://evil.example");
  });

  it("rejects an unknown token app before calling http", async () => {
    const rig = createRig();
    rig.tokens.push({ ...webToken(), clientId: 1, appId: 1 });

    const error = await rig.methods.getLongPollServer().then(
      () => {
        throw new Error("expected a shape error");
      },
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(VkMethodShapeError);
    expect(error instanceof Error ? error.message : "").not.toContain(WEB_TOKEN);
    expect(rig.httpCalls).toHaveLength(0);
    expect(rig.incidents).toEqual([]);
  });

  it("rejects a bad long-poll version and an incomplete server body without leaking the key", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push({ server: "im.vk.me/im1", key: LP_KEY });

    await expect(rig.methods.getLongPollServer({ lpVersion: 0 })).rejects.toThrow(
      /long poll version/,
    );
    const error = await rig.methods.getLongPollServer().then(
      () => {
        throw new Error("expected a shape error");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(VkMethodShapeError);
    expect(error instanceof Error ? error.message : "").not.toContain(LP_KEY);
    expect(rig.httpCalls).toHaveLength(1);
  });

  it("loads one history page and keeps pts as a decimal string", async () => {
    const rig = createRig();
    const pts = "9007199254740993";
    rig.tokens.push(webToken());
    rig.responses.push({
      new_pts: pts,
      more: 1,
      messages: { items: [{ id: 1, text: "a" }, { id: 2, text: "b" }] },
      history: [[4, 1]],
      conversations: [{ peer: { id: 10 } }],
      profiles: [{ id: 10 }],
      groups: [],
    });

    const page = await rig.methods.getLongPollHistory({ pts });

    expect(page.newPts).toBe(pts);
    expect(page.more).toBe(true);
    expect(page.messages).toEqual([{ id: 1, text: "a" }, { id: 2, text: "b" }]);
    expect(page.history).toEqual([[4, 1]]);
    expect(page.conversations).toEqual([{ peer: { id: 10 } }]);
    expect(page.profiles).toEqual([{ id: 10 }]);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getLongPollHistory",
      host: "https://api.vk.me",
      clientId: VKME_APP_ID,
      params: {
        pts,
        extended: 1,
        fields: "first_name,last_name",
        msgs_limit: 200,
      },
    });
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("access_token");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("v");
  });

  it("treats a missing history list as empty and more=0 as false", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push({ new_pts: 8, more: 0 });

    await expect(rig.methods.getLongPollHistory({ pts: "7" })).resolves.toMatchObject({
      newPts: "8",
      more: false,
      messages: [],
      history: [],
    });
    await expect(rig.methods.getLongPollHistory({ pts: "nope" })).rejects.toThrow(/pts/);
    expect(rig.httpCalls).toHaveLength(1);
  });

  it("reads getHistory items in the order VK sent them", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push({ count: 2, items: [{ id: 9 }, { id: 8 }] });

    const page = await rig.methods.getHistory({ peerId: -4, count: 50, offset: 0 });

    expect(page).toEqual({ count: 2, items: [{ id: 9 }, { id: 8 }] });
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getHistory",
      params: { peer_id: -4, count: 50, offset: 0 },
    });
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("extended");
  });

  it("rejects an empty history body and a count above 200 before the call", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push({ count: 0 });

    await expect(rig.methods.getHistory({ peerId: 1, count: 201 })).rejects.toThrow(/count/);
    await expect(rig.methods.getHistory({ peerId: 1, count: 1 })).rejects.toBeInstanceOf(
      VkMethodShapeError,
    );
    expect(rig.httpCalls).toHaveLength(1);
  });

  it("loads conversations by id with extended name fields", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push({
      count: 1,
      items: [{ peer: { id: 3 }, chat_settings: { title: "x" } }],
      profiles: [{ id: 3, first_name: "Аня" }],
    });

    const page = await rig.methods.getConversationsById([3, 2000000001]);

    expect(page.count).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.profiles).toEqual([{ id: 3, first_name: "Аня" }]);
    expect(page.groups).toEqual([]);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getConversationsById",
      params: {
        peer_ids: "3,2000000001",
        extended: 1,
        fields: "first_name,last_name",
      },
    });
    await expect(rig.methods.getConversationsById([])).resolves.toEqual({
      count: 0,
      items: [],
      profiles: [],
      groups: [],
    });
    expect(rig.httpCalls).toHaveLength(1);
  });

  it("sends a message and returns the new id", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push(4242);

    const id = await rig.methods.send({
      peerId: 15,
      randomId: 99,
      message: "привет & <br>",
      replyTo: 7,
    });

    expect(id).toBe(4242);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.send",
      params: {
        peer_id: 15,
        random_id: 99,
        message: "привет & <br>",
        reply_to: 7,
      },
    });
  });

  it("omits reply_to when the caller did not pass one and rejects random_id 0", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push("15");

    await expect(
      rig.methods.send({ peerId: 15, randomId: 1, message: "" }),
    ).resolves.toBe(15);
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("reply_to");

    await expect(
      rig.methods.send({ peerId: 15, randomId: 0, message: "x" }),
    ).rejects.toThrow(/random_id/);
    expect(rig.httpCalls).toHaveLength(1);
    expect(rig.incidents).toEqual([]);
  });

  it("returns the raw message from messages.getById on the token host", async () => {
    const rig = createRig();
    const message = {
      id: 55,
      text: "привет <b>",
      attachments: [{ type: "photo", photo: { id: 7, owner_id: -3 } }],
    };
    rig.tokens.push(webToken());
    rig.responses.push({ count: 1, items: [message, { id: 56 }] });

    const loaded = await rig.methods.getMessageById(55);

    expect(loaded).toBe(message);
    expect(rig.httpCalls).toHaveLength(1);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getById",
      accessToken: WEB_TOKEN,
      host: "https://api.vk.me",
      clientId: VKME_APP_ID,
      params: { message_ids: "55" },
    });
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("access_token");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("v");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("extended");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("peer_id");
  });

  it("rejects a bad message id and an empty getById body", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push({ count: 0, items: [] }, { items: [null] });

    await expect(rig.methods.getMessageById(0)).rejects.toThrow(/message id/);
    await expect(rig.methods.getMessageById(1.5)).rejects.toThrow(/message id/);
    expect(rig.httpCalls).toHaveLength(0);

    const empty = await rig.methods.getMessageById(9).then(
      () => {
        throw new Error("expected a shape error");
      },
      (caught: unknown) => caught,
    );
    expect(empty).toBeInstanceOf(VkMethodShapeError);
    expect(empty instanceof Error ? empty.message : "").not.toContain(WEB_TOKEN);

    await expect(rig.methods.getMessageById(9)).rejects.toBeInstanceOf(VkMethodShapeError);
    expect(rig.httpCalls).toHaveLength(2);
    expect(rig.incidents).toEqual([]);
  });

  it("retries messages.getById once on error 5 and uses the new token host", async () => {
    const rig = createRig();
    const message = { id: 3, text: "ok" };
    rig.tokens.push(webToken(), loginToken());
    rig.responses.push(apiError(5, "User authorization failed"), { count: 1, items: [message] });

    await expect(rig.methods.getMessageById(3)).resolves.toBe(message);

    expect(rig.tokenForces).toEqual([false, true]);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "messages.getById",
      host: "https://api.vk.me",
      clientId: VKME_APP_ID,
      accessToken: WEB_TOKEN,
    });
    expect(rig.httpCalls[1]).toMatchObject({
      method: "messages.getById",
      host: "https://web.api.vk.ru",
      clientId: VK_WEB_APP_ID,
      accessToken: LOGIN_TOKEN,
      params: { message_ids: "3" },
    });
    expect(rig.httpCalls).toHaveLength(2);
    expect(rig.incidents).toEqual([]);
  });

  it("returns the raw poll from polls.getById", async () => {
    const rig = createRig();
    const poll = {
      id: 9,
      owner_id: -3,
      question: "A & B <C>",
      answers: [{ id: 1, text: "да", votes: 8, rate: 80 }],
      answer_ids: [1],
      votes: 10,
      is_board: 1,
      embed_hash: "keep-me",
      users: [{ id: 4 }],
    };
    rig.tokens.push(loginToken());
    rig.responses.push(poll);

    const loaded = await rig.methods.getPollById({ ownerId: -3, pollId: 9, isBoard: true });

    expect(loaded).toBe(poll);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "polls.getById",
      accessToken: LOGIN_TOKEN,
      host: "https://web.api.vk.ru",
      clientId: VK_WEB_APP_ID,
      params: { owner_id: -3, poll_id: 9, is_board: 1 },
    });
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("extended");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("fields");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("friends_count");
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("access_token");
  });

  it("rejects bad poll coordinates and a non-object poll body", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push([]);

    await expect(
      rig.methods.getPollById({ ownerId: 0, pollId: 9, isBoard: false }),
    ).rejects.toThrow(/owner id/);
    await expect(
      rig.methods.getPollById({ ownerId: 4, pollId: -1, isBoard: false }),
    ).rejects.toThrow(/poll id/);
    await expect(
      rig.methods.getPollById({ ownerId: 4, pollId: 9, isBoard: 1 as unknown as boolean }),
    ).rejects.toThrow(/is_board/);
    expect(rig.httpCalls).toHaveLength(0);

    const error = await rig.methods.getPollById({ ownerId: 4, pollId: 9, isBoard: false }).then(
      () => {
        throw new Error("expected a shape error");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(VkMethodShapeError);
    expect(error instanceof Error ? error.message : "").not.toContain(WEB_TOKEN);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "polls.getById",
      host: "https://api.vk.me",
      params: { owner_id: 4, poll_id: 9, is_board: 0 },
    });
    expect(rig.httpCalls).toHaveLength(1);
  });

  it("adds and deletes a vote with the same coordinates and answer ids", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push(1, "0");

    const vote = { ownerId: -15, pollId: 9, isBoard: false, answerIds: [2, 4] };

    await expect(rig.methods.addVote(vote)).resolves.toBe(1);
    await expect(rig.methods.deleteVote({ ...vote, isBoard: true, answerIds: [4] })).resolves.toBe(0);

    expect(rig.httpCalls.map((call) => call.method)).toEqual(["polls.addVote", "polls.deleteVote"]);
    expect(rig.httpCalls[0]).toMatchObject({
      host: "https://api.vk.me",
      clientId: VKME_APP_ID,
      params: { owner_id: -15, poll_id: 9, is_board: 0, answer_ids: "2,4" },
    });
    expect(rig.httpCalls[1]).toMatchObject({
      host: "https://api.vk.me",
      params: { owner_id: -15, poll_id: 9, is_board: 1, answer_ids: "4" },
    });
    expect(rig.httpCalls[0]?.params).not.toHaveProperty("access_token");
    expect(rig.httpCalls[1]?.params).not.toHaveProperty("v");
  });

  it("rejects an empty answer list and a vote result other than 0 or 1", async () => {
    const rig = createRig();
    rig.tokens.push(webToken());
    rig.responses.push(2);
    const vote = { ownerId: 4, pollId: 9, isBoard: false, answerIds: [1] };

    await expect(rig.methods.addVote({ ...vote, answerIds: [] })).rejects.toThrow(/empty/);
    await expect(rig.methods.deleteVote({ ...vote, answerIds: [0] })).rejects.toThrow(/answer id is invalid/);
    await expect(rig.methods.addVote({ ...vote, answerIds: [1.5] })).rejects.toThrow(/answer id is invalid/);
    const tooMany = Array.from({ length: 101 }, (_, index) => index + 1);
    await expect(rig.methods.deleteVote({ ...vote, answerIds: tooMany })).rejects.toThrow(/too long/);
    expect(rig.httpCalls).toHaveLength(0);

    const error = await rig.methods.addVote(vote).then(
      () => {
        throw new Error("expected a shape error");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(VkMethodShapeError);
    expect(error instanceof Error ? error.message : "").not.toContain(WEB_TOKEN);
    expect(rig.httpCalls).toHaveLength(1);
    expect(rig.incidents).toEqual([]);
  });

  it("reads users and groups, including the object form of groups.getById", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push(
      [
        { id: "5", first_name: "  Иван ", last_name: "", screen_name: "ivan" },
        { id: 6, first_name: "", last_name: "", screen_name: "club" },
        { nope: true },
      ],
      { groups: [{ id: 8, name: "Клуб", screen_name: "club" }, { id: 9, name: "Другой" }] },
    );

    await expect(rig.methods.usersGet([5, 6])).resolves.toEqual([
      { id: 5, firstName: "Иван", lastName: "", screenName: "ivan" },
      { id: 6, firstName: "", lastName: "", screenName: "club" },
    ]);
    expect(rig.httpCalls[0]).toMatchObject({
      method: "users.get",
      params: { user_ids: "5,6", fields: "first_name,last_name,screen_name" },
    });

    await expect(rig.methods.groupsGetById([8])).resolves.toEqual([
      { id: 8, name: "Клуб", screenName: "club" },
      { id: 9, name: "Другой", screenName: "" },
    ]);
    expect(rig.httpCalls[1]).toMatchObject({
      method: "groups.getById",
      params: { group_ids: "8" },
    });
    await expect(rig.methods.usersGet([])).resolves.toEqual([]);
    await expect(rig.methods.groupsGetById([-1])).rejects.toThrow(/group id/);
    expect(rig.httpCalls).toHaveLength(2);
  });

  it("resolves a user, a chat title that is not the last conversation, and a community", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken(), webToken());
    rig.responses.push(
      [{ id: 1999999999, first_name: "Аня", last_name: "Смирнова" }],
      {
        items: [
          { peer: { id: 2000000002 }, chat_settings: { title: "Чужой" } },
          { peer_id: 2000000000, chat_settings: { title: "A & B <C>" } },
          { peer: { id: 2000000003 }, chat_settings: { title: "Последний" } },
        ],
      },
      [{ id: 15, name: "Клуб" }],
    );

    await expect(rig.methods.resolvePeerTitle(1999999999)).resolves.toBe("Аня Смирнова");
    await expect(rig.methods.resolvePeerTitle(2000000000)).resolves.toBe("A & B <C>");
    await expect(rig.methods.resolveSenderName(-15)).resolves.toBe("Клуб");

    expect(rig.httpCalls.map((call) => call.method)).toEqual([
      "users.get",
      "messages.getConversationsById",
      "groups.getById",
    ]);
    expect(rig.httpCalls[1]?.params).toMatchObject({ peer_ids: "2000000000" });
    expect(rig.httpCalls[2]?.params).toMatchObject({ group_ids: "15" });
  });

  it("shares one cache between titles and sender names", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push(
      [{ id: 7, first_name: "Ира", last_name: "Ли" }],
      { groups: [{ id: 4, name: "", screen_name: "group4" }] },
    );

    await expect(rig.methods.resolvePeerTitle(7)).resolves.toBe("Ира Ли");
    await expect(rig.methods.resolveSenderName(7)).resolves.toBe("Ира Ли");
    await expect(rig.methods.resolveSenderName(-4)).resolves.toBe("group4");
    await expect(rig.methods.resolvePeerTitle(-4)).resolves.toBe("group4");
    expect(rig.httpCalls).toHaveLength(2);
  });

  it("caches a missing name as the decimal id and does not cache a failed lookup", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken(), webToken());
    rig.responses.push(
      [],
      apiError(15, "Access denied"),
      [{ id: 4, first_name: "Оля", last_name: "Нова" }],
    );

    await expect(rig.methods.resolvePeerTitle(3)).resolves.toBe("3");
    await expect(rig.methods.resolveSenderName(3)).resolves.toBe("3");
    await expect(rig.methods.resolvePeerTitle(4)).rejects.toMatchObject({ code: 15 });
    await expect(rig.methods.resolvePeerTitle(4)).resolves.toBe("Оля Нова");
    expect(rig.httpCalls).toHaveLength(3);
    expect(rig.incidents).toEqual([]);
  });

  it("joins parallel lookups of the same id into one request", async () => {
    const gate = deferred();
    let calls = 0;
    const http: VkHttp = {
      async call<T>(): Promise<T> {
        calls += 1;
        await gate.promise;
        return [{ id: 7, first_name: "Ира", last_name: "Ли" }] as T;
      },
    };
    const methods = createVkMethods({
      auth: authOf(webToken()),
      http,
    });

    const first = methods.resolvePeerTitle(7);
    const second = methods.resolveSenderName(7);
    try {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(calls).toBe(1);
    } finally {
      gate.resolve();
    }

    await expect(Promise.all([first, second])).resolves.toEqual(["Ира Ли", "Ира Ли"]);
    expect(calls).toBe(1);
    await expect(methods.resolvePeerTitle(7)).resolves.toBe("Ира Ли");
    expect(calls).toBe(1);
  });

  it("refreshes once on error 5 and retries with the new token", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken(FRESH_TOKEN));
    rig.responses.push(apiError(5, `User authorization failed ${WEB_TOKEN}`), 55);

    await expect(
      rig.methods.send({ peerId: 1, randomId: 2, message: "ещё" }),
    ).resolves.toBe(55);

    expect(rig.tokenForces).toEqual([false, true]);
    expect(rig.httpCalls.map((call) => call.accessToken)).toEqual([WEB_TOKEN, FRESH_TOKEN]);
    expect(rig.httpCalls[1]).toMatchObject({
      host: "https://api.vk.me",
      clientId: 8202606,
    });
    expect(rig.incidents).toEqual([]);
    expect(JSON.stringify(rig.incidents)).not.toContain(WEB_TOKEN);
  });

  it("uses the refreshed token's app host on the single retry", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), loginToken());
    rig.responses.push(apiError(5, "User authorization failed"), { count: 0, items: [] });

    await rig.methods.getHistory({ peerId: 1, count: 50 });

    expect(rig.httpCalls[0]).toMatchObject({ host: "https://api.vk.me", clientId: VKME_APP_ID });
    expect(rig.httpCalls[1]).toMatchObject({
      host: "https://web.api.vk.ru",
      clientId: VK_WEB_APP_ID,
      accessToken: LOGIN_TOKEN,
    });
    expect(rig.httpCalls).toHaveLength(2);
  });

  it("raises one dead-cookie incident on a second error 5 and does not call again", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken(FRESH_TOKEN));
    rig.responses.push(apiError(5, "User authorization failed"), apiError(5, "User authorization failed"));

    await expect(
      rig.methods.send({ peerId: 1, randomId: 2, message: "ещё" }),
    ).rejects.toMatchObject({ code: 5 });

    expect(rig.httpCalls).toHaveLength(2);
    expect(rig.tokenForces).toEqual([false, true]);
    expect(rig.incidents).toEqual([{ type: "dead-cookies" }]);
    expect(JSON.stringify(rig.incidents)).not.toContain(FRESH_TOKEN);
  });

  it("reports captcha once, with redirect_uri, and does not retry", async () => {
    const rig = createRig();
    const redirect = "https://id.vk.ru/not_robot_captcha?session=abc";
    rig.tokens.push(webToken());
    rig.responses.push(apiError(14, "Captcha needed", { redirect_uri: redirect }));

    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ code: 14, incident: "captcha" });

    expect(rig.httpCalls).toHaveLength(1);
    expect(rig.tokenForces).toEqual([false]);
    expect(rig.incidents).toEqual([{ type: "captcha", redirectUri: redirect }]);
  });

  it("scrubs the access token out of a captcha redirect and still reports captcha without one", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push(
      apiError(14, "Captcha needed", { redirect_uri: `https://id.vk.ru/c?t=${WEB_TOKEN}` }),
      apiError(14, "Captcha needed"),
    );

    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ code: 14 });
    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ code: 14 });

    expect(rig.incidents).toEqual([
      { type: "captcha", redirectUri: "https://id.vk.ru/c?t=[redacted]" },
      { type: "captcha" },
    ]);
    expect(JSON.stringify(rig.incidents)).not.toContain(WEB_TOKEN);
    expect(rig.httpCalls).toHaveLength(2);
  });

  it("reports code 17 and a dead-cookie method body once each, without a retry", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken());
    rig.responses.push(apiError(17, "Validation required"), new DeadCookiesError("wrong-session"));

    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ code: 17, incident: "dead-cookies" });
    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ reason: "wrong-session" });

    expect(rig.httpCalls).toHaveLength(2);
    expect(rig.tokenForces).toEqual([false, false]);
    expect(rig.incidents).toEqual([{ type: "dead-cookies" }, { type: "dead-cookies" }]);
  });

  it("does not incident or retry flood, the quantitative limit, rate, or a dead mint", async () => {
    const rig = createRig();
    rig.tokens.push(webToken(), webToken(), webToken(), new DeadCookiesError("unauthorized"));
    rig.responses.push(
      apiError(9, "Flood control"),
      apiError(29, "Rate limit reached"),
      apiError(6, "Too many requests per second"),
    );

    await expect(rig.methods.usersGet([1])).rejects.toMatchObject({ code: 9 });
    await expect(rig.methods.usersGet([2])).rejects.toMatchObject({ code: 29, incident: null });
    await expect(rig.methods.send({ peerId: 1, randomId: 3, message: "x" })).rejects.toMatchObject({
      code: 6,
    });
    await expect(rig.methods.usersGet([1])).rejects.toBeInstanceOf(DeadCookiesError);

    expect(rig.httpCalls).toHaveLength(3);
    expect(rig.tokenForces).toEqual([false, false, false, false]);
    expect(rig.incidents).toEqual([]);
  });

  it("keeps the VK error when the incident callback throws", async () => {
    const httpCalls: VkMethodCall[] = [];
    const http: VkHttp = {
      async call(input) {
        httpCalls.push(input);
        throw apiError(14, "Captcha needed");
      },
    };
    const methods = createVkMethods({
      auth: authOf(webToken()),
      http,
      onIncident() {
        throw new Error(`alert down ${WEB_TOKEN}`);
      },
    });

    const error = await methods.usersGet([1]).then(
      () => {
        throw new Error("expected captcha");
      },
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(VkApiError);
    expect(error instanceof VkApiError ? error.code : 0).toBe(14);
    expect(error instanceof Error ? error.message : "").not.toContain(WEB_TOKEN);
    expect(httpCalls).toHaveLength(1);
  });
});

function createRig(): {
  methods: VkMethods;
  tokens: Array<VkAccessToken | Error>;
  responses: Array<unknown>;
  httpCalls: VkMethodCall[];
  tokenForces: boolean[];
  incidents: VkMethodIncident[];
} {
  const tokens: Array<VkAccessToken | Error> = [];
  const responses: Array<unknown> = [];
  const httpCalls: VkMethodCall[] = [];
  const tokenForces: boolean[] = [];
  const incidents: VkMethodIncident[] = [];

  const auth: VkAuth = {
    async getToken(request) {
      tokenForces.push(request?.force === true);
      if (tokens.length === 0) throw new Error("unexpected getToken");
      const next = tokens.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error("unexpected getToken");
      return next;
    },
  };

  const http: VkHttp = {
    async call<T>(input: VkMethodCall): Promise<T> {
      httpCalls.push(input);
      if (responses.length === 0) throw new Error(`unexpected ${input.method}`);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next as T;
    },
  };

  const methods = createVkMethods({
    auth,
    http,
    onIncident(incident) {
      incidents.push(incident);
    },
  });

  return { methods, tokens, responses, httpCalls, tokenForces, incidents };
}

function authOf(token: VkAccessToken): VkAuth {
  return {
    async getToken() {
      return token;
    },
  };
}

function webToken(accessToken = WEB_TOKEN, apiHost = "https://api.vk.me"): VkAccessToken {
  return {
    accessToken,
    expiresAt: 1_800_000_000_000,
    userId: 42,
    source: "web.vk.me",
    appId: VKME_APP_ID,
    clientId: VKME_APP_ID,
    apiHost,
  };
}

function loginToken(apiHost = "https://web.api.vk.ru"): VkAccessToken {
  return {
    accessToken: LOGIN_TOKEN,
    expiresAt: 1_800_000_000_000,
    userId: 42,
    source: "login.vk.ru",
    appId: VK_WEB_APP_ID,
    clientId: VK_WEB_APP_ID,
    apiHost,
  };
}

function apiError(code: number, message: string, extra?: Record<string, unknown>): VkApiError {
  const classified = classifyApiError({
    error: { error_code: code, error_msg: message, ...extra },
  });
  if (!classified) throw new Error("fixture is not an API error");
  return new VkApiError(classified);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = () => {
      done();
    };
  });
  return { promise, resolve };
}

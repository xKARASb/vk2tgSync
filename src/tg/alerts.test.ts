import { Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALERT_COOLDOWN_MS, createAlerts, type AlertIncident } from "./alerts.js";

const OWNER_ID = 4242;
const REDIRECT_URI = "https://id.vk.ru/not_robot_captcha?session=widget";
const COOKIE = "remixsid=super-secret-cookie; p=another-secret";
const TOKEN = "123456:super-secret-token";

function harness() {
  let time = 1_700_000_000_000;
  const sendMessage = vi.fn<(chatId: number, text: string) => Promise<{ message_id: number }>>(
    async () => ({ message_id: 1 }),
  );
  const alerts = createAlerts({
    ownerId: OWNER_ID,
    api: { sendMessage },
    now: () => time,
  });
  return {
    alerts,
    sendMessage,
    advance(ms: number) {
      time += ms;
    },
  };
}

function sentText(sendMessage: ReturnType<typeof harness>["sendMessage"], call = 0): string {
  const text = sendMessage.mock.calls[call]?.[1];
  if (typeof text !== "string") {
    throw new Error("sendMessage was not called with text");
  }
  return text;
}

describe("createAlerts", () => {
  const envKeys = ["VK_COOKIES", "TG_BOT_TOKEN", "ACCESS_TOKEN"] as const;
  const previous = new Map<string, string | undefined>();

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    previous.clear();
  });

  function plantSecrets() {
    for (const key of envKeys) {
      previous.set(key, process.env[key]);
    }
    process.env.VK_COOKIES = COOKIE;
    process.env.TG_BOT_TOKEN = TOKEN;
    process.env.ACCESS_TOKEN = "vk1.a.super-secret-access";
  }

  it("sends one Russian captcha notice to the owner and includes redirect_uri", async () => {
    plantSecrets();
    const { alerts, sendMessage } = harness();

    const sent = await alerts.notify({ type: "captcha", redirectUri: REDIRECT_URI });

    expect(sent).toBe(true);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith(OWNER_ID, expect.any(String));
    expect(sendMessage.mock.calls[0]).toHaveLength(2);
    const text = sentText(sendMessage);
    expect(text).toMatch(/капч/i);
    expect(text).toContain("код 14");
    expect(text).toContain(REDIRECT_URI);
    expect(text).not.toContain(COOKIE);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("super-secret-access");
    expect(text).not.toContain("remixsid");
    expect(text).not.toMatch(/access_token/i);
  });

  it("omits the link when captcha has no redirect_uri", async () => {
    const missing = harness();
    await missing.alerts.notify({ type: "captcha" });
    expect(sentText(missing.sendMessage)).toContain("код 14");
    expect(sentText(missing.sendMessage)).not.toMatch(/https?:/);

    const blank = harness();
    await blank.alerts.notify({ type: "captcha", redirectUri: "   " });
    expect(blank.sendMessage).toHaveBeenCalledOnce();
    expect(sentText(blank.sendMessage)).toContain("код 14");
    expect(sentText(blank.sendMessage)).not.toMatch(/https?:/);
  });

  it("sends a Russian dead-cookies notice without cookie or token values", async () => {
    plantSecrets();
    const { alerts, sendMessage } = harness();

    const sent = await alerts.notify({ type: "dead-cookies" });

    expect(sent).toBe(true);
    const text = sentText(sendMessage);
    expect(text).toMatch(/куки/i);
    expect(text).toContain("VK_COOKIES");
    expect(text).not.toContain(COOKIE);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("super-secret-access");
    expect(text).not.toContain("remixsid");
    expect(text).not.toMatch(/access_token/i);
    expect(text).not.toContain("=");
  });

  it("limits each kind to one message per 10 minutes and keeps kinds independent", async () => {
    const { alerts, sendMessage, advance } = harness();
    const captcha: AlertIncident = { type: "captcha", redirectUri: REDIRECT_URI };
    const dead: AlertIncident = { type: "dead-cookies" };

    expect(await alerts.notify(captcha)).toBe(true);
    expect(await alerts.notify(captcha)).toBe(false);
    expect(await alerts.notify(dead)).toBe(true);
    expect(await alerts.notify(dead)).toBe(false);

    advance(ALERT_COOLDOWN_MS - 1);
    expect(await alerts.notify(captcha)).toBe(false);
    expect(await alerts.notify(dead)).toBe(false);

    advance(1);
    expect(await alerts.notify(captcha)).toBe(true);
    expect(await alerts.notify(dead)).toBe(true);

    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(sendMessage.mock.calls.map((call) => call[0])).toEqual([
      OWNER_ID,
      OWNER_ID,
      OWNER_ID,
      OWNER_ID,
    ]);
    expect(sentText(sendMessage, 0)).toContain(REDIRECT_URI);
    expect(sentText(sendMessage, 1)).toMatch(/куки/i);
    expect(sentText(sendMessage, 2)).toContain("код 14");
    expect(sentText(sendMessage, 3)).toMatch(/куки/i);
  });

  it("does not let a second call of the same kind through while the first send is in flight", async () => {
    const { alerts, sendMessage } = harness();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sendMessage.mockImplementation(() => gate.then(() => ({ message_id: 1 })));

    const first = alerts.notify({ type: "captcha", redirectUri: REDIRECT_URI });
    const second = alerts.notify({ type: "captcha", redirectUri: "https://id.vk.ru/other" });
    release?.();

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sentText(sendMessage)).toContain(REDIRECT_URI);
  });

  it("accepts the grammY api object boot will pass in", () => {
    const bot = new Bot("0:test");
    const alerts = createAlerts({ ownerId: OWNER_ID, api: bot.api });
    expect(alerts.notify).toEqual(expect.any(Function));
  });

  it("does not consume the cooldown when sendMessage fails", async () => {
    const { alerts, sendMessage } = harness();
    sendMessage.mockRejectedValueOnce(new Error("telegram down"));

    await expect(alerts.notify({ type: "dead-cookies" })).rejects.toThrow("telegram down");
    expect(await alerts.notify({ type: "dead-cookies" })).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});

import { Bot, type Context, type MiddlewareFn } from "grammy";

export interface CreateBotOptions {
  token: string;
  ownerId: number;
}

interface OwnerChatView {
  chat?: { id: number; type: string };
  from?: { id: number };
}

/**
 * grammY bot whose middleware lets through only the owner's private chat.
 * Does not start polling; boot calls `bot.start()` when the process is ready.
 */
export function createBot(options: CreateBotOptions): Bot {
  const bot = new Bot(options.token);
  bot.use(ownerGate(options.ownerId));
  return bot;
}

/**
 * Drops every update that is not the owner's private chat, without replying.
 * Later handlers run only when this calls `next`.
 */
export function ownerGate(ownerId: number): MiddlewareFn<Context> {
  return async (ctx, next) => {
    if (!isOwnerPrivateChat(ctx, ownerId)) {
      return;
    }
    await next();
  };
}

function isOwnerPrivateChat(ctx: OwnerChatView, ownerId: number): boolean {
  // In a private chat the chat id is the user's id. Both must be the owner,
  // so a group message from the owner and a stranger's private chat both stop.
  return (
    ctx.chat?.type === "private" &&
    ctx.chat.id === ownerId &&
    ctx.from?.id === ownerId
  );
}

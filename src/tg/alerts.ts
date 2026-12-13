/**
 * Notices to the owner's private chat about VK incidents.
 * Each kind goes out at most once every 10 minutes. The text is Russian and
 * never includes cookie or token values. A captcha notice may include redirect_uri.
 * Boot passes `bot.api` and uses `notify` as the auth incident callback.
 * Polling is not started here.
 */

/** Minimum gap between two notices of the same kind. */
export const ALERT_COOLDOWN_MS = 10 * 60 * 1000;

export type AlertKind = "captcha" | "dead-cookies";

/** Incident the VK auth and method layers report. `dead-cookies` is that plan name. */
export type AlertIncident =
  | { type: "captcha"; redirectUri?: string }
  | { type: "dead-cookies" };

export interface AlertSender {
  sendMessage(chatId: number, text: string): Promise<unknown>;
}

export interface CreateAlertsOptions {
  ownerId: number;
  api: AlertSender;
  now?: () => number;
}

export interface Alerts {
  /**
   * Send one notice to the owner. Returns true when a message went out.
   * A repeat of the same kind inside the cooldown returns false and does not call sendMessage.
   * If sendMessage fails, the cooldown is not consumed.
   */
  notify(incident: AlertIncident): Promise<boolean>;
}

export function createAlerts(options: CreateAlertsOptions): Alerts {
  const now = options.now ?? Date.now;
  const sentAt = new Map<AlertKind, number>();

  return {
    async notify(incident) {
      const at = now();
      const previous = sentAt.get(incident.type);
      if (previous !== undefined && at - previous < ALERT_COOLDOWN_MS) {
        return false;
      }
      sentAt.set(incident.type, at);
      try {
        await options.api.sendMessage(options.ownerId, incidentText(incident));
      } catch (error) {
        sentAt.delete(incident.type);
        throw error;
      }
      return true;
    },
  };
}

function incidentText(incident: AlertIncident): string {
  if (incident.type === "dead-cookies") {
    return "Куки ВК больше не действуют. Обновите VK_COOKIES из браузера — само значение в это сообщение не входит.";
  }
  const uri = incident.redirectUri?.trim();
  if (uri) {
    return `ВК запросил капчу (код 14). Откройте ссылку и пройдите проверку, она действует около пяти минут, бот её не решает:\n${uri}`;
  }
  return "ВК запросил капчу (код 14). Пройдите проверку в браузере, бот её не решает.";
}

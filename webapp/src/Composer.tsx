import { useEffect, useRef, useState } from "react";
import { sendMessage } from "./api";
import { readInitData } from "./telegram";
import type { Message } from "./types";

const MAX_TEXT = 4000;

type ComposerProps = {
  peerId: number;
  onSent: (message: Message) => void;
};

export function Composer({ peerId, onSent }: ComposerProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const trimmed = text.trim();
  const tooLong = trimmed.length > MAX_TEXT;
  const locked = sending || trimmed.length === 0 || tooLong;

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 120)}px`;
  }, [text]);

  async function send() {
    const value = text.trim();
    if (sendingRef.current || value.length === 0 || value.length > MAX_TEXT) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      const message = await sendMessage(readInitData(), peerId, value);
      setText("");
      onSent(message);
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Не удалось отправить");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="composer-row">
        <label className="composer-field">
          <span className="sr-only">Сообщение</span>
          <textarea
            ref={fieldRef}
            rows={1}
            placeholder="Сообщение"
            autoComplete="off"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <button type="submit" className="send" disabled={locked}>
          Отправить
        </button>
      </div>
      {tooLong ? <p className="notice">Слишком длинное сообщение</p> : null}
      {error ? (
        <p className="notice" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

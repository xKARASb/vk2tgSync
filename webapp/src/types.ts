export type Peer = {
  peerId: number;
  title: string;
  kind: string;
  muted: boolean;
  excluded: boolean;
  lastText: string | null;
  lastAt: number | null;
};

export type Message = {
  id: number;
  peerId: number;
  vkMessageId: number;
  direction: "in" | "out";
  senderName: string | null;
  body: string;
  extra: string | null;
  createdAt: number;
};

export type ThemeParams = {
  bg_color?: string;
  text_color?: string;
  hint_color?: string;
  link_color?: string;
  button_color?: string;
  button_text_color?: string;
  secondary_bg_color?: string;
  header_bg_color?: string;
  accent_text_color?: string;
  section_bg_color?: string;
  section_header_text_color?: string;
  subtitle_text_color?: string;
  destructive_text_color?: string;
  section_separator_color?: string;
  bottom_bar_bg_color?: string;
};

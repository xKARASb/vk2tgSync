export type Peer = {
  peerId: number;
  title: string;
  kind: string;
  muted: boolean;
  excluded: boolean;
  lastText: string | null;
  lastAt: number | null;
};

export type VoiceMedia = {
  kind: "voice";
  ownerId: number;
  id: number;
  duration?: number;
  transcript?: string;
};

export type PhotoMedia = {
  kind: "photo";
  ownerId: number;
  id: number;
  width?: number;
  height?: number;
};

export type VideoMedia = {
  kind: "video";
  ownerId: number;
  id: number;
  shape: "video" | "video_message";
  duration?: number;
  width?: number;
  height?: number;
  title?: string;
  playerUrl?: string;
};

export type StickerMedia = {
  kind: "sticker";
  stickerId: number;
  productId?: number;
};

export type GraffitiMedia = {
  kind: "graffiti";
  ownerId: number;
  id: number;
  width?: number;
  height?: number;
};

export type DocMedia = {
  kind: "doc";
  ownerId: number;
  id: number;
  title?: string;
  size?: number;
  ext?: string;
};

export type PollAnswer = {
  id: number;
  text: string;
  votes: number;
  rate: number;
};

export type PollMedia = {
  kind: "poll";
  ownerId: number;
  pollId: number;
  question?: string;
  anonymous?: boolean;
  multiple?: boolean;
  closed?: boolean;
  canVote?: boolean;
  disableUnvote?: boolean;
  isBoard?: boolean;
  votes?: number;
  answerIds?: number[];
  answers?: PollAnswer[];
};

/** One element of the JSON stored in `messages.media`. No file URL and no disk path. */
export type MediaItem =
  | VoiceMedia
  | PhotoMedia
  | VideoMedia
  | StickerMedia
  | GraffitiMedia
  | DocMedia
  | PollMedia;

export type Message = {
  id: number;
  peerId: number;
  vkMessageId: number;
  direction: "in" | "out";
  senderName: string | null;
  body: string;
  extra: string | null;
  /** Attachment models. Null on rows saved before the media column existed. */
  media: MediaItem[] | null;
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

import type { Member } from "../planner/Planner.ts";

export interface ChatMessage {
  id: string;
  cursor?: string;
  sender: "member" | "avatar";
  text: string;
  html: string;
}

export interface ChatElicitationOption {
  value: string;
  label: string;
  description?: string;
}

export interface ChatElicitationField {
  name: string;
  kind: "single_select" | "multi_select" | "text";
  label: string | null;
  required: boolean;
  booleanChoice?: boolean;
  options: ChatElicitationOption[];
}

export interface ChatElicitation {
  id: string;
  message: string;
  messageHtml: string;
  singleTap: boolean;
  fields: ChatElicitationField[];
}

export interface ChatPage {
  messages: ChatMessage[];
  nextCursor: string | null;
  thinking?: boolean;
  elicitations?: ChatElicitation[];
}

export interface ChatTurn {
  memberMessage: ChatMessage;
  avatarMessage: ChatMessage;
  messages?: ChatMessage[];
}

export interface ChatStreamHandlers {
  onMessage?: (message: ChatMessage) => void;
  onState?: (state: { thinking: boolean }) => void;
  onElicitation?: (elicitation: ChatElicitation) => void;
  onElicitationSettled?: (settled: { id: string }) => void;
}

export default interface ChatGateway {
  history(
    member: Member,
    options?: { after?: string | null; before?: string | null; limit?: number },
  ): Promise<ChatPage>;
  send(member: Member, rawText: unknown): Promise<ChatTurn>;
  sendEvent?(
    member: Member,
    rawText: unknown,
    options: { source: string; messageId?: string },
  ): Promise<void>;
  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void;
  subscribeEvents?(member: Member, handlers: ChatStreamHandlers): () => void;
  isThinking?(member: Member): boolean;
  resolveElicitation?(
    member: Member,
    elicitationId: string,
    submission: Record<string, unknown>,
  ): Promise<{ id: string; action: "accept" | "cancel" }>;
  close?(): Promise<void> | void;
}

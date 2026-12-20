import type { Member } from "../planner/Planner.ts";

export interface ChatMessage {
  id: string;
  sender: "member" | "avatar";
  text: string;
  html: string;
}

export interface ChatPage {
  messages: ChatMessage[];
  nextCursor: string | null;
}

export interface ChatTurn {
  memberMessage: ChatMessage;
  avatarMessage: ChatMessage;
}

export default interface ChatGateway {
  history(
    member: Member,
    options?: { after?: string | null; before?: string | null; limit?: number },
  ): Promise<ChatPage>;
  send(member: Member, rawText: unknown): Promise<ChatTurn>;
  subscribe(member: Member, listener: (message: ChatMessage) => void): () => void;
  close?(): Promise<void> | void;
}

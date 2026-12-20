import { randomInt } from "node:crypto";
import { InputError } from "../errors.ts";

const EMOJIS = [
  "🎲",
  "✨",
  "🌟",
  "🌈",
  "☀️",
  "🌙",
  "⚡",
  "🔥",
  "💧",
  "🌱",
  "🌻",
  "🍀",
  "🍎",
  "🍉",
  "🥕",
  "🍪",
  "🧁",
  "🎈",
  "🎉",
  "🎨",
  "🎵",
  "🎸",
  "🎯",
  "🏆",
  "⚽",
  "🏀",
  "🚲",
  "🚀",
  "🛸",
  "🏡",
  "📚",
  "📖",
  "✏️",
  "🧠",
  "🔬",
  "🧪",
  "🧩",
  "🧹",
  "🧺",
  "🪴",
  "🐶",
  "🐱",
  "🐰",
  "🦊",
  "🐻",
  "🐼",
  "🐸",
  "🐝",
  "🦋",
  "🐙",
  "🦖",
  "🐉",
  "🤖",
  "👾",
  "💎",
  "🔑",
  "🛠️",
  "🗓️",
  "✅",
  "💪",
] as const;

export function randomEmoji(pick: (maximum: number) => number = randomInt): string {
  return EMOJIS[pick(EMOJIS.length)] ?? "🎲";
}

export function validateEmoji(value: string): string {
  const emoji = value.trim();
  if (!emoji || emoji.length > 32) {
    throw new InputError("Emoji must contain between 1 and 32 characters.");
  }
  return emoji;
}

import { renderChatMessageHtml } from "../chat/renderChatMessage.ts";
import { InputError } from "../errors.ts";

export const MAXIMUM_PLAY_CONTENT_LENGTH = 256_000;
export const MAXIMUM_PLAY_CARDS = 64;
export const MAXIMUM_PLAY_SUBMISSION_LENGTH = 16_000;

export interface PlayChoiceSpec {
  index: number;
  label: string;
  labelHtml: string;
  correct: boolean;
  feedback: string | null;
  feedbackHtml: string | null;
}

export interface PlayInputSpec {
  kind: "exact" | "open" | "textarea";
  placeholder: string;
  acceptedAnswers: string[];
}

export interface PlayCardSpec {
  index: number;
  kind: "reading" | "choices" | "exact_input" | "open_input";
  title: string;
  bodyMarkdown: string;
  bodyHtml: string;
  choices: PlayChoiceSpec[];
  multiSelect: boolean;
  input: PlayInputSpec | null;
  gradable: boolean;
}

export interface PlayAttemptRecord {
  id: number;
  cardIndex: number;
  submission: string;
  correct: boolean;
  createdAt: string;
}

export interface PlayCardStateRecord {
  cardIndex: number;
  firstViewedAt: string | null;
  coachFeedback: string | null;
}

export interface PlayReferencePassage {
  cardNumber: number;
  title: string;
  bodyHtml: string;
}

export interface PlayChoiceView {
  index: number;
  label: string;
  labelHtml: string;
  attemptedWrong: boolean;
  selectedCorrect: boolean;
  checked: boolean;
}

export interface PlayCardProgress {
  cardIndex: number;
  kind: PlayCardSpec["kind"];
  multiSelect: boolean;
  gradable: boolean;
  solved: boolean;
  firstTryCorrect: boolean | null;
  dwellSeconds: number | null;
  coachFeedback: string | null;
  response: string | null;
  attempts: Array<{
    submission: string;
    correct: boolean;
    createdAt: string;
  }>;
}

export interface ActivePlayCardView {
  index: number;
  number: number;
  totalCards: number;
  kind: PlayCardSpec["kind"];
  multiSelect: boolean;
  bodyHtml: string;
  referencePassage: PlayReferencePassage | null;
  choices: PlayChoiceView[];
  input: {
    kind: "exact" | "open" | "textarea";
    placeholder: string;
    lastValue: string;
  } | null;
  feedbackHtml: string | null;
  hadWrongAttempt: boolean;
  coachReopened: boolean;
}

export interface PlayState {
  url: string;
  markdownLink: string;
  totalCards: number;
  completedCards: number;
  completed: boolean;
  gradableCards: number;
  firstTryScore: number;
  totalAttempts: number;
  activeCard: ActivePlayCardView | null;
  cards: PlayCardProgress[];
}

export interface PlayPreviewCard {
  index: number;
  number: number;
  kind: PlayCardSpec["kind"];
  multiSelect: boolean;
  gradable: boolean;
  bodyHtml: string;
  choices: Array<{
    index: number;
    labelHtml: string;
    correct: boolean;
  }>;
  input: PlayInputSpec | null;
  solved: boolean;
  firstTryCorrect: boolean | null;
  dwellSeconds: number | null;
  response: string | null;
}

const FENCE_OPEN_PATTERN = /^(\s*)(`{3,}|~{3,})/u;
const CARD_DIVIDER_PATTERN = /^\s*---\s*$/u;
const CHOICE_LINE_PATTERN = /^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/u;
const FEEDBACK_LINE_PATTERN = /^\s*>\s?(.*)$/u;
const HEADING_LINE_PATTERN = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/u;
const INPUT_TAG_PATTERN = /<input\b([^>]*)>/giu;
const TEXTAREA_TAG_PATTERN = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/giu;

function extractAttribute(attributesSource: string, name: string): string | null {
  const doubleQuoted = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "iu").exec(attributesSource);
  if (doubleQuoted?.[1] !== undefined) return decodeHtmlEntities(doubleQuoted[1]);
  const singleQuoted = new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, "iu").exec(attributesSource);
  if (singleQuoted?.[1] !== undefined) return decodeHtmlEntities(singleQuoted[1]);
  const unquoted = new RegExp(`\\b${name}\\s*=\\s*([^\\s"'=<>\`]+)`, "iu").exec(attributesSource);
  if (unquoted?.[1] !== undefined) return decodeHtmlEntities(unquoted[1]);
  return null;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function renderInlineFragment(markdown: string): string {
  const rendered = renderChatMessageHtml(markdown.trim());
  const singleParagraph = /^<p>([\s\S]*)<\/p>$/u.exec(rendered.trim());
  return singleParagraph?.[1] ?? rendered;
}

function extractCardTitle(bodyMarkdown: string, index: number): string {
  for (const line of bodyMarkdown.split("\n")) {
    const headingMatch = HEADING_LINE_PATTERN.exec(line);
    if (headingMatch?.[1]) {
      const cleaned = headingMatch[1]
        .replace(/[*_`~]/gu, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
        .trim();
      if (cleaned) return cleaned.slice(0, 120);
    }
  }
  return `Card ${index + 1}`;
}

function splitCardsOutsideFences(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const cards: string[] = [];
  let current: string[] = [];
  let activeFence: string | null = null;

  for (const line of lines) {
    const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
    if (fenceMatch?.[2]) {
      const marker = fenceMatch[2];
      const char = marker[0] ?? "`";
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence[0] === char && marker.length >= activeFence.length) {
        activeFence = null;
      }
      current.push(line);
      continue;
    }

    if (!activeFence && CARD_DIVIDER_PATTERN.test(line)) {
      const candidate = current.join("\n").trim();
      if (candidate) cards.push(candidate);
      current = [];
      continue;
    }

    current.push(line);
  }

  const tail = current.join("\n").trim();
  if (tail) cards.push(tail);
  return cards;
}

function parseSingleCard(rawCard: string, index: number): PlayCardSpec {
  const lines = rawCard.split("\n");
  const bodyLines: string[] = [];
  const rawChoices: Array<{
    label: string;
    correct: boolean;
    feedbackLines: string[];
  }> = [];

  let activeFence: string | null = null;
  let lastChoice: { label: string; correct: boolean; feedbackLines: string[] } | null = null;

  for (const line of lines) {
    const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
    if (fenceMatch?.[2]) {
      const marker = fenceMatch[2];
      const char = marker[0] ?? "`";
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence[0] === char && marker.length >= activeFence.length) {
        activeFence = null;
      }
      lastChoice = null;
      bodyLines.push(line);
      continue;
    }

    if (activeFence) {
      bodyLines.push(line);
      continue;
    }

    const choiceMatch = CHOICE_LINE_PATTERN.exec(line);
    if (choiceMatch?.[1] !== undefined && choiceMatch[2] !== undefined) {
      const choice = {
        label: choiceMatch[2].trim(),
        correct: choiceMatch[1].toLowerCase() === "x",
        feedbackLines: [] as string[],
      };
      rawChoices.push(choice);
      lastChoice = choice;
      continue;
    }

    if (lastChoice) {
      const feedbackMatch = FEEDBACK_LINE_PATTERN.exec(line);
      if (feedbackMatch?.[1] !== undefined) {
        lastChoice.feedbackLines.push(feedbackMatch[1]);
        continue;
      }
      if (line.trim() === "") {
        continue;
      }
      lastChoice = null;
    }

    bodyLines.push(line);
  }

  let input: PlayInputSpec | null = null;
  let bodyWithoutControls = bodyLines.join("\n");

  bodyWithoutControls = bodyWithoutControls.replace(
    TEXTAREA_TAG_PATTERN,
    (_fullMatch, attrs: string, innerText: string) => {
      if (!input) {
        const placeholder =
          extractAttribute(attrs, "placeholder")?.trim() ||
          decodeHtmlEntities(innerText).trim() ||
          "Write your answer…";
        input = {
          kind: "textarea",
          placeholder,
          acceptedAnswers: [],
        };
      }
      return "";
    },
  );

  bodyWithoutControls = bodyWithoutControls.replace(
    INPUT_TAG_PATTERN,
    (_fullMatch, attrs: string) => {
      if (!input) {
        const rawAnswer =
          extractAttribute(attrs, "value") ?? extractAttribute(attrs, "data-answer") ?? "";
        const acceptedAnswers = rawAnswer
          .split("|")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        const placeholder =
          extractAttribute(attrs, "placeholder")?.trim() ||
          (acceptedAnswers.length > 0 ? "Type your answer…" : "Write your answer…");
        input = {
          kind: acceptedAnswers.length > 0 ? "exact" : "open",
          placeholder,
          acceptedAnswers,
        };
      }
      return "";
    },
  );

  const hasExplicitCorrectChoice = rawChoices.some((choice) => choice.correct);
  const choices: PlayChoiceSpec[] = rawChoices.map((choice, choiceIndex) => {
    const feedback = choice.feedbackLines.join("\n").trim() || null;
    return {
      index: choiceIndex,
      label: choice.label,
      labelHtml: renderInlineFragment(choice.label),
      correct: hasExplicitCorrectChoice ? choice.correct : true,
      feedback,
      feedbackHtml: feedback ? renderChatMessageHtml(feedback) : null,
    };
  });

  const bodyMarkdown = bodyWithoutControls.trim();
  const title = extractCardTitle(bodyMarkdown, index);
  const bodyHtml = bodyMarkdown ? renderChatMessageHtml(bodyMarkdown) : "";

  if (choices.length > 0) {
    const hasDistractor = choices.some((choice) => !choice.correct);
    const correctCount = choices.filter((choice) => choice.correct).length;
    return {
      index,
      kind: "choices",
      title,
      bodyMarkdown,
      bodyHtml,
      choices,
      multiSelect: hasDistractor && correctCount >= 2,
      input: null,
      gradable: hasDistractor,
    };
  }

  const resolvedInput = input as PlayInputSpec | null;
  if (resolvedInput) {
    const isExact = resolvedInput.kind === "exact";
    return {
      index,
      kind: isExact ? "exact_input" : "open_input",
      title,
      bodyMarkdown,
      bodyHtml,
      choices: [],
      multiSelect: false,
      input: resolvedInput,
      gradable: isExact,
    };
  }

  return {
    index,
    kind: "reading",
    title,
    bodyMarkdown,
    bodyHtml,
    choices: [],
    multiSelect: false,
    input: null,
    gradable: false,
  };
}

export function validatePlayContent(rawContent: unknown): string | null {
  if (rawContent === undefined || rawContent === null) return null;
  if (typeof rawContent !== "string") {
    throw new InputError("Play content must be a Markdown string.");
  }
  const trimmed = rawContent.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAXIMUM_PLAY_CONTENT_LENGTH) {
    throw new InputError(`Play content must not exceed ${MAXIMUM_PLAY_CONTENT_LENGTH} characters.`);
  }
  const cards = splitCardsOutsideFences(trimmed);
  if (cards.length === 0) return null;
  if (cards.length > MAXIMUM_PLAY_CARDS) {
    throw new InputError(`Play content must not exceed ${MAXIMUM_PLAY_CARDS} cards.`);
  }
  return trimmed;
}

export function parsePlayDeck(content: string): PlayCardSpec[] {
  const cards = splitCardsOutsideFences(content);
  return cards.map((rawCard, index) => parseSingleCard(rawCard, index));
}

function normalizeAnswerText(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function stripOuterPunctuationAndArticle(value: string): string {
  const trimmedPunct = normalizeAnswerText(value).replace(
    /^[.,!?;:"'‘’“”()[\]\s]+|[.,!?;:"'‘’“”()[\]\s]+$/gu,
    "",
  );
  return trimmedPunct.replace(/^(?:a|an|the)\s+/u, "").trim();
}

function singleAnswerMatches(expected: string, actual: string): boolean {
  const normExpected = normalizeAnswerText(expected);
  const normActual = normalizeAnswerText(actual);
  if (!normExpected || !normActual) return false;
  if (normExpected === normActual) return true;

  const strippedExpected = stripOuterPunctuationAndArticle(normExpected);
  const strippedActual = stripOuterPunctuationAndArticle(normActual);
  if (strippedExpected && strippedExpected === strippedActual) return true;

  const numExpected = Number(strippedExpected.replaceAll(",", ""));
  const numActual = Number(strippedActual.replaceAll(",", ""));
  if (
    strippedExpected.length > 0 &&
    strippedActual.length > 0 &&
    Number.isFinite(numExpected) &&
    Number.isFinite(numActual) &&
    numExpected === numActual
  ) {
    return true;
  }
  return false;
}

function exactInputMatches(acceptedAnswers: readonly string[], actual: string): boolean {
  if (acceptedAnswers.some((expected) => singleAnswerMatches(expected, actual))) {
    return true;
  }
  // Accept compound equivalences such as "Eight/8" or "eight (8)" when every
  // non-empty part matches one of the accepted answers for the card.
  const compoundParts = actual
    .split(/[/()]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (compoundParts.length >= 2 && compoundParts.length <= 4) {
    return compoundParts.every((part) =>
      acceptedAnswers.some((expected) => singleAnswerMatches(expected, part)),
    );
  }
  return false;
}

function resolveChoiceToken(card: PlayCardSpec, token: string): PlayChoiceSpec | undefined {
  const choiceIndex = Number(token);
  if (Number.isSafeInteger(choiceIndex) && choiceIndex >= 0 && token.trim() !== "") {
    return card.choices[choiceIndex];
  }
  const normalizedToken = normalizeAnswerText(token);
  return card.choices.find((choice) => normalizeAnswerText(choice.label) === normalizedToken);
}

export function evaluateCardSubmission(
  card: PlayCardSpec,
  rawSubmission: unknown,
): { submission: string; correct: boolean } {
  if (card.kind === "choices" && card.multiSelect) {
    const rawTokens = Array.isArray(rawSubmission)
      ? rawSubmission.filter((entry): entry is string => typeof entry === "string")
      : typeof rawSubmission === "string"
        ? rawSubmission.includes(" | ")
          ? rawSubmission.split(" | ")
          : [rawSubmission]
        : [];
    const tokens = rawTokens.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (tokens.length === 0) {
      throw new InputError("Please select at least one choice before submitting.");
    }
    const selectedByIndex = new Map<number, PlayChoiceSpec>();
    for (const token of tokens) {
      const matched = resolveChoiceToken(card, token);
      if (!matched) {
        throw new InputError("Please select from the available choices.");
      }
      selectedByIndex.set(matched.index, matched);
    }
    const selectedChoices = [...selectedByIndex.values()].sort((a, b) => a.index - b.index);
    const submission = selectedChoices.map((choice) => choice.label).join(" | ");
    if (!submission) {
      throw new InputError("Please select at least one choice before submitting.");
    }
    if (submission.length > MAXIMUM_PLAY_SUBMISSION_LENGTH) {
      throw new InputError(
        `Submission must not exceed ${MAXIMUM_PLAY_SUBMISSION_LENGTH} characters.`,
      );
    }
    const expectedIndices = card.choices
      .filter((choice) => choice.correct)
      .map((choice) => choice.index);
    const selectedIndices = selectedChoices.map((choice) => choice.index);
    const isCorrect =
      selectedIndices.length === expectedIndices.length &&
      selectedIndices.every((value, idx) => value === expectedIndices[idx]);
    return {
      submission,
      correct: isCorrect,
    };
  }

  const singleRaw = Array.isArray(rawSubmission) ? rawSubmission[0] : rawSubmission;
  const text = typeof singleRaw === "string" ? singleRaw.trim() : "";
  if (!text) {
    throw new InputError("Please provide an answer before submitting.");
  }
  if (text.length > MAXIMUM_PLAY_SUBMISSION_LENGTH) {
    throw new InputError(
      `Submission must not exceed ${MAXIMUM_PLAY_SUBMISSION_LENGTH} characters.`,
    );
  }

  if (card.kind === "reading") {
    return { submission: "continue", correct: true };
  }

  if (card.kind === "choices") {
    const byIndex = resolveChoiceToken(card, text);
    if (!byIndex) {
      throw new InputError("Please select one of the available choices.");
    }
    return {
      submission: byIndex.label,
      correct: byIndex.correct,
    };
  }

  if (card.kind === "exact_input" && card.input) {
    const isCorrect = exactInputMatches(card.input.acceptedAnswers, text);
    return {
      submission: text,
      correct: isCorrect,
    };
  }

  return {
    submission: text,
    correct: true,
  };
}

function parseTimestampMs(rawTimestamp: string | null | undefined): number | null {
  if (!rawTimestamp) return null;
  const trimmed = rawTimestamp.trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeDwellSeconds(
  firstViewedAt: string | null | undefined,
  completedOrLatestAt: string | null | undefined,
): number | null {
  const startMs = parseTimestampMs(firstViewedAt);
  const endMs = parseTimestampMs(completedOrLatestAt);
  if (startMs === null || endMs === null) return null;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

function findReferencePassage(
  specs: readonly PlayCardSpec[],
  targetIndex: number,
): PlayReferencePassage | null {
  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    const candidate = specs[i];
    if (candidate && candidate.kind === "reading" && candidate.bodyHtml) {
      return {
        cardNumber: candidate.index + 1,
        title: candidate.title,
        bodyHtml: candidate.bodyHtml,
      };
    }
  }
  return null;
}

export function buildPlayState({
  itemId,
  title,
  content,
  attempts,
  cardStates = [],
}: {
  itemId: string | number;
  title: string;
  content: string;
  attempts: PlayAttemptRecord[];
  cardStates?: PlayCardStateRecord[];
}): PlayState {
  const specs = parsePlayDeck(content);
  const attemptsByCard = new Map<number, PlayAttemptRecord[]>();
  for (const attempt of attempts) {
    const list = attemptsByCard.get(attempt.cardIndex) ?? [];
    list.push(attempt);
    attemptsByCard.set(attempt.cardIndex, list);
  }
  const stateByCard = new Map<number, PlayCardStateRecord>();
  for (const state of cardStates) {
    if (!stateByCard.has(state.cardIndex)) {
      stateByCard.set(state.cardIndex, state);
    }
  }

  const cards: PlayCardProgress[] = [];
  let completedCards = 0;
  let gradableCards = 0;
  let firstTryScore = 0;
  let activeSpec: PlayCardSpec | null = null;

  for (const spec of specs) {
    const cardAttempts = attemptsByCard.get(spec.index) ?? [];
    const cardState = stateByCard.get(spec.index) ?? null;
    const solvedAttempt = cardAttempts.find((attempt) => attempt.correct) ?? null;
    const solved = solvedAttempt !== null;
    if (solved) {
      completedCards += 1;
    } else if (!activeSpec) {
      activeSpec = spec;
    }

    let firstTryCorrect: boolean | null = null;
    if (spec.gradable) {
      gradableCards += 1;
      if (solved && cardAttempts[0]?.correct === true) {
        firstTryCorrect = true;
        firstTryScore += 1;
      } else if (cardAttempts.length > 0) {
        firstTryCorrect = false;
      }
    }

    const dwellSeconds = computeDwellSeconds(
      cardState?.firstViewedAt,
      solvedAttempt?.createdAt ?? cardAttempts.at(-1)?.createdAt ?? null,
    );

    cards.push({
      cardIndex: spec.index,
      kind: spec.kind,
      multiSelect: spec.multiSelect,
      gradable: spec.gradable,
      solved,
      firstTryCorrect,
      dwellSeconds,
      coachFeedback: solved ? null : (cardState?.coachFeedback ?? null),
      response:
        spec.kind === "open_input" || spec.kind === "exact_input"
          ? (solvedAttempt?.submission ?? cardAttempts.at(-1)?.submission ?? null)
          : null,
      attempts: cardAttempts.map((attempt) => ({
        submission: attempt.submission,
        correct: attempt.correct,
        createdAt: attempt.createdAt,
      })),
    });
  }

  let activeCard: ActivePlayCardView | null = null;
  if (activeSpec) {
    const activeAttempts = attemptsByCard.get(activeSpec.index) ?? [];
    const activeState = stateByCard.get(activeSpec.index) ?? null;
    const wrongSubmissions = new Set(
      activeAttempts.filter((attempt) => !attempt.correct).map((attempt) => attempt.submission),
    );
    const lastWrongAttempt = activeAttempts.findLast((attempt) => !attempt.correct) ?? null;
    const lastMultiSelectedLabels = new Set(
      activeSpec.multiSelect && lastWrongAttempt ? lastWrongAttempt.submission.split(" | ") : [],
    );

    let feedbackHtml: string | null = null;
    let coachReopened = false;
    if (activeState?.coachFeedback && !lastWrongAttempt) {
      feedbackHtml = renderChatMessageHtml(activeState.coachFeedback);
      coachReopened = true;
    } else if (lastWrongAttempt) {
      if (activeSpec.kind === "choices") {
        if (activeSpec.multiSelect) {
          const wrongPicked = activeSpec.choices.find(
            (choice) =>
              !choice.correct && lastMultiSelectedLabels.has(choice.label) && choice.feedbackHtml,
          );
          feedbackHtml =
            wrongPicked?.feedbackHtml ??
            "<p>Not quite — check every matching statement from the passage (and leave out false ones)!</p>";
        } else {
          const matchedChoice = activeSpec.choices.find(
            (choice) => choice.label === lastWrongAttempt.submission,
          );
          feedbackHtml = matchedChoice?.feedbackHtml ?? "<p>Not quite — give it another try!</p>";
        }
      } else {
        feedbackHtml = "<p>Not quite — give it another try!</p>";
      }
    }

    activeCard = {
      index: activeSpec.index,
      number: activeSpec.index + 1,
      totalCards: specs.length,
      kind: activeSpec.kind,
      multiSelect: activeSpec.multiSelect,
      bodyHtml: activeSpec.bodyHtml,
      referencePassage:
        activeSpec.kind === "reading" ? null : findReferencePassage(specs, activeSpec.index),
      choices: activeSpec.choices.map((choice) => ({
        index: choice.index,
        label: choice.label,
        labelHtml: choice.labelHtml,
        attemptedWrong: activeSpec.multiSelect
          ? !choice.correct && lastMultiSelectedLabels.has(choice.label)
          : wrongSubmissions.has(choice.label),
        selectedCorrect: false,
        checked: activeSpec.multiSelect && lastMultiSelectedLabels.has(choice.label),
      })),
      input: activeSpec.input
        ? {
            kind: activeSpec.input.kind,
            placeholder: activeSpec.input.placeholder,
            lastValue: lastWrongAttempt?.submission ?? "",
          }
        : null,
      feedbackHtml,
      hadWrongAttempt: lastWrongAttempt !== null,
      coachReopened,
    };
  }

  const url = `/play/${itemId}`;
  return {
    url,
    markdownLink: `[${title}](${url})`,
    totalCards: specs.length,
    completedCards,
    completed: specs.length > 0 && completedCards === specs.length,
    gradableCards,
    firstTryScore,
    totalAttempts: attempts.length,
    activeCard,
    cards,
  };
}

export function buildPlayPreview(content: string, play: PlayState): PlayPreviewCard[] {
  const specs = parsePlayDeck(content);
  return specs.map((spec, idx) => {
    const progress = play.cards[idx];
    return {
      index: spec.index,
      number: spec.index + 1,
      kind: spec.kind,
      multiSelect: spec.multiSelect,
      gradable: spec.gradable,
      bodyHtml: spec.bodyHtml,
      choices: spec.choices.map((choice) => ({
        index: choice.index,
        labelHtml: choice.labelHtml,
        correct: choice.correct,
      })),
      input: spec.input,
      solved: progress?.solved ?? false,
      firstTryCorrect: progress?.firstTryCorrect ?? null,
      dwellSeconds: progress?.dwellSeconds ?? null,
      response: progress?.response ?? null,
    };
  });
}

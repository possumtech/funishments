import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InputError } from "../errors.ts";
import {
  buildPlayState,
  evaluateCardSubmission,
  MAXIMUM_PLAY_CONTENT_LENGTH,
  MAXIMUM_PLAY_SUBMISSION_LENGTH,
  parsePlayDeck,
  validatePlayContent,
} from "./PlayArtifact.ts";

const SAMPLE_DECK = `
## Reading: The Clever Capuchin 🐒

Capuchin monkeys place palm nuts on a flat **anvil stone** and strike them with a heavy **hammer stone**.

---

## Check 1: Multiple Choice

Why does the monkey choose a *flat* bottom stone?

- [ ] So the nut rolls away faster
  > If it rolled away, it would be much harder to crack!
- [x] So the nut stays steady like on an anvil
  > Spot on!

---

## Check 2: Math Connection

Compute $7 \\times 8$:

<details>
<summary>Need a hint?</summary>

Count $5, 6, 7, 8$.
</details>

<input value="56|fifty-six" placeholder="Total nuts...">

---

## Check 3: Your Thoughts

Why do younger monkeys watch older monkeys crack nuts?

<textarea placeholder="Write 1–2 sentences..."></textarea>
`;

describe("PlayArtifact", () => {
  test("parses reading, multiple-choice, exact-input, and open-textarea cards while stripping answer keys from HTML", () => {
    const validated = validatePlayContent(SAMPLE_DECK);
    assert.ok(validated);
    const cards = parsePlayDeck(validated);
    assert.equal(cards.length, 4);

    const [reading, choiceCard, mathCard, reflectionCard] = cards;
    assert.ok(reading && choiceCard && mathCard && reflectionCard);

    assert.equal(reading.kind, "reading");
    assert.equal(reading.gradable, false);
    assert.match(reading.bodyHtml, /<strong>anvil stone<\/strong>/);

    assert.equal(choiceCard.kind, "choices");
    assert.equal(choiceCard.gradable, true);
    assert.equal(choiceCard.choices.length, 2);
    assert.equal(choiceCard.choices[0]?.correct, false);
    assert.equal(choiceCard.choices[1]?.correct, true);
    assert.doesNotMatch(choiceCard.bodyHtml, /So the nut stays steady/);

    assert.equal(mathCard.kind, "exact_input");
    assert.equal(mathCard.gradable, true);
    assert.deepEqual(mathCard.input?.acceptedAnswers, ["56", "fifty-six"]);
    assert.doesNotMatch(mathCard.bodyHtml, /56\|fifty-six/);
    assert.match(mathCard.bodyHtml, /<details>/);

    assert.equal(reflectionCard.kind, "open_input");
    assert.equal(reflectionCard.gradable, false);
    assert.equal(reflectionCard.input?.kind, "textarea");
    assert.doesNotMatch(reflectionCard.bodyHtml, /<textarea/i);
  });

  test("evaluates retry-until-correct submissions and computes first-try mastery score", () => {
    const cards = parsePlayDeck(SAMPLE_DECK);
    const [reading, choiceCard, mathCard, reflectionCard] = cards;
    assert.ok(reading && choiceCard && mathCard && reflectionCard);

    assert.deepEqual(evaluateCardSubmission(reading, "continue"), {
      submission: "continue",
      correct: true,
    });
    assert.deepEqual(evaluateCardSubmission(choiceCard, "0"), {
      submission: "So the nut rolls away faster",
      correct: false,
    });
    assert.deepEqual(evaluateCardSubmission(choiceCard, "1"), {
      submission: "So the nut stays steady like on an anvil",
      correct: true,
    });
    assert.deepEqual(evaluateCardSubmission(mathCard, "54"), {
      submission: "54",
      correct: false,
    });
    assert.deepEqual(evaluateCardSubmission(mathCard, " Fifty-Six "), {
      submission: "Fifty-Six",
      correct: true,
    });
    assert.deepEqual(evaluateCardSubmission(reflectionCard, "They learn by watching."), {
      submission: "They learn by watching.",
      correct: true,
    });

    const inProgress = buildPlayState({
      itemId: 42,
      title: "Capuchin Lesson",
      content: SAMPLE_DECK,
      attempts: [
        { id: 1, cardIndex: 0, submission: "continue", correct: true, createdAt: "2026-08-23" },
        {
          id: 2,
          cardIndex: 1,
          submission: "So the nut stays steady like on an anvil",
          correct: true,
          createdAt: "2026-08-23",
        },
        { id: 3, cardIndex: 2, submission: "54", correct: false, createdAt: "2026-08-23" },
      ],
    });
    assert.equal(inProgress.completed, false);
    assert.equal(inProgress.completedCards, 2);
    assert.equal(inProgress.activeCard?.index, 2);
    assert.equal(inProgress.activeCard?.hadWrongAttempt, true);
    assert.equal(inProgress.activeCard?.input?.lastValue, "54");

    const finished = buildPlayState({
      itemId: 42,
      title: "Capuchin Lesson",
      content: SAMPLE_DECK,
      attempts: [
        { id: 1, cardIndex: 0, submission: "continue", correct: true, createdAt: "2026-08-23" },
        {
          id: 2,
          cardIndex: 1,
          submission: "So the nut stays steady like on an anvil",
          correct: true,
          createdAt: "2026-08-23",
        },
        { id: 3, cardIndex: 2, submission: "54", correct: false, createdAt: "2026-08-23" },
        { id: 4, cardIndex: 2, submission: "56", correct: true, createdAt: "2026-08-23" },
        {
          id: 5,
          cardIndex: 3,
          submission: "So they don't smash their fingers!",
          correct: true,
          createdAt: "2026-08-23",
        },
      ],
    });
    assert.equal(finished.completed, true);
    assert.equal(finished.completedCards, 4);
    assert.equal(finished.gradableCards, 2);
    assert.equal(finished.firstTryScore, 1);
    assert.equal(finished.cards[1]?.firstTryCorrect, true);
    assert.equal(finished.cards[2]?.firstTryCorrect, false);
    assert.equal(finished.cards[3]?.response, "So they don't smash their fingers!");
  });

  test("supports open-book reference passages, multi-select checkboxes, forgiving exact_input, dwellSeconds, and coach reopening", () => {
    const closeReadingDeck = [
      "### 📖 Germination Excerpt",
      "A dormant seed needs **water**, **warmth**, and **oxygen** to sprout its *radicle* root.",
      "---",
      "### Check 1: Select All Germination Requirements",
      "Which three conditions from the excerpt wake a dormant seed?",
      "- [x] Water",
      "- [x] Warmth",
      "- [ ] Fertilizer pellets",
      "  > Seeds carry their own stored food inside the cotyledon!",
      "- [x] Oxygen",
      "---",
      "### Check 2: Plant Organ",
      "Which part carries leaves upward after the root anchors?",
      '<input value="stem" placeholder="Plant part...">',
      "---",
      "### Check 3: Quick Equivalence",
      "What is $72 \\div 9$?",
      '<input value="8|eight" placeholder="Answer...">',
      "---",
      "### Check 4: Teach It Back",
      "Explain why seeds sprout roots before leaves:",
      '<textarea placeholder="1-2 full sentences..."></textarea>',
    ].join("\n");

    const specs = parsePlayDeck(closeReadingDeck);
    assert.equal(specs.length, 5);
    const [, multiCard, stemCard, divCard] = specs;
    assert.ok(multiCard && stemCard && divCard);
    assert.equal(multiCard.multiSelect, true);
    assert.equal(multiCard.gradable, true);

    // Partial selection on multi-select is marked wrong; exact set is marked right
    assert.equal(evaluateCardSubmission(multiCard, ["0", "1"]).correct, false);
    assert.equal(evaluateCardSubmission(multiCard, ["0", "1", "2", "3"]).correct, false);
    assert.deepEqual(evaluateCardSubmission(multiCard, ["3", "0", "1"]), {
      submission: "Water | Warmth | Oxygen",
      correct: true,
    });

    // Forgiving exact_input accepts leading articles, trailing punctuation, and "Eight/8"
    assert.equal(evaluateCardSubmission(stemCard, "The stem.").correct, true);
    assert.equal(evaluateCardSubmission(divCard, "Eight/8").correct, true);
    assert.equal(evaluateCardSubmission(divCard, "eight (8)").correct, true);
    assert.equal(evaluateCardSubmission(divCard, "Eight/9").correct, false);

    // Active question card carries open-book referencePassage from preceding reading card
    const onMultiSelect = buildPlayState({
      itemId: 99,
      title: "Seed Science",
      content: closeReadingDeck,
      attempts: [
        {
          id: 1,
          cardIndex: 0,
          submission: "continue",
          correct: true,
          createdAt: "2026-12-19 18:00:38",
        },
        {
          id: 2,
          cardIndex: 1,
          submission: "Water | Fertilizer pellets",
          correct: false,
          createdAt: "2026-12-19 18:01:05",
        },
      ],
      cardStates: [
        { cardIndex: 0, firstViewedAt: "2026-12-19 18:00:00", coachFeedback: null },
        { cardIndex: 1, firstViewedAt: "2026-12-19 18:00:38", coachFeedback: null },
      ],
    });
    assert.equal(onMultiSelect.cards[0]?.dwellSeconds, 38);
    assert.equal(onMultiSelect.activeCard?.index, 1);
    assert.equal(onMultiSelect.activeCard?.referencePassage?.cardNumber, 1);
    assert.match(onMultiSelect.activeCard?.referencePassage?.title ?? "", /Germination Excerpt/u);
    assert.match(onMultiSelect.activeCard?.feedbackHtml ?? "", /cotyledon/u);
    assert.equal(onMultiSelect.activeCard?.choices[0]?.checked, true);
    assert.equal(onMultiSelect.activeCard?.choices[2]?.attemptedWrong, true);

    // Reopened reflection card shows coach feedback while earlier cards remain solved
    const reopenedState = buildPlayState({
      itemId: 99,
      title: "Seed Science",
      content: closeReadingDeck,
      attempts: [
        { id: 1, cardIndex: 0, submission: "continue", correct: true, createdAt: "2026-12-19" },
        {
          id: 2,
          cardIndex: 1,
          submission: "Water | Warmth | Oxygen",
          correct: true,
          createdAt: "2026-12-19",
        },
        { id: 3, cardIndex: 2, submission: "The stem.", correct: true, createdAt: "2026-12-19" },
        { id: 4, cardIndex: 3, submission: "Eight/8", correct: true, createdAt: "2026-12-19" },
      ],
      cardStates: [
        {
          cardIndex: 4,
          firstViewedAt: null,
          coachFeedback: "Peek at **Card 1** above and explain what the *radicle* absorbs first!",
        },
      ],
    });
    assert.equal(reopenedState.completed, false);
    assert.equal(reopenedState.completedCards, 4);
    assert.equal(reopenedState.activeCard?.index, 4);
    assert.equal(reopenedState.activeCard?.coachReopened, true);
    assert.match(reopenedState.activeCard?.feedbackHtml ?? "", /<em>radicle<\/em>/u);
  });

  test("supports adult-scale 256k decks, 16k textarea submissions, and distinct empty vs over-limit InputErrors", () => {
    assert.equal(MAXIMUM_PLAY_CONTENT_LENGTH, 256_000);
    assert.equal(MAXIMUM_PLAY_SUBMISSION_LENGTH, 16_000);

    const longSection = `${"Detailed thermodynamics derivation and worked proof. ".repeat(900)}\n`;
    const largeDeck = [
      "## Reading: Statistical Mechanics Seminar",
      longSection,
      "---",
      "## Synthesis: Partition Function Proof",
      "Derive the canonical partition function and discuss its high-temperature limit:",
      '<textarea placeholder="Write your full derivation..."></textarea>',
    ].join("\n");
    assert.ok(largeDeck.length > 45_000);

    const validated = validatePlayContent(largeDeck);
    assert.ok(validated);
    const cards = parsePlayDeck(validated);
    assert.equal(cards.length, 2);
    const synthesisCard = cards[1];
    assert.ok(synthesisCard);

    const maxEssay = "a".repeat(MAXIMUM_PLAY_SUBMISSION_LENGTH);
    assert.deepEqual(evaluateCardSubmission(synthesisCard, maxEssay), {
      submission: maxEssay,
      correct: true,
    });

    assert.throws(
      () => evaluateCardSubmission(synthesisCard, "   "),
      (err: unknown) =>
        err instanceof InputError && err.message === "Please provide an answer before submitting.",
    );
    assert.throws(
      () => evaluateCardSubmission(synthesisCard, "a".repeat(MAXIMUM_PLAY_SUBMISSION_LENGTH + 1)),
      (err: unknown) =>
        err instanceof InputError &&
        err.message === `Submission must not exceed ${MAXIMUM_PLAY_SUBMISSION_LENGTH} characters.`,
    );
    assert.throws(
      () => validatePlayContent("x".repeat(MAXIMUM_PLAY_CONTENT_LENGTH + 1)),
      (err: unknown) =>
        err instanceof InputError &&
        err.message === `Play content must not exceed ${MAXIMUM_PLAY_CONTENT_LENGTH} characters.`,
    );
  });
});

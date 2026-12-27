import { $, $$, on, route, the } from "on_the_money";
import { sse } from "on_the_money/live";
import "emoji-picker-element/picker";

await the.boot();

the("enhanced", true);

const SHELL_PAGES = {
  "/": "task",
  "/chat": "chat",
  "/play": "play",
};

function shellPageForPath(path) {
  if (path === "/play" || path.startsWith("/play/")) return "play";
  return SHELL_PAGES[path] ?? "task";
}

let chatPinnedToBottom = true;
let chatPending = the("chat-pending") === "true";
let chatSubmitInFlight = false;
let isOffline = the("offline") === "true" || !navigator.onLine;
let optimisticSequence = 0;
let shellRouterActive = false;

function syncChatDisabled() {
  the("chat-disabled", chatPending || isOffline);
}

function hasChatMessage(id) {
  return (
    typeof id === "string" && Boolean($(`[data-chat-log] [data-message-id="${CSS.escape(id)}"]`))
  );
}

function bounceToChatIfNeeded() {
  if (!shellRouterActive || the("page") === "chat") return;
  route.go("/chat");
}

function isChatNearBottom(log) {
  if (!(log instanceof HTMLElement)) return false;
  return log.scrollHeight - log.scrollTop - log.clientHeight <= 64;
}

function scrollChatToBottom() {
  const log = $("[data-chat-log]");
  if (log instanceof HTMLElement) {
    log.scrollTop = log.scrollHeight;
    chatPinnedToBottom = true;
  }
}

function renderChatBubble(bubble, message) {
  the(bubble, {
    "message-id": message.id,
    "message-cursor": typeof message.cursor === "string" && message.cursor ? message.cursor : null,
    sender: message.sender,
    "message-text": message.text,
  });
  if (typeof message.html === "string" && message.html.trim()) {
    const body = $(bubble, "[data-chat-body]");
    if (body instanceof HTMLElement) {
      const parsed = new DOMParser().parseFromString(message.html, "text/html");
      body.replaceChildren(...parsed.body.childNodes);
    }
  }
}

function syncLastCursor() {
  const chatSection = $("[data-chat]");
  if (!chatSection) return;
  const committed = $$(
    '[data-chat-log] [data-chat-message]:not([data-optimistic="true"])',
  ).toReversed();
  for (const node of committed) {
    if (node instanceof HTMLElement) {
      const cursor = the(node, "message-cursor") || the(node, "message-id");
      if (cursor) {
        the(chatSection, "last-cursor", cursor);
        return;
      }
    }
  }
}

function setChatPending(pending) {
  chatPending = Boolean(pending);
  the("chat-pending", chatPending ? "true" : null);
  syncChatDisabled();
  const form = $("[data-chat-form]");
  if (!(form instanceof HTMLFormElement)) return;
  the(form, "pending", chatPending ? "true" : null);
}

function removeElicitationCard(id) {
  if (typeof id !== "string" || !id) return;
  const card = $(`[data-chat-elicitations] [data-elicitation-id="${CSS.escape(id)}"]`);
  if (card instanceof HTMLElement) {
    card.remove();
  }
}

async function refreshChatElicitations({ bounce = false } = {}) {
  const container = $("[data-chat-elicitations]");
  if (!(container instanceof HTMLElement) || isOffline) return;
  try {
    const response = await fetch("/chat", {
      cache: "no-store",
      headers: {
        Accept: "text/html",
        "X-Funishments-Refresh": "elicitations",
      },
    });
    if (!response.ok) return;
    const html = await response.text();
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const nextContainer = $(parsed.body, "[data-chat-elicitations]");
    if (nextContainer instanceof HTMLElement) {
      container.replaceChildren(...nextContainer.childNodes);
      the("offline", isOffline);
      if (container.childElementCount > 0) {
        scrollChatToBottom();
        if (bounce) bounceToChatIfNeeded();
      }
    }
  } catch {
    // Offline or transient network error; next sync or navigation will refresh.
  }
}

function reconcileElicitations(elicitations) {
  if (!Array.isArray(elicitations)) return;
  const activeIds = new Set(
    elicitations.filter((entry) => entry && typeof entry.id === "string").map((entry) => entry.id),
  );
  for (const existing of $$("[data-chat-elicitations] [data-chat-elicitation]")) {
    if (existing instanceof HTMLElement) {
      const id = the(existing, "elicitation-id");
      if (id && !activeIds.has(id)) {
        existing.remove();
      }
    }
  }
  for (const id of activeIds) {
    if (!$(`[data-chat-elicitations] [data-elicitation-id="${CSS.escape(id)}"]`)) {
      void refreshChatElicitations({ bounce: true });
      return;
    }
  }
}

function mountChatMessage(
  message,
  position = "beforeend",
  { forceScroll = false, optimistic = false } = {},
) {
  if (!message || typeof message.id !== "string") return null;
  const log = $("[data-chat-log]");
  const stickToBottom = position === "beforeend" && (forceScroll || isChatNearBottom(log));
  const existing = $(`[data-chat-log] [data-message-id="${CSS.escape(message.id)}"]`);
  if (existing) {
    if (!optimistic) {
      the(existing, "optimistic", null);
      renderChatBubble(existing, message);
      syncLastCursor();
      if (position === "beforeend" && message.sender === "avatar") {
        const chatSection = $("[data-chat]");
        if (chatSection) the(chatSection, "chat-error", null);
      }
    }
    if (stickToBottom) scrollChatToBottom();
    return existing;
  }
  if (!optimistic && position === "beforeend" && message.sender === "member") {
    const pendingOptimistic = $('[data-chat-log] [data-chat-message][data-optimistic="true"]');
    if (pendingOptimistic) {
      the(pendingOptimistic, "optimistic", null);
      renderChatBubble(pendingOptimistic, message);
      syncLastCursor();
      if (stickToBottom) scrollChatToBottom();
      return pendingOptimistic;
    }
  }
  const bubble = $.clone("[data-chat-log]", "#chat-message", { position });
  the(bubble, "optimistic", optimistic ? "true" : null);
  renderChatBubble(bubble, message);
  if (!optimistic) {
    syncLastCursor();
    if (position === "beforeend" && message.sender === "avatar") {
      const chatSection = $("[data-chat]");
      if (chatSection) the(chatSection, "chat-error", null);
    }
  }
  if (stickToBottom) scrollChatToBottom();
  return bubble;
}

let chatStreamController = null;
let chatReconnectTimer = null;
let serviceWorkerRegistration = null;

function scheduleChatReconnect() {
  clearTimeout(chatReconnectTimer);
  chatReconnectTimer = setTimeout(() => {
    connectChatStream({ force: true, syncHistory: true });
  }, 1500);
}

let taskRefreshInFlight = false;
let taskRefreshQueued = false;

async function refreshTaskList() {
  const list = $("[data-item-list]");
  if (!(list instanceof HTMLElement) || isOffline) return;
  if (taskRefreshInFlight) {
    taskRefreshQueued = true;
    return;
  }
  taskRefreshInFlight = true;
  try {
    do {
      taskRefreshQueued = false;
      const response = await fetch("/", {
        cache: "no-store",
        headers: {
          Accept: "text/html",
          "X-Funishments-Refresh": "1",
        },
      });
      if (!response.ok) return;
      const html = await response.text();
      const parsed = new DOMParser().parseFromString(html, "text/html");
      const nextList = $(parsed.body, "[data-item-list]");
      const currentList = $("[data-item-list]");
      if (nextList instanceof HTMLElement && currentList instanceof HTMLElement) {
        currentList.replaceChildren(...nextList.childNodes);
        the("offline", isOffline);
      }
    } while (taskRefreshQueued && !isOffline);
  } catch {
    // Offline or transient network error; next navigation will refresh.
  } finally {
    taskRefreshInFlight = false;
    taskRefreshQueued = false;
  }
}

async function syncChatHistory() {
  const chatSection = $("[data-chat]");
  if (!chatSection || isOffline) return;
  const after = the(chatSection, "last-cursor") || "";
  const url = after ? `/chat/messages?after=${encodeURIComponent(after)}` : "/chat/messages";
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return;
    const page = await response.json();
    if (typeof page.thinking === "boolean" && !chatSubmitInFlight) {
      setChatPending(page.thinking);
    }
    if (Array.isArray(page.elicitations)) {
      reconcileElicitations(page.elicitations);
    }
    if (Array.isArray(page.messages)) {
      let sawAvatarMessage = false;
      let sawNewAvatarMessage = false;
      for (const message of page.messages) {
        const isNewAvatarMessage =
          message &&
          typeof message === "object" &&
          message.sender === "avatar" &&
          !hasChatMessage(message.id);
        mountChatMessage(message);
        if (message && typeof message === "object" && message.sender === "avatar") {
          sawAvatarMessage = true;
          if (isNewAvatarMessage) sawNewAvatarMessage = true;
        }
      }
      if (!after && typeof page.nextCursor === "string" && page.nextCursor) {
        the(chatSection, "before-cursor", page.nextCursor);
      }
      if (sawAvatarMessage) {
        void refreshTaskList();
      }
      if (sawNewAvatarMessage) {
        bounceToChatIfNeeded();
      }
    }
  } catch {
    // Offline or transient network error; SSE reconnect will retry.
  }
}

function connectChatStream({ force = false, syncHistory = false } = {}) {
  clearTimeout(chatReconnectTimer);
  const chatSection = $("[data-chat]");
  if (!chatSection || isOffline) return;
  if (!force && chatStreamController && !chatStreamController.signal.aborted) {
    if (syncHistory) void syncChatHistory();
    return;
  }
  chatStreamController?.abort();
  const controller = new AbortController();
  chatStreamController = controller;
  const after = the(chatSection, "last-cursor") || "";
  if (syncHistory) void syncChatHistory();
  const streamUrl = after ? `/chat/stream?after=${encodeURIComponent(after)}` : "/chat/stream";
  sse(streamUrl, {
    types: ["message", "state", "elicitation", "elicitation_settled", "schedule"],
    signal: controller.signal,
    onMessage(type, payload) {
      if (type === "schedule") {
        void refreshTaskList();
        return;
      }
      if (type === "state") {
        if (payload && typeof payload === "object" && typeof payload.thinking === "boolean") {
          if (!chatSubmitInFlight || payload.thinking) {
            setChatPending(payload.thinking);
          }
        }
        return;
      }
      if (type === "elicitation") {
        void refreshChatElicitations({ bounce: true });
        return;
      }
      if (type === "elicitation_settled") {
        if (payload && typeof payload === "object" && typeof payload.id === "string") {
          removeElicitationCard(payload.id);
        }
        return;
      }
      if (payload && typeof payload === "object") {
        const isNewAvatarMessage = payload.sender === "avatar" && !hasChatMessage(payload.id);
        mountChatMessage(payload);
        if (payload.sender === "avatar") {
          void refreshTaskList();
          if (isNewAvatarMessage) {
            bounceToChatIfNeeded();
          }
        }
      }
    },
    onDown() {
      if (chatStreamController === controller) {
        chatStreamController = null;
      }
      if (!isOffline) {
        scheduleChatReconnect();
      }
    },
  });
}

if ("serviceWorker" in navigator) {
  try {
    serviceWorkerRegistration = await navigator.serviceWorker.register("/service-worker.js", {
      scope: "/",
    });
  } catch (error) {
    console.error("Funishments could not enable offline access.", error);
  }
}

if ($('main > section[data-route="task"]')) {
  shellRouterActive = true;
  route(
    (path) => {
      const previousPage = the("page");
      const nextPage = shellPageForPath(path);
      the("page", nextPage);
      if (nextPage === "chat") {
        scrollChatToBottom();
        connectChatStream();
      } else if (previousPage && previousPage !== "task" && nextPage === "task") {
        void refreshTaskList();
      }
    },
    { match: "a[data-route]", initial: false },
  );
}

const chatLog = $("[data-chat-log]");
if (chatLog instanceof HTMLElement) {
  setChatPending(chatPending);
  scrollChatToBottom();
  connectChatStream();
  chatLog.onscroll = () => {
    chatPinnedToBottom = isChatNearBottom(chatLog);
  };
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (chatPinnedToBottom) scrollChatToBottom();
    }).observe(chatLog);
  }
  on.target(document, "visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void serviceWorkerRegistration?.update();
      connectChatStream({ syncHistory: true });
    }
  });
  on.target(window, "pageshow", (event) => {
    if (!event.persisted) return;
    void serviceWorkerRegistration?.update();
    connectChatStream({ force: true, syncHistory: true });
  });
}

function reflectConnection(offline, { syncHistory = false } = {}) {
  isOffline = Boolean(offline);
  the("offline", isOffline);
  syncChatDisabled();
  if (isOffline) {
    clearTimeout(chatReconnectTimer);
    chatStreamController?.abort();
    chatStreamController = null;
  } else {
    connectChatStream({ syncHistory });
  }
}

reflectConnection(the("offline") === "true" || !navigator.onLine);
on.target(window, "online", () => reflectConnection(false, { syncHistory: true }));
on.target(window, "offline", () => reflectConnection(true));

const REPEAT_UNITS = {
  daily: "day",
  weekly: "week",
  monthly: "month",
  yearly: "year",
};

const RECURRENCE_PREVIEW_FIELDS = new Set([
  "starts_on",
  "repeat",
  "interval",
  "weekdays",
  "monthly_mode",
  "monthday",
  "ordinal",
  "monthly_weekday",
  "yearly_mode",
  "yearly_month",
  "yearly_ordinal",
  "yearly_weekday",
  "end_mode",
  "until",
  "count",
]);

let recurrencePreviewTimer = null;
let recurrencePreviewController = null;

function syncRepeatState(form) {
  const select = $(form, "[data-repeat-select]");
  const intervalInput = $(form, 'input[name="interval"]');
  const startsOnInput = $(form, 'input[name="starts_on"]');
  const untilInput = $(form, 'input[name="until"]');
  if (!(select instanceof HTMLSelectElement)) return;
  const repeat = select.value;
  const interval = intervalInput instanceof HTMLInputElement ? Number(intervalInput.value) : 1;
  const unitBase = REPEAT_UNITS[repeat] ?? "day";
  the(form, "repeat", repeat);
  the(form, "repeat-unit", interval === 1 ? unitBase : `${unitBase}s`);
  if (startsOnInput instanceof HTMLInputElement && untilInput instanceof HTMLInputElement) {
    untilInput.min = startsOnInput.value;
  }
}

async function fetchRecurrencePreview(form) {
  if (!(form instanceof HTMLFormElement) || isOffline) return;
  const select = $(form, "[data-repeat-select]");
  if (
    !(select instanceof HTMLSelectElement) ||
    select.value === "once" ||
    select.value === "single-day"
  ) {
    recurrencePreviewController?.abort();
    the(form, "recurrence-preview", null);
    return;
  }
  const params = new URLSearchParams();
  for (const [name, value] of new FormData(form).entries()) {
    if (RECURRENCE_PREVIEW_FIELDS.has(name) && typeof value === "string") {
      params.append(name, value);
    }
  }
  recurrencePreviewController?.abort();
  const controller = new AbortController();
  recurrencePreviewController = controller;
  try {
    const response = await fetch(`/items/recurrence-preview?${params.toString()}`, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (controller.signal.aborted) return;
    if (response.ok && payload && typeof payload.summary === "string") {
      the(form, "recurrence-preview", payload.summary || null);
    } else if (payload && typeof payload.message === "string") {
      the(form, "recurrence-preview", payload.message);
    }
  } catch {
    // Offline or aborted preview request; form submission stays server-authoritative.
  }
}

function scheduleRecurrencePreview(form) {
  clearTimeout(recurrencePreviewTimer);
  recurrencePreviewTimer = setTimeout(() => {
    void fetchRecurrencePreview(form);
  }, 120);
}

for (const form of $$("[data-item-form]")) {
  syncRepeatState(form);
}

on("main", "change", "[data-repeat-select]", (_event, target) => {
  const form = target.closest("[data-item-form]");
  if (form) {
    syncRepeatState(form);
    scheduleRecurrencePreview(form);
  }
});

on("main", "input", 'input[name="interval"]', (_event, target) => {
  const form = target.closest("[data-item-form]");
  if (form) {
    syncRepeatState(form);
    scheduleRecurrencePreview(form);
  }
});

on(
  "main",
  "change",
  '[data-monthly-choice] :is(input[name="monthday"], select[name="ordinal"], select[name="monthly_weekday"])',
  (_event, target) => {
    const choice = target.closest("[data-monthly-choice]");
    const radio = choice ? $(choice, 'input[type="radio"]') : null;
    if (radio instanceof HTMLInputElement) radio.checked = true;
  },
);

on(
  "main",
  "change",
  '[data-yearly-choice] :is(select[name="yearly_ordinal"], select[name="yearly_weekday"], select[name="yearly_month"])',
  (_event, target) => {
    const choice = target.closest("[data-yearly-choice]");
    const radio = choice ? $(choice, 'input[type="radio"]') : null;
    if (radio instanceof HTMLInputElement) radio.checked = true;
  },
);

on(
  "main",
  "change",
  '[data-end-choice] :is(input[name="until"], input[name="count"])',
  (_event, target) => {
    const choice = target.closest("[data-end-choice]");
    const radio = choice ? $(choice, 'input[type="radio"]') : null;
    if (radio instanceof HTMLInputElement) radio.checked = true;
  },
);

on(
  "main",
  "change",
  '[data-item-form] :is(input[name="starts_on"], input[name="weekdays"], input[name="monthly_mode"], input[name="monthday"], select[name="ordinal"], select[name="monthly_weekday"], input[name="yearly_mode"], select[name="yearly_ordinal"], select[name="yearly_weekday"], select[name="yearly_month"], input[name="end_mode"], input[name="until"], input[name="count"])',
  (_event, target) => {
    const form = target.closest("[data-item-form]");
    if (form) {
      syncRepeatState(form);
      scheduleRecurrencePreview(form);
    }
  },
);

on(
  "main",
  "input",
  '[data-item-form] :is(input[name="monthday"], input[name="count"])',
  (_event, target) => {
    const choice = target.closest("[data-monthly-choice], [data-end-choice]");
    const radio = choice ? $(choice, 'input[type="radio"]') : null;
    if (radio instanceof HTMLInputElement) radio.checked = true;
    const form = target.closest("[data-item-form]");
    if (form) scheduleRecurrencePreview(form);
  },
);

on("main", "click", "[data-emoji-trigger]", (_event, target) => {
  const field = target.closest("[data-emoji-field]");
  const dialog = field ? $(field, "[data-emoji-dialog]") : null;
  if (dialog instanceof HTMLDialogElement) dialog.showModal();
});

on("main", "click", "[data-emoji-close]", (_event, target) => {
  const dialog = target.closest("[data-emoji-dialog]");
  if (dialog instanceof HTMLDialogElement) dialog.close();
});

on("main", "emoji-click", "[data-emoji-picker]", (event, target) => {
  const unicode = event.detail?.unicode;
  const field = target.closest("[data-emoji-field]");
  if (typeof unicode !== "string" || !unicode || !field) return;
  the(field, "selected-emoji", unicode);
  const dialog = $(field, "[data-emoji-dialog]");
  if (dialog instanceof HTMLDialogElement) dialog.close();
});

on("main", "click", "[data-delete-item]", (event, target) => {
  const form = target.closest("[data-delete-form]");
  const dialog = form ? $(form, "[data-delete-dialog]") : null;
  if (!(dialog instanceof HTMLDialogElement)) return;
  event.preventDefault();
  dialog.showModal();
});

on("main", "click", "[data-delete-cancel]", (_event, target) => {
  const dialog = target.closest("[data-delete-dialog]");
  if (dialog instanceof HTMLDialogElement) dialog.close();
});

on("main", "keydown", '[data-chat-form] textarea[name="message"]', (event, textarea) => {
  if (
    !(event instanceof KeyboardEvent) ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.isComposing
  ) {
    return;
  }
  event.preventDefault();
  const form = textarea.closest("[data-chat-form]");
  if (form instanceof HTMLFormElement && the(form, "pending") !== "true") {
    form.requestSubmit();
  }
});

on("main", "submit", "[data-chat-form]", async (event, form) => {
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (the(form, "pending") === "true") return;
  const data = the.form(form);
  const message = typeof data.message === "string" ? data.message.trim() : "";
  if (!message) return;
  const chatSection = form.closest("[data-chat]");
  if (chatSection) the(chatSection, "chat-error", null);
  const after = chatSection ? the(chatSection, "last-cursor") || "" : "";
  const body = new URLSearchParams({
    _csrf: typeof data._csrf === "string" ? data._csrf : "",
    ...(after ? { after } : {}),
    message,
  });
  const composer = $(form, 'textarea[name="message"]');
  form.reset();
  if (composer instanceof HTMLTextAreaElement) {
    composer.value = "";
  }
  chatSubmitInFlight = true;
  setChatPending(true);
  const optimisticBubble = mountChatMessage(
    {
      id: `optimistic-${++optimisticSequence}`,
      sender: "member",
      text: message,
    },
    "beforeend",
    { forceScroll: true, optimistic: true },
  );
  let succeeded = false;
  let serverError = false;
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    if (!response.ok) {
      serverError = true;
      return;
    }
    const turn = await response.json();
    succeeded = true;
    if (Array.isArray(turn.messages) && turn.messages.length > 0) {
      for (const entry of turn.messages) {
        mountChatMessage(entry, "beforeend", { forceScroll: true });
      }
    } else {
      mountChatMessage(turn.memberMessage, "beforeend", { forceScroll: true });
      if (turn.avatarMessage?.text) {
        mountChatMessage(turn.avatarMessage, "beforeend", { forceScroll: true });
      }
    }
  } finally {
    chatSubmitInFlight = false;
    if (succeeded) {
      setChatPending(false);
      void refreshTaskList();
    } else {
      const stillOptimistic =
        optimisticBubble instanceof HTMLElement && the(optimisticBubble, "optimistic") === "true";
      if (serverError && chatSection) {
        const agentName = the("agent-name") || "Assistant";
        the(
          chatSection,
          "chat-error",
          `${agentName} could not reply right now — please try sending again.`,
        );
      }
      if (stillOptimistic) {
        optimisticBubble.remove();
        if (composer instanceof HTMLTextAreaElement && !composer.value) {
          composer.value = message;
        }
      }
      setChatPending(false);
    }
  }
});

on("main", "submit", "[data-elicitation-form]", async (event, form) => {
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (the(form, "pending") === "true") return;
  const submitter = event instanceof SubmitEvent ? (event.submitter ?? undefined) : undefined;
  const formData = new FormData(form, submitter);
  const body = new URLSearchParams();
  for (const [key, value] of formData.entries()) {
    if (typeof value === "string") {
      body.append(key, value);
    }
  }
  const chatSection = form.closest("[data-chat]");
  if (chatSection) the(chatSection, "chat-error", null);
  the(form, "pending", "true");
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 404) {
        form.closest("[data-chat-elicitation]")?.remove();
        return;
      }
      if (chatSection && payload && typeof payload.message === "string") {
        the(chatSection, "chat-error", payload.message);
      }
      return;
    }
    form.closest("[data-chat-elicitation]")?.remove();
  } finally {
    if (form.isConnected) {
      the(form, "pending", null);
    }
  }
});

on("main", "click", "[data-chat-older]", async (_event, button) => {
  const chatSection = button.closest("[data-chat]");
  const before = chatSection ? the(chatSection, "before-cursor") : null;
  if (!chatSection || !before) return;
  const response = await fetch(`/chat/messages?before=${encodeURIComponent(before)}`, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) return;
  const page = await response.json();
  const log = $("[data-chat-log]");
  const previousHeight = log instanceof HTMLElement ? log.scrollHeight : 0;
  const previousTop = log instanceof HTMLElement ? log.scrollTop : 0;
  for (const message of [...page.messages].reverse()) {
    mountChatMessage(message, "afterbegin");
  }
  the(chatSection, "before-cursor", page.nextCursor);
  if (log instanceof HTMLElement) {
    log.scrollTop = previousTop + (log.scrollHeight - previousHeight);
  }
});

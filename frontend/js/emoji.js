(function () {
  "use strict";

  const EMOJI_CATEGORIES = [
    {
      id: "smileys",
      icon: "😀",
      label: "Smileys",
      emojis: [
        "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣",
        "😊", "😇", "🙂", "🙃", "😉", "😌", "😍", "🥰",
        "😘", "🤩", "🥳", "😎", "🤓", "🧐", "🤔", "🤫",
        "🤐", "😶", "😏", "😒", "🙄", "😬", "😌", "😔",
        "😢", "😭", "😤", "😡", "🤯", "😳", "🥺", "🫡",
      ],
    },
    {
      id: "gestures",
      icon: "👍",
      label: "Gestures",
      emojis: [
        "👍", "👎", "👏", "🙌", "🤝", "🙏", "💪", "✌️",
        "🤞", "🤟", "🤘", "👌", "🤌", "🤙", "👋", "🤚",
        "✋", "🖐️", "👆", "👇", "👈", "👉", "🫶", "✍️",
        "👀", "🧠", "🗣️", "👤", "👥", "🫂",
      ],
    },
    {
      id: "gold",
      icon: "👑",
      label: "Gold & Status",
      emojis: [
        "💛", "🖤", "🤍", "❤️", "🧡", "💜", "💙", "💚",
        "✨", "⭐", "🌟", "💫", "👑", "💎", "🔥", "💯",
        "🏆", "🥇", "⚡", "⚜️", "🛡️", "🔱", "🗝️", "🔐",
        "🪙", "🏅", "🎖️", "🕯️", "🥂", "🍾",
      ],
    },
    {
      id: "objects",
      icon: "🎉",
      label: "Chat & Media",
      emojis: [
        "🎉", "🎈", "🎁", "🚀", "🎯", "💡", "📌", "🔖",
        "🎤", "🎧", "🎵", "🎶", "💬", "💭", "📣", "📢",
        "📷", "🎬", "📺", "☕", "🍵", "🍕", "🌹", "🥀",
      ],
    },
    {
      id: "nature",
      icon: "🌙",
      label: "Nature",
      emojis: [
        "🌙", "☀️", "⭐", "🌌", "⚡", "❄️", "🌊", "🔥",
        "🌍", "🏜️", "🏔️", "🦅", "🦁", "🐺", "🐉", "🦉",
        "🐍", "🐝", "🦋", "🌸", "🌺", "🌻", "🍀", "🌴",
      ],
    },
  ];

  const activePickers = new Set();

  function closeAllExcept(exceptPopup) {
    activePickers.forEach((entry) => {
      if (entry.popup !== exceptPopup && !entry.popup.classList.contains("hidden")) {
        entry.popup.classList.add("hidden");
        if (entry.trigger) entry.trigger.setAttribute("aria-expanded", "false");
      }
    });
  }

  function renderCategoryGrid(gridEl, categoryId) {
    const cat = EMOJI_CATEGORIES.find((c) => c.id === categoryId) || EMOJI_CATEGORIES[0];
    gridEl.innerHTML = cat.emojis
      .map(
        (emoji) =>
          `<button type="button" class="emoji-option" data-insert-emoji="${emoji}" aria-label="${emoji}">${emoji}</button>`
      )
      .join("");
  }

  function buildPickerDom(popup) {
    popup.classList.add("emoji-picker");
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-label", "Emoji Picker");

    const tabsHtml = EMOJI_CATEGORIES.map(
      (cat, idx) =>
        `<button type="button" class="emoji-cat-tab ${idx === 0 ? "active" : ""}" data-emoji-cat="${cat.id}" title="${cat.label}" aria-label="${cat.label}">${cat.icon}</button>`
    ).join("");

    popup.innerHTML = `
      <div class="emoji-cat-bar">${tabsHtml}</div>
      <div class="emoji-cat-title">${EMOJI_CATEGORIES[0].label}</div>
      <div class="emoji-grid"></div>
    `;

    const gridEl = popup.querySelector(".emoji-grid");
    const titleEl = popup.querySelector(".emoji-cat-title");
    renderCategoryGrid(gridEl, EMOJI_CATEGORIES[0].id);

    popup.addEventListener("click", (event) => {
      const catBtn = event.target.closest("[data-emoji-cat]");
      if (catBtn) {
        event.preventDefault();
        event.stopPropagation();
        const catId = catBtn.dataset.emojiCat;
        const cat = EMOJI_CATEGORIES.find((c) => c.id === catId);
        popup.querySelectorAll("[data-emoji-cat]").forEach((btn) => {
          btn.classList.toggle("active", btn === catBtn);
        });
        if (titleEl && cat) titleEl.textContent = cat.label;
        renderCategoryGrid(gridEl, catId);
      }
    });
  }

  function positionPicker(popup, trigger) {
    const rect = trigger.getBoundingClientRect();
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const openBelow = spaceAbove < 280 && spaceBelow > spaceAbove;
    popup.classList.toggle("picker-below", openBelow);
  }

  function bindInputTracking(input) {
    if (input.dataset.emojiTracked === "1") return;
    input.dataset.emojiTracked = "1";
    let selStart = input.value.length;
    let selEnd = input.value.length;
    const saveSel = () => {
      if (typeof input.selectionStart === "number" && typeof input.selectionEnd === "number") {
        selStart = input.selectionStart;
        selEnd = input.selectionEnd;
      }
    };
    ["click", "input", "keyup", "select", "blur"].forEach((evt) => {
      input.addEventListener(evt, saveSel);
    });
    input._getSavedSelection = () => ({ start: selStart, end: selEnd, saveSel });
  }

  function insertEmojiAtCursor(input, emoji) {
    bindInputTracking(input);
    const tracker = input._getSavedSelection();
    const valueLength = input.value.length;
    const start = Math.min(tracker.start, valueLength);
    const end = Math.min(Math.max(tracker.end, start), valueLength);
    input.focus();
    input.setRangeText(emoji, start, end, "end");
    tracker.saveSel();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function attach(trigger, input, existingPopup) {
    if (!trigger || !input) return null;
    if (trigger.dataset.emojiBound === "1") return existingPopup || null;
    const wrapper = trigger.closest(".emoji-input-wrap");
    if (!wrapper) return null;

    trigger.dataset.emojiBound = "1";
    bindInputTracking(input);

    let popup = existingPopup;
    if (!popup) {
      popup = document.createElement("div");
      popup.className = "emoji-picker hidden";
      wrapper.appendChild(popup);
    }

    buildPickerDom(popup);
    const entry = { trigger, input, popup, wrapper };
    activePickers.add(entry);

    trigger.addEventListener("pointerdown", () => {
      if (input._getSavedSelection) input._getSavedSelection().saveSel();
    });

    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const opening = popup.classList.contains("hidden");
      closeAllExcept(popup);
      if (opening) {
        positionPicker(popup, trigger);
      }
      popup.classList.toggle("hidden", !opening);
      trigger.setAttribute("aria-expanded", String(opening));
    });

    popup.addEventListener("click", (event) => {
      const emojiBtn = event.target.closest("[data-insert-emoji]");
      if (!emojiBtn) return;
      event.preventDefault();
      event.stopPropagation();
      insertEmojiAtCursor(input, emojiBtn.dataset.insertEmoji);
      popup.classList.add("hidden");
      trigger.setAttribute("aria-expanded", "false");
    });

    return popup;
  }

  function attachDelegated(container, triggerSelector = "[data-comment-emoji-btn]") {
    if (!container || container.dataset.emojiDelegated === "1") return;
    container.dataset.emojiDelegated = "1";

    container.addEventListener("click", (event) => {
      const trigger = event.target.closest(triggerSelector);
      if (!trigger) return;
      const wrapper = trigger.closest(".emoji-input-wrap");
      const input = wrapper ? wrapper.querySelector("input, textarea") : null;
      if (!wrapper || !input) return;

      if (trigger.dataset.emojiBound !== "1") {
        const popup = attach(trigger, input, null);
        if (popup) {
          closeAllExcept(popup);
          positionPicker(popup, trigger);
          popup.classList.remove("hidden");
          trigger.setAttribute("aria-expanded", "true");
        }
        event.preventDefault();
        event.stopPropagation();
      }
    });
  }

  document.addEventListener("click", (event) => {
    activePickers.forEach((entry) => {
      if (
        !entry.wrapper.contains(event.target) &&
        !entry.popup.classList.contains("hidden")
      ) {
        entry.popup.classList.add("hidden");
        entry.trigger.setAttribute("aria-expanded", "false");
      }
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    activePickers.forEach((entry) => {
      if (!entry.popup.classList.contains("hidden")) {
        entry.popup.classList.add("hidden");
        entry.trigger.setAttribute("aria-expanded", "false");
        entry.trigger.focus();
      }
    });
  });

  window.AurumEmoji = {
    categories: EMOJI_CATEGORIES,
    attach,
    attachDelegated,
    closeAll: () => closeAllExcept(null),
  };
})();
